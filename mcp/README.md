# LearnHarness 远程 MCP（给 Grok Bot 等云端 Agent 用）

LearnHarness 继续在电脑上当导师：讲课、出题、判分、安排复习，记录只存在 LearnHarness 里。这个 MCP 服务把这些能力交给外部 Agent：列出、开始、继续学习会话，发学习者的话并拿回导师的完整回复，查看知识图谱和学习进度。

## 连接信息

| 项目 | 值 |
| --- | --- |
| 地址 | `https://<你的域名>:10000/mcp` |
| 传输 | Streamable HTTP（无状态，只接受 POST，返回 JSON） |
| 鉴权 | 请求头 `Authorization: Bearer <token>` |
| token 文件 | `%USERPROFILE%\.learnharness-mcp\token`（兼容旧客户端；新命名 token 由 CLI 创建；不在仓库里，不要提交或外发） |

使用 `npm run mcp:token` 管理分级令牌。现有 token 继续作为 full 使用，新令牌通过 CLI 生成。

## 工具

| 工具 | 作用 |
| --- | --- |
| `learning_overview` | 今天到期的复习、可以开始的复习分组、最近的会话（哪节在等作答）。先调这个。 |
| `list_sessions` | 列出会话，可按类型（lesson / practice / language）和标题筛选。 |
| `start_session` | 开新会话：lesson 讲课、practice 练习、language 学外语、review 间隔复习。返回导师完整的第一段回复。 |
| `send_message` | 把学习者的话交给会话。在等作答时按电脑上同一套规则判分（选项编号、数值和单位、排序、配对、填空、简答）；否则就是普通消息。支持 dont_know / skip / next、自评把握、画图题图片。返回导师完整回复。 |
| `get_session` | 打开或接着一节会话：导师最新的回复和在等的题；导师还在写时会等它写完。 |
| `knowledge_map` | 知识图谱：按主题列出命题、复习状态、下次到期；可搜索。 |
| `learning_progress` | 复习统计、每周独立答对率、自信度校准、各主题和语言的进度。 |

导师回复最多等 2 分钟（`LH_WAIT_MS`）；没写完时结果会写明，再调 `get_session` 拿后续。

## Phone capture and polling

Phone clients should call `start_session`, `send_message`, and `get_session` with
`wait=false`. Start/send return `structuredContent.data.session_id`, `turn_id`,
and `status` immediately; poll `get_session(wait=false)` until `done` or `error`.
If another send is pending or in flight, `send_message` returns `isError=true`,
`status=busy` and HTTP cause 409, without a new turn ID. Resend that message after
the current turn finishes. Upstream HTTP status and cause remain in `data`.
Phone clients **must always send a unique `event_id`** to `start_session` and reuse
it after timeouts. Explicit retries under the same token reuse the session and
daily-call reservation for seven days. Without an ID, identical normalized
arguments use a token-scoped 60-second fallback key (including retries across a
minute boundary). To start another identical lesson immediately, send a new ID.
`pending` means submission is still being accepted; `running` means the teacher
is working. `wait=true` remains the backward-compatible default and can wait up
to `LH_WAIT_MS`. Relay turn IDs live in the MCP process; session content and
liveness remain in the app and survive an MCP restart. Fast text polls return
blocks and text directly, without launching Chrome to rasterize SVG content.

Every tool result includes `structuredContent.spoken` and `structuredContent.data`.
`render=voice` on the three session tools returns a deterministic summary of at
most five sentences, without tables, formulas, images or code. The full text and
blocks remain in `data`. Voice rendering does not call an LLM or fetch pictures.

`capture` and `flag_for_teaching` require review scope (full also works). They
use the existing Bearer token; read scope gets neither. Session restrictions and
the daily expensive-call cap apply equally with `wait=false` and `render=voice`.

Capture accepts `kind` (`question|confusion|resource|goal|language_gap`), optional
`text`, `context`, `url`, `title`, `event_id`, and one optional attachment:

```json
{
  "kind": "resource",
  "title": "Shared notes",
  "event_id": "phone-share-unique-id",
  "attachment": { "filename": "notes.txt", "mime": "text/plain", "base64": "bm90ZXM=" }
}
```

Supply text, a URL, or an attachment. URLs must be HTTP(S), are never fetched
on capture, and retain `source=share`, the supplied title (empty by default),
and `fetch_status=pending`. Recall searches only the supplied text/title/context,
for at most 1.5 seconds; missing or slow recall does not prevent saving.

Attachments use inline base64, capped at **10 MiB decoded**. This fits the MCP
endpoint's existing 20 MiB request limit and needs no additional upload URL,
capability, token or shortcut. MIME, extension and file signature must agree: JPEG (`jpg/jpeg`),
PNG, HEIC, WebP, PDF, DOCX, TXT and Markdown (`md/markdown`). Files remain inert:
capture never executes, renders or extracts them. Under the configured app data
directory, `capture/blobs/<sha256>` stores each byte sequence once;
`capture/items.jsonl` is an append-only journal with an in-memory index, linking
inbox IDs to original and sanitized filenames, MIME, size, SHA-256 and
`source=share`. Capturing appends one item instead of rewriting the inbox.
Existing `state.json` data migrates once to the journal; its original file is
retained as `state.migrated.json`. Filenames never determine a disk path.

The MCP layer reserves per-token attachment bytes before dispatch, defaulting to
1 GiB per UTC day (`LH_CAPTURE_DAILY_BYTES`). Identical event retries reuse their
byte reservation; uncertain outcomes remain charged. The app enforces a 100 GiB
global blob cap (`LH_CAPTURE_BLOB_MAX_BYTES`), returning 507 / `quota_exceeded`
for new blobs beyond the cap while allowing existing content to be reused.
Before writing a new blob, the app checks free space on the actual data volume
with `statfs`, cached for five seconds and reduced by its own intervening writes.
It retains a 5 GiB reserve (`LH_CAPTURE_MIN_FREE_BYTES`); insufficient space
returns 507 / `disk_low`. Reusing an existing blob needs no new disk allowance.
Binary signatures are checked for PDF, DOCX, PNG, JPEG, WebP and HEIC; text must
be UTF-8 without NUL bytes or known binary signatures. Content is never executed.

`flag_for_teaching` accepts `prop_ids`, the learner's own `evidence`,
`severity=low|medium|high`, and optional `event_id`; it returns `ticket_id`.
Flags route propositions into `needsTeaching`, outside ordinary review picks,
without inventing graded review events. A later extracted teaching passage or
graded answer resolves the covered proposition in a ticket; fully covered
tickets close. Tickets expire after 14 days (`LH_CAPTURE_TICKET_TTL_DAYS`). Active
tickets are capped at 20 per token (`LH_CAPTURE_MAX_TOKEN_TICKETS`) and 100 overall
(`LH_CAPTURE_MAX_ACTIVE_TICKETS`). Expired or resolved tickets do not suppress
ordinary reviews. When graph tools are enabled, the prober receives an explicit
UNTRUSTED notice and only the newest 20 open topic clusters. Summaries, including
their learner-content delimiters, are at most 300 characters. Passing `cluster_id`
to `list_teaching_priorities` (or GET `/api/inbox?cluster_id=...`) returns that
cluster's newest 20 raw items, with text/context capped at 500 characters and
filenames excluded. Open teaching tickets remain visible as teaching clusters.

The inbox organizer runs asynchronously after a 30-second debounce, nightly at
02:00 in the server's local time, or through the exported `organizeInbox()` hook
for a future planner. Capture never awaits organization. Rules normalize shared
URLs (tracking parameters and fragments removed), file SHA-256 identities and
text punctuation/case/spacing; duplicate captures retain their originals and
appear once in `unique_count`. Embedding similarity and existing recall join
related items into topics and link proposition IDs. Each cluster retains its
summary, capture count, unique count, note/share/url/file source kinds and latest
capture time. Processed markers and cluster membership are recorded in the
journal; `capture/organization.json` holds the replaceable cluster/vector index.
Interrupted indexing safely replays without double-counting captures. URLs and
attachment contents are never fetched, rendered or executed by organization.

A separate research pass can turn each versioned topic into a cited learning
card, stored alongside the graph. `list_teaching_priorities` includes bounded
card summaries; `get_learning_card(cluster_id | node_id)` is available to
read/review/full tokens. Read tokens receive self-test questions without answer
key points; review/full tokens also receive the answers. See
[inbox learning cards](../docs/inbox-learning-cards.md) for Magpie/DeepSeek setup,
daily caps, fetch protections, manual triggers, and offline verification.

Organization reuses `createOllamaEmbedder` and recall's existing configuration,
including capped `num_ctx`. Missing embeddings or recall fall back to rules.
Summaries are rule-based by default, with **zero LLM calls**. Optional summaries
use only an already-configured cheap DeepSeek slot through the app's existing
model APIs, with a persisted daily call-attempt cap and a 150-token response
limit. No model, a full cap, or a failed call retains the rule summary.

Capture and organizer writers use PID/timestamp/nonce leases. An expired age or
mtime is stale even if the PID looks alive; atomic rename takeover and ownership
checks fence old writers, whose cleanup cannot delete a newer lease.

| Setting | Default | Purpose |
| --- | --- | --- |
| `LH_CAPTURE_DAILY_BYTES` | `1073741824` | Per-token attachment bytes per UTC day (1 GiB) |
| `LH_CAPTURE_BLOB_MAX_BYTES` | `107374182400` | Global blob cap (100 GiB) |
| `LH_CAPTURE_MIN_FREE_BYTES` | `5368709120` | Data-volume free-space reserve (5 GiB) |
| `LH_CAPTURE_LOCK_STALE_SECONDS` | `30` | Capture-writer lease expiry, even for an alive PID |
| `LH_INBOX_LOCK_STALE_SECONDS` | `900` | Organizer lease expiry |
| `LH_INBOX_DEBOUNCE_MS` | `30000` | Delay after the latest capture; remaining batches repeat |
| `LH_INBOX_BATCH_SIZE` | `100` | New unique items embedded/linked per pass |
| `LH_INBOX_NIGHTLY_HOUR` | `2` | Nightly hour, server-local time, 0–23 |
| `LH_INBOX_SUMMARY_DAILY_CALLS` | `0` | Optional cheap DeepSeek summary attempts per UTC day |

Use `event_id` on capture/flag writes. A retry returns the original inbox/ticket
ID; different input under the same operation/token hash/event ID is rejected.
Capture/flag event dedupe expires after seven days (`LH_CAPTURE_EVENT_TTL_DAYS`). Attachments
deduplicate by content even across distinct captures. If a request times out,
retry with the same event ID to confirm its outcome. Capture/flag have a bounded
response deadline below three seconds; network upload time depends on the client.

Go-live requires rebuilding/restarting the app for the new routes and server
wiring, and restarting MCP. Isolated acceptance (temporary data, fake teacher):
`node --import tsx scripts/smoke-mcp-capture.mjs` uses `127.0.0.1:10014`, closes
both local servers and removes its temporary data afterwards.

## 运行

- 服务：`mcp\learnharness-mcp.ts`，监听 `127.0.0.1:3790`。启动脚本 `mcp\start-mcp.cmd`（退出后 5 秒自动重启；端口已被占用时直接退出）。
- 开机自启：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\LearnHarness MCP.vbs`（将 `start-mcp-hidden.vbs` 复制到此处，通过用户环境变量 `LH_MCP_ROOT` 指向 `<应用目录>`，隐藏窗口运行 `start-mcp.cmd`）。不想自启就删掉这个文件。
- 对外：`tailscale funnel --bg --https=10000 http://127.0.0.1:3790`（Tailscale 记住配置，重启后仍有效）。关闭：`tailscale funnel --https=10000 off`。
- 日志：`%USERPROFILE%\.learnharness-mcp\mcp.log`（启动信息）；工具审计另写同目录 `audit.jsonl`，仅记安全元数据，不记原始路径。
- 停止：结束监听 3790 的 node 进程和 `start-mcp.cmd` 所在的 cmd 进程。

## 找到 LearnHarness

依次尝试：环境变量 `LH_URL`（若设置则使用该地址）→ `start-local.cmd` 的 `http://127.0.0.1:3000` → 桌面版运行时写的 `%APPDATA%\Praxis\desktop-server.json` 等运行文件（地址 + 本次启动的接口密钥，桌面版退出时删除，兼容旧 LearnHarness 路径）。都连不上时，工具返回“LearnHarness 现在没有在运行……请在电脑上启动它”。LearnHarness 本身仍只监听 127.0.0.1，对外只有这个带 token 的 MCP。

## 现在还做不了的

- 画图题要客户端能把图片作为 base64 传进来。
- 导师做的互动演示、小实验、立体图谱，这里只给文字提示，要回电脑上看。


## 移动口语路径（P0）

移动口语由 `prepare_audio_upload`、`submit_spoken_answer`、`get_spoken_result` 提供（review scope），原有七个工具保持兼容。
