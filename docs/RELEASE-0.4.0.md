# 0.4.0 发行记录

整合 0.3.1 统一源码（含自动任务会话归入 DSH 工作区的修复）与新版 Codex PNG 图标。DSH/两份 Codex manifest/运行时版本统一为 0.4.0，协议保持 1。README 增加推荐的 Codex 本地插件安装步骤，README-CODEX 提供完整说明。原有 0.3.0 / 0.3.1 包不变。

DSH 设置页的“已配对节点”列表新增“移除”操作：第一次点击进入确认，再点“确认移除”才执行；本机删除配对并尽力通知对端，对端不可达时给出明确提示。新增同源设置 API `POST /api/lan-bridge/peers/unpair`，复用已有的回环管理接口 `DELETE /local/v1/peers/:id`。移除配对不会删除缓存任务、会话或共享文件。

原 docs/ORIGINAL-FILES.sha256 是先前版本的历史基线，不是本版本校验清单。本版本以发行 ZIP 的 SHA-256 为准。

验证结果：
- 上游原始统一包：`node test/bridge.test.mjs`：23/23 通过。
- macOS 此前环境：`node --test test/codex.test.mjs`：11/11 通过，含真实 MCP 子进程启动、工具发现、状态查询，以及安装器生成 marketplace。
- 安装器 `--prepare-only` 在临时目录运行成功，未更新当前已安装版本。
- 受限环境首次测试因禁止监听本机端口而失败；获准监听后重新执行，两套测试全部通过。
- 上游原始包验证未在真实 DSH 应用安装 0.4.0，也未替换当前运行的 Codex 桥接服务；本地合并复核见下。

## 本地合并复核（Windows、DSH 0.4.0-rc.2）

- DSH 回归：`node test/bridge.test.mjs` 24/24 通过；包含 0.3.1 的自动任务会话工作区归属测试和设置页移除已配对节点的端到端测试。
- 真实 DSH 已重载本包的 0.4.0：四个 `lan_bridge_*` 工具、设置页 slot、自动处理状态均正常；保留用户原有 8787 节点配置。
- 包含本次“移除已配对节点”功能的版本已再次重载到当前 DSH：桥接与工具正常，自动处理仍为开启，原有 2 个已配对节点保持不变。移除流程在自动化测试中真实执行；没有在用户的真实节点上点击删除，以免改动其配对数据。更新后需刷新 DSH 页面以加载新的设置页脚本。
- 同一 Windows 主机在受限沙箱中直接运行 `node test/codex.test.mjs`：8/11 通过；其中 3 项（模拟 CLI、MCP 子进程、安装器）在创建带管道子进程时被沙箱以 `spawn EPERM` 拒绝；修正了一处 POSIX 路径断言以便在 Windows 上比较 `path.resolve()` 结果。
- 直接执行 `node codex/install.mjs --prepare-only --marketplace-dir <临时目录>` 成功，生成的 marketplace 清单、插件文件和源码一致；测试运行器中对应的安装器用例仍受上述子进程沙箱限制。
- 本机没有 Codex CLI 和 Codex 桌面应用，因此没有在此 Windows 环境执行 `codex/install.mjs` 的实际安装或 Codex worker 的 `codex exec`。
