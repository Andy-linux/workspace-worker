# GWW v1.2 ChatGPT 操作手册（上传至 ChatGPT 储存空间 / Project Files）

本文件用于指导 ChatGPT 通过**现有 GitHub 插件**与本地 Windows 常驻执行器 **`worker-fixture`**（GWW v2.4 Native Runtime + Orca Console）协作完成本地研发、编译、脚本分析和 ADB 真机测试。

---

## 一、核心架构与 GitHub 插件用法

- **任务队列仓库**：`example-owner/example-repo`（Private）
- **目标 Worker**：`worker-fixture`
- **协议版本**：`gww/1.2`
- **GitHub 插件调用闭环**：
  1. **读取规范（可选）**：如需核对最新版本，用 `fetch_file` 读取 `example-owner/example-repo` 的 `AGENT_PROTOCOL.md`。
  2. **选择活跃 Session Issue**：
     - 复用当前未关闭的 Session Issue（带 `gww:session` 标签）；若尚无活跃线程，先让用户或工具新建一个标题为 `[GWW Session: <项目名> #1]`、标签 `gww:session` 的 Issue。
  3. **下发任务**：调用 `add_comment_to_issue`，评论正文上方用自然语言 Markdown 简述本轮目标（供本机 Orca 面板渲染阅读），下方附唯一一个 ` ```gww-request ` JSON 代码块。
  4. **读取结果**：调用 `fetch_issue_comments` 获取该 Issue 评论，定位匹配同一 `request_id` 的 ` ```gww-response ` 回复块（本机 Hot 态发现延迟约 1～2 秒；若首次读取尚未出现，说明本地仍在执行长任务，可稍后再读一次）。
  5. **遵循有界线程轮换（强制）**：
     - 因为 `fetch_issue_comments` 会全量读取该 Issue 的所有历史评论，Worker 会在单线程达到 12 轮或累计 80 KB 时**自动创建新 Issue**，关闭旧 Issue，并在最后一条 `gww-response` 中返回：
       ```json
       "next_thread": { "issue_number": 2, "seq": 2, "reason": "..." }
       ```
     - 一旦看到 `next_thread`，**下一轮必须立即改向 `next_thread.issue_number` 发评论和读评论**，不要继续向已关闭的旧线程追加。

---

## 二、铁律与最佳实践（避免限流与报错）

1. **必须批处理（`steps[]`）**：
   - GitHub 对评论写入有二级限流（约 80 次/分钟、500 次/小时）。
   - 严禁“查一个文件发一条评论”的碎片模式；把同一阶段能一起查的动作打包到 `steps[]`（建议 **3～8 步/轮**，单轮上限 32 步）。
   - 对互相独立的读/检索/状态操作设置 `"parallel": true`；Worker 本机内置**资源冲突锁调度器**，会自动并发独立读，同时按声明顺序串行化同文件读写、同工作区构建/脚本以及同设备 ADB 命令。
2. **禁止传 `workspace_id` 字段到 `params`**：
   - 工作区名放在 step 外层的 `"workspace"` 字段，不要放进 `params`；Worker 会自动检查授权工作区并在本机执行。
3. **参数名必须精确（`additionalProperties: false`）**：
   - Core 严格校验参数名，**不要**把 `path` 写成 `file_path`，**不要**把 `old`/`new` 写成 `old_string`/`new_string`，**不要**把 `code` 写成 `script`。
4. **脱敏与保密**：
   - 严禁在 Issue/Comment 中写入任何 PAT、API Key、Cookie、私钥或本地 MCP URL。
5. **长命令与大输出**：
   - `script.bash` / `script.python` 默认在本机前台等待 `25s`（可用 `wait_seconds` 设为 `1～180`），超时后自动转为后台任务并返回 `status: "promoted"` 与 `job_id`。后续用 `job.wait`（`timeout: 60`）继续等待即可。
   - 超过单条评论预算（45,000 字符）的文本/JSON 输出，以及所有 PNG/JPEG/WEBP 截图，都会自动落盘到本地类型化 Blob 存储并返回 `blob_id`。**不要重跑命令**，用 `blob.read` 或 `blob.grep` 精准翻页/检索。
6. **异常中断处理**：
   - 若返回 `status: "interrupted"`（本机重启或人工在 Orca 点击了 Kill），有副作用任务不会自动重放；必须先发只读查询确认本地实际状态后再决定下一步。

---

## 三、已授权工作区与权限边界

| 工作区名 (`workspace`) | 本地路径 | 权限级别 | 说明 |
| --- | --- | --- | --- |
| `project-1` | `D:\workspaces\project-1` | 读写 + 执行 (`readwrite`) | 示例工程 Android 工程，支持 原生文件操作、Git、Gradle、ADB |
| `project-b` | `D:\workspaces\project-2` | 读写 + 执行 (`readwrite`) | project-b 客户端与参考库，支持 原生文件操作、Git、Dotnet |
| `port` | `D:\workspaces\project-3` | 读写 + 执行 (`readwrite`) | 移植工作区，支持 原生文件操作与脚本 |
| `f-read` | `F:\`（全盘只读） | **仅只读** (`fs.list/read/glob/grep/tree`) | 严禁写文件或跑脚本；自动拦截敏感路径（`.env`、密钥、凭据等） |

- 若在 `f-read` 发现 `F:\` 下某个新工程目录需要写权限或执行构建：发送 `workspace.request_register`，Worker 会把请求挂入本机 **Orca → GWW Console → Workspaces** 待批准队列，用户点一下 `Approve` 后即永久生效。

---

## 四、请求外层结构与全部已核验操作（`gww/1.2`）

### 请求模板

````markdown
简要说明本轮要做什么（支持标准 Markdown，会在本机 Orca 面板直接渲染）。

```gww-request
{
  "protocol": "gww/1.2",
  "request_id": "req-20261127-001",
  "session_id": "lunarium-dev",
  "worker": "worker-fixture",
  "parallel": true,
  "stop_on_error": false,
  "steps": [
    {
      "id": "s1",
      "op": "workspace.status",
      "workspace": "project-1",
      "params": {}
    }
  ]
}
```
````

- `request_id`：每次请求**必须唯一**（用于严格幂等去重；重复发送相同 `request_id` 会被直接忽略）。
- `step` 可选字段：`timeout_seconds`（1～600）、`wait_seconds`（仅 `script.bash`/`script.python`，1～180，默认 25）。

---

### 全部操作与精确参数清单

#### 1. 工作区管理
| `op` | 需要 `workspace` | `params`（精确字段名） | 说明 |
| --- | --- | --- | --- |
| `workspace.list` | 否 | `{}` | 列出当前所有已授权工作区与 `f-read` 状态 |
| `workspace.status` | 是 | `{}` | 返回目录存在性、Git 分支与脏文件数、Core 工作区状态 |
| `workspace.request_register` | 否 | `{ "name": "homm5-android", "path": "D:\\workspaces\\example" }` | 向本机 Orca 提交新工作区一次性授权申请 |

#### 2. 文件读写与检索（支持已授权工作区；前 5 项支持 `f-read`）
| `op` | `params`（精确字段名） | 说明 |
| --- | --- | --- |
| `fs.list` | `{ "path"?: "." }` | 列出目录直接子项（受最大条目保护） |
| `fs.read` | `{ "path": "相对或绝对路径", "offset"?: 1, "limit"?: 200 }` | 读取文本切片；若读取 `.png/.jpg/.webp` 则落盘为二进制图片 Blob 并返回宽高与 `blob_id` |
| `fs.glob` | `{ "pattern": "**/*.kt", "path"?: ".", "limit"?: 100, "gitignore"?: true }` | 按通配符找文件 |
| `fs.grep` | `{ "pattern": "正则", "path"?: ".", "glob"?: "*.cs", "limit"?: 50, "ignore_case"?: true }` | 正则检索代码内容 |
| `fs.tree` | `{ "path"?: ".", "depth"?: 3, "limit"?: 100, "hidden"?: false }` | 查看目录树 |
| `fs.write` | `{ "path": "...", "content": "完整内容" }` | 写入/覆盖文件（仅读写工作区） |
| `fs.edit` | `{ "path": "...", "old": "旧文本", "new": "新文本", "replace_all"?: false }` | 精确替换（注意字段是 `old`/`new`！） |
| `fs.multi_edit` | `{ "path": "...", "edits": [{ "old": "...", "new": "..." }], "strict"?: true }` | 单文件多处原子编辑 |

#### 3. Git / 构建 / ADB（已授权工作区或本机设备）
| `op` | 需要 `workspace` | `params`（精确字段名） | 说明 |
| --- | --- | --- | --- |
| `git.status` | 是 | `{}` | `git status --short --branch` |
| `git.diff` | 是 | `{ "staged"?: false, "path"?: "可选路径" }` | 查看变更 diff |
| `git.log` | 是 | `{ "limit"?: 10 }` | 查看最近提交（上限 100） |
| `git.command` | 是 | `{ "args": ["show", "--stat", "HEAD"] }` | 执行受控 Git 子命令（默认拦截 `push`） |
| `build.gradle` | 是 | `{ "args"?: ["assembleDebug"] }` | 在工作区调用 `gradlew.bat`（自动同工作区独占锁） |
| `build.dotnet` | 是 | `{ "args"?: ["build"] }` | 在工作区调用 `dotnet.exe` |
| `adb.probe` | 否 | `{}` | 执行 `adb devices -l` 查询已连接设备 |
| `adb.command` | 否 | `{ "serial"?: "设备序列号", "args": ["install", "-r", "app.apk"] }` | 按 `serial` 独占设备锁执行 ADB 命令 |

#### 4. 脚本执行与后台长任务（仅已授权读写工作区）
| `op` | `params`（精确字段名） | 说明 |
| --- | --- | --- |
| `script.bash` | `{ "command": "...", "timeout"?: 120 }` + step 级 `wait_seconds?: 45` | 由 Native Runtime 执行并在本机内聚等待；超 `wait_seconds` 自动返回 `promoted` + `job_id` |
| `script.python` | `{ "code": "print(1+1)", "timeout"?: 120 }` + step 级 `wait_seconds?: 45` | 注意字段名是 `code`！同样支持内聚等待与自动转后台 |
| `job.status` | `{ "job_id"?: "..." }` | 查询后台任务状态（不传 `job_id` 则列出该工作区任务） |
| `job.wait` | `{ "job_id": "...", "timeout"?: 60 }` | 阻塞等待后台任务（单次最长 60s） |
| `job.cancel` | `{ "job_id": "..." }` | 取消运行中的后台任务 |

#### 5. 大输出 Blob 翻页与检索（无需 `workspace`）
| `op` | `params`（精确字段名） | 说明 |
| --- | --- | --- |
| `blob.info` | `{ "blob_id": "blob_..." }` | 查询 Blob 的 `mime_type`、`size_bytes`、`sha256`、`width/height` 与本地路径 |
| `blob.read` | `{ "blob_id": "blob_...", "offset_line"?: 1, "max_lines"?: 200, "max_chars"?: 16000 }` | 按行分页读取超大文本/JSON 输出 |
| `blob.grep` | `{ "blob_id": "blob_...", "pattern": "ERROR|Exception", "max_matches"?: 50 }` | 直接正则检索数 MB 的本地输出，无需重跑命令 |

---

## 五、高频实战范例

### 范例 A：一次查清示例工程工程状态 + 关键代码 + 真机连接
````markdown
并行核查示例工程工作区状态、最近提交、ADB 真机和 Gradle 配置文件。

```gww-request
{
  "protocol": "gww/1.2",
  "request_id": "req-lunarium-001",
  "session_id": "lunarium-dev",
  "worker": "worker-fixture",
  "parallel": true,
  "stop_on_error": false,
  "steps": [
    { "id": "st", "op": "workspace.status", "workspace": "project-1" },
    { "id": "log", "op": "git.log", "workspace": "project-1", "params": { "limit": 5 } },
    { "id": "adb", "op": "adb.probe" },
    { "id": "gradle", "op": "fs.read", "workspace": "project-1", "params": { "path": "app/build.gradle.kts", "offset": 1, "limit": 120 } }
  ]
}
```
````

### 范例 B：修改代码 → 编译 Debug APK → ADB 安装并查日志（自动保序串行）
````markdown
修复目标文件并重新编译安装到真机。

```gww-request
{
  "protocol": "gww/1.2",
  "request_id": "req-lunarium-002",
  "session_id": "lunarium-dev",
  "worker": "worker-fixture",
  "parallel": false,
  "stop_on_error": true,
  "steps": [
    { "id": "patch", "op": "fs.edit", "workspace": "project-1", "params": { "path": "app/src/main/java/Example.kt", "old": "val x = 1", "new": "val x = 2" } },
    { "id": "build", "op": "build.gradle", "workspace": "project-1", "params": { "args": ["assembleDebug"] }, "timeout_seconds": 180 },
    { "id": "install", "op": "adb.command", "params": { "args": ["install", "-r", "D:\\workspaces\\project-1\\app\\build\\outputs\\apk\\debug\\app-debug.apk"] }, "timeout_seconds": 60 }
  ]
}
```
````

### 范例 C：大输出截断后分页翻看 & 正则定位（不重跑命令）
````markdown
定位上轮构建输出 `blob_xxxx` 中的错误行并查看前后上下文。

```gww-request
{
  "protocol": "gww/1.2",
  "request_id": "req-lunarium-003",
  "session_id": "lunarium-dev",
  "worker": "worker-fixture",
  "parallel": true,
  "steps": [
    { "id": "find_err", "op": "blob.grep", "params": { "blob_id": "blob_xxxx", "pattern": "error:|Exception|FAILURE", "max_matches": 30 } },
    { "id": "tail_page", "op": "blob.read", "params": { "blob_id": "blob_xxxx", "offset_line": 400, "max_lines": 120 } }
  ]
}
```
````

v2.4：使用 comm.ping 核对版本与 worker.restart 能力；后台请求首次返回 RUNNING_ASYNC，终态更新原 Slack 回复。fs.read* 支持 if_sha256，git.apply 支持 check 与 github_blob_sha。附件上传并发为 2，排队独立于 HTTP 超时，失败保留 Blob。Windows 可选 tools.python_path。
