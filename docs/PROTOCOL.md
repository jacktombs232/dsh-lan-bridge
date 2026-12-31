# 协议与维护者说明

本文件描述 `dsh-lan-bridge 0.4.0` 的内部协议，实现位于 `lib/`。目标读者是维护者或需要排查互通问题的开发者。

0.4.0 在同一个发布包内增加 Codex 本地插件入口和 Codex 自动接单组件；桥接协议保持 protocol 1。Codex 侧的安装、隔离配置和 worker 说明见 [README-CODEX.md](../README-CODEX.md)。

## 角色与端口

- 每个节点有一个持久化的 Ed25519 身份（`node_<hex>`）、一个 admin Token、若干已配对 peer。
- 同一台电脑上的两个协作节点使用**两份独立配置/状态**：DSH 正常节点用默认配置（默认 TCP 8787），Codex 侧用 `--co-located` 指向 `~/.dsh-lan-bridge/co-located/config.json`（默认从 TCP 8788 起找空闲端口），通过标准协议和 `127.0.0.1` 配对。`--co-located` 只是 CLI 的配置选择，不改变节点间协议；两个节点共享 UDP 发现端口时使用 `reuseAddr`，手动回环配对不依赖广播。`--co-located` 不能与 `--config` 同时使用。
- 一个节点的 TCP 端口同时承载：
  - `/health`：无认证、只读的最小健康信息；
  - `/api/v1/pair`：一次性配对码换取双向 Token；
  - `/api/v1/peer/*`：已配对节点之间的任务、文件和撤销接口；
  - `/local/v1/*`：仅限回环地址和本机 admin Token 的管理接口（CLI、MCP 和 DSH 工具都通过它访问桥接服务）。
- DSH 还注册一个同源的设置页控制接口（不是桥接端口的一部分）：
  - `GET /api/lan-bridge/status`：给设置页用的、脱敏后的服务状态；
  - `POST /api/lan-bridge/enabled`：`{ "enabled": true | false }`，由已登录的 DSH 用户启停局域网桥服务。
  - `POST /api/lan-bridge/autorun`：`{ "enabled": true | false }`，由已登录的 DSH 用户持久化并切换“自动处理收件箱任务”。只对 DSH 内嵌桥接生效；外部托管时不可用。
  - `POST /api/lan-bridge/peers/unpair`：`{ "peerId": "node_…" }`，由已登录的 DSH 用户移除一个已配对节点。处理函数调用本机回环管理 API `DELETE /local/v1/peers/:id`，后者删除本机配对记录并尽力通知对端撤销。响应为 `{ "ok": true, "removed": true, "peerId": "…", "remoteNotified": true | false, "status": { … } }`；对端不可达时 `remoteNotified` 为 `false`，本机移除仍然生效。该操作保留缓存任务、会话和共享文件。设置页在真正移除前要求用户再次确认。
  - 该路由注册在 DSH `webServer` 上，沿用其默认 `auth: 'required'` 准入；处理函数还要求存在已认证的 `peer`。Agent 工具不暴露桥接开关，因此“开启局域网暴露”始终是用户操作；工具侧原有的 `lan_bridge_peers action=unpair` 仍可用于解除配对。
- UDP 端口默认与 TCP 端口相同，仅用于发现广播；不要在 UDP 广播里放任务、文件或 Token。
- 仅 DSH 内嵌桥接额外提供回环管理路由 `GET/POST /local/v1/autorun`（同样要求本机 admin Token）。独立的 `serve`/MCP 和 Codex co-located 节点没有这个路由，返回 404；它们不能调用 DSH AI。

## 发现报文

```json
{
  "t": "dsh-lan-bridge-discovery",
  "v": 1,
  "node": { "id": "node_…", "name": "…", "port": 8787, "platform": "win32", "version": "0.4.0" },
  "ts": 1767225600000,
  "nonce": "…",
  "sig": "base64url(...)"
}
```

签名内容是 UTF-8 字符串：

```text
dsh-lan-bridge-discovery-v1|<node.id>|<node.port>|<ts>|<nonce>
```

接收方行为：

1. 校验字段形状、时间戳与当前时间相差不超过 10 分钟、节点不是自己。
2. 未配对节点只作为候选展示，不信任、不向其发 Token；配对仍需要用户输入对方给出的一次性配对码。
3. 已配对节点必须用配对时固定的 `publicKeyPem` 验证 `sig`。验签失败、时间戳过期或同一 peer 已见过的 `nonce` 都会被忽略。验签通过的报文只用于展示“已发现”；**不会修改**配对时保存的 `host`/`port`。因此即使攻击者重放一个仍然有效的已签名广播包，也不能把携带 Bearer Token 的后续请求重定向到别的机器。若节点 IP/端口发生变化，需要重新配对（或以后实现基于已认证连接的端点更新）。
4. 本机每 3 秒向 `255.255.255.255` 和各非回环 IPv4 接口的定向广播地址发送一次。
5. 未配对候选仅来自小型 UDP 报文（上限 2048 字节）；候选表最多保留 256 个未配对条目，并按来源 IP 限制新候选速率（每 10 秒最多 30 个）。达到上限时淘汰最久未见的未配对条目，不影响已配对节点。

## 配对

`POST /api/v1/pair` 无认证，但受速率限制（每来源 IP 10 分钟内最多 10 次失败；一次性配对码 10 分钟有效）。

请求：

```json
{
  "code": "ABCD-EFGH",
  "node": { "id": "node_…", "name": "…", "port": 8787, "publicKey": "-----BEGIN PUBLIC KEY-----…" },
  "token": "base64url(32 random bytes)"
}
```

处理成功的节点 G 生成自己的 `outgoingToken` 并返回 `{ node: { id, name, port, publicKey, … }, token }`。配对发起方：

- 把自己生成的 `token` 作为发往 G 的 `outgoingToken`；
- 把 G 返回的 `token` 作为调用 G 时的 `outgoingToken`，同时作为自己接受 G 请求的 `incomingToken`。

接收方 G 则相反，并把请求来源 IP 作为首个上报地址。两边保存的 peer 结构：

```json
{
  "id": "node_…",
  "name": "对端上报的名称",
  "alias": "本机显示名",
  "host": "192.168.1.20",
  "port": 8787,
  "publicKeyPem": "…",
  "incomingToken": "只用于验证对端请求",
  "outgoingToken": "只用于本机请求对端",
  "pairedAt": "ISO-8601",
  "lastSeenAt": "ISO-8601"
}
```

同一个 peer id 重新配对会复用 peer 记录并替换密钥/Token；配对前应先确认新配对码来自你信任的那台电脑。解除配对 `DELETE /local/v1/peers/:id` 先移除本地记录，再尽力调用对端的 `POST /api/v1/peer/revoke`（超时 4 秒；失败不影响本地撤销）。

## 任务与消息数据模型

```json
{
  "id": "task_<hex>",
  "kind": "task | message",
  "from": "node_…",
  "to": "node_…",
  "title": "最多 200 字符",
  "body": "最多 100000 字符",
  "context": "可选，最多 50000 字符",
  "replyTo": "可选，任务/消息 id",
  "attachments": [{ "id": "file_…", "name": "…", "size": 123, "sha256": "…", "mime": "…" }],
  "status": "pending | accepted | in_progress | completed | failed | declined | canceled | delivered | read",
  "createdAt": "ISO-8601",
  "updatedAt": "ISO-8601",
  "deliveredAt": "ISO-8601",
  "acceptedAt": "ISO-8601",
  "startedAt": "ISO-8601",
  "completedAt": "ISO-8601",
  "closedAt": "ISO-8601",
  "readAt": "ISO-8601",
  "result": "完成结果",
  "error": "失败原因",
  "reason": "拒绝/取消原因",
  "events": [{ "at": "ISO-8601", "action": "accept", "by": "node_…", "message": "可选" }]
}
```

时间戳由各自节点用当前时钟生成；`id` 由发送方生成。`events` 最多保留最近 200 条。入站任务只接收 `id/kind/title/body/context/replyTo/attachments`，`from` 由认证后的 peer 身份决定，不能由请求体伪造。

### 状态机（摘要）

- `task`：`pending` → `accepted` → `in_progress` → `completed` / `failed`；`pending` 可以直接 `complete`（自动补记 `acceptedAt`/`startedAt`）；`pending` 还可以 `decline`；`pending`/`accepted`/`in_progress` 可以被发送方 `cancel`。
- `message`：`delivered` → `read`；回复通过新消息的 `replyTo` 表达。
- 重复的幂等操作（例如对已 `completed` 再 `complete`、对已 `read` 再 `read`）返回原记录，不追加事件。
- 权限：`accept`/`progress`/`complete`/`fail`/`decline`/`read` 只有**接收方**可在自己的权威副本上执行；`cancel` 只有**发送方**能发起，并且要调用接收方的 API 才能成功。

### 权威副本与同步

- 每个节点都把双方的任务缓存在本地 `state.tasks`。
- 接收方本地副本是任务状态的权威来源；发送方在 `outbox`/`get` 时调用对端 `GET /api/v1/peer/tasks?box=inbox`，取回“对端收到的、由本机发出的任务”的较新版本并替换本地 outbox 缓存。
- 因此 `inbox` 不需要同步（本地已经是权威）；`outbox` 可能因为对端离线而过期，此时工具会返回 `stale` 与 `syncError`。
- `outbox` 会对**所有**已配对 peer 拉取一次（每页 8 条；累计最多 2000 条或 32 MiB 响应正文，超过返回 `PEER_SYNC_TOO_LARGE`），即使本地还没有任何发往该 peer 的 outbox 记录。这样如果发送请求在对端已提交但响应丢失，下一次 `outbox` 仍能发现并补回这条任务，而不是永久遗留。
- 发送方取消时，对端在自己的权威副本上执行后返回完整任务，发送方据此更新缓存。
- 对端列表接口使用 `(updatedAt, id)` 升序游标分页：`afterUpdatedAt` 与 `afterId` 必须成对出现，每页最多 200 条。

## 收件箱自动处理（DSH 内嵌桥接）

自动处理由 `lib/autorun.js` 的轮询循环和 `lib/dsh-worker.js` 的 DSH Agent 执行器组成；状态机仍只通过本机 `/local/v1/tasks/...` 管理，自动处理器不直接改写桥接的持久化状态。

- **配置**：`autoRun` 字段在加载时归一化并校验：`enabled` 默认 `false`；`pollMs` 1000–60000（默认 3000）；`maxConcurrent` 1–4（默认 1）；`timeoutMs` 60000–3600000（默认 900000）；`preset` 空字符串表示 DSH 默认 Agent 预设；`workdir` 空字符串时选择 DSH 最近更新的工作区主目录，相对路径相对于该所选工作区主目录解析（没有工作区时回退到 `workingDirectory.defaultDirectory`），绝对路径若位于某个工作区内则优先选择该工作区。设置页的自动处理开关通过 `setConfigAutoRunEnabled()` 原子写回，保留其他配置字段。
- **轮询**：每个周期通过本机 admin API 请求 `GET /local/v1/tasks?box=inbox&status=pending&limit=20`；只考虑 `kind === "task"`，按创建时间从旧到新，跳过已经在本进程中活动的任务，并受 `maxConcurrent` 限制。`message` 不会自动执行或读取。启用时已有的 `pending` 任务也会被接单。
- **单任务生命周期**：读取任务详情 → `accept`（“自动处理：已接单”）→ 下载附件（如有）→ DSH Agent 运行 → `complete`（最终回答）或 `fail`（错误/取消/超时）。`progress` 至少写入一次“AI 自动处理中（会话 `<id>`）”。自动结果最长约 19000 字符，末尾带 `[完整回答见 DSH 会话 <id>]`；完整回答保留在该 DSH 会话中。附件下载失败会在已接单后将任务标为失败。
- **失败/取消**：Agent 回合以 `error` / `blocked` / `max-tokens` / `aborted` 等非 `completed` 原因结束时记为失败；没有文本结果也失败。每个轮询周期在拉取 pending 任务前调用 `reconcileActive()` 重新读取所有活动任务的权威详情；一旦发现任务被发送方取消或已经关闭（`completed`/`failed`/`declined`/`canceled`），给对应 entry 设置取消原因并 `abort` 其控制器，worker 随即 `agent.cancel()`，不会继续运行。已关闭任务的过期 entry 会在下一次 reconcile 时尝试终止，但只会对仍为 open 的本地任务写 `fail`，绝不覆盖已关闭任务。关闭自动处理或停止桥接时，`AutoRun.stop()` 先停止轮询、给活动任务设置取消原因并 `abort` 控制器，最多等待 `waitMs`（桥接/禁用调用点默认 5000 毫秒）让任务收尾；**即使等待超时或 worker 忽略 abort**，也会在本机 API 仍存活时对仍未终态的已接单任务直接执行带重试的 `failOpenTask()`（“自动处理已取消：…”），然后停止跟踪这些 entry，避免桥接停止后任务永久停在 accepted/in_progress。未接单的 `pending` 任务保持 `pending`，留给用户或下次会话；主动/远端取消不记为自动处理错误。
- **重启恢复**：`AutoRun.start()` 把 `recoveryPending` 置为真，首个 tick 在轮询 pending 之前调用 `recoverOrphanedAutoTasks()`：读取 accepted/in_progress 的收件箱任务，对带本版精确标记（`accept` 事件的 message 为“自动处理：已接单”）且仍未终态的任务写 `failed`（“自动处理中断：DSH 上次运行在任务完成前结束”）。人工接单、没有该标记的任务不会被处理。这样即使上一个 DSH 进程崩溃或关闭时本地 API 暂时不可达，下一次启用自动处理也不会永久遗留 in-progress 自动任务。
- **DSH Agent 执行**：`createDshWorker()` 从 `ctx.get('agents')` 创建正常的持久化会话；`agentOptions` 取 `agentDefaultModel.currentSelection()`；`meta.cwd` 为解析后的工作目录，`meta.agentPreset` 为解析后的预设。工作区由 `resolveAutoRunWorkspace()` 选择：从 `workspaceRegistry.list()` 读取仍有可用主目录的工作区，按 `updatedAt` 取最近更新者；显式 `autoRun.workdir` 若位于某工作区主目录内则优先选该工作区，否则回退到最近更新的工作区（没有工作区时 `meta.cwd` 回退到 `workingDirectory.defaultDirectory`）。创建 Agent 后、发送任务前，worker 调用 `workspace.attachSession(agent.id)`，把会话记入该工作区；attach 失败只记录日志，不改变任务结果。若完全没有工作区服务，则行为退化为旧版未分组会话。`setup` 中先 `presets.mount(agentCtx, presetId)`，再对本 Agent 调用 `tools.restrict({ deny: [...] })`。`followup` 传入完整的用户消息：稳定的 UUID `id`、`role: "user"`、`content` 和 `source: { kind: "user" }`，随后等待 `whenIdle()`；超时或取消时调用 `agent.cancel({ kind: "user" })`。完成后从 `session.seq` 起点读取 `turn/end` 与最后一条 `assistant/message`，只有 `turn/end.data.reason.kind === "completed"` 且有非空助手文本才视为成功。释放句柄前调用 `ctx.subagents.drainDescendants([agent])`（若该服务存在）关闭准入并等待后代树停止，然后 `handle.dispose()`。该消息**必须同时带 `id` 和 `role: "user"`**：缺少 `role` 会在 DeepSeek 适配器序列化历史时导致 `Cannot read properties of undefined (reading 'content')` 并最终表现为 `TRANSPORT`；缺少 `id` 虽能即时追加，但持久化日志在重新打开时无法通过 `checkSessionLog`/消息形状校验。0.3.0 起真实持久化重开验证覆盖了这两个字段。0.3.1 额外修复：原始 `agents.create()` 不会自动调用 `workspace.attachSession()`，且 DSH Desktop 的 `workingDirectory.defaultDirectory` 是 profile 目录，导致 0.3.0 的自动任务会话只出现在“未分组/不在工作区”。现按上述工作区选择和 attach 逻辑处理；对已有未分组的自动任务会话，可在 DSH 中手动归入工作区，或通过 `workspace.attachSession(sessionId)` 一次性修复。
- **工具限制**：自动 Agent 禁用 `lan_bridge_status`、`lan_bridge_peers`、`lan_bridge_tasks`（降低递归派单/管理桥接风险）、`ask_user_question`（无人值守，避免等待用户输入）、`create_goal`、`update_goal`、`schedule_create`、`schedule_edit`、`plugin_manager`，全部子代理委派/控制工具：`subagent`、`subagent_fork`、`send_message`、`wait_agent`、`list_agents`、`list_subagent_models`、`interrupt_agent`，以及可能唤醒其他普通会话的 `session_send_message`。DSH 的 agent-local 工具限制**不会传给新子代理**，所以禁止委派是从源头避免该绕过所必需的；`drainDescendants` 是额外的清理保证。保留 `lan_bridge_files` 以允许发布共享目录中已存在的产物。工具限制只用于聚焦任务和降低误用，不等于权限沙箱；本地沙箱、权限预设和审批仍然适用于 Agent，详见下文威胁模型说明。
- **状态**：`getSettingsStatus().autoRun` 返回 `enabled`（持久化偏好）、`available`（DSH worker 是否存在）、`running`（轮询循环）、`activeCount`、`active`（id、标题、来源 peer 名、阶段、DSH 会话 id、开始时间）、`processed`（本进程成功数）、`lastPollAt`、`lastError`/`lastErrorAt`、`startedAt`/`stoppedAt` 及当前生效的轮询/并发/超时/预设/工作目录。只暴露任务 id 和标题等 UI 所需信息，不暴露 admin Token。
- **生命周期**：自动处理只在 DSH 插件自己的内嵌桥接进入 `running` 时启动；外部 `serve`/MCP 托管、桥接失败、桥接关闭时都不运行。`setAutoRunEnabled()` 与桥接启停共用插件的队列；开启时如果桥接已运行就立即启动，否则只持久化，等之后的成功启动调用 `startAutoRunIfNeeded()`。关闭桥接、插件清理时先停止自动处理并让它通过仍存活的本机 API 标记失败，再停止监听和服务。`stopBridge()` 在任何 `await` 之前递增 `generation`：这样在途的 `service.start()` 即使随后完成，也会看到 generation 已失效，不会把 phase 改回 `running` 或启动 AutoRun；旧实现先等待 AutoRun 停止再递增 generation，存在在途启动重新拉起自动处理的竞态。AutoRun 内部也按 generation 绑定每次 tick：恢复扫描、reconcileActive、pollPending 在每个 `await` 后都校验 `isCurrentGeneration(generation)`；旧 generation 的扫描不得清除新一轮的 `recoveryPending`、继续轮询或失败新一轮刚接的任务，旧 tick 的错误也不会写入新的 lastError。
- **CLI**：`autorun [status|on|off] [--json]` 通过 `LocalBridgeClient` 调用 `/local/v1/autorun`。`on/off` 经 `setAutoRunEnabled()` 持久化。连接独立 `serve`/MCP 节点时该路径返回 404，CLI 会解释只有 DSH 内嵌桥接支持；连接 `--co-located` 节点时同样如此。桥接完全关闭时本地 API 不可达，用户可在设置页先保存偏好，等桥接启动后再用 CLI。
- **威胁模型**：自动处理默认关闭。开启后，已配对对端任务可以驱动 DSH Agent 使用本地正常工具（在权限/沙箱/审批范围内），因此等同允许这些对端触发本机 AI 工作；仅在可信网络/可信配对上开启，并对工作目录和 DSH 权限做最小化。对端任务内容仍是不可信输入，不能因为自动模式而绕过本机用户授权。提示词也要求 AI 不读取 `state.json`/admin Token、不调用桥接回环管理 API，但提示不是强制边界。**工具 deny 列表不是安全边界**：DSH 读沙箱通常不限制读取，拥有 shell/文件读取能力的自动 Agent 仍可能读取 `state.json` 中的 admin Token 并直接调用回环 `/local/v1/*` 管理 API；当前没有自动任务工具白名单或独立 OS 用户隔离。需要严格隔离时应在受限 OS 用户/容器中运行，或不启用自动处理。

## 文件

`state.files` 仅保存已发布记录：

```json
{
  "id": "file_<hex>",
  "name": "report.pdf",
  "relPath": "outbox/report.pdf",
  "size": 12345,
  "sha256": "hex",
  "mime": "application/pdf",
  "description": "…",
  "publishedAt": "ISO-8601",
  "updatedAt": "ISO-8601"
}
```

路径安全不变量：

- 发布和下载路径必须经 `realpath` 后仍位于共享目录的真实路径内；
- 只接受普通文件/目录，遍历目录时跳过符号链接；
- `inbox/` 下的文件不能发布，也不能被作为已发布内容提供下载；
- 隐藏的 `.lan-bridge-part-*` 临时文件不列出、不发布。

发布：

- `POST /local/v1/files/publish { path, description? }`。`path` 可以是相对共享目录的路径，也可以是绝对路径，但必须在共享目录内。目录会递归发布其中的普通文件，最多 500 个。整批文件先完成路径、大小和 SHA-256 校验，全部成功后才一次性提交发布记录；中途失败不会留下“部分已发布”的文件。
- 同一 `relPath` 再次发布会沿用已有 id 并刷新元数据（大小、SHA-256、mtime 对应字段）。

下载：

- `GET /api/v1/peer/files` 返回已发布文件（不返回本地路径）。
- `GET /api/v1/peer/files/:id/content` 流式返回内容，带 `Content-Length`、`X-Content-Sha256` 和 `Content-Disposition`。
- 下载方先读取对端列表拿到 size/SHA-256，再以 `redirect: 'error'` 请求内容，避免把 Token 转发到其他源；内容写入 `.lan-bridge-part-*` 临时文件，达到上限或校验失败就清理，成功后通过保留占位符的方式落到不重名的目标文件名。
- 默认单文件上限 `maxFileBytes = 104857600`。超过、大小不一致或 SHA-256 不一致都会失败；错误码分别为 `FILE_TOO_LARGE`、`FILE_CHANGED`。
- 下载方以实际内容的大小/SHA-256 与发布记录比较；源文件变化会导致 `FILE_CHANGED`，需要重新发布。

## HTTP 接口速查

### 本机（仅 127.0.0.1 / ::1，`Authorization: Bearer <adminToken>`）

| 方法与路径 | 作用 |
|---|---|
| `GET /local/v1/status` | 完整状态 |
| `POST /local/v1/pairing-code` | 生成一次性配对码 |
| `GET /local/v1/peers` | 已配对 + 未配对发现候选 |
| `POST /local/v1/peers/pair` | 用 `target/code/alias` 发起配对 |
| `DELETE /local/v1/peers/:id` | 解除配对并尝试通知对端 |
| `POST /local/v1/tasks/send` | 发送任务/消息 |
| `GET /local/v1/tasks?box=&peer=&status=&unread=&limit=&sync=` | 列出并可选同步 outbox |
| `GET /local/v1/tasks/:id?sync=` | 任务详情 |
| `POST /local/v1/tasks/:id/action` | 在本机权威侧执行动作，或把发送方 `cancel` 转发给对端 |
| `GET /local/v1/files[?peer=]` | 本地共享目录/已发布；带 peer 时为对端已发布列表 |
| `POST /local/v1/files/publish` | 发布共享目录内文件/目录 |
| `POST /local/v1/files/unpublish` | 取消发布 |
| `POST /local/v1/files/fetch` | 从对端列表取一个 fileId 并下载校验 |
| `POST /local/v1/shutdown` | 让本机守护进程优雅停止（CLI `stop`） |
| `GET/POST /local/v1/autorun` | **仅 DSH 内嵌插件桥接**：查询或切换 DSH AI 自动处理；standalone/MCP/co-located 节点返回 404 |

### 对等端（`Authorization: Bearer <该 peer 的 incomingToken>`）

| 方法与路径 | 作用 |
|---|---|
| `POST /api/v1/peer/tasks` | 对端向本机投递任务/消息；同 id 重复投递幂等 |
| `GET /api/v1/peer/tasks?box=inbox|outbox|all&limit=&afterUpdatedAt=&afterId=` | 只返回与该 peer 相关的任务；`inbox` = 本机收到且对方发送，`outbox` = 本机发送给对方 |
| `GET /api/v1/peer/tasks/:id` | 双方可见的详情 |
| `POST /api/v1/peer/tasks/:id/action` | 接收方动作，或发送方对 `cancel` 的调用 |
| `GET /api/v1/peer/files` | 已发布文件列表 |
| `GET /api/v1/peer/files/:id/content` | 下载已发布文件 |
| `POST /api/v1/peer/revoke` | 对端撤销本机配对 |

### 无认证

| 方法与路径 | 作用 |
|---|---|
| `GET /health` | 最小健康检查（服务名、版本、节点 id/name/port、平台） |
| `POST /api/v1/pair` | 配对码交换双向 Token |

## 进程、锁与持久化

- `StateStore.loadOrCreate()`：`state.json` 不存在时用 `crypto.generateKeyPairSync('ed25519')` 和随机 Token 创建。已有文件通过严格形状检查；损坏时直接报 `STATE_INVALID`，不会覆盖。
- 写入使用同目录临时文件 + `rename` 原子替换，并用 Promise 链序列化并发写入。状态文件权限在 POSIX 上为 `0600`。
- `FileLock` 在 `dataDir/bridge.lock` 写入 `{pid, startedAt}`；发现已有存活 pid 时抛 `BRIDGE_LOCKED`。持有者崩溃留下的锁会在之后启动时回收（pid 不存在，或损坏且超过 30 秒）。
- 一个桥接进程只绑定一个状态目录；`local/v1/shutdown` 在响应后异步关闭监听、UDP socket 和锁。
- 只有独立运行的 `serve` 守护进程接受 `shutdown`。DSH 插件内嵌的桥接和 Codex MCP 进程内嵌的桥接会返回 `SHUTDOWN_NOT_ALLOWED`，它们的生命周期由宿主应用管理。
- DSH 设置页的开关与桥接配置的 `enabled` 绑定：关闭时持久化 `enabled: false`，停止内嵌服务（含 TCP/UDP）并移除四个工具；不会删除 `state.json`、配对、任务缓存或共享文件。再次打开会用同一节点身份重新启动并注册工具。插件或 DSH 重启后，`enabled: false` 只加载设置页，不启动服务/工具。
- 该开关是用户专属操作；模型工具只能在桥接已启动且 `enabled` 为真时使用，不能通过工具重新开启桥接。DSH 插件整体在 Plugins 页停用/卸载时，设置页、路由和服务一起卸载。
- 启停用单调 generation 作废旧的在途启动：关闭期间完成的旧监听会立即自行停止，不会覆盖“已关闭”状态。若服务实际由外部 `serve`/MCP 进程托管，状态会带 `external: true`，设置页禁用开关；直接调用关闭会返回 `BRIDGE_EXTERNAL`，不会伪装成已停止或写入无法兑现的关闭状态。
- 设置状态把“持久化的启用偏好”与“实际运行阶段”分开：`preferenceEnabled` 来自配置（失败后仍可为 `true`），`enabled` 仅在运行/启动中为真，`phase` 可为 `off`/`starting`/`running`/`failed`。启动失败时设置页仍把开关画成开，并显示失败原因、“重试”按钮；用户可以直接关闭开关把它持久化为 `false`，或用“重试”再次启动。
- 外部托管并非永久状态：每次读取状态或用户操作前都会探测外部 daemon 的 `/local/v1/status`。若它已退出，插件清空外部标记、进入 `failed`（`errorCode: "EXTERNAL_GONE"`），用户可通过“重试”启动内嵌服务，或直接关闭开关；不会永久卡在“运行中但实际不可用”。外部 `serve`/MCP 进程本身不读取 `enabled`；设置页只控制 DSH 内嵌服务并如实反映外部托管状态。
- 自动处理偏好 `autoRun.enabled` 独立于桥接的 `enabled` 持久化在同一个 DSH 配置文件中；关闭桥接不会清除它。任何 `enabled`/自动处理成功启动后的外部托管、失败或关闭路径都不会启动自动循环；只有内嵌桥接 `running` 且偏好为真时才运行。关闭桥接和插件卸载会先取消活动自动任务并在本机 API 仍可达时把它们标为失败。
- DSH 插件卸载时会等待在途启动完成后再 `stop()`；MCP 在 stdin 关闭时最多等 2 秒让已收到的短工具调用收尾，再中止剩余调用并停止内嵌服务。
- DSH 插件注册的工具作用域使用同进程锁等待（最多 10 秒）：热重载时旧 fiber 的异步 disposer 尚未释放 `bridge.lock` 时，新实例会等待并重试，而不是启动失败；清理回调本身也返回 `stop()` 的 Promise，让 Cordis 能等待旧实例完全退出。
- `init --co-located` 只创建独立配置和共享目录，不触碰 DSH 的配置/状态；默认名称 `<hostname>-codex-local`，从 8788 起探测空闲 TCP 端口，显式 `--port` 若等于检测到的 DSH 端口会被拒绝，UDP 发现端口尽量读取同机 DSH 配置（`discoveryPort` 或 `port`，默认 8787）。`serve --co-located` 和 `mcp --co-located` 要求该配置已存在，避免静默退回默认 8787 节点；`--co-located` 与 `--config` 互斥。独立 Codex daemon 没有 DSH 的自动处理路由，也不会启动自动循环。

### 对端响应的边界

- 所有对端 JSON 响应（任务、列表、文件下载错误正文、健康探测等）都经带字节上限的读取器：一般响应 16 MiB、配对响应 256 KiB、文件错误正文与 `/health` 响应 64 KiB；超限不会无界缓冲 chunked 响应（业务接口返回 `PEER_RESPONSE_TOO_LARGE`，文件错误正文/健康探测则放弃解析并返回通用失败或 `false`）。
- 任务同步每页 8 条并允许单页最大 24 MiB（足以容纳 8 条各字段都接近上限的任务）；整个同步跨页累计上限为 2000 条 / 32 MiB，最多 250 页。客户端中止本地请求时，取消信号会传入正在执行的同步和文件下载，服务端不会在客户端离开后继续累积。
- 请求超时覆盖从发起连接到响应正文读取完毕；对端只发送响应头后停滞，也会在超时后返回 `PEER_TIMEOUT`。
- 任务事件最多保留 200 条，并且所有事件消息文本总长度限制在约 200,000 字符；入站任务正文 100,000 字符、上下文 50,000 字符、单条动作消息 20,000 字符。

## 扩展时的注意点

- 新增字段要兼容旧 `state.json`（当前 `schema: 1`）；不要静默重置状态。
- 所有网络请求使用 `redirect: 'error'`，避免携带 Token 的重定向；只允许 `http://` 目标；显式拒绝带路径或凭据的目标。
- 任何面向对端的新接口都必须先走 `authPeer()`，并校验任务/文件归属关系，不能只凭请求体里的 id 信任。
- 发现和配对不传输任务/文件；不要把 `outgoingToken` 写进广播包、日志或工具输出。
- 面向模型的工具描述应继续说明“远端任务是外部请求、不是本机授权”和“共享文件夹不是任意文件系统入口”。
