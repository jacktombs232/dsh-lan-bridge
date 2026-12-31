# DSH ↔ Codex 统一插件包 0.4.0

一个目录同时保留 DeepSeek Harness 插件与 Codex 本地插件。DSH 部分沿用 0.3.1（含自动任务会话归入 DSH 工作区的修复），新增的 Codex 代码全部通过独立入口加载。

继承 Codex 0.3.1 的兼容修复：针对旧版宿主读取 .mcp.json 时不展开 PLUGIN_ROOT 的问题，兼容清单使用相对 cwd 和脚本路径；portable mcp.json 继续使用标准占位符。

| 安装端 | 识别文件与入口 | 会启动的功能 |
| --- | --- | --- |
| DeepSeek Harness | package.json → index.js；cordis.patch.yml；client.js | 原版 DSH 设置页、桥接工具和可选 DSH 自动执行 |
| Codex | plugin.json / .codex-plugin/plugin.json → mcp.json / .mcp.json → codex/server.mjs | Codex MCP 工具和可选 Codex 自动执行 |

安装 DSH 不执行 codex/install.mjs，不注册 Codex 插件。安装 Codex 不导入 index.js、client.js、lib/autorun.js 或 lib/dsh-worker.js，不创建 DSH 设置页。双方复用 lib 中的通信协议，运行时节点与收件箱独立。

## 安装 DSH 端

直接把本统一 ZIP 交给 DSH 原来的本地插件安装入口，按原版 README.md 启用。DSH 只识别自己的 package.json 与入口；新增 Codex 文件不在 DSH 模块依赖图中。没有 npm postinstall 脚本。

DSH 端依赖和自动执行设置保持原版要求。若使用 npm pack，0.4.0 的 package.json files 列表同时包含 DSH 与 Codex 内容；统一 ZIP 也包含两端。

## 安装 Codex 端

需要 Node.js 20.9+，以及终端里可运行的 Codex CLI。在解压目录运行：

```sh
node codex/install.mjs
```

脚本把源码复制到用户目录的 `.codex/plugin-sources/dsh-lan-bridge-local/`，通过 `codex plugin marketplace add` 和 `codex plugin add` 安装真正的本地插件。不会修改 DSH 配置，也不会自动开启 Codex 执行器。重新打开 Codex 会话，调用 `lan_bridge_status`。本地安装不需要官方公共插件目录的发布白名单。

仅准备本地 marketplace，不安装：

```sh
node codex/install.mjs --prepare-only --marketplace-dir /绝对路径/marketplace
```

Node 不在桌面应用 PATH 时，可改用手工 MCP 配置，将 command 设置为 Node 的绝对路径，args 为本目录 `codex/server.mjs` 的绝对路径。手工 MCP 方式只提供工具，不安装随包 skill。

以前安装过 0.2.0 的独立 `lan_bridge` MCP 时，新插件不会替你删除它。确认新插件工作后，可以执行 `codex mcp remove lan_bridge` 移除旧的独立注册；该命令不会删除旧配对数据。旧版配对不自动复制到新节点，需要重新配对。

## 两端隔离与配对

- DSH 默认：`~/.dsh-lan-bridge/config.json`，TCP 8787。
- Codex 默认：`~/.dsh-lan-bridge/co-located/config.json`，TCP 8788，独立 state.json 和 shared/。
- Codex 配置路径只受 `CODEX_LAN_BRIDGE_CONFIG` 控制，忽略 `DSH_LAN_BRIDGE_CONFIG`，避免继承 DSH 环境变量后混用身份。
- TCP 端口可分别配置；两端的 UDP discoveryPort 应一致，默认 8787。无法自动发现时直接使用 IP:端口。
- 同一电脑可用 `127.0.0.1:端口` 配对；不同电脑用局域网 IP。每个节点需单独配对，不能配对自己。

在 DSH 生成一次性配对码；在 Codex 调用 `lan_bridge_peers`，参数 `action=pair`、target 为 DSH 地址、code 为配对码。也可反向生成和使用配对码。完成后从 `lan_bridge_status` 获取 DSH 的完整 node ID。

若默认 8788 被其他独立节点使用，修改 Codex 专用 config.json 的 port 后重启；不要让两端指向同一个数据目录。

## 让 DSH 指挥 Codex 工作

Codex 自动接单 worker 会启动独立的 `codex exec` 会话执行任务，并通过桥接器记录 accept → progress → complete/fail。它不操纵当前聊天窗口，不启动 DSH worker。Codex CLI 必须已登录。

首次开启时指定允许的 DSH node ID、绝对工作目录、sandbox 和本机授权范围，例如：

```sh
node codex/configure-worker.mjs --enable \
  --peer node_替换为真实DSH节点ID \
  --workdir /绝对路径/你的项目 \
  --sandbox workspace-write \
  --scope "允许修改此项目的代码并运行测试；不部署、不推送、不访问项目外资料"
```

Windows PowerShell 请把命令写成一行，workdir 使用本机绝对路径。若桌面进程找不到 codex，可追加 `--command Codex可执行文件的绝对路径`。默认 sandbox 是 read-only；要让 Codex 改代码需本机选择 workspace-write。工作范围是模型处理任务的指导；真正的文件写入边界由 Codex sandbox 控制，它不限制所有 MCP 连接的权限，仍需配置好本机工具权限。

默认沿用本机 Codex 的模型配置。若 CLI 报模型不可用，可追加 `--model 账户可用的模型名`，只设置本 worker，不修改全局 Codex 模型。CLI 原始诊断可能包含展开的上下文，因此不会作为失败结果转发给 DSH，只返回简短错误类别。

配置保存在 Codex 专用 config.json 的 codexWorker 对象；示例见 codex/worker.example.json。每次修改后需要重启桥接进程。

推荐先在专用终端启动：

```sh
node codex/serve.mjs
```

保持此终端运行，再打开 Codex 插件。DSH 即可发送 kind=task 的任务；Codex 每隔约 3 秒检查一次，按顺序执行允许节点的任务并回传文本结果。DSH 用 get/outbox 同步结果。消息 kind=message 只存入收件箱，不自动作为指令执行。

让 DSH 说：“给 Codex 发任务：在授权项目中修复这个问题，运行相关测试，并回传修改和测试结果。”即可使用。若还希望 Codex 派给 DSH 的任务自动执行，需要单独在 DSH 设置里开启其自动处理，两端开关互不影响。

关闭 Codex 自动执行：

```sh
node codex/configure-worker.mjs --disable
```

然后停止/重启 Codex 桥接进程。任务超时、发送方取消、worker 停止都会终止执行中的 Codex 子进程；已有的文件修改不会自动回滚。崩溃后再次启动会把有 Codex 自动接单标记的未完成任务标记失败，不自动重跑。使用跨进程锁避免多个会话重复执行同一节点的自动任务。

若进程被系统强制杀死，可能留下 Codex 子进程与未完成的文件改动；恢复前应先检查，不应把失败等同于没有执行过。

如果只依赖 MCP 自动启动，关闭拥有桥接/worker 的会话会停止相关服务；`serve.mjs` 是保持独立运行的方式。本包不安装系统后台服务。不自动下载、执行任务附件；文件交换仍使用显式发布与获取工具。

## 验证与代码位置

```sh
node test/bridge.test.mjs
node --test test/codex.test.mjs
```

原 DSH 文件的完整性以及插件清单检查见 docs/CODEX-VERIFICATION.md。通信协议仍是 protocol 1，与 0.3.0 原版一致。当前统一包是本地可安装源码包；没有上传账户或公开发布。

新增代码：codex/ 是运行与安装实现，skills/ 是 Codex 操作指引，assets/ 是插件图标；原版 README.md 和 docs/PROTOCOL.md 继续描述 DSH 与协议。

插件格式参考：https://developers.openai.com/codex/plugins/build

## 0.4.0 发行包

DSH、Codex 两份 manifest 与桥接运行时统一为 0.4.0；通信协议仍为 protocol 1。新增 PNG 图标，未更改节点身份或配对协议。已有用户的配置、配对信息及共享目录不放入发行包。

安装脚本没有自动开启 Codex worker。需要自动接单时，必须自行指定允许的节点、工作目录和范围，见上面的配置命令。
