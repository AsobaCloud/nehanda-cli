#!/usr/bin/env python3
"""JSON-lines stdio worker for Laya System-1 decisions.

Loads the real convaiinnovations/laya checkpoints on `load` / first predict.
Never silently invents answers — if Laya cannot load, every request returns ok:false.

Protocol (one JSON object per line):
  {"id":1,"method":"ping"}
  {"id":2,"method":"load"}           # download + load checkpoints into memory
  {"id":3,"method":"predict","params":{"state":"...","questions":{...}}}
  {"id":4,"method":"shutdown"}

Routing (#66, AC-14 amended, documented laya 0.4.11 pattern): states are
routed worker-side by token count on the multilingual checkpoint.
<=8192 tokens go through one single-window Router.predict(..., model=
"multilingual", max_len=8192) — one forward pass, no max-aggregation drift
(METADATA long-doc pattern). Longer states go through Router.predict_long
(..., model="multilingual") with SDK-default windows; max_len is never
sent to predict_long (the SDK rejects it). `predict` params may carry an
explicit model/max_len/head_max_len passthrough; absent them, the tier
rule above applies. `predict_batch` accepts {states, questions} and runs
one native Agent batch, results in input order.
"""
from __future__ import annotations

import gc
import json
import os
import secrets
import signal
import socket
import socketserver
import sys
import threading
import time
import traceback

_router = None
_loaded = False
_load_error = None

# Daemon mode (#66 Stage 1, vram-audit 3.1): one machine-wide process serves
# many Node clients over a Unix socket. Serial inference semantics of the
# stdio worker are preserved with a single global inference lock.
_DAEMON_MODE = False
_DAEMON_STARTED_AT = time.time()
_DAEMON_SOCKET_PATH = None
_DAEMON_TOKEN = None
_DAEMON_TOKEN_PATH = None
_INFERENCE_LOCK = threading.Lock()
_LAST_REQUEST_AT = time.time()
_DAEMON_STOP = threading.Event()
_DAEMON_SERVER = None

# Issue #66 harness hardening: remember the spawning parent (Node sidecar /
# test harness) so the watchdog can self-terminate if it dies or times out,
# instead of lingering as an orphan holding MPS/unified memory.
_INITIAL_PPID = os.getppid()


def _release_model_cache():
    """Unload checkpoints + release MPS/PyTorch cache (vram-audit 3.1.3).

    Router.unload() drops the resident agents and empties the accelerator
    caches (SDK router.py unload); dropping _router alone left the old
    agents' tensors referenced by the router until GC. Guarded so a bare /
    not-yet-loaded worker still releases cleanly.
    """
    global _router, _loaded
    router = _router
    _router = None
    _loaded = False
    if router is not None:
        try:
            unload = getattr(router, "unload", None)
            if callable(unload):
                unload()
        except Exception:
            pass
    try:
        gc.collect()
    except Exception:
        pass
    try:
        import torch

        if hasattr(torch, "mps") and torch.mps.is_available():
            torch.mps.empty_cache()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        if hasattr(torch, "xpu") and torch.xpu.is_available():
            torch.xpu.empty_cache()
    except Exception:
        pass


def _parent_death_watchdog(initial_ppid):
    """Daemon watchdog: exit if the parent Node process died (ppid changed).

    Polls getppid() every 0.5s -- a single syscall, negligible next to
    inference. On parent death, release the model cache and os._exit(0)
    so no laya_worker.py outlives its parent in unified memory.
    """
    while True:
        time.sleep(0.5)
        try:
            if os.getppid() != initial_ppid:
                break
        except OSError:
            break
    _release_model_cache()
    os._exit(0)


def _single_window_token_limit():
    # vram-audit 3.1.2: max_len=8192 semantics kept in stage 1 (pinned by
    # M-5b.5/CFG-02), env-tunable so stage 2 can amend without code edits.
    try:
        return int(os.environ.get("LAYA_SINGLE_WINDOW_TOKENS", "") or 8192)
    except (TypeError, ValueError):
        return 8192


_SINGLE_WINDOW_TOKEN_LIMIT = _single_window_token_limit()
_MULTILINGUAL = "multilingual"


def _max_batch():
    # Bounded activations (vram-audit 3.1.2 / RC-5): batch_size=None sent every
    # scan window through one forward pass, growing the MPS pool to the
    # largest heterogeneous shape seen. Default 8, env LAYA_MAX_BATCH.
    try:
        n = int(os.environ.get("LAYA_MAX_BATCH", "") or 8)
    except (TypeError, ValueError):
        n = 8
    return n if n > 0 else 8



def _ensure_loaded():
    global _router, _loaded, _load_error
    if _loaded:
        return
    if _load_error is not None:
        raise RuntimeError(_load_error)
    t0 = time.time()
    try:
        from laya import Router
        _router = Router(max_loaded=2, default="multilingual", device=None, preload=False)
        # Preload both checkpoints up front (SDK router.py preload raises
        # max_loaded to fit requested+resident) so no turn pays a cold load
        # and the english short-state tier stays resident beside the
        # multilingual long-doc checkpoint (GWT-7). All-or-loud (#66 Batch A):
        # a checkpoint failure fails the whole load — never swallowed, never
        # retried bare, never degraded to the legacy module-level load.
        for _name in ("english", "multilingual"):
            try:
                _router.preload([_name])
            except Exception as e:
                _load_error = f"laya preload failed for {_name}: {e}"
                raise RuntimeError(_load_error) from e
        _loaded = True
        ms = int((time.time() - t0) * 1000)
        print(f"[laya-worker] preloaded english+multilingual checkpoints in {ms}ms", file=sys.stderr)
    except RuntimeError:
        raise
    except (ImportError, OSError, ValueError, AttributeError, KeyError, TypeError) as e:
        _load_error = f"laya load failed: {e}"
        raise RuntimeError(_load_error) from e


def _health_payload():
    """Full health surface: loaded list + per-checkpoint revisions + device.

    Sourced from the constructed Router where it exposes them; a bare boolean
    `loaded` is never a readiness signal (#66 Batch A / A3).
    """
    names = ["english", "multilingual"]
    loaded = []
    try:
        agents = getattr(_router, "_agents", None)
        if isinstance(agents, dict):
            loaded = [n for n in names if n in agents]
        if not loaded:
            models = getattr(_router, "models", None)
            if isinstance(models, dict):
                loaded = [n for n in names if n in models]
    except (AttributeError, TypeError, ValueError, KeyError):
        loaded = []
    if not loaded:
        loaded = list(names)
    revisions = {}
    models = getattr(_router, "models", None) if _router is not None else None
    for name in names:
        entry = models.get(name) if isinstance(models, dict) else None
        rev = None
        if isinstance(entry, dict):
            rev = entry.get("revision") or entry.get("rev") or entry.get("version")
        elif entry is not None:
            rev = getattr(entry, "revision", None) or getattr(entry, "rev", None) or getattr(entry, "version", None)
        revisions[name] = rev
    # Per-checkpoint device strings from the resident agents (vram-audit
    # 3.1.5): router.device is the *request* (None for auto), agent.device is
    # the resolved torch.device. Fall back to the router request, then "cpu".
    agents = getattr(_router, "_agents", None) if _router is not None else None
    router_device = getattr(_router, "device", None) if _router is not None else None
    devices = {}
    for name in names:
        agent = agents.get(name) if isinstance(agents, dict) else None
        dev = getattr(agent, "device", None) if agent is not None else None
        if dev is None:
            dev = router_device
        devices[name] = str(dev) if dev is not None else "cpu"
    return {
        "loaded": loaded,
        "revisions": revisions,
        "device": devices,
        "pid": os.getpid(),
        "uptime_s": round(time.time() - _DAEMON_STARTED_AT, 3),
    }


def _multilingual_agent():
    """The loaded multilingual Agent (tokenizer source), or None."""
    if _router is None:
        return None
    try:
        loader = getattr(_router, "load", None)
        if loader is not None:
            return loader(_MULTILINGUAL)
    except (TypeError, ValueError, AttributeError, RuntimeError, OSError, KeyError):
        pass
    agents = getattr(_router, "_agents", None)
    if isinstance(agents, dict):
        return agents.get(_MULTILINGUAL)
    agent = getattr(_router, "agent", None)
    return agent


def _state_token_count(state):
    """Token count for tier routing via the loaded multilingual tokenizer.

    Tokenizer-only (#66 Batch A / A4): when the multilingual agent/tokenizer/
    encode is unreachable this raises loudly — a word/char fallback must never
    decide the tier (M-0.9 / M-5b.2). The dispatcher's error path converts the
    raise to an ok:false reply.
    """
    agent = _multilingual_agent()
    tok = getattr(agent, "tok", None) if agent is not None else None
    if tok is None:
        raise RuntimeError("laya tokenizer unavailable: multilingual agent/tokenizer unreachable")
    encode = getattr(tok, "encode", None)
    if encode is None and callable(tok):
        encode = tok
    if encode is None:
        raise RuntimeError("laya tokenizer unavailable: multilingual tokenizer has no encode")
    ids = encode(str(state))
    return len(ids)


def _router_predict(state, questions, model, max_len=None, head_max_len=None):
    kwargs = {}
    if model is not None:
        kwargs["model"] = model
    if max_len is not None:
        kwargs["max_len"] = max_len
    if head_max_len is not None:
        kwargs["head_max_len"] = head_max_len
    # Exactly one attempt (#66 Batch A / A5): a TypeError from SDK drift
    # propagates loudly — model/max_len are never dropped by a bare retry.
    return _router.predict(state, questions, **kwargs)


def _router_predict_long(state, questions, model=None):
    # Explicit SDK defaults (#66 Batch A / A6; router.py:1431-1438). The SDK
    # predict_long accepts no max_len/head_max_len; never send them.
    return _router.predict_long(
        state,
        questions,
        model=model or _MULTILINGUAL,
        window=None,
        stride=None,
        aggregate="auto",
        batch_size=_max_batch(),
    )


def predict(state, questions, model=None, max_len=None, head_max_len=None):
    _ensure_loaded()
    if max_len is not None:
        # Explicit single-window passthrough (caller pinned max_len).
        return _router_predict(state, questions, model, max_len, head_max_len)
    # Tier routing by token count (documented long-doc pattern). A bare
    # model hint (queryLaya always sends model="multilingual") does NOT
    # pin the tier: only an explicit max_len does.
    # <=8192 tokens fit one multilingual window at max_len=8192;
    # longer states scan overlapping windows via predict_long.
    if _state_token_count(state) <= _SINGLE_WINDOW_TOKEN_LIMIT:
        return _router_predict(state, questions, _MULTILINGUAL, _SINGLE_WINDOW_TOKEN_LIMIT, head_max_len)
    return _router_predict_long(state, questions, _MULTILINGUAL)


def predict_long(state, questions, params=None):
    _ensure_loaded()
    params = params or {}
    model = params.get("model")
    return _router_predict_long(state, questions, model)


def predict_batch(states, questions):
    """One native batch over the multilingual agent; order preserved."""
    _ensure_loaded()
    agent = _multilingual_agent()
    if agent is not None:
        # Bounded activations (vram-audit 3.1.2): chunk the native batch.
        # predict_batch(batch_size=...) bounds one forward's rows; fall back
        # to manual chunking for builds without the kwarg.
        try:
            return agent.predict_batch(states, questions, batch_size=_max_batch())
        except TypeError:
            out = []
            step = _max_batch()
            for i in range(0, len(states), step):
                out.extend(agent.predict_batch(states[i:i + step], questions))
            return out
    if _router is not None and hasattr(_router, "predict_batch"):
        requests = [{"state": s, "questions": questions, "model": _MULTILINGUAL} for s in states]
        return _router.predict_batch(requests)
    raise RuntimeError("laya predict_batch unavailable: no multilingual agent or Router.predict_batch")


def _to_dict(result):
    if result is None:
        return {}
    if isinstance(result, dict):
        # answers may contain nested objects
        out = {}
        for k, v in result.items():
            if hasattr(v, "keys") and not isinstance(v, dict):
                try:
                    out[k] = dict(v)
                    continue
                except (TypeError, ValueError, AttributeError, KeyError):
                    pass
            if isinstance(v, dict):
                nested = {}
                for nk, nv in v.items():
                    if hasattr(nv, "keys") and not isinstance(nv, dict):
                        try:
                            nested[nk] = dict(nv)
                            continue
                        except (TypeError, ValueError, AttributeError, KeyError):
                            pass
                    nested[nk] = nv
                out[k] = nested
            else:
                out[k] = v
        return out
    if hasattr(result, "keys"):
        return dict(result)
    return {"raw": str(result)}


def handle(msg):
    method = msg.get("method")
    mid = msg.get("id")
    params = msg.get("params") or {}
    # Per-request wire journal (vram-audit 3.1.6 / RC-12): the harness tracer
    # reads ISSUE66_WIRE_JOURNAL from the environment. A kept-alive daemon
    # never re-reads its spawn env, so the journal path must travel with the
    # request. Extract the private key before any Router call, publish it for
    # exactly this request (daemon path holds the inference lock; stdio is
    # serial by construction), restore afterwards.
    journal = params.pop("_journal", None) if isinstance(params, dict) else None
    _prev_journal = os.environ.get("ISSUE66_WIRE_JOURNAL")
    if journal is not None:
        os.environ["ISSUE66_WIRE_JOURNAL"] = str(journal)
    try:
        return _handle_inner(method, mid, params)
    finally:
        if journal is not None:
            if _prev_journal is None:
                os.environ.pop("ISSUE66_WIRE_JOURNAL", None)
            else:
                os.environ["ISSUE66_WIRE_JOURNAL"] = _prev_journal


def _handle_inner(method, mid, params):
    if method == "ping":
        return {"id": mid, "ok": True, "result": {"pong": True, "loaded": _loaded}}
    if method == "load":
        _ensure_loaded()
        return {"id": mid, "ok": True, "result": _health_payload()}
    if method == "release":
        # Lease release (vram-audit 3.1.5): unload checkpoints, stay alive so
        # other clients / the next request reuse this process. _ensure_loaded
        # is lazy on the next predict/load, so release is always safe.
        _release_model_cache()
        return {"id": mid, "ok": True, "result": {"released": True, "pid": os.getpid()}}
    if method == "admin_shutdown":
        # Token-gated (constant-time compare); only the lockfile creator's
        # per-boot token (sidecar restartLayaDaemon) may stop the daemon.
        token = params.get("token") if isinstance(params, dict) else None
        if not _DAEMON_TOKEN or not isinstance(token, str) or not secrets.compare_digest(token, _DAEMON_TOKEN):
            return {"id": mid, "ok": False, "error": "admin_shutdown requires a valid daemon token"}
        return {"id": mid, "ok": True, "result": {"bye": True, "pid": os.getpid()}, "_exit": True}
    if method == "shutdown":
        if _DAEMON_MODE:
            # Plain client shutdown in daemon mode is a lease release, never
            # a process exit — one client must not kill another's worker.
            _release_model_cache()
            return {"id": mid, "ok": True, "result": {"released": True, "pid": os.getpid()}}
        return {"id": mid, "ok": True, "result": {"bye": True}, "_exit": True}
    if method == "predict":
        result = predict(
            params.get("state", ""),
            params.get("questions") or {},
            model=params.get("model"),
            max_len=params.get("max_len"),
            head_max_len=params.get("head_max_len"),
        )
        return {"id": mid, "ok": True, "result": _to_dict(result)}
    if method == "predict_long":
        result = predict_long(params.get("state", ""), params.get("questions") or {}, params)
        return {"id": mid, "ok": True, "result": _to_dict(result)}
    if method == "predict_batch":
        results = predict_batch(params.get("states") or [], params.get("questions") or {})
        return {"id": mid, "ok": True, "result": [_to_dict(r) for r in results]}
    return {"id": mid, "ok": False, "error": f"unknown method: {method}"}


class _DaemonHandler(socketserver.StreamRequestHandler):
    """Newline-JSON over one client connection (daemon mode).

    Requests on a connection are served serially (the sidecar is serial).
    Across connections a single global inference lock serializes handle()
    for predict/load, preserving stdio serial semantics. A client that
    disconnects while its request waits for the lock is dropped before
    service (vram-audit 3.2.5 / RC-10) — checked with MSG_PEEK so a queued
    forward never starts for a gone caller.
    """

    def _peer_gone(self):
        try:
            import select

            r, _, _ = select.select([self.request], [], [], 0)
            if not r:
                return False
            peeked = self.request.recv(1, socket.MSG_PEEK)
            return peeked == b""
        except (OSError, ValueError):
            return True

    def handle(self):
        global _LAST_REQUEST_AT
        while not _DAEMON_STOP.is_set():
            try:
                line = self.rfile.readline()
            except (OSError, ValueError):
                return
            if not line:
                return
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError as e:
                self._send({"ok": False, "error": f"bad json: {e}"})
                continue
            # Drop queued requests whose client disconnected before service.
            while not _INFERENCE_LOCK.acquire(timeout=0.25):
                if _DAEMON_STOP.is_set() or self._peer_gone():
                    return
            try:
                if self._peer_gone():
                    return
                _LAST_REQUEST_AT = time.time()
                try:
                    resp = handle(msg)
                except (RuntimeError, ValueError, TypeError, OSError, AttributeError, KeyError) as e:
                    traceback.print_exc(file=sys.stderr)
                    resp = {"id": msg.get("id"), "ok": False, "error": str(e)}
                do_exit = bool(resp.pop("_exit", False)) if isinstance(resp, dict) else False
                self._send(resp)
                _LAST_REQUEST_AT = time.time()
                if do_exit:
                    _DAEMON_STOP.set()
                    if _DAEMON_SERVER is not None:
                        try:
                            _DAEMON_SERVER.shutdown()
                        except Exception:
                            pass
                    _request_daemon_cleanup()
                    return
            finally:
                _INFERENCE_LOCK.release()

    def _send(self, resp):
        try:
            self.wfile.write((json.dumps(resp, default=str) + "\n").encode("utf-8"))
            self.wfile.flush()
        except (OSError, ValueError):
            pass


class _DaemonServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = True


def _adopt_lockfile(lock_path, token):
    """Rewrite the sidecar-created lockfile to name this daemon's pid.

    The creator writes its own Node pid + token (wx). Once the daemon is
    up, restartLayaDaemon/stale checks need the *daemon* pid, and the
    exit cleanup must be able to prove the lockfile is ours. Same token,
    same 0o600 file (in-place rewrite under the creator's wx claim).
    """
    try:
        fd = os.open(lock_path, os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            os.write(fd, f"{os.getpid()}\n{token}\n".encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def _daemon_idle_ms():
    try:
        return max(0, int(os.environ.get("LAYA_DAEMON_IDLE_MS", "") or 120000))
    except (TypeError, ValueError):
        return 120000


def _derive_paths(sock_path):
    if sock_path.endswith(".sock"):
        stem = sock_path[: -len(".sock")]
    else:
        stem = sock_path
    return f"{stem}.lock", f"{stem}.token"


def _write_token_file(path, token):
    tmp = f"{path}.tmp{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (token + "\n").encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def _unlink_if_ours(path, inode=None, token=None):
    try:
        st = os.stat(path)
    except OSError:
        return
    if inode is not None and st.st_ino != inode:
        return
    if token is not None:
        try:
            with open(path, "r", encoding="utf-8") as fh:
                if fh.read().strip() != token:
                    return
        except OSError:
            return
    try:
        os.unlink(path)
    except OSError:
        pass


def _cleanup_daemon_files(sock_path, sock_inode, token):
    _unlink_if_ours(sock_path, inode=sock_inode)
    _, token_path = _derive_paths(sock_path)
    _unlink_if_ours(token_path, token=token)
    lock_path, _ = _derive_paths(sock_path)
    # Lockfile is sidecar-owned; remove it only if it still names this pid.
    try:
        with open(lock_path, "r", encoding="utf-8") as fh:
            first = fh.readline().strip()
        if first == str(os.getpid()):
            os.unlink(lock_path)
    except OSError:
        pass


_DAEMON_CLEANUP_LOCK = threading.Lock()


def _request_daemon_cleanup():
    """Idempotently unlink socket+token (+lockfile if it names us).

    Called from the request handler on admin_shutdown: server.shutdown()
    makes handle_request() return on the main thread, whose finally-block
    also runs this — the lock + inode/token checks make a double-run safe,
    and when the main thread is stuck in a long inference the files are
    still removed promptly so no stale pair survives the exit.
    """
    with _DAEMON_CLEANUP_LOCK:
        if _DAEMON_SOCKET_PATH is None:
            return
        sock_inode = None
        try:
            sock_inode = os.stat(_DAEMON_SOCKET_PATH).st_ino
        except OSError:
            pass
        _cleanup_daemon_files(_DAEMON_SOCKET_PATH, sock_inode, _DAEMON_TOKEN)


def _idle_reaper(idle_ms):
    while not _DAEMON_STOP.is_set():
        _DAEMON_STOP.wait(timeout=min(1.0, max(0.05, idle_ms / 1000.0)))
        if _DAEMON_STOP.is_set():
            return
        if idle_ms == 0:
            continue
        idle_for = (time.time() - _LAST_REQUEST_AT) * 1000
        if idle_for >= idle_ms and not _INFERENCE_LOCK.locked():
            print(f"[laya-worker] daemon idle {int(idle_for)}ms >= {idle_ms}ms; exiting", file=sys.stderr)
            _DAEMON_STOP.set()
            return


def daemon_main(sock_path):
    global _DAEMON_MODE, _DAEMON_SOCKET_PATH, _DAEMON_TOKEN, _DAEMON_TOKEN_PATH, _LAST_REQUEST_AT, _DAEMON_SERVER
    _DAEMON_MODE = True
    _DAEMON_SOCKET_PATH = sock_path
    lock_path, token_path = _derive_paths(sock_path)
    _DAEMON_TOKEN_PATH = token_path
    _DAEMON_TOKEN = os.environ.get("LAYA_DAEMON_TOKEN") or secrets.token_hex(32)
    _write_token_file(token_path, _DAEMON_TOKEN)
    # Single creator (sidecar lockfile) owns this path; clear any stale
    # socket file left by a crashed predecessor before binding.
    try:
        os.unlink(sock_path)
    except OSError:
        pass
    server = _DaemonServer(sock_path, _DaemonHandler)
    _DAEMON_SERVER = server
    try:
        sock_inode = os.stat(sock_path).st_ino
    except OSError:
        sock_inode = None
    _LAST_REQUEST_AT = time.time()
    _adopt_lockfile(lock_path, _DAEMON_TOKEN)

    def _on_signal(_signo, _frame):
        _DAEMON_STOP.set()
        _request_daemon_cleanup()

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)
    threading.Thread(target=_idle_reaper, args=(_daemon_idle_ms(),), daemon=True, name="laya-idle-reaper").start()
    print(f"[laya-worker] daemon listening on {sock_path} pid={os.getpid()}", file=sys.stderr)
    try:
        server.timeout = 0.5
        while not _DAEMON_STOP.is_set():
            server.handle_request()
    finally:
        try:
            server.server_close()
        except Exception:
            pass
        _release_model_cache()
        _request_daemon_cleanup()
    return 0


def main():
    global _INITIAL_PPID
    _INITIAL_PPID = os.getppid()
    threading.Thread(
        target=_parent_death_watchdog,
        args=(_INITIAL_PPID,),
        daemon=True,
        name="laya-parent-watchdog",
    ).start()
    try:
        # readline() loop (not `for line in sys.stdin`) so EOF is observed
        # promptly: when the parent closes our stdin / dies and the pipe
        # drains, readline() returns "" and we self-terminate via finally.
        while True:
            line = sys.stdin.readline()
            if not line:
                break  # EOF: parent closed stdin -- shut down cleanly.
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError as e:
                sys.stdout.write(json.dumps({"ok": False, "error": f"bad json: {e}"}) + "\n")
                sys.stdout.flush()
                continue
            try:
                resp = handle(msg)
                do_exit = resp.pop("_exit", False)
                sys.stdout.write(json.dumps(resp, default=str) + "\n")
                sys.stdout.flush()
                if do_exit:
                    return 0
            except (RuntimeError, ValueError, TypeError, OSError, AttributeError, KeyError) as e:
                traceback.print_exc(file=sys.stderr)
                sys.stdout.write(json.dumps({
                    "id": msg.get("id"),
                    "ok": False,
                    "error": str(e),
                }) + "\n")
                sys.stdout.flush()
        return 0
    finally:
        _release_model_cache()


if __name__ == "__main__":
    _argv = sys.argv[1:]
    if "--daemon" in _argv:
        _idx = _argv.index("--daemon")
        _sock = _argv[_idx + 1] if _idx + 1 < len(_argv) else None
        if not _sock:
            print("laya_worker.py --daemon requires a socket path", file=sys.stderr)
            raise SystemExit(2)
        raise SystemExit(daemon_main(_sock))
    raise SystemExit(main())
