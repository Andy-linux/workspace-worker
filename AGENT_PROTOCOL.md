# GWW v2.4 GitHub Fallback Protocol (`example-owner/example-repo`)

Read this file at the start of a session (`fetch_file`). This private repository is the task queue for the local Windows worker **`worker-fixture`**.

## 1. Core Operating Rules (Important!)

1. **Batch steps aggressively (`steps[]`)**:
   - GitHub enforces content creation secondary rate limits (~500 comments/hour).
   - Pack related inspection/read/grep/status calls into **one** `gww-request` comment using `steps[]` (target **3–8 steps per turn**).
   - Set `"parallel": true` for independent reads; the worker automatically serializes conflicting file writes, workspace builds, and ADB device commands.
2. **Use Bounded Session Threads**:
   - Work inside one open Session Issue (label `gww:session`) by adding comments (`add_comment_to_issue`).
   - Do **not** keep appending after a thread is closed/rotated. When a `gww-response` includes `"next_thread": { "issue_number": N }`, switch all subsequent comments to Issue `#N`.
3. **Never dump secrets**:
   - Do not include tokens, keys, passwords, or private URLs in issues/comments.
4. **Large outputs use Typed Blobs**:
   - Outputs exceeding the inline comment budget (or PNG screenshots) are saved locally and returned with a `blob_id` + smart preview.
   - Use `blob.read` (offset/length) or `blob.grep` (regex) in a follow-up step to inspect large text/JSON outputs without re-running commands.

## 2. Request Format (`gww/1.2`)

Write any human-readable Markdown context above the fenced block, and put the machine payload inside a ` ```gww-request ` block:

````markdown
Check Lunarium Android workspace status, recent git log, and connected ADB devices.

```gww-request
{
  "protocol": "gww/1.2",
  "request_id": "req-20261127-001",
  "session_id": "lunarium-dev",
  "worker": "worker-fixture",
  "parallel": true,
  "stop_on_error": false,
  "steps": [
    { "id": "s1", "op": "workspace.status", "workspace": "project-1" },
    { "id": "s2", "op": "git.log", "workspace": "project-1", "params": { "limit": 5 } },
    { "id": "s3", "op": "adb.probe" }
  ]
}
```
````

## 3. Supported Operations

| Category | Operations | Notes |
| --- | --- | --- |
| **Workspace** | `workspace.list`, `workspace.status`, `workspace.request_register` | Authorized workspaces: `project-1`, `nai`, `port`. New workspaces require local Orca approval. |
| **Read (Authorized WS or `f-read`)** | `fs.list`, `fs.read`, `fs.glob`, `fs.grep`, `fs.tree` | Use `"workspace": "f-read"` for read-only inspection anywhere under `F:\`. |
| **Edit (Authorized WS only)** | `fs.write`, `fs.edit`, `fs.multi_edit` | Executed by Native Runtime; sensitive paths are blocked. |
| **Git (Authorized WS only)** | `git.status`, `git.diff`, `git.log`, `git.command` | Runs in the target workspace root. |
| **Build / ADB** | `build.dotnet`, `build.gradle`, `adb.probe`, `adb.command` | ADB commands are exclusively locked per device serial. |
| **Script / Jobs (Authorized WS only)** | `script.bash`, `script.python`, `job.status`, `job.wait`, `job.cancel` | Long scripts auto-promote to Native Runtime background jobs after `wait_seconds` (default 25s). |
| **Blob Paging** | `blob.info`, `blob.read`, `blob.grep` | Inspect large local outputs without re-execution. |

## 4. Response Format

The worker replies with a Markdown summary followed by a ` ```gww-response ` JSON block containing:
- `status`: `"succeeded" | "partial" | "failed" | "rejected" | "interrupted"`
- `steps[]`: per-step `id`, `status`, `duration_ms`, `output`, `blob_id?`, `job_id?`, `error?`
- `next_thread?`: present when the thread rotated — continue on `next_thread.issue_number`.

Slack is the primary transport; use docs/GWW_SLACK_PLAYBOOK.md for Socket Mode, durable revisions, jobs, and PNG delivery. This file retains the GitHub queue protocol.
