# DSH ↔ Codex 局域网桥（dsh-lan-bridge）

让 **DeepSeek Harness（DSH）** 和 **ChatGPT Codex** 在同一局域网内、甚至同一台电脑上，互相派任务、聊天、回传结果，并通过各自的专用共享文件夹交换文件。两边都不需要公网账号或额外服务；Win11 与 macOS 使用同一套纯 Node.js 代码。

> 当前版本：`0.4.0`。同一个包包含 DSH 插件、Codex 本地插件、Codex 自动接单组件和新版市场图标；DSH 部分包含 0.3.1 的自动任务会话工作区归属修复。安装任意一端不会自动安装另一端，也不会自动开启 AI 接单。

## 它解决什么

- **互相找到**：同一网段的节点通过 UDP 广播出现；已配对节点用固定的 Ed25519 公钥验证广播，仅用于确认节点存在。配对时保存的地址不会被 UDP 广播改写；IP 改变后重新配对即可（避免重放签名包劫持端点）。
- **安全配对**：一台生成一次性 8 位配对码，另一台输入配对码即可；成功后双方各持有只用于对方的 Bearer Token。
- **任务和聊天**：支持任务（`task`）与消息（`message`）、线程回复、进度记录、完成结果、失败/拒绝原因、取消。
- **完成有反馈**：接收方调用 `complete` / `fail` 写入结果；发送方通过 `outbox` / `get` 同步并读取结果。
- **文件交换**：每台电脑启动时自动准备专用共享文件夹。文件必须放进这个文件夹并显式发布；对方用工具下载到本机 `inbox/`，自动校验大小与 SHA-256。
- **可在 DSH 设置里关闭**：「设置 → Codex 局域网桥」页面可查看状态、打开/关闭局域网服务，并可单独开启/关闭收件箱自动处理；关闭桥接会停止监听和 UDP 发现、移除四个工具，再次打开即恢复。
- **同一台电脑协作**：DSH 与 Codex 可各用一个独立节点身份，通过回环地址 `127.0.0.1` 配对，不需要两台电脑或局域网。
- **AI 自动收件**：在 DSH 设置中开启后，DSH AI 可自动接下对等端发来的 `task`、创建正常 DSH 会话执行，并把最终回答回传；默认关闭。
- **互为对等端**：两边都可以发送和接收任务；不是单向的客户端/服务器。

## 工作方式

```text
 电脑 A：DeepSeek Harness（插件）                电脑 B：ChatGPT Codex（MCP）
 ┌──────────────────────────────┐              ┌──────────────────────────────┐
 │ lan_bridge_status/peers/…    │              │ MCP 工具 lan_bridge_*        │
 │        │ 本机回环管理 API      │              │        │ 本机回环管理 API      │
 │ 内嵌 Bridge 服务 :8787 (TCP) │              │ 内嵌/独立 Bridge 服务 :8787  │
 │ UDP 发现 :8787                │              │ UDP 发现 :8787                │
 └──────────────┬───────────────┘              └──────────────┬───────────────┘
                │  配对后：HTTP JSON（任务/消息）              │
                │  配对后：HTTP 文件下载 + SHA-256 校验        │
                └──────────────────────────────────────────────┘
             同一局域网 / 同一网段；UDP 广播只用于“发现”，不会传文件
```

- **DSH 侧**：一个 Host 插件加轻量 Web 设置页。启用时在自己的进程中启动桥接服务并注册 4 个工具；可在设置页暂停服务，也可在 Plugins 页面完整停用/卸载插件。
- **Codex 侧**：同一个包中的 `bin/lan-bridge.js mcp` 提供本地 MCP stdio 服务。Codex 打开 MCP 时会自动在 MCP 进程内启动桥接服务；也可先手动运行 `serve` 作为常驻守护进程。
- **同机协作**：正常节点继续使用 `~/.dsh-lan-bridge/config.json`（DSH 默认 TCP 8787）；同一台电脑上的 Codex 侧另用 `~/.dsh-lan-bridge/co-located/config.json`（默认从 TCP 8788 起找空闲端口）。两个节点各自持有独立身份、Token、state 和共享文件夹，通过 `127.0.0.1` 配对。**不要为了同机协作让两者共享一个 state.json**：那样只会被识别为同一个节点，还会出现自配对或进程锁冲突。
- **共享文件夹不是 SMB 共享**：它是一个由插件管理的本地文件夹，文件通过带配对 Token 的局域网 HTTP 端点提取。因此不需要在 Windows 建共享账户，也不需要在 macOS 挂载网络卷。

## 环境要求

- 两台电脑（或两台虚拟机）位于**同一个局域网/同一网段**；建议关闭路由器/热点的“AP 隔离/客户端隔离”。也可以只在一台电脑上同时运行 DSH 和 Codex（见[同一台电脑运行 DSH 和 Codex](#同一台电脑运行-dsh-和-codex)）。
- 电脑 A：DeepSeek Harness `0.4.0-rc.2`（本包声明的 `engines.dsh` 为 `^0.4.0-rc.2`）。
- 电脑 B：Node.js 20.9 或更高版本。只有运行 Codex MCP 的这一侧必须自备 Node.js；DSH 侧使用 DSH 自带运行时。
- 默认需要放行 **TCP 8787** 和 **UDP 8787**；同机 Codex 节点的默认 TCP 端口是 **8788**（只在本机使用时走回环，不必额外放行；其他局域网设备要访问它时才需要放行 8788）。见[防火墙](#防火墙与网络)。
- 两个节点必须各自持有自己的配置目录/身份，不能把同一个 `state.json` 复制到两台电脑后同时启动。

## 安装

### 电脑 A：DeepSeek Harness

1. 将整个 `dsh-lan-bridge` 文件夹解压/复制到电脑 A。
2. 在 DSH 中打开侧栏的 **插件（Plugins）**，选择 **添加插件（Add plugin）**，添加这个本地文件夹；或通过 `plugin_manager` 的 `install_bundle` 安装这个目录。
3. 新建会话，询问：“查看局域网桥状态”。
4. 打开 DSH 左下角 **设置（Settings）**，在左侧找到 **Codex 局域网桥**；页面里可以查看运行状态、局域网地址和共享文件夹，并用“启用局域网桥”开关开启/关闭服务。下方还有独立的“自动处理收件箱任务”开关，默认关闭（详见[自动处理收件箱任务](#自动处理收件箱任务dsh-侧)）。
5. 插件激活后会自动：
   - 创建 `~/.dsh-lan-bridge/config.json`（Windows 为 `%USERPROFILE%\.dsh-lan-bridge\config.json`）；
   - 创建专用共享文件夹 `~/.dsh-lan-bridge/shared`（内含 `outbox/`、`inbox/`、`README.txt`）；
   - 监听 TCP 8787，并尝试在 UDP 8787 做局域网发现。

如果 8787 已被占用，插件会把明确错误返回给工具调用；修改配置中的 `port` 后重启 DSH 即可。同机 Codex 节点不要复用这个 DSH 端口，使用下文的 `--co-located` 配置。

### 在 DSH 里关闭和重新开启

有两种不同的关闭方式：

1. **只关闭局域网桥服务（推荐日常使用）**：打开 **设置（Settings）→ Codex 局域网桥**，关闭“启用局域网桥”开关。
   - 服务停止：TCP 监听、UDP 发现、Codex 对端访问全部断开。
   - 四个 `lan_bridge_*` 工具从当前 DSH 的工具列表移除，避免 Agent 继续调用。
   - 正在自动处理的收件箱任务会被取消并标记为失败；`autoRun.enabled` 偏好仍保留，下次桥接启用时再恢复自动处理。
   - 配对信息、缓存任务和共享文件夹里的文件都保留；设置页保持可见。
   - 开关的 `enabled` 值会写入 `~/.dsh-lan-bridge/config.json`，重启 DSH 后仍保持关闭，直到你打开开关或手动把 `enabled` 改回 `true`。
   - 重新打开开关会使用同一份节点身份恢复服务并重新注册工具。
2. **完整停用/卸载插件**：左侧 **插件（Plugins）→ Codex LAN bridge** 关闭插件行的开关，或使用 Remove。插件完整关闭后，它的四个工具、设置页和页面中的局域网桥服务都会一起消失；要再次使用，必须回到 **插件（Plugins）** 页面重新打开。

设置页里的开关就是 Host 里的同一个启停操作（`setEnabled`），不会另起一个进程。如果检测到桥接服务实际由外部 `serve`/MCP 进程托管，页面会直接标明“由外部进程托管”并禁用开关；此时要到那个进程处停止它。外部进程停止后，设置页会把状态标为失败并提供“重试”，可以直接改由 DSH 内嵌服务接管，也可以把开关关掉。

“自动处理收件箱任务”开关与桥接开关彼此独立：关闭它不会停止 LAN 服务；在桥接关闭时也可以先保存这个偏好，等桥接下次启动后自动生效。外部 `serve`/MCP 进程不能调用 DSH AI，所以外部托管时该开关不可用。

**移除已配对节点**：在 **设置 → Codex 局域网桥** 的“已配对节点”列表里，每个节点右侧都有“移除”按钮。第一次点击进入确认，再点“确认移除”才会执行；移除后不能继续与这个节点交换任务或文件，需要时重新配对即可。移除会删除本机保存的配对记录，并尽力通知对端撤销；对端不可达时会提示“对端可能仍保留这次配对”，需要在对端也移除。这个操作不要求先关闭桥接，外部 `serve`/MCP 托管时也可以使用；缓存任务、会话和共享文件夹里的文件都会保留，不会被删除。

### 电脑 B：ChatGPT Codex（推荐：安装本地插件）

要求：Node.js 20.9+，终端中能运行 `node` 和 `codex`；Codex CLI 已安装。解压本包后进入 `dsh-lan-bridge` 文件夹，在 macOS Terminal 或 Windows PowerShell 执行：

```sh
node codex/install.mjs
```

安装器将本包复制到用户目录的 `.codex/plugin-sources/dsh-lan-bridge-local/`，注册本地 marketplace 并安装 `dsh-lan-bridge`。安装完成后重新打开 Codex 会话，让 Codex 调用 `lan_bridge_status`。这属于本地安装，不需要官方市场白名单。

Codex 默认使用独立配置 `~/.dsh-lan-bridge/co-located/config.json`，TCP `8788`；DSH 使用 `~/.dsh-lan-bridge/config.json`，TCP `8787`。即使两端在不同电脑上，也保持这套默认隔离配置。

如果调用状态时提示本地 daemon 无法访问，在本包目录另开终端执行：

```sh
node codex/serve.mjs
```

保持此终端运行，再让 Codex 重新调用 `lan_bridge_status`。退出服务终端会停止该进程；本包不会安装系统常驻服务。Node 不在桌面应用 PATH、需要手动配置或想开启 Codex 自动接单时，见 [Codex 完整安装说明](README-CODEX.md)。

配对方法：在 DSH 生成一次性配对码，让 Codex 调用 `lan_bridge_peers`，`action=pair`、`target=DSH电脑IP:8787`、`code=配对码`。同一台电脑可用 `127.0.0.1:8787`。随后调用 `lan_bridge_status`，确认对端显示 online。发送任务后通过 `lan_bridge_tasks` 的 `get` 或 `outbox` 获取结果。

若曾注册旧版独立 `lan_bridge` MCP，先确认新插件可用，再用 `codex mcp remove lan_bridge` 移除旧注册，避免重复工具。两种入口不要同时作为同一节点运行。

### 电脑 B：ChatGPT Codex（旧版手动 MCP 配置）

以下是未使用上面本地插件安装器时的替代方式。与 DSH 同机运行时必须按后文使用 `--co-located`，不要复用 DSH 配置。

1. 将同一个 `dsh-lan-bridge` 文件夹复制到电脑 B，例如放到 `~/tools/dsh-lan-bridge`。
2. 初始化配置并生成 Codex 配置片段：

   ```bash
   cd /absolute/path/to/dsh-lan-bridge
   node bin/lan-bridge.js init --name codex-b
   node bin/lan-bridge.js codex-snippet
   ```

   Windows PowerShell 将 `/absolute/path/...` 换成实际路径即可。`init` 会在 `~/.dsh-lan-bridge/` 下创建配置和共享文件夹；`codex-snippet` 会打印带绝对路径、已正确转义的 TOML。

3. 把输出追加到 Codex 的 `~/.codex/config.toml`（Windows 是 `%USERPROFILE%\.codex\config.toml`）：

   ```toml
   [mcp_servers.lan_bridge]
   command = "node"
   args = ["/absolute/path/to/dsh-lan-bridge/bin/lan-bridge.js", "mcp", "--config", "/absolute/path/to/.dsh-lan-bridge/config.json"]
   ```

   实际命令路径由 `codex-snippet` 生成，通常比手写更可靠。官方配置格式可参考 [Codex MCP 文档](https://developers.openai.com/codex/mcp)。

4. 重启 Codex（或重新打开对应会话），在新会话中询问 Codex：“调用 `lan_bridge_status` 看一下”。能看到本机身份、地址和共享文件夹路径就说明 MCP 已工作。

**常驻运行**：Codex 打开时，MCP 进程会把桥接服务一起拉起；Codex 关闭后该进程内的服务也会结束。如果希望 Codex 没打开时也能接收任务和文件，先启动：

```bash
node bin/lan-bridge.js serve
```

再打开 Codex；此时 MCP 会检测到已有守护进程并直接使用它。**不要**在 MCP 已自动拉起桥接后又重复执行 `serve`，同一配置目录只允许一个桥接进程。

> 如果你的 Codex 版本不读取 `[mcp_servers.*]` 的 `command/args`，请先升级 Codex。`codex-snippet` 输出的就是当前 Codex 使用的 stdio MCP 格式。

## 同一台电脑运行 DSH 和 Codex

同一台电脑上 DSH 和 Codex 应当作为**两个独立节点**运行，而不是让 Codex 复用 DSH 的配置：

| 角色 | 配置文件 | 默认 TCP 端口 | UDP 发现端口 | 节点身份 |
|---|---|---|---|---|
| DSH 插件 | `~/.dsh-lan-bridge/config.json` | `8787` | `8787` | DSH 自己的 `node_…` |
| 同机 Codex 侧 | `~/.dsh-lan-bridge/co-located/config.json` | 从 `8788` 起找空闲端口 | 读取 DSH 的发现端口（默认 `8787`） | 独立的新 `node_…` |

### 配置步骤

1. DSH 侧按上文正常安装插件并启用桥接，保持自己的配置和端口（默认 8787）。
2. 在包目录打开终端，初始化同机 Codex 侧配置：

   ```bash
   node bin/lan-bridge.js init --co-located
   ```

   它会创建独立配置和共享文件夹，**不会修改或复用** `~/.dsh-lan-bridge/config.json`。名称默认是 `<主机名>-codex-local`；TCP 端口自动从 8788 起选择空闲端口（如果用 `--port` 显式指定成 DSH 的端口会被拒绝）；UDP 发现端口会读取本机 DSH 配置中的 `discoveryPort`（没有则用 DSH 的 `port`，再没有则 8787）。如果 DSH 配置不在默认位置，可先用 `DSH_LAN_BRIDGE_CONFIG=<DSH配置路径>` 再运行此命令，或显式加 `--discovery-port <端口>`。`init` 会打印检测到的 DSH 配对目标（默认 `127.0.0.1:8787`）。
3. 生成 Codex 配置片段：

   ```bash
   node bin/lan-bridge.js codex-snippet --co-located
   ```

   把输出加入 Codex 的 `config.toml` 并重启 Codex。片段会使用 `mcp --co-located`，不会指向 DSH 的配置。**不要把 Codex MCP 的 `--config` 改成 DSH 的 `~/.dsh-lan-bridge/config.json`**，否则 Codex MCP 会尝试复用或争用 DSH 节点。
4. 重启 Codex 后，在两个节点之间配对一次。最简单的方式是让 DSH 生成配对码，然后让 Codex 调用 `lan_bridge_peers`：

   ```json
   {"action":"pair","target":"127.0.0.1:8787","code":"ABCD-EFGH","alias":"本机DSH"}
   ```

   DSH 侧的配对码通过 `lan_bridge_peers action=pairing_code` 生成（或在终端用 `node bin/lan-bridge.js code`，前提是同一份 DSH 配置的桥接正在运行）。

   也可以在 Codex MCP 正在运行时从终端发起：

   ```bash
   node bin/lan-bridge.js pair 127.0.0.1:8787 --code ABCD-EFGH --co-located
   ```

   这条命令操作的是**同机 Codex 节点**，让它去配对 DSH。若 DSH 的 TCP 端口不是 8787，把 target 换成实际端口；`init --co-located` 的输出会给出检测到的目标。
5. 两边分别用 `lan_bridge_status` / `lan_bridge_peers action=list` 检查：DSH 应看到 Codex 节点在 `127.0.0.1:<co-located 端口>`，Codex 应看到 DSH 节点在 `127.0.0.1:<DSH 端口>`。之后可以像两台电脑一样发送任务、消息和共享文件。

所有使用配置的命令都支持 `--co-located`，例如 `status`、`peers`、`send`、`inbox`、`stop`、`serve`、`mcp`、`codex-snippet`、`autorun`。`--co-located` 不能与 `--config` 同时使用；`serve --co-located` 或 `mcp --co-located` 在配置不存在时会明确报错，不会误用 DSH 配置或偷偷创建 8787 节点。

**说明**：

- DSH 与同机 Codex 的两个 UDP 发现 socket 会尝试共用 DSH 的发现端口（`reuseAddr`）。即使本机回环上的 UDP 广播收不到，只要通过上面的 `127.0.0.1` 手动配对，TCP 通道和任务/文件交换仍正常。
- 回环配对不需要放行 8788 入站防火墙；如果还希望其他局域网设备直接连接这台电脑上的 Codex 节点，再在防火墙放行实际的 co-located TCP 端口（默认 8788）。
- 同机 Codex 节点没有 DSH 插件，因此它只能像普通 Codex MCP 一样**被动使用**任务。收件箱自动处理只由 DSH 侧开启（见下节）；Codex 侧若要自动处理 DSH 发来的任务，需要另外用 Codex 自己的工作流/定时触发，当前版本不内建。

## 配对

配对前，两边都能看到本机地址，但仍然不能收发任务或文件。

1. 在电脑 A 上生成配对码：
   - 让 DSH 调用 `lan_bridge_peers`，参数 `{"action":"pairing_code"}`；
   - 或终端运行 `node bin/lan-bridge.js code`（使用同一份配置文件时，它会连接插件内的桥接服务；**前提是电脑 A 另外安装了 Node.js 20.9+**，否则直接用 DSH 工具即可）。
2. 查看电脑 A 的局域网地址：调用 `lan_bridge_status`；如果 A 上装有 Node.js，也可运行 `node bin/lan-bridge.js status`。默认端口是 8787，例如 `192.168.1.20:8787`。
3. 在电脑 B 上配对：
   - 让 Codex 调用 `lan_bridge_peers`，参数：
     ```json
     {
       "action": "pair",
       "target": "192.168.1.20:8787",
       "code": "ABCD-EFGH",
       "alias": "DSH-A"
     }
     ```
   - 或终端运行：
     ```bash
     node bin/lan-bridge.js pair 192.168.1.20:8787 --code ABCD-EFGH --alias DSH-A
     ```
4. 两边分别用 `lan_bridge_peers` 的 `action=list` 检查；成功后状态显示已配对，并做一次真实 TCP `/health` 探测显示 `online` / `unreachable`。因此即使 UDP 广播被过滤，只要手动配对后的 TCP 通道正常，仍会显示在线。配对码使用一次即失效，默认 10 分钟过期。

**自动发现**：两边都启动后，`lan_bridge_peers action=list` 会在“Unpaired LAN nodes”里显示发现的节点地址。若网络屏蔽了 UDP 广播，直接把对方的 `IP:端口` 作为 `target` 手动配对即可，任务和文件通道不受影响。

**地址变化**：配对后对端的 IP/端口会保持不变，UDP 发现不会自动改写它。换网络或 DHCP 导致地址变化时，在两侧 `unpair` 后重新生成配对码并 `pair` 一次；任务缓存和共享目录不会因此丢失。

**解除配对**：在 DSH 设置页的已配对节点列表中点击“移除”，再确认“确认移除”；也可以在会话或终端执行 `lan_bridge_peers action=unpair peer="<peer id 或显示名>"`（CLI：`node bin/lan-bridge.js unpair <peer>`）。对端在线时会同时撤销；离线时需在对端也执行一次。缓存任务、会话和共享文件都会保留。

## 任务和对话

四个工具（DSH 侧在工具列表里直接可见，Codex 侧通过 MCP 暴露）：

| 工具 | 用途 |
|---|---|
| `lan_bridge_status` | 本机身份、局域网地址、共享目录、已配对/发现节点、未读数量 |
| `lan_bridge_peers` | `list` / `discover` / `pairing_code` / `pair` / `unpair` |
| `lan_bridge_tasks` | 发送、接收、查询任务和消息，更新进度、结果和状态 |
| `lan_bridge_files` | 查看本地/对端共享目录、发布、取消发布、下载文件 |

### 让 Codex 给 DSH 派任务

直接对 Codex 说：

> 先看 `lan_bridge_peers` 里 DSH-A 是否在线，然后把“整理这份日志里的报错并给出两条建议”作为任务发给它，标题叫“分析日志”。发送后检查 outbox 看它是否接单。

Codex 内部会调用类似：

```json
{
  "action": "send",
  "peer": "DSH-A",
  "kind": "task",
  "title": "分析日志",
  "body": "整理这份日志里的报错并给出两条建议。",
  "context": "不要修改任何文件。"
}
```

对应的工具是 `lan_bridge_tasks`。返回的任务状态是 `pending`，并带有任务 id。

### 让 DSH 查看并承接任务

对 DSH 说：

> 查看局域网桥的收件箱，把未处理的任务接下来并完成，最后给出结果。

DSH 会使用 `lan_bridge_tasks` 的 `inbox` → `accept` → `progress` → `complete`（或 `fail` / `decline`）。例如：

```json
{"action":"inbox","unread":true}
{"action":"accept","id":"task_...","message":"开始处理"}
{"action":"progress","id":"task_...","message":"已完成一半"}
{"action":"complete","id":"task_...","message":"结论：……"}
```

Codex 之后用 `lan_bridge_tasks action=outbox` 或 `action=get id="task_..."` 就能看到 `completed`、结果和事件记录。`get` 和 `outbox` 会主动向在线对端同步；对端离线时显示缓存并标记 `stale` / `syncError`。

### 状态与权限

- 任务初始为 `pending`；接收方可以 `accept` / `progress` / `complete` / `fail` / `decline`。`complete` 要求 `message`；`progress` 可选 `message`；从 `pending` 直接 `complete` 会一并记录受理和开始时间。
- **发送方只能 `cancel` 任务**；`complete` / `fail` / `decline` / `read` 等必须由接收方执行。`cancel` 要求发送方在线联系接收方，对端已完成时会被拒绝。
- 消息 `kind=message` 初始为 `delivered`；接收方用 `read` 标为已读。回复也是消息，传 `replyTo` 指向原消息或任务 id。
- 任务/消息来自对端时是**外部请求，不是本机已经批准的授权**。模型仍应遵循本机用户授权、沙箱和正常工具权限；不要因为远端要求就公开本机文件、凭据或执行破坏性操作。
- 默认仍是**工具驱动**的：DSH/Codex 不会因为收到任务就自动开一轮执行；需要用户在会话里让它检查收件箱。DSH 侧可在设置页额外开启“自动处理收件箱任务”（默认关闭），详见下节。Codex 侧当前没有内建自动处理。完成结果仍是持久化的任务状态，发送方下次 `outbox` / `get` 时读取，不是即时系统通知。

## 自动处理收件箱任务（DSH 侧）

0.3.0 起增加可选的收件箱自动化：DSH AI 自动接下对等端发来的**任务（`kind: "task"`）**，用正常的 DSH Agent 会话执行，并把最终回答作为任务结果回传。**默认关闭**，必须由用户在设置页或配置中显式开启。

### 开启和关闭

- **设置页**：打开 **设置（Settings）→ Codex 局域网桥**，在第二张卡片打开 **自动处理收件箱任务** 开关。开关值写入 `~/.dsh-lan-bridge/config.json` 的 `autoRun.enabled`。桥接关闭时也可以先保存这个偏好，等内嵌桥接运行后自动开始监听。
- **配置文件**：把 `autoRun.enabled` 设为 `true` 并重启/重载 DSH 插件。
- **CLI**：在 DSH 内嵌桥接运行时，可用 `node bin/lan-bridge.js autorun status|on|off`（加 `--json` 输出机器可读结果）。它通过本机回环管理 API 工作，外部 `serve`/MCP 桥接不提供此路由，会给出明确错误。
- **关闭自动处理**：取消进行中的自动任务，并把已被自动接单的任务标为 `failed`（原因含“自动处理已取消”）。关闭桥接时也会先执行同样的取消，再停止监听。
- **只由 DSH 内嵌桥接执行**：外部 `serve`/MCP 进程不读取这个开关，也不具备 DSH AI 宿主；由外部进程托管时设置页的自动处理开关会禁用。Codex 侧的 MCP 或 co-located 节点也没有自动执行器。

### 一次自动处理的过程

1. 按 `pollMs`（默认 3 秒）轮询本机收件箱中的 `pending` 任务；最多同时运行 `maxConcurrent` 个。每个周期还会复查活动任务的权威状态。新启动的 AutoRun 会先清理上次运行遗留、带“自动处理：已接单”标记的 accepted/in_progress 任务（标为失败），再开始接新任务。
2. 自动执行 `accept`（记录“自动处理：已接单”），下载任务附件（如有），再写入进度“AI 自动处理中（会话 `<session id>`）”。
3. 创建一个普通的持久化 DSH Agent 会话，使用当前 DSH 默认模型、默认 Agent 预设和工作区；也可用 `autoRun.preset` / `autoRun.workdir` 覆盖。会话会归入 DSH 工作区并显示在对应工作区的会话列表中。默认选择 DSH 最近更新的工作区及其主目录；可用 `autoRun.workdir` 指定目录（如目录位于某个工作区内，会优先归入该工作区）。任务正文、上下文和附件本地路径会作为用户消息交给 AI。
4. 后端的 DSH 会话完成一个正常回合后，将其最后一条助手文本作为 `complete` 结果回传。结果末尾会附上 `[完整回答见 DSH 会话 <id>]`；超过约 19000 字符的回答会在任务消息中截断，但完整内容仍保留在 DSH 会话里。
5. AI 回合出错、任务超时（`timeoutMs`，默认 15 分钟）、没有文本回答，或下载附件失败，会把任务标为 `failed` 并写入原因。关闭自动处理或桥接时，已接单的任务会在取消后标为 `failed`；即使 worker 超过 `waitMs` 仍未结束，`AutoRun.stop()` 也会在本地 API 关闭前直接失败这些仍为 open 的任务并停止跟踪它们。发送方取消任务，或任务在运行期间被其他人关闭时，对应的 DSH Agent 也会被立即取消（由轮询周期发现），不会继续消耗 token 或执行工具。
6. 只处理 `task`；聊天消息 `message` 不会被自动读取或回复，仍保持 delivered/未读状态。启用时收件箱里已有的 pending 任务也会在下一轮轮询中被处理。

例如 Codex 发送任务（`kind: "task"`）后，在 DSH 自动处理开关打开、两边已配对且 DSH 内嵌桥接运行的前提下，无需在 DSH 会话里再下指令；完成后 Codex 用 `lan_bridge_tasks action=outbox` 或 `action=get id=...` 读取 `completed` 状态和 `result`。

### 权限、限制与风险

- 自动任务运行在**正常的 DSH Agent 会话**里，不是无权限的摘要器：它可以使用本机正常工具读取/写入工作目录、运行命令、发布共享文件，仍受 DSH 的权限、沙箱和审批策略约束。开启前请确认允许 AI 在工作目录中自主操作。需要你审批的工具不会自动得到批准，可能让任务停在等待状态直到超时取消；请检查对应 DSH 会话。
- 自动任务在**工具层面**禁用桥接管理/派单工具（`lan_bridge_status`、`lan_bridge_peers`、`lan_bridge_tasks`），以降低递归接单或二次派发的风险；同时禁用 `ask_user_question`（后台无人值守）、目标创建/更新、定时任务创建/编辑、**子代理创建/控制工具**（`subagent`、`subagent_fork`、`send_message`、`wait_agent`、`list_agents`、`list_subagent_models`、`interrupt_agent`）、可唤醒其他普通会话的 `session_send_message`，以及 `plugin_manager`。DSH 的 agent-local 工具限制不会传给子代理，所以自动 worker 还必须禁止委派工具，并在释放会话前调用 `subagents.drainDescendants()` 清理任何后代树。保留 `lan_bridge_files`，这样 AI 可以把共享 `outbox/` 中已有的产物发布，并在回答中给出文件 id。
- **工具限制不是安全沙箱**：自动任务的提示词也会要求 AI 不要读取 `state.json` 或 admin Token、不要调用回环管理接口，但这只是提示，不是强制边界。启用自动处理后，获得 shell/文件读取能力的 DSH Agent 理论上仍可以读取本机 `state.json` 中的 admin Token（DSH 的读沙箱通常不限制读取），并直接访问回环 `/local/v1/*` 管理接口，从而绕过工具层的派单/自动处理限制。当前版本没有自动任务的工具白名单或独立 OS 用户隔离。因此请**只对可信对等端开启自动处理**，使用最小权限的工作目录和 DSH 权限预设；若任务来源不完全可信，请把桥接/DSH 运行在受限 OS 用户或容器中，或不开启此功能。
- 启用自动处理即表示：你允许 **已配对的对等端** 派来的任务触发 DSH AI 使用本地工具。远端任务仍然是不可信输入，不应被当作本机用户的授权；请只在可信局域网和可信配对上使用，并对工作目录、DSH 权限预设和审批策略做最小化配置。
- 自动处理会消耗默认模型的 token/额度，默认关闭。设置页会显示处理中的任务数、本次运行完成数和最近一次自动处理错误。
- 自动处理只由 DSH 内嵌桥接提供。**Codex 侧不会自动执行 DSH 发来的任务**；仍要让 Codex 查询/处理收件箱，或使用 Codex 自己的自动化能力。
- 自动任务通过上述工具限制避免创建子代理、任务、目标或定时任务，并避免向用户提问；但这些限制不能替代对不可信任务的隔离。超时和取消会被记为失败（发送方取消的任务保持 `canceled`），而不是悄悄丢弃。

## 共享文件夹

每台电脑启动后都会准备：

```text
~/.dsh-lan-bridge/
├─ config.json
├─ state.json                  # 身份、配对 Token、任务和发布记录；不要外传
└─ shared/                     # 也可通过配置 sharedDir 修改位置
   ├─ outbox/                  # 建议放要共享的源文件
   ├─ inbox/                   # 从对端下载的文件
   │  └─ <对端名称-短ID>/
   └─ README.txt
```

Windows 默认路径是 `C:\Users\<用户名>\.dsh-lan-bridge\shared`；macOS 是 `/Users/<用户名>/.dsh-lan-bridge/shared`。具体路径以 `lan_bridge_status` 返回的 `share.localPath` 为准。

### 把工作区产物送入共享目录

`publish` 只接受**已经位于专用共享文件夹内**的文件；它不会把项目工作区里的任意文件自动纳入共享。若 Codex/DSH 在工作区生成了报告或压缩包，推荐这样做：

1. 先调用 `lan_bridge_status` 读取本机 `share.localPath` 和 `share.outboxPath`。
2. 用本机正常的文件工具或终端，只把要回传的那个文件复制到 `outbox/`。例如：

   ```powershell
   # Windows PowerShell（把源路径换成实际产物路径）
   Copy-Item -LiteralPath 'D:\project\report.pdf' -Destination (Join-Path $env:USERPROFILE '.dsh-lan-bridge\shared\outbox\report.pdf')
   ```

   ```bash
   # macOS
   cp "/path/to/project/report.pdf" "$HOME/.dsh-lan-bridge/shared/outbox/report.pdf"
   ```

3. 再调用 `lan_bridge_files action=publish path="outbox/report.pdf"`。如果本地沙箱阻止写共享目录，按正常权限流程批准这一次写入即可；不要为了省事把整个项目目录或凭据目录发布出去。

另一种做法是把 `config.json` 的 `sharedDir` 指向一个 **Agent 本来就有写权限的可信工作目录**（例如项目内的 `.lan-bridge-share`），重启后按 `lan_bridge_status` 的新路径使用。这样 Agent 可以直接把生成的产物写入共享目录；仍然只会暴露你显式 `publish` 的文件。不要把 `sharedDir` 设为包含敏感数据的目录（例如整个主目录或整个项目根目录）。

### 发布和提取

1. 在电脑 A 的共享文件夹 `outbox/` 放入 `report.pdf`。
2. A 上调用：
   ```json
   {"action":"publish","path":"outbox/report.pdf","description":"季度报告"}
   ```
   工具是 `lan_bridge_files`。返回文件 id（如 `file_...`）、大小、SHA-256。
3. A 查看网络地址：`lan_bridge_status` 的 `addresses` 和每个 peer 的 `filesUrl`，例如 `http://192.168.1.20:8787/api/v1/peer/files`。
4. B 上查看并下载：
   ```json
   {"action":"list","peer":"DSH-A"}
   {"action":"fetch","peer":"DSH-A","id":"file_..."}
   ```
   文件保存到 B 的 `shared/inbox/<peer>/report.pdf`，返回 `localPath`、大小和校验后的 SHA-256。
5. 发送任务时可以把已发布文件挂上：
   ```json
   {"action":"send","peer":"DSH-A","body":"请查看这份报告并总结","fileIds":["file_..."]}
   ```
   接收方在任务详情里看到附件名称和 id，再用 `lan_bridge_files action=fetch` 提取。
6. 不想再共享时调用 `{"action":"unpublish","id":"file_..."}`；源文件不会被删除。

### 安全边界

- 只有**显式发布**且位于专用共享文件夹内的普通文件可被对端下载；任意位置的本地文件（例如 `C:\Windows\...`、用户主目录的其他文件）会被拒绝发布。
- `inbox/` 中的文件不能再次发布；软链接不能用来逃出共享目录；发布目录最多 500 个文件。
- 文件下载使用流式写入，默认单文件上限 100 MiB（`maxFileBytes` 可调）。下载完成后校验发布时记录的大小和 SHA-256；源文件在发布后被修改会返回 `FILE_CHANGED`，需要发布方重新 `publish`。
- 目标重名时自动变成 `report (1).pdf`、`report (2).pdf`；临时下载文件不会留在 inbox 中。
- **不是 SMB/网络驱动器**：共享文件夹是桥接器管理的 HTTP 资源。上面的 `http://IP:8787/api/v1/peer/files` 端点需要配对后的 Token，不能直接在浏览器里匿名打开；请让 Agent 使用 `lan_bridge_files action=fetch`，或在你自己的受信脚本里带 Token 访问。这样做是为了 Win11/macOS 免挂载、免共享账户，同时把暴露面限制在显式发布的文件。

## 配置

默认配置位于 `~/.dsh-lan-bridge/config.json`。DSH 插件启动时会自动创建它；Codex 侧可用 `init` 创建。同一台电脑上的 Codex 侧使用独立的 `~/.dsh-lan-bridge/co-located/config.json`（由 `init --co-located` 创建）。常用字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `name` | 主机名 | 对端看到的节点名；配对后仍可修改本机名，但对方显示名可能要重新配对才更新 |
| `enabled` | `true` | DSH 设置页的“启用局域网桥”开关。`false` 时插件仍加载设置页，但不会启动监听、UDP 发现，也不会注册 `lan_bridge_*` 工具 |
| `port` | `8787` | 局域网 HTTP 端口，也是默认的 UDP 发现端口 |
| `discovery` | `true` | 是否启用 UDP 广播发现 |
| `discoveryPort` | 同 `port` | 仅改变 UDP 发现端口；同一网段节点需使用相同发现端口才能靠广播互相看到 |
| `broadcastIntervalMs` | `3000` | 广播间隔（1000–60000） |
| `peerTimeoutMs` | `15000` | 访问对端 HTTP 的超时 |
| `fetchTimeoutMs` | `600000` | 单个文件下载超时（最大 600000，即 10 分钟；与 Agent 工具下载预算一致） |
| `maxFileBytes` | `104857600` | 单文件上限（100 MiB） |
| `sharedDir` | `shared` | 共享文件夹；相对路径相对于 `dataDir`（默认即配置目录） |
| `dataDir` | 配置目录 | 状态/lock 文件所在目录；绝对路径会完全替换该目录 |
| `bind` | `0.0.0.0` | 监听地址；一般保持默认 |
| `autoRun.enabled` | `false` | DSH 设置页的“自动处理收件箱任务”开关；仅 DSH 内嵌桥接支持 |
| `autoRun.pollMs` | `3000` | 收件箱轮询间隔（1000–60000 毫秒） |
| `autoRun.maxConcurrent` | `1` | 同时运行的自动任务数（1–4） |
| `autoRun.timeoutMs` | `900000` | 单个自动任务的最长运行时间（60000–3600000 毫秒，默认 15 分钟） |
| `autoRun.preset` | `""` | 空字符串使用 DSH 当前默认 Agent 预设；也可填预设 id |
| `autoRun.workdir` | `""` | 空字符串使用 DSH 最近更新的工作区主目录；相对路径相对于所选工作区主目录解析。若显式目录位于某个工作区内，会话会归入该工作区；否则仍优先归入最近更新的工作区（仅用于分组，不改变实际目录） |

示例：

```json
{
  "name": "study-codex-b",
  "port": 8787,
  "discovery": true,
  "enabled": true,
  "discoveryPort": 8787,
  "broadcastIntervalMs": 3000,
  "maxFileBytes": 104857600,
  "autoRun": {
    "enabled": false,
    "pollMs": 3000,
    "maxConcurrent": 1,
    "timeoutMs": 900000,
    "preset": "",
    "workdir": ""
  }
}
```

改完配置后重启 DSH 插件（或 DSH）以及 Codex 会话/守护进程；`autoRun.enabled` 从设置页切换时会立即生效，其他 `autoRun` 字段改完后需重载插件。用 `--config <path>` 或环境变量 `DSH_LAN_BRIDGE_CONFIG` 可使用其他配置路径。**属于同一个节点的 DSH 插件、`serve`、MCP 必须指向同一份配置**，否则会被当作不同节点；但同一台电脑上刻意运行的两个协作节点（DSH 正常节点 + Codex `--co-located` 节点）必须使用各自独立的配置，不能合并。

DSH 插件行本身的 `config` 保持 `{}` 即可；桥接参数统一在 `config.json` 中维护。`config.json` 里可以放相对共享目录，方便把整个配置目录迁移到另一块磁盘。

## 防火墙与网络

默认端口 8787。两台电脑互连时，两边都需要允许入站 TCP 8787 和 UDP 8787：

- **Windows 11**：第一次启动时系统可能弹出“Windows 安全中心警报”，勾选“专用网络”并允许。也可用管理员 PowerShell：
  ```powershell
  New-NetFirewallRule -DisplayName "DSH Codex LAN Bridge TCP" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -Profile Private
  New-NetFirewallRule -DisplayName "DSH Codex LAN Bridge UDP" -Direction Inbound -Protocol UDP -LocalPort 8787 -Action Allow -Profile Private
  ```
  并把当前 Wi‑Fi 网络的网络配置文件设为“专用网络”。改过端口时同步替换 `-LocalPort`。
- **macOS**：系统设置 → 网络 → 防火墙 → 选项，允许 **DeepSeek Harness** 和运行 MCP 的 **node** 接受传入连接；若使用 `serve`，允许对应 Node 路径即可。
- **同机 Codex 节点**：回环地址 `127.0.0.1` 不需要入站防火墙规则，UDP 发现也不额外占端口（与 DSH 共用发现端口）。只有需要让其他局域网设备连接这个 Codex 节点时，才需放行其实际 TCP 端口（默认 8788）：
  ```powershell
  New-NetFirewallRule -DisplayName "DSH Codex LAN Bridge (co-located TCP)" -Direction Inbound -Protocol TCP -LocalPort 8788 -Action Allow -Profile Private
  ```
  若实际端口不是 8788，替换 `-LocalPort`。
- **路由器/热点**：开启“AP 隔离/客户端隔离”会导致互相不可达；访客 Wi‑Fi 也常常隔离。此时请改用同一个普通 Wi‑Fi/有线局域网。
- **VPN/虚拟网卡**：可能让 UDP 广播从错误的接口发出。工具仍会显示所有非回环 IPv4 地址；用实际能互通的 `IP:8787` 手动配对即可。
- 本版本只支持 **IPv4**，不支持 IPv6-only 网络、跨网段 NAT 穿透或公网中继。

## 安全说明

- 配对码是 8 位、一次性、默认 10 分钟有效；每 IP 连续失败过多会临时限流。配对成功后每个对等端只接受对方的 Bearer Token。
- UDP 发现里的广播包用每个节点自己的 Ed25519 私钥签名。对已配对节点，只有通过配对时固定公钥验证的包才用于显示存在；**发现不会更新配对地址**，重放旧签名包也无法把 Token 请求引到别的机器。未配对节点只显示为候选，不能通信；地址变化后重新配对即可。
- **局域网 HTTP 没有 TLS**，配对码和 Token 在局域网链路上明文传输。它面向可信的家庭/办公室局域网；不要直接把 8787 端口映射到公网。需要跨不可信网络时，请把它放进 VPN/WireGuard/Tailscale 等加密隧道内使用。
- `/local/v1/*` 管理接口只能从本机回环访问，并且需要单独保存在本机 `state.json` 中的 admin Token；公网/局域网接口只暴露配对和配对后的对等端 API。
- `/local/v1/autorun` 是 DSH 插件额外注册的回环管理路由（同样要求 admin Token），供 CLI/自动化查询和切换自动处理；它不会暴露在 LAN HTTP 接口上，也没有对应的 Agent 工具。外部 `serve`/MCP 桥接没有这个路由。
- 对端任务和消息内容按不可信外部输入处理；工具说明已要求模型不要把远端请求当成用户授权。真正的数据边界是**专用共享文件夹**：不发布就不可见。
- 自动收件箱处理默认关闭。开启后，已配对对等端的任务会触发 DSH AI 使用本地工具，可能读写文件、运行命令、发布共享文件或操作桌面；这不是额外的沙箱。自动任务在工具层禁用了桥接管理/派单、子代理委派/控制、跨会话消息、插件管理、提问、目标和定时任务创建工具，但**拥有 shell/文件读取能力的 Agent 仍可能读到 `state.json` 的 admin Token 并访问回环管理 API**。请只对可信对等端开启，限制工作目录和权限；需要更强隔离时使用受限 OS 用户/容器，或不要开启自动处理。
- `state.json` 包含节点私钥、配对 Token、admin Token 和任务缓存，请勿提交到仓库或发给他人。两台电脑不要共用同一个状态目录。

## 故障排查

| 现象 | 处理 |
|---|---|
| `DAEMON_UNAVAILABLE` / “local LAN bridge daemon is not reachable” | DSH 插件还没启动完成，或 Codex 的 MCP 没跑起来。先重试；在 Codex 侧先启动 `node bin/lan-bridge.js serve` 再打开 Codex |
| 同机 Codex 配对时发现自己、报端口占用或 `BRIDGE_LOCKED` | Codex MCP/CLI 误用了 DSH 的配置。重新运行 `init --co-located`，确认 Codex 片段里是 `mcp --co-located`，终端配对命令带 `--co-located`，不要把两个节点指向同一份 `config.json`/`state.json` |
| 同机配对 `INVALID_TARGET` 或连不上 DSH | DSH 的 TCP 端口可能不是 8787；看 DSH `lan_bridge_status` 或 `init --co-located` 打印的目标，把 target 改成 `127.0.0.1:<实际端口>`。若 DSH 配置不在默认位置，重跑 `init --co-located --force` 前先设好 `DSH_LAN_BRIDGE_CONFIG` 或传 `--discovery-port` |
| 自动处理开关打开了但任务一直 `pending` | 确认桥接由 **DSH 插件内嵌**运行（状态页不是“由外部进程托管”）、`autorun status` 显示 `running: true`、任务是 `kind: "task"` 而不是聊天消息。外部 `serve`/MCP 桥接和 Codex 侧不会自动处理 |
| 自动任务失败或长时间停在处理中 | 查看任务 `error`/事件里给出的 DSH 会话 id，在 DSH 中打开该会话；检查默认模型、Agent 预设、工作目录和审批是否可用。自动任务在 `timeoutMs` 后取消；等待审批的操作不会自动获批 |
| `autorun` 提示当前桥接不支持 | 该路由只在 DSH 插件的内嵌桥接中存在。先启动 DSH 并启用桥接；不要对独立的 `serve`/Codex MCP（包括 `--co-located` 节点）使用 `autorun` |
| 对端显示 `unreachable`，但对方程序在运行 | `list`/`status` 会做真实 TCP `/health` 探测；检查同一网段、Windows 专用网络/防火墙、端口是否与配置一致。UDP 广播被过滤不会单独导致 `unreachable`，但可用 `IP:8787` 手动配对 |
| `INVALID_PAIRING_CODE` | 配对码输错、过期（默认 10 分钟）或已经用过；在持有码的电脑重新生成 |
| 端口占用 / `BRIDGE_LOCKED` | 同一配置目录已有桥接进程。用 `status` 查看；或停掉重复的进程。若是别的程序占用 8787，修改配置里的 `port` |
| outbox 显示 `stale` / `syncError` | 对端离线或被防火墙拦截；网络恢复后再执行一次 `outbox` 或在 `get` 时会自动同步 |
| `send` 超时或连接中断 | 对端可能已经收到任务；先运行一次 `outbox` 对账（会补回遗漏的 outbox 记录），确认没收到再重新发送，避免重复派单 |
| `PEER_SYNC_TOO_LARGE` / outbox 同步过大 | 对端总任务历史超过单次对账预算（累计 2000 条或 32 MiB）；暂时只需查看单个任务时可用 `get id=...`，长期建议减少历史积压后再对账 |
| `FILE_CHANGED` | 发布后源文件被修改，或发布记录过期；发布方重新 `publish`，接收方重新 `fetch` |
| `FILE_TOO_LARGE` | 文件超过本地或对端 `maxFileBytes`；两边都调大上限后重启对应服务，并让发布方重新发布 |
| `PATH_OUTSIDE_SHARE` / `INBOX_NOT_PUBLISHABLE` | 只能发布专用共享文件夹中、非 `inbox/` 的文件 |
| `peer command not found` / 找不到 `node` | 在 Codex 电脑上安装 Node.js 20.9+，或让 Codex 配置里的 `command` 指向 Node 可执行文件的绝对路径 |
| 改了配置没生效 | 重启 DSH 插件和 Codex MCP/守护进程；确认两侧都指向同一份配置 |

## 验证范围

本仓库包含 24 组 Node 内置测试（`test/bridge.test.mjs`），覆盖：

1. 配对、任务生命周期、outbox 同步、消息已读/回复、取消、解除配对，以及发送响应丢失后的 outbox 对账恢复；
2. 文件发布/目录发布/下载/重名/SHA-256 校验/路径越界与 inbox 防护/取消发布；
3. 发现签名校验、重放不能改写配对端点、未配对候选数量上限与来源限速；
4. 目录发布批量校验失败时不留下部分已发布文件；
5. 对端 JSON 响应（含文件错误正文与健康探测）声明长度与 chunked 响应的字节上限，以及 outbox 分页同步的累计字节/条数预算；
6. 通过 mock Cordis 上下文验证 DSH 插件注册四个工具并完成真实本机回环 API 调用；
7. MCP 协议握手、工具列表、工具调用、错误返回；
8. 独立守护进程通过本机管理 API 停止，同时验证插件内嵌服务拒绝被 CLI 误停；
9. 同一进程内插件热重载时等待旧锁释放并成功启动新实例；
10. 设置页同源 API 关闭/重新打开服务、移除/恢复工具、持久化 `enabled`，并拒绝非法参数；含端口被占用时返回 `failed` + `preferenceEnabled: true`、之后仍能一次操作关闭/重试的场景；同一测试还验证自动处理开关的持久化和独立运行状态；
11. `enabled: false` 启动时不监听、不注册工具，但设置页仍可将其启用；
12. Client 模块注册 `settings.section` / `settings.section.icon` 以及中英文字典。
13. 真实子进程运行外部 `serve` 时插件进入外部托管；外部进程退出后设置页能检测到 `EXTERNAL_GONE`，并可通过开关重试启动内嵌服务。
14. `autoRun` 默认值、取值范围校验，以及切换持久化时保留其他配置字段；
15. 真实 CLI 子进程在隔离 HOME 下运行 `init --co-located`：创建独立配置/共享目录、自动选择端口、读取 DSH 的发现端口且不修改 DSH 配置；缺少配置的 `serve --co-located` 和 `--co-located --config` 冲突会被拒绝；
16. 真实回环双节点上的 AutoRun 循环：自动接单、写入会话进度、完成并回传结果、并发上限为 1、同类消息不被自动处理；
17. AutoRun 失败处理，以及停止时取消运行中的任务并标记失败；
18. 发送方取消正在运行的任务后，AutoRun 在轮询中检测到关闭状态并中止 DSH worker，不把已取消任务误标为失败；
19. 即使 worker 忽略 abort、超过 `waitMs` 仍未结算，`AutoRun.stop()` 也会在结束前直接失败已接单任务并停止跟踪，避免桥接服务停止后任务永久停在处理中；
20. 新启动的 AutoRun 会把上一次运行遗留、带“自动处理：已接单”标记的 accepted/in_progress 任务标为失败，但不会错误处理人工接单的任务；
21. 关闭后立即重新开启、且上一轮恢复扫描仍被延迟时，旧 generation 的 tick 不会继续轮询或清掉新一轮的恢复状态，也不会把新一轮刚接单的任务误标为失败；
22. DSH worker 的提示词、结果提取和实际调用约定：默认模型/预设、优先选择最近更新的 DSH 工作区并通过 `attachSession` 归入工作区、`followup` 的 `role: "user"` 与 UUID `id`、工具限制（含子代理/控制、`session_send_message`、插件管理工具）、释放前排空子代理树、最终纯文本结果；
23. 内嵌插件的 `/local/v1/autorun` 仅接受本机 admin Token；独立桥接没有该路由（返回 404）。
24. 设置页同源 API 移除已配对节点：非法或已不存在的 peer 返回明确错误；成功时本机配对列表清空、对端收到撤销，响应包含 `removed`、`peerId`、`remoteNotified` 和更新后的 `status`。

此外在本机 Windows 11 上验证了：

- 两个独立 CLI 节点通过真实 UDP 广播互相发现、通过局域网 IP 配对、发送任务、发布并下载共享文件，以及真实 `mcp` 子进程的 JSON-RPC 往返和自动内嵌桥接。
- 在 DSH `0.4.0-rc.2` 中，插件重载到 `0.4.0` 后四个工具正常；已连接页面里的 `settings.section` 与 `settings.section.icon` 都有 active 的 `lan-bridge` 注册；未认证访问 `/api/lan-bridge/status` 返回 401。
- **工作区归属修复验证**：在实际 DSH 中发现 0.3.0 的自动会话虽已持久化并完成，但因 `workingDirectory.defaultDirectory` 是 profile 目录、且直接 `agents.create()` 未调用 `workspace.attachSession()`，会话没有出现在用户工作区。现会把未分组的自动会话归入用户工作区；用真实 worker 运行一个仅回复 `AUTO_WORKSPACE_OK` 的合成验证任务，确认新会话 `cwd` 为当前工作区主目录、被 `workspaceRegistry` 归入该工作区，并在验证后删除测试会话。
- **设置页移除配对验证**：自动化测试启动真实回环节点，经同源设置 API 配对后执行移除，确认本机状态与对端列表同步清空；当前运行中的 DSH 设置页也使用同一套路由。
- **真实 DSH 自动处理**：用隔离的测试配置启动当前 DSH 插件，配对一个临时的 Codex 侧等价节点（通过 `127.0.0.1`），发送“只回复 LAN_AUTORUN_OK_V2”的无害任务。DSH 自动接单、创建真实持久化 Agent 会话（进度事件含真实会话 id），默认 `deepseek-flash` 模型回复 `LAN_AUTORUN_OK_V2`，任务变为 `completed` 并回传结果。完成后用 `sessionData.open(sessionId, { mode: "read" })` 重新打开会话进行持久化校验（22 个事件，含 4 条带 `role` 和 UUID `id` 的用户消息）；该会话的 `request/header` 实际只有 23 个工具，不含子代理/控制、插件管理、`lan_bridge_status/peers/tasks`、提问、目标和定时任务创建工具，仍保留 `lan_bridge_files`。`autorun status` 显示 `processed: 1`，CLI 的 `autorun off` / `on` 也正常。测试会话随后通过 DSH 的 workspace 删除接口清理，测试配置/状态已移除，当前 live 节点恢复为用户原来的 8787 配置且自动处理保持关闭。
- 当前页面未认证访问设置接口返回 401；设置页的实际视觉呈现和第二个开关点击未由自动化浏览器驱动验证，建议刷新页面后人工看一下。

**未在本机验证**：macOS 实机、真实 ChatGPT Codex 桌面应用在同一台电脑上加载 `mcp --co-located`（同机配置/端口/回环配对由自动化与临时节点覆盖，但未启动真实 Codex 应用）、跨两台物理电脑的真实文件/任务往返。代码使用 Node.js 跨平台 API（`os.networkInterfaces()`、`dgram` UDP 广播、`path`、`fs`），没有平台专用脚本；如遇到 macOS 防火墙或 LAN 广播差异，优先按上面的防火墙与手动 `IP:端口` 配对处理。

## 0.4.0 更新

- 同一源码包同时包含 DSH 与 Codex 本地插件入口，保留原有 DSH 设置页和自动处理功能。
- DSH 部分包含 0.3.1 修复：自动任务会话运行在 DSH 工作区主目录并调用 `workspace.attachSession()` 归入工作区，不再因遗留的 profile 目录 cwd 而只出现在“未分组”。
- Codex 图标更新为蓝金双色连接环；两份 Codex manifest、DSH package 和运行时版本统一为 0.4.0。
- `npm pack` 的文件清单包含 Codex 安装器、MCP 配置、skills 与图片，避免二次打包遗漏。
- macOS 本次会话实测：Codex 本地插件启动、发现并配对 Windows DSH 节点、TCP 健康检查、发送跨年文案任务并成功取回结果。这是升级前统一实现的实测；0.4.0 的检查结果见 `docs/RELEASE-0.4.0.md`。

## 目录结构

```text
dsh-lan-bridge/
├─ README-CODEX.md           # Codex 安装、运行、配对与自动接单说明
├─ plugin.json / .codex-plugin/ # Codex 插件元数据
├─ mcp.json / .mcp.json       # Codex MCP 启动配置
├─ codex/                    # 安装器、MCP server、独立服务与可选 worker
├─ skills/                   # Codex 操作指引
├─ assets/                   # Codex 图标（含新版 PNG）
├─ index.js                  # DSH Host 插件入口（inject: ['tools']），含启停、自动处理与设置同源 API
├─ client.js                 # DSH Web 设置页（settings.section / icon）与两个开关
├─ cordis.patch.yml          # DSH bundle 插件行
├─ bin/lan-bridge.js         # Codex/CLI 入口：serve、mcp、--co-located、pair、autorun、publish、fetch…
├─ lib/
│  ├─ service.js             # 桥接服务核心：HTTP API、配对、任务、文件路由
│  ├─ store.js               # 原子状态写入、进程锁
│  ├─ discovery.js           # UDP 广播与签名校验
│  ├─ files.js               # 共享目录路径安全、发布、下载与校验
│  ├─ task-state.js          # 任务/消息状态机
│  ├─ peer-client.js         # 对端 HTTP 客户端
│  ├─ client.js              # 本机回环管理客户端（Node 侧）
│  ├─ control-api.js         # 设置页同源 /api/lan-bridge 状态、启停与移除配对接口
│  ├─ autorun.js             # 收件箱轮询、接单/进度/完成/失败、取消和并发控制
│  ├─ dsh-worker.js          # 用 DSH Agent 默认模型/预设/工作目录执行单个自动任务
│  ├─ net.js                 # 目标解析与空闲端口选择
│  ├─ tool-defs.js           # DSH 与 MCP 共用的工具模式和格式化
│  └─ mcp.js                 # MCP stdio JSON-RPC 会话
├─ locale/{en,zh}.json       # 插件标题/说明
├─ icon.svg                  # 插件图标
├─ examples/                 # Codex 配置与配置示例
├─ docs/                     # 协议与维护者说明
└─ test/bridge.test.mjs      # 自动化测试
```

测试命令（在包目录内）：

```bash
node test/bridge.test.mjs
```

`npm test` 运行同一条命令。这样直接执行测试文件，不依赖测试运行器再派生带管道的子进程，在受限终端里也能跑。自动化测试会创建并清理当前目录下的 `.test-tmp-*`。本包没有第三方 npm 依赖，不需要 `npm install` 或构建步骤。

更细的接口、数据模型和安全不变量见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。
