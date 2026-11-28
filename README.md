# GWW · 2.4.0-dev

GWW is a native Windows workspace worker with Slack Socket Mode. Core runs independently; Orca is an optional local monitor and approval panel. The development branch is local-first.

## Architecture

ChatGPT / Slack → Socket Mode → GWW (authorization, scheduler, bounded text transport, SQLite inbox/outbox) → authorized host workspaces. Local file reads execute where Core runs. Slack's native rich-text preformatted blocks carry JSON; PNG/JPEG use native attachments. Text results use byte-bounded inline pages, and dynamic overflow is saved to local BlobStore.

## Run on Windows

Use Node.js 24+, Git for Windows and the Slack app's Socket Mode credentials. Run from the repository root:
```powershell
npm ci
Copy-Item config.example.toml config.toml
# Edit config.toml locally: workspace paths, Slack app/user/channel IDs, optional Python path.
npm run build
npm test
# Configure tokens locally using scripts/set-slack-tokens.ps1.
npm start
```
Use scripts/core-supervisor.cmd for supervised restart. Set GWW_CONFIG for a non-default configuration path. Never put runtime configuration, credential files, or state/logs in Git.

For an optional real local KT smoke, run $env:GWW_LIVE_KT='1'; npm test (register the GWW checkout in KT first). Standard npm test uses isolated fixtures.

## Headless local control

```powershell
./scripts/gww-ctl.ps1 status
./scripts/gww-ctl.ps1 workspaces
./scripts/gww-ctl.ps1 channels
./scripts/gww-ctl.ps1 pause
./scripts/gww-ctl.ps1 resume
./scripts/gww-ctl.ps1 kill <request-id>
./scripts/gww-ctl.ps1 approve-workspace <pending-id>
./scripts/gww-ctl.ps1 approve-channel <pending-id>
```
The CLI uses the existing loopback Control API and local state token, never Slack for approval. Deny commands are also available. No Orca installation is required.

## Native runtime and supervised restart

Python resolution order: GWW_PYTHON_PATH, optional tools.python_path, real interpreters in PATH, then common Windows installation directories. An invalid explicit path is reported as a configuration error. WindowsApps aliases are ignored. Git Bash is detected separately. Child processes preserve UTF-8 stdout and stderr, including a script exit code of 125.

Run scripts/core-supervisor.cmd to enable worker.restart. The supervisor maps exit 75 to a restart after the Slack receipt is delivered. During upgrades, drain jobs/outbox, snapshot the current SQLite database consistently and retain the old dist. Switch through an independent Windows scheduler or the local operator's terminal.

## Read and edit contract

See docs/GWW_SLACK_PLAYBOOK.md. fs.read / fs.read_many / blob.read support bounded UTF-8 line or byte windows. file_sha256 describes original bytes, view_sha256 describes the returned text view; redacted=true means known credential spans were masked without moving UTF-8 byte offsets. Ordinary source, BOM, CRLF and ANSI are preserved. UTF-16 or unknown encodings are identified explicitly; binary files return metadata. Use expected_sha256 on a subsequent edit/write as a precondition. KT's native read-before-write protection remains in force. Use cursors and deferred status to continue reads, not recursive Blob generation.

## Optional Orca

Load orca-plugin/ as an optional extension. Configure coreRoot to this repository and coreUrl to the local control endpoint. The existing plugin mount layout is unchanged; Core and gww-ctl work without it.

## Archive

config.toml, docs/local/, state/, logs/, dependency and build output are local-only. config.example.toml and docs/ contain synthetic templates. Review historical Git commits separately before first push; removing a file from the current tree does not remove it from prior commits.

## Dual-mode PNG channel

Explicit read-only PNG operations reuse path authorization and lossless credential masking while keeping normal text paging unchanged:

- `fs.bundle_png`: `params.files = ["src/Example.cs", "log.txt"]`. 1..20 authorized UTF-8 files, up to 6 MiB. A 256×96 cover displays count, size and concatenated payload SHA-256; the full manifest and per-entry hashes are embedded in the `gWWd` ancillary chunk.
- `context.render_png`: exactly one of `params.text` (Markdown string) or `params.path` (authorized UTF-8 document). Up to 48 KiB and 8 readable pages at 768×1024 or 768×1536 using Windows GDI+ (`Consolas` + `Microsoft YaHei UI`). Every page embeds the complete lossless original in `gWWd`.
- **Experimental (unit-tested, pending live Slack E2E verification)**:
  - `blob.export_png`: `params.blob_id` or `params.blob_ids` (1..20 stored UTF-8 text blobs, up to 6 MiB, no `workspace` required; rejects binary blobs).
  - `context.render_png({ text })` without `workspace`: pure inline Markdown mode may omit `workspace` (e.g. from a `*` control channel); `params.path` still requires an authorized `workspace`.
- Both modes use the existing Slack PNG attachment channel. GDI+ `sRGB`/`gAMA`/`pHYs` metadata is normalized before hashing so Slack attachment bytes keep an identical SHA-256 end-to-end. Always read the original attachment via `slack_read_file` (not thumbnails).

## GitHub queue fallback

Private task communication repository for the local Windows worker `andylin`.

- Read [AGENT_PROTOCOL.md](./AGENT_PROTOCOL.md) at the start of every session using `fetch_file`.
- Do **not** store source code, credentials, tokens, or raw private logs in this repository.