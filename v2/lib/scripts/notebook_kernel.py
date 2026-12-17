"""Persistent Jupyter kernel sidecar and clean-run verifier for Nehanda v2."""

from __future__ import annotations

import argparse
import base64
import json
import os
import queue
import sys
import uuid
from pathlib import Path
from typing import Any

import nbformat
from jupyter_client import KernelManager
from nbclient import NotebookClient
from nbclient.exceptions import CellExecutionError


def _save_image_artifact(
    artifact_dir: Path,
    mime_type: str,
    payload: Any,
) -> str | None:
    """Persist an image output payload to disk and return its path."""
    ext = ".png" if mime_type == "image/png" else ".svg" if mime_type == "image/svg+xml" else None
    if ext is None:
        return None
    artifact_dir.mkdir(parents=True, exist_ok=True)
    out_path = artifact_dir / f"fig-{uuid.uuid4().hex[:12]}{ext}"
    if mime_type == "image/png":
        raw_b64 = "".join(payload) if isinstance(payload, list) else str(payload)
        out_path.write_bytes(base64.b64decode(raw_b64))
    else:
        raw_svg = "".join(payload) if isinstance(payload, list) else str(payload)
        out_path.write_text(raw_svg, encoding="utf-8")
    return str(out_path)


def _strip_ansi(text: str) -> str:
    """Remove ANSI escape sequences from tracebacks/streams."""
    import re

    return re.sub(r"\x1b\[[0-9;]*[mK]", "", text)


def _execute_in_kernel(
    kc: Any,
    code: str,
    artifact_dir: Path,
    timeout_s: float = 60.0,
) -> dict[str, Any]:
    """Execute code on an active KernelClient and collect IOPub outputs."""
    msg_id = kc.execute(code, store_history=True)
    stdout_parts: list[str] = []
    stderr_parts: list[str] = []
    traceback_parts: list[str] = []
    artifacts: list[str] = []
    nb_outputs: list[dict[str, Any]] = []
    execution_count: int | None = None
    is_error = False

    while True:
        try:
            msg = kc.get_iopub_msg(timeout=timeout_s)
        except queue.Empty:
            is_error = True
            stderr_parts.append(f"Kernel execution timed out after {timeout_s}s")
            break

        if msg.get("parent_header", {}).get("msg_id") != msg_id:
            continue

        msg_type = msg.get("msg_type")
        content = msg.get("content", {})

        if msg_type == "status" and content.get("execution_state") == "idle":
            break
        if msg_type == "execute_input":
            execution_count = content.get("execution_count", execution_count)
        elif msg_type == "stream":
            name = content.get("name", "stdout")
            text = content.get("text", "")
            if name == "stderr":
                stderr_parts.append(text)
            else:
                stdout_parts.append(text)
            nb_outputs.append(
                {
                    "output_type": "stream",
                    "name": name,
                    "text": text.splitlines(keepends=True),
                }
            )
        elif msg_type in ("display_data", "execute_result"):
            data = dict(content.get("data", {}))
            for mime in ("image/png", "image/svg+xml"):
                if mime in data:
                    saved = _save_image_artifact(artifact_dir, mime, data[mime])
                    if saved:
                        artifacts.append(saved)
            if msg_type == "execute_result" and "text/plain" in data:
                stdout_parts.append(str(data["text/plain"]) + "\n")
                execution_count = content.get("execution_count", execution_count)
            out_obj: dict[str, Any] = {
                "output_type": msg_type,
                "data": data,
                "metadata": content.get("metadata", {}),
            }
            if msg_type == "execute_result":
                out_obj["execution_count"] = execution_count
            nb_outputs.append(out_obj)
        elif msg_type == "error":
            is_error = True
            tb = _strip_ansi("\n".join(content.get("traceback", [])))
            if not tb:
                tb = f"{content.get('ename', 'Error')}: {content.get('evalue', '')}"
            traceback_parts.append(tb)
            nb_outputs.append(
                {
                    "output_type": "error",
                    "ename": content.get("ename", "Error"),
                    "evalue": content.get("evalue", ""),
                    "traceback": content.get("traceback", []),
                }
            )

    return {
        "is_error": is_error,
        "stdout": "".join(stdout_parts),
        "stderr": "".join(stderr_parts),
        "traceback": "\n".join(traceback_parts),
        "execution_count": execution_count,
        "artifacts": artifacts,
        "outputs": nb_outputs,
    }


def run_verify_clean(notebook_path: Path, timeout_s: int = 120) -> dict[str, Any]:
    """Execute a notebook top-to-bottom in a fresh kernel via nbclient."""
    nb = nbformat.read(str(notebook_path), as_version=4)
    client = NotebookClient(nb, timeout=timeout_s, kernel_name="python3")
    try:
        client.execute()
    except CellExecutionError as exc:
        return {
            "is_error": True,
            "errorCount": 1,
            "stdout": "",
            "stderr": _strip_ansi(str(exc)),
            "traceback": _strip_ansi(str(exc)),
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "is_error": True,
            "errorCount": 1,
            "stdout": "",
            "stderr": str(exc),
            "traceback": str(exc),
        }

    nbformat.write(nb, str(notebook_path))
    stdout_parts: list[str] = []
    for cell in nb.cells:
        for out in cell.get("outputs", []):
            if out.get("output_type") == "stream" and out.get("name") == "stdout":
                text = out.get("text", "")
                stdout_parts.append("".join(text) if isinstance(text, list) else str(text))

    return {
        "is_error": False,
        "errorCount": 0,
        "stdout": "".join(stdout_parts),
        "stderr": "",
        "traceback": "",
    }


def run_server() -> int:
    """Run persistent stdio NDJSON kernel server."""
    km: KernelManager | None = None
    kc: Any = None
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError as exc:
                sys.stdout.write(json.dumps({"is_error": True, "stderr": str(exc)}) + "\n")
                sys.stdout.flush()
                continue

            cmd = req.get("cmd")
            if cmd == "shutdown":
                if kc is not None:
                    kc.stop_channels()
                if km is not None:
                    km.shutdown_kernel(now=True)
                sys.stdout.write(json.dumps({"is_error": False, "shutdown": True}) + "\n")
                sys.stdout.flush()
                return 0

            if cmd == "execute":
                if km is None:
                    cwd = req.get("cwd") or os.getcwd()
                    km = KernelManager(kernel_name="python3")
                    km.start_kernel(cwd=cwd)
                    kc = km.client()
                    kc.start_channels()
                    kc.wait_for_ready(timeout=30)

                artifact_dir = Path(req.get("artifact_dir") or "/tmp/nehanda-nb-artifacts")
                timeout_s = float(req.get("timeout_s") or 60.0)
                res = _execute_in_kernel(kc, req.get("code", ""), artifact_dir, timeout_s=timeout_s)
                sys.stdout.write(json.dumps(res) + "\n")
                sys.stdout.flush()
            else:
                sys.stdout.write(
                    json.dumps({"is_error": True, "stderr": f"Unknown cmd: {cmd}"}) + "\n"
                )
                sys.stdout.flush()
    finally:
        if kc is not None:
            try:
                kc.stop_channels()
            except Exception as exc:  # noqa: BLE001
                sys.stderr.write(f"kernel channel stop warning: {exc}\n")
        if km is not None:
            try:
                km.shutdown_kernel(now=True)
            except Exception as exc:  # noqa: BLE001
                sys.stderr.write(f"kernel shutdown warning: {exc}\n")
    return 0


def main() -> int:
    """CLI entrypoint for notebook_kernel.py."""
    parser = argparse.ArgumentParser(description="Nehanda v2 notebook kernel helper")
    parser.add_argument("--verify-clean", type=str, default=None, help="Notebook path to execute cleanly")
    parser.add_argument("--timeout", type=int, default=120, help="Cell timeout in seconds")
    args = parser.parse_args()

    if args.verify_clean:
        result = run_verify_clean(Path(args.verify_clean), timeout_s=args.timeout)
        sys.stdout.write(json.dumps(result) + "\n")
        sys.stdout.flush()
        return 0 if not result["is_error"] else 1

    return run_server()


if __name__ == "__main__":
    raise SystemExit(main())
