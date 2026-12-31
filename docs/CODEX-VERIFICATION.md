> 本文是 0.3.0 / 0.3.1 的历史验证记录。0.4.0 的改动与检查见 [RELEASE-0.4.0.md](RELEASE-0.4.0.md)；下文原文件一致性与版本号仅适用于当时版本。

# 统一包验证记录

## 保持 DSH 原代码

与用户提供的 dsh-lan-bridge-0.3.0.zip 逐文件比较，原有 33 个文件内容全部一致。未改 package.json、index.js、client.js、cordis.patch.yml、lib/ 或原测试。

新增的 plugin.json、mcp.json、.codex-plugin/、.mcp.json、codex/、skills/、assets/ 和本说明只为 Codex 提供独立入口与工作流。无 npm 生命周期安装脚本。ZIP 中无运行时配置、节点密钥、认证令牌、node_modules 或 marketplace。

## 已通过

- 原版 DSH 自动化回归：23/23。
- 新增 Codex 测试：11/11，包含独立配置、原入口隔离、指定节点过滤、模拟执行器的派单受理/进度/结果回传、发送方取消、超时、停止、孤儿任务恢复、跨进程锁、CLI 参数与 stdin、诊断脱敏、真实 MCP 子进程和安装源生成。
- Codex 自身 app-server 的 plugin/read 接口识别本地包为 AVAILABLE，版本 0.3.0；发现一个 lan-bridge skill 和一个 lan_bridge MCP 服务。该检查为只读，没有安装到当前用户。
- 真实 MCP stdio 子进程完成 initialize、tools/list 和 lan_bridge_status；四个工具可用。

## 真实模型执行尚未通过

用两个本地临时协议节点模拟 DSH 派单，并尝试启动真实 codex exec：当前本机 CLI 默认 gpt-6.1-sol 被账户服务以 model_not_found / model_not_in_accessible_catalog 拒绝；临时指定缓存列出的 gpt-6.3-astra 也被拒绝。没有更改全局 Codex 模型设置。

此测试验证了执行失败会回传 failed，没有生成预期文件，不能声称真实 Codex 自动编码已完成。需本机先确保 codex exec 能使用账户可用模型正常运行，再通过 codexWorker.model 或 configure-worker.mjs --model 指定。模型运行成本使用用户自己的 Codex CLI 账户。

## 未验证的范围

- 没有在真实 DSH 应用里导入统一 ZIP；原版模块、入口和回归测试保持兼容，ZIP 安装器的实机行为仍需确认。
- 没有在 Windows 上实测新增的 Codex 执行器；macOS 上已完成上述测试。Windows 需本机可直接执行的 Codex 命令，必要时在配置中使用原生可执行文件的绝对路径。
- 没有升级或替换当前已安装的旧版 MCP，也没有迁移已有节点的配对数据。
- 自动执行默认关闭；不会因为安装插件就授予远程节点项目修改权限。
- 当前采用单任务串行处理；取消、失败或强制结束后可能存在部分文件修改，不自动回滚。

安装、配对和自动执行配置见 ../README-CODEX.md。

## Codex 0.3.1 安装复核

已移除旧独立 MCP 注册，安装并启用 dsh-lan-bridge@dsh-lan-bridge-local 0.3.1。修复旧宿主对兼容 .mcp.json 中 PLUGIN_ROOT 不展开的问题，使用相对 cwd 和脚本路径。按宿主实际解析出的缓存路径启动成功，initialize、四工具发现与 lan_bridge_status 均成功。DSH 通信层版本保持 0.3.0。Codex 配置独立创建于 co-located/config.json，自动执行仍关闭，未迁移旧配对。新增 Codex 回归仍为 11/11。
