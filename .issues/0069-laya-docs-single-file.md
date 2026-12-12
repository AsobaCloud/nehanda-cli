# Issue #0069: docs: vendor Laya documentation site as single docs/LAYA.md

Status: open
Created: 2026-12-11T21:26:00Z
GitHub Issue: https://github.com/AsobaCloud/nehanda-cli/issues/69

## Observed Behavior

There is no single-file Markdown copy of the Laya documentation site (https://nandhakishorm.github.io/laya/) in this repository. The site content exists only upstream in `NandhaKishorM/laya` @ `main` under `docs/*.md` (38 pages, 504,324 chars / ~70,726 words) and is published via Zensical. `docs/MAP.md:9` documents "Laya System-1 Integration (#4)" against `lib/laya.mjs` / `lib/laya_sidecar.mjs`, but no vendored copy of the upstream docs exists under `docs/` (glob `docs/*[Ll]aya*` is empty).

## Expected Behavior

A single Markdown file `docs/LAYA.md` in this repository containing the full converted content of https://nandhakishorm.github.io/laya/ (all 38 pages: homepage + 37 subpages), verbatim, with:

- A provenance header citing source URL, upstream repo/branch/commit, retrieval date, and Apache-2.0 license.
- A table of contents linking to every page section in `.nav.yml` order.
- Per-page H1 demoted to `##` (no duplicate H1s; exactly one document H1).
- Relative internal `.md` links rewritten to in-file anchors; repo-escaping links (`../../examples/...`, `../../laya/...`, `../../tests/...`) rewritten to absolute `https://github.com/NandhaKishorM/laya/blob/main/...` URLs.
- Code fences, tables, and body text preserved verbatim (no summarization).

## Evidenced Diagnosis

- `sitemap.xml` at https://nandhakishorm.github.io/laya/sitemap.xml lists 38 URLs; the homepage HTML head declares `generator zensical-0.0.67` with canonical `https://nandhakishorm.github.io/laya/`.
- Upstream repo `NandhaKishorM/laya` @ `main` (pushed 2026-12-09T20:44:28Z, Apache-2.0) holds the source: `docs/.nav.yml` (site navigation order), `docs/hooks/.nav.yml`, `docs/reference/.nav.yml`, and 38 `docs/**/*.md` files totaling 504,324 chars.
- Content audit of all 38 files: 0 images, no YAML frontmatter, no H5/H6 headings, 319 links total (101 in-page anchors, 129 relative internal, 89 absolute external), 5 `==highlight==` spans total, minimal inline HTML.
- A naive scrape/concatenation would break relative links, repo-escaping links, and heading/anchor uniqueness; conversion must demote headings and rewrite links.

## Acceptance Criteria

- [ ] AC-01 — Single file: `docs/LAYA.md` exists as the only new documentation file (plus issue/test artifacts).
- [ ] AC-02 — Completeness: all 38 upstream pages' body content present verbatim (heading-demoted, link-rewritten); automated check compares line multisets against upstream sources.
- [ ] AC-03 — Structure: exactly one H1 (document title); each page title present as H2; TOC anchors resolve within the file.
- [ ] AC-04 — Links: no unresolved relative `.md` links remain; `../../` links rewritten to absolute GitHub URLs; no broken in-file anchors (slug check).
- [ ] AC-05 — Provenance: header cites source site URL, upstream repo + branch + commit SHA, retrieval date, Apache-2.0.
- [ ] AC-06 — Safety: `lib/scripts/js-safety-checker.cjs`, `shell-safety-checker.sh`, `python-safety-checker.py` pass (scoped run reported honestly).
- [ ] AC-07 — Behavioral test: Given upstream sources, When the converter runs, Then `docs/LAYA.md` satisfies AC-01..AC-05 (test fails RED before conversion, GREEN after).

## Scope

In scope: `docs/LAYA.md` (new), `.issues/0069-laya-docs-single-file.md` (this record), behavioral test under `tests/` in repo convention. Out of scope: edits to `docs/MAP.md`, `lib/laya.mjs`, or any production code; summarization of upstream content.

## Behavioral Specification (Given-When-Then)

- **AC-02/AC-07 (created):** Given the 38 upstream `docs/**/*.md` sources at pinned commit, When `docs/LAYA.md` is inspected, Then every non-heading, non-link-target source line appears verbatim in `docs/LAYA.md`.
- **AC-03 (created):** Given `docs/LAYA.md`, When headings are enumerated, Then exactly one H1 exists and each of the 38 page titles appears as an H2.
- **AC-04 (created):** Given `docs/LAYA.md`, When all Markdown links are enumerated, Then no link target ends in `.md` (relative) or starts with `../../`, and every `#anchor` target matches a heading slug in the file.
- **AC-05 (created):** Given the first 40 lines of `docs/LAYA.md`, When read, Then source site URL, upstream repo, branch, full commit SHA, retrieval date, and Apache-2.0 all appear.
