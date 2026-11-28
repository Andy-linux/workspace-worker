# GWW v2.4 Slack 操作手册（原生运行时 · 双轴切片 + 双模 PNG 通道）

本手册面向接入 **GWW Core（2.4.0-dev）** 的 ChatGPT / 研发 Agent，定义通过 Slack Socket Mode 访问本机受控工作区的完整协议、读取契约与 PNG 双模旁路用法。

> 本文档为仓库通用模板（使用占位符频道与路径）。实机使用时请以本地忽略目录 `docs/local/` 中的实例配置或本机 `config.toml` 为准。

---

## 一、Slack 工具映射与通道架构

| 动作 | ChatGPT Slack 工具 | 说明 |
| --- | --- | --- |
| 下发新任务（新建线程） | `slack_send_message` | 传 `channel_id`、`message`，返回 `ts` 作为 `thread_ts` |
| 同线程追加任务 | `slack_send_message` | 传 `thread_ts` = 线程首条 `ts` |
| 读取 Worker 回复 | `slack_read_thread` | 传 `channel_id`、`message_ts`（线程首条 `ts`），解析 Bot 原生 JSON 块 |
| 获取 PNG / JPEG 附件 | `slack_read_file` | 传响应 `slack_files[].file_id`（用于截图、`fs.bundle_png`、`context.render_png`、`blob.export_png`） |

### 频道路由模板
- **Slack Workspace**: `example.slack.com`（Worker 名称：`worker-name`）
- **绑定频道示例**：
  - `C0000000005`（`#ws-project-1`）→ `project-1`（`D:\workspaces\project-1`）
  - `C0000000001`（`#ws-project-2`）→ `project-2`（`D:\workspaces\project-2`）
  - `C0000000002`（`#ws-project-3`）→ `project-3`（`D:\workspaces\project-3`）
  - `C0000000003`（`#ws-f-read`）→ `f-read`（只读浏览）
  - `C0000000004`（`#ws-control`）→ `*`（综合联调、显式指定 `workspace` 与申请审批）
- **新增工作区 / 频道绑定**：在 `*` 频道发送 `workspace.request_register` 或 `channel.request_bind`，本机通过无头 CLI `scripts/gww-ctl.ps1 approve-workspace <id>` / `approve-channel <id>`（或可选 Orca 面板）一次性审批后生效。
- **状态表情**：收到贴 `:eyes:`，完成后切 `:white_check_mark:`（succeeded）/ `:warning:`（partial 或后台 promoted）/ `:x:`（failed/rejected）/ `:octagonal_sign:`（interrupted）。

---

## 二、消息载体与帧预算（Wire Contract）

1. **请求格式**：上方写 1 句简短目标（≤ 25 字），下方放标准 ```` ```json ```` 代码块（支持 `content_b64` / `old_b64` / `new_b64` / `command_b64` / `code_b64` / `text_b64` UTF-8 Base64 备用字段）。
2. **出站无损 Block Kit**：Worker 通过原生 `rich_text_preformatted`（`mrkdwn: false`）回传完整 JSON，并转义 `\uFEFF`（BOM），完整保留中文、Emoji、`<tag>`、`&`、Windows 路径、引号与 BOM。
3. **`max_wire_bytes`（默认 `10,000` UTF-8 字节）**：按**完整 Slack Web API JSON 载荷**（含摘要、Block Kit 外壳、JSON 转义和路由字段）精确装箱。
4. **防递归 Blob 原则**：所有读/查原语（`fs.read`、`fs.read_many`、`fs.grep`、`fs.grep_context`、`blob.read`、`blob.grep`、`blob.stat`）标记为 `spillable: false`，绝不产生递归 Blob；只有动态命令输出超预算时才落盘 Blob。

### 标准请求示例

````markdown
定位并读取目标函数上下文。

```json
{
  "protocol": "gww/1.2",
  "request_id": "slk-demo-001",
  "worker": "worker-name",
  "parallel": true,
  "stop_on_error": false,
  "steps": [
    { "id": "g1", "op": "fs.grep_context", "params": { "pattern": "SelectBucket", "path": "src", "context_lines": 2 } },
    { "id": "r1", "op": "fs.read", "params": { "path": "README.md", "start_line": 1, "end_line": 60 } }
  ]
}
```
````

---

## 三、统一文本读取、检索与编辑契约

### 1. 共用 UTF-8 双轴切片参数
适用于 `fs.read`、`fs.read_many` 单项、`blob.read`：

| 参数 | 说明 |
| --- | --- |
| `start_line` / `end_line` | 1-based 闭区间行范围（默认 `start_line: 1`；总行数不计末尾换行空行） |
| `around_line` + `window_lines` | 将目标行放在窗口约 1/6 处带出前后上下文（默认 `window_lines: 60`） |
| `tail_lines` | 直接从文件/Blob 末尾倒取最多 N 行（专治编译/测试尾部报错） |
| `mode` | `"lines"`（默认，每行带 `N \| ` 前缀）或 `"bytes"`（精确源字节 UTF-8 视图） |
| `byte_offset` | 0-based UTF-8 字符边界偏移（`lines` 模式为 `start_line` 内偏移，`bytes` 模式为文件绝对偏移） |
| `max_bytes` | 单次窗口字节上限（受帧预算约束） |
| 兼容旧别名 | `offset`/`offset_line`→`start_line`，`limit`/`max_lines`→行数，`max_chars`→`max_bytes` |

- `around_line`、`tail_lines` 与普通区间互斥。
- 续读传 `start_line: next_line`、`byte_offset: next_byte_offset`、`end_line: window_end_line`（`bytes` 模式传 `mode: "bytes", byte_offset: next_byte_offset`），直到 `has_more: false`。
- 单行本身超预算时自动按 UTF-8 边界切片推进（`truncated_line: true`），游标严格前进。
- `fs.read_many` 最多 20 个文件，在共享帧预算内顺序装填；装不下的文件返回 `{ path, status: "deferred", total_lines, total_bytes }`，按需续读。

### 2. 源码保真、编码探测与乐观锁
- **字节保真**：`fs.read` / `fs.read_many` 原样保留 LF/CRLF/BOM/ANSI，不对普通 `authorization =` / `secret =` / `api_key =` 代码变量名做误脱敏；仅明确凭据前缀与已注册动态密钥做等字节长度遮蔽。
- **双哈希字段**：成功文本条目返回 `file_sha256`（磁盘原字节）、`view_sha256`（返回视图）、`redacted`（布尔）。`redacted: true` 时勿将视图当作原文件全文写回。
- **乐观锁前置条件**：`fs.write` / `fs.edit` / `fs.multi_edit` 可传 `expected_sha256`（64 位十六进制）；不匹配磁盘当前哈希时直接拒绝。
- **非 UTF-8 与二进制**：`kind: "binary"` 仅返回大小与哈希元数据；`kind: "unsupported_encoding"`（如 UTF-16LE/BE）明确标注编码提示，避免按 UTF-8 偏移硬读。
- **检索续搜**：`fs.grep` / `fs.grep_context` 按规范化相对路径稳定排序，长行以命中词为中心截取预览；续搜传 `start_path` + `start_line`。

### 3. 动态大输出与 Blob 原语
- 命令/构建/diff 超预算时，原始脱敏文本落盘为 `<blob_id>.txt`，元数据另存 `<blob_id>.meta.json`，回执自带 `blob_id`、`total_lines`、`total_bytes`、`sha256`、`head_preview` + `tail_preview`。
- 常用原语：`blob.stat({ blob_id })`（`blob.info` 兼容）、`blob.grep({ blob_id, pattern, context_lines?, max_matches?, start_line? })`、`blob.read({ blob_id, ...window })`。

---

## 四、双模 PNG 通道（大宗只读直传 + 跨会话视觉交接）

PNG 通道作为可选扩展，复用 Slack 原生 PNG 附件链路，在标准 PNG 内嵌入私有安全辅助块 **`gWWd`**（`zlib` 压缩的 `4B 大端 manifest 长度 + UTF-8 JSON manifest + 拼接条目原文`，发送端已规范化剔除 GDI+ 的 `sRGB`/`gAMA`/`pHYs` 块确保附件字节 SHA-256 一致）。

### 1. 已端到端验证的操作
| 操作 | 参数 | 限制与载体 | 典型用途 |
| --- | --- | --- | --- |
| `fs.bundle_png` | `{ files: ["src/A.cs", ...] }` | 1..20 个已授权 UTF-8 文件，总原文 ≤ 6 MiB；`256×96` 信息封面图 + `gWWd` | 一次性将多份完整源码无损送进 ChatGPT Python 沙盒（比多次翻页更快更省上下文） |
| `context.render_png` | `{ path }` 或 `{ text }`（二选一） | 总原文 ≤ 48 KiB，最多 8 页 `768×1024` / `768×1536` 清晰等宽交接图；**每页均内嵌完整 `gWWd` 原文** | ChatGPT 会话到期开新会话或切换 Agent 时的双模上下文继承（纯视觉直接读，有沙盒无损解包） |

### 2. Slack 已实测的 PNG 功能
| 操作 / 能力 | 参数 | 说明与边界 |
| --- | --- | --- |
| `blob.export_png` | `{ blob_id }` 或 `{ blob_ids: [...] }` | 将 1..20 个已落盘的文本 Blob（总原文 ≤ 6 MiB）打包为 `256×96` 封面 + `gWWd` 无损 PNG 附件；**免填 `workspace`**，拒绝二进制 Blob |
| `context.render_png({ text })` 无工作区直出 | `{ text: "# Handoff..." }` | 仅传纯内联 `text`（不读磁盘 `path`）时允许省略 `workspace`（如在 `*` 频道直接生成交接图）；传入 `path` 时仍强制要求已授权 `workspace` |

### 3. 接收端 5 行 Python 无损解包参考
拿到 `slack_read_file` 下载到沙盒的原始 PNG（勿用缩略图）后，运行：

```python
import struct, zlib, json, hashlib
b = open("bundle.png", "rb").read(); i = 8
while b[i+4:i+8] != b"gWWd": i += 12 + struct.unpack_from(">I", b, i)[0]
v = zlib.decompress(b[i+8:i+8+struct.unpack_from(">I", b, i)[0]])
n = int.from_bytes(v[:4], "big"); m = json.loads(v[4:4+n]); d = v[4+n:]
for e in m["entries"]:
    x = d[e["offset"]:e["offset"]+e["size_bytes"]]
    assert hashlib.sha256(x).hexdigest() == e["sha256"]
    print(e["path"], len(x), "redacted=", e["redacted"])
```

---

## 五、全量操作速查与无头运维

- **通信探针**：`comm.ping`、`comm.echo(text)`、`comm.probe_files(include_png?, log_mb?)`
- **工作区与管理**：`workspace.list`、`workspace.overview`、`workspace.status`、`workspace.request_register`、`channel.request_bind`、`worker.restart`
- **文件读取与检索**：`fs.list`、`fs.tree`、`fs.glob`、`fs.read`、`fs.read_many`、`fs.grep`、`fs.grep_context`
- **PNG 双模通道**：`fs.bundle_png`、`context.render_png`、`blob.export_png`
- **文件编辑与构建**：`fs.write`、`fs.edit`、`fs.multi_edit`、`dev.edit_verify`、`git.status`、`git.diff`、`git.cat_file`、`git.apply`、`git.log`、`git.command`、`build.dotnet`、`build.gradle`
- **脚本 / 任务 / ADB**：`script.bash`、`script.python`、`job.list`、`job.status`、`job.wait`、`job.cancel`、`adb.probe`、`adb.command`
- **Blob 原语**：`blob.stat`（`blob.info`）、`blob.read`、`blob.grep`、`blob.export_png`
- **本机无头运维 CLI（无需安装 Orca）**：
  - `scripts/gww-ctl.ps1 status | workspaces | channels | pause | resume | kill [req_id] | approve-workspace <id> | deny-workspace <id> | approve-channel <id> | deny-channel <id>`
  - `orca-plugin/` 为纯可选监控与审批面板扩展。

---

## 六、启发式工具选择参考（客观特征 · 模型自主决策）

> **设计原则：严格契约、客观描述、启发式引导、自主决策。**  
> 以下特征仅提供决策依据，**并非强制阈值或固定工作流**。请结合当前任务的信息依赖、数据消费方式与执行成本自主选择工具与聚合粒度；随时可调用 `comm.ping({ include_catalog: true, group? })` 获取本机最新单一真源目录。

| 工具族 | 适用场景 | 优势 | 权衡与边界 | 替代路径 / 实测特征 |
| --- | --- | --- | --- | --- |
| **检索与读取** (`fs.read*` / `fs.grep*` / `fs.glob` / `fs.tree` / `git.diff`) | 局部定位、理解函数上下文、核对修改前基线、小文件批读 | 毫秒级直返（`fs.read` ~2ms、`grep_context` ~18ms），直接进入模型上下文，支持双轴切片与 `if_sha256` | 受单帧文本预算（默认 10KB）约束，大量完整源码连续翻页会增加往返次数 | 多文件完整源码送沙盒分析可对比 `fs.bundle_png`；程序化过滤可对比 `script.python` |
| **文件与补丁变更** (`fs.edit` / `fs.multi_edit` / `fs.write` / `dev.edit_verify` / `git.apply`) | 精确单点/多处原子修改、跨文件统一 diff 补丁应用 | 保留 CRLF/BOM、拒改混合换行、原子写前二次哈希校验；`git.apply` 支持 `check` 预检与 `github_blob_sha` 大补丁上行 | 依赖精确上下文匹配；跨多文件的规律性批量转换用 `script.python` 通常更紧凑 | 规律重构可对比 `script.python`；大补丁（`github_blob_sha`）43KB 实测拉取 591ms |
| **命令、脚本与构建** (`script.python` / `script.bash` / `build.dotnet` / `build.gradle` / `git.command` / `adb.*`) | 程序化分析、结构化修改、编译测试、环境排障、设备调试 | `script.*` 与 `build.*` 统一走 NativeRuntime（Windows Job Object 防孤儿进程、UTF-8、超 `wait_seconds` 自动转 `RUNNING_ASYNC` 后台、完整 >128KiB 日志进 Blob） | 需生成脚本；若把未知探索与长耗时修改硬塞进单个大脚本，可能延后关键反馈或引发返工 | 确定性独立读操作可用 `steps[]` + `parallel: true` 合并（4 并行只读实测 86ms） |
| **后台任务控制** (`job.list` / `job.status` / `job.wait` / `job.cancel`) | 查看运行中任务实时尾输出、等待完成或终止进程树 | 走无锁控制快车道，运行中可 via `job.status(tail_lines)` 读实时尾日志，不阻塞并发只读 | 终态由 `chat.update` 原地刷新原消息，仍需主动读线程获取；高频空轮询会增加无效往返 | `job.wait(timeout<=60)` 适合预期很快结束的短等待 |
| **大数据旁路** (`fs.bundle_png` / `blob.export_png` / `context.render_png` / `blob.*`) | 多文件完整源码或超长日志无损送入沙盒分析、跨会话交接 | 单 PNG 附件无损承载 ≤6 MiB 原文（`gWWd` + SHA-256），消除连续文本分页；附件并发上限 2 且排队不阻塞纯文本回执 | 存在额外的 `slack_read_file` 附件交接与沙盒解包成本，局部精读时未必比文本路径更省时 | 仅查少量报错片段可优先 `blob.grep` / `blob.read(tail_lines)`；封面纯 Node ~15ms |

- **正文简洁**：请求正文仅写 1 句目标，不在每条消息重复安全套话；安全边界由本机 `PolicyEngine` 与无损脱敏器统一保障。
- **版本特性（v2.4）**：`comm.ping` 核对版本、`capabilities`（含 `tool_catalog`、`build.async`、`worker.restart`）；后台任务首次返回 `RUNNING_ASYNC`，终态原位 `chat.update`；`fs.read*` 支持 `if_sha256`；`git.apply` 支持 `check` 与 `github_blob_sha`；Windows 支持 `tools.python_path` 与自动 Python 探测。
