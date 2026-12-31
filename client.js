window.__ModuleLoader__.load({
  id: 'dsh-lan-bridge',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useRef, useState } = React;
    const h = React.createElement;
    const NS = 'lanBridge';

    const DICTS = {
      en: {
        nav: 'Codex LAN bridge',
        title: 'Codex LAN bridge',
        intro: 'Connect this DeepSeek Harness computer with ChatGPT Codex on the same LAN or on this computer for tasks, messages, and shared-folder files. Pairing and task handling still use the lan_bridge_* tools in a chat session.',
        switchLabel: 'Enable LAN bridge',
        stateOn: 'Running',
        stateOff: 'Off',
        stateStarting: 'Starting…',
        stateFailed: 'Start failed',
        stateExternal: 'Managed externally',
        stateLoading: 'Checking…',
        hintOn: 'The LAN listener, UDP discovery, and four lan_bridge_* tools are active.',
        hintOff: 'The LAN listener is stopped and the lan_bridge_* tools are unavailable. Paired peers, cached tasks, and shared-folder files are kept.',
        hintStarting: 'Starting the LAN bridge…',
        hintFailed: 'The LAN bridge could not start. Fix the problem below, then use Retry or switch it off.',
        hintExternal: 'The LAN bridge is hosted by a separate serve/MCP process, so DSH cannot stop it from this page. Stop that process first.',
        hintLoading: 'Reading the LAN bridge status…',
        applying: 'Applying…',
        addresses: 'LAN addresses',
        noAddress: 'No non-loopback IPv4 LAN address was found.',
        sharedFolder: 'Shared folder',
        shareHint: 'Put files to share in outbox/. Files fetched from peers are saved under inbox/. Use lan_bridge_files to publish and fetch.',
        peers: 'Paired peers',
        noPeers: 'None yet. Pair a peer with lan_bridge_peers.',
        peerOnline: 'reachable',
        peerOffline: 'unreachable',
        peerUnknown: 'presence unknown',
        removePeer: 'Remove',
        confirmRemovePeer: 'Confirm removal',
        cancelRemovePeer: 'Cancel',
        removingPeer: 'Removing…',
        peerRemoved: 'Pairing removed and the peer was notified.',
        peerRemovedRemoteOffline: 'Pairing removed on this computer. The peer was unreachable, so its copy may still exist; remove it there too.',
        removePeerHint: 'Removing a pairing keeps cached tasks, conversations, and shared files.',
        peerErrorTitle: 'Could not remove the paired node',
        errPeerNotFound: 'This peer is no longer paired. Refresh the page and try again.',
        errBridgeNotRunning: 'The LAN bridge is not running. Turn it on before removing a peer.',
        unread: 'Unread inbox',
        outboxOpen: 'Open outbox tasks',
        discovery: 'UDP discovery',
        discoveryOn: 'Listening',
        discoveryOff: 'Unavailable',
        discoveryDisabled: 'Disabled',
        refresh: 'Refresh',
        retry: 'Retry',
        errorTitle: 'Could not update the LAN bridge settings',
        loadError: 'Could not load the LAN bridge settings.',
        errExternal: 'The LAN bridge is hosted by an external process. Stop that process before changing this switch.',
        errExternalLost: 'The external LAN bridge process stopped. Retry to start the LAN bridge here, or switch it off.',
        errStartFailed: 'The LAN bridge could not start. Fix the problem, then retry or switch it off.',
        errNotConfigured: 'The LAN bridge settings could not be loaded. Check the bridge configuration.',
        errConfigInvalid: 'The bridge configuration is invalid. Check ~/.dsh-lan-bridge/config.json.',
        errInvalidArgument: 'The request was not valid.',
        errTimeout: 'The request timed out. Try again.',
        errGeneric: 'The operation did not complete. Try again.',
        diagnostics: 'Details',
        autoTitle: 'Automatically handle inbox tasks',
        autoStateWatching: 'Watching inbox',
        autoStateWaiting: 'Waiting for LAN bridge',
        autoStateOff: 'Off',
        autoStateUnavailable: 'Unavailable',
        autoHintOff: 'Automatic inbox handling is off. Pending tasks stay in the inbox for you or a chat session to handle.',
        autoHintWaiting: 'Saved. DSH will start watching the inbox when the embedded LAN bridge is running.',
        autoHintWatching: 'DSH AI will accept pending tasks from paired peers and send back its final answer. It uses your default model, agent preset, and working directory; local permissions, sandboxing, and approvals still apply. It can use local tools and consume tokens, so enable it only for trusted peers.',
        autoHintExternal: 'An external serve/MCP bridge cannot run inbox tasks with DSH AI. Use the embedded DSH bridge to enable this.',
        autoHintUnavailable: 'Automatic inbox handling is unavailable because the bridge configuration could not be loaded.',
        autoLastError: 'Last automation error: ',
        autoActive: 'Active jobs',
        autoProcessed: 'Completed this run',
        autoNote: 'Only tasks are handled automatically; chat messages are not. Turning this off cancels running jobs and marks them failed.',
        errAutoUnavailable: 'This bridge process does not support automatic inbox handling. Use the embedded DSH bridge.',
        fullDisable: 'This switch stops the LAN bridge service and removes its tools. To fully disable or uninstall the plugin, use Plugins in the sidebar.',
        warningPrefix: 'Status warning: ',
      },
      zh: {
        nav: 'Codex 局域网桥',
        title: 'Codex 局域网桥',
        intro: '让本机 DeepSeek Harness 与同一局域网里或同一台电脑上的 ChatGPT Codex 互相收发任务、消息，并通过共享文件夹交换文件。配对、派发任务和提取文件仍在会话里用 lan_bridge_* 工具完成。',
        switchLabel: '启用局域网桥',
        stateOn: '运行中',
        stateOff: '已关闭',
        stateStarting: '正在启动…',
        stateFailed: '启动失败',
        stateExternal: '由外部进程托管',
        stateLoading: '检查中…',
        hintOn: '局域网监听、UDP 发现和四个 lan_bridge_* 工具都在运行。',
        hintOff: '局域网监听已停止，lan_bridge_* 工具当前不可用。已配对节点、缓存任务和共享文件夹里的文件都会保留。',
        hintStarting: '正在启动局域网桥…',
        hintFailed: '局域网桥启动失败。请先解决下面的问题，然后选择“重试”；也可以关闭开关以停用。',
        hintExternal: '局域网桥由单独运行的 serve/MCP 进程托管，DSH 无法从本页停止它。请先停止那个进程。',
        hintLoading: '正在读取局域网桥状态…',
        applying: '正在应用…',
        addresses: '局域网地址',
        noAddress: '未找到非回环的 IPv4 局域网地址。',
        sharedFolder: '共享文件夹',
        shareHint: '要共享的文件放在 outbox/；从对端取回的文件保存在 inbox/。用 lan_bridge_files 发布或提取。',
        peers: '已配对节点',
        noPeers: '尚未配对。用 lan_bridge_peers 配对。',
        peerOnline: '可访问',
        peerOffline: '不可访问',
        peerUnknown: '状态未知',
        removePeer: '移除',
        confirmRemovePeer: '确认移除',
        cancelRemovePeer: '取消',
        removingPeer: '正在移除…',
        peerRemoved: '已移除配对，并已通知对端。',
        peerRemovedRemoteOffline: '已从本机移除配对；对端不可达，对端可能仍保留这次配对，请在那边也移除。',
        removePeerHint: '移除配对会保留缓存任务、会话和共享文件。',
        peerErrorTitle: '无法移除已配对节点',
        errPeerNotFound: '该节点已不在配对列表中，请刷新后重试。',
        errBridgeNotRunning: '局域网桥当前未运行；请先启动桥接，再移除节点。',
        unread: '未读收件',
        outboxOpen: '未完成 outbox 任务',
        discovery: 'UDP 发现',
        discoveryOn: '监听中',
        discoveryOff: '不可用',
        discoveryDisabled: '已禁用',
        refresh: '刷新',
        retry: '重试',
        errorTitle: '无法更新局域网桥设置',
        loadError: '无法读取局域网桥设置。',
        errExternal: '局域网桥正由外部进程托管。请先停止该进程，再修改这个开关。',
        errExternalLost: '外部局域网桥进程已停止。可以重试在此启动局域网桥，或关闭开关。',
        errStartFailed: '局域网桥启动失败。请先解决问题，然后重试或关闭开关。',
        errNotConfigured: '无法加载局域网桥配置，请检查桥接配置文件。',
        errConfigInvalid: '桥接配置无效，请检查 ~/.dsh-lan-bridge/config.json。',
        errInvalidArgument: '请求参数无效。',
        errTimeout: '请求超时，请稍后重试。',
        errGeneric: '操作没有完成，请稍后重试。',
        diagnostics: '详细信息',
        autoTitle: '自动处理收件箱任务',
        autoStateWatching: '正在监听收件箱',
        autoStateWaiting: '等待局域网桥',
        autoStateOff: '已关闭',
        autoStateUnavailable: '不可用',
        autoHintOff: '自动处理已关闭。待处理任务会留在收件箱，等待你或聊天会话处理。',
        autoHintWaiting: '已保存。DSH 内嵌局域网桥启动后，会自动开始监听收件箱。',
        autoHintWatching: 'DSH AI 会自动接下对等端发来的待处理任务，并把最终回答回传给对方。它使用当前默认模型、默认 Agent 预设和工作目录；本机的权限、沙箱和审批策略仍然生效。它能使用本地工具并消耗模型额度，请只对可信对等端开启。',
        autoHintExternal: '由外部 serve/MCP 进程托管的桥接无法调用 DSH AI 自动处理任务。请改用 DSH 内嵌桥接。',
        autoHintUnavailable: '无法加载局域网桥配置，自动处理当前不可用。',
        autoLastError: '最近一次自动处理错误：',
        autoActive: '处理中任务',
        autoProcessed: '本次运行已完成',
        autoNote: '只会自动处理任务，不会自动处理聊天消息。关闭自动处理会取消进行中的任务并将其标记为失败。',
        errAutoUnavailable: '当前桥接进程不支持自动收件，请确认使用 DSH 内嵌桥接。',
        fullDisable: '这个开关会停止局域网桥服务并移除它的工具。要完整停用或卸载插件，请使用侧栏的「插件（Plugins）」页面。',
        warningPrefix: '状态提示：',
      },
    };

    const CSS = `
.lb-root{display:flex;flex-direction:column;gap:18px;width:100%;max-width:760px;min-width:0;box-sizing:border-box;padding:2px 0 24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.lb-head{display:flex;flex-direction:column;gap:6px;min-width:0}
.lb-title{margin:0;font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.01em;color:var(--dsw-alias-label-primary)}
.lb-intro{margin:0;font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary);max-width:68ch}
.lb-card{display:flex;flex-direction:column;gap:14px;min-width:0;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1)}
.lb-controlRow{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;min-width:0}
.lb-controlText{display:flex;flex-direction:column;gap:5px;min-width:0}
.lb-controlTitle{display:flex;align-items:center;flex-wrap:wrap;gap:8px;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.lb-dot{width:7px;height:7px;flex:none;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.lb-dot[data-state="on"]{background:var(--dsw-alias-state-success-primary)}
.lb-dot[data-state="failed"]{background:var(--dsw-alias-state-error-primary)}
.lb-dot[data-state="starting"]{background:var(--dsw-alias-state-warn-primary)}
.lb-state{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.lb-hint{margin:0;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.lb-switch{position:relative;flex:none;width:42px;height:24px;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);cursor:pointer;outline:none;transition:background .16s ease,border-color .16s ease}
.lb-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.lb-switchThumb{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);transition:transform .16s ease}
.lb-switch[aria-checked="true"] .lb-switchThumb{transform:translateX(18px)}
.lb-switch:disabled{opacity:.55;cursor:default}
.lb-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.lb-details{display:flex;flex-direction:column;gap:12px;min-width:0;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}
.lb-field{display:grid;grid-template-columns:112px minmax(0,1fr);align-items:start;gap:12px;min-width:0}
.lb-label{padding-top:1px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary)}
.lb-value{min-width:0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.lb-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.lb-sub{margin:3px 0 0;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.lb-list{display:flex;flex-direction:column;gap:4px;min-width:0;margin:0;padding:0;list-style:none}
.lb-list li{min-width:0;overflow-wrap:anywhere}
.lb-peer{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.lb-peerState{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.lb-peerState[data-online="true"]{color:var(--dsw-alias-state-success-primary)}
.lb-peerState[data-online="false"]{color:var(--dsw-alias-state-error-primary)}
.lb-peerActions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-left:auto}
.lb-peers{display:flex;flex-direction:column;gap:8px;min-width:0}
.lb-stats{display:flex;flex-wrap:wrap;gap:8px;min-width:0}
.lb-stat{display:flex;flex-direction:column;gap:1px;min-width:118px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.lb-statLabel{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.lb-statValue{font-size:15px;line-height:1.35;font-weight:600;color:var(--dsw-alias-label-primary)}
.lb-banner{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l1));border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1));font-size:12px;line-height:1.6;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.lb-banner[data-tone="warn"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 42%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,var(--dsw-alias-bg-layer-1))}
.lb-banner[data-tone="success"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 42%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,var(--dsw-alias-bg-layer-1))}
.lb-warning{margin:0;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.lb-diagnostic{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.lb-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.lb-button{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;cursor:pointer;outline:none}
.lb-button:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.lb-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.lb-button:disabled{opacity:.55;cursor:default}
.lb-buttonSmall{min-height:26px;padding:0 9px;border-radius:8px;font-size:11.5px}
.lb-buttonDanger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l1))}
.lb-buttonDanger:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1))}
.lb-note{margin:0;font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-secondary);max-width:72ch}
.lb-emptyLoading{padding:4px 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
@media (max-width:520px){
  .lb-field{grid-template-columns:minmax(0,1fr);gap:3px}
  .lb-card{padding:14px}
  .lb-controlRow{gap:12px}
}
@media (prefers-reduced-motion:reduce){
  .lb-switch,.lb-switchThumb{transition:none}
}
`;

    const API_BASE = (() => {
      try {
        const resolved = new URL('api/lan-bridge', document.baseURI);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
          return resolved.pathname.replace(/\/+$/, '');
        }
      } catch {
        // document.baseURI may be unavailable in a non-browser host.
      }
      return '/api/lan-bridge';
    })();

    async function request(path, options) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(`${API_BASE}${path}`, {
          ...(options ?? {}),
          credentials: 'same-origin',
          redirect: 'error',
          headers: {
            Accept: 'application/json',
            ...(options && options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          signal: controller.signal,
        });
        const text = await response.text();
        let payload;
        try {
          payload = text ? JSON.parse(text) : {};
        } catch {
          payload = {};
        }
        if (!response.ok || payload.ok === false) {
          const error = new Error(payload?.error?.message ?? `HTTP ${response.status}`);
          error.code = payload?.error?.code;
          throw error;
        }
        return payload;
      } catch (error) {
        if (error?.name === 'AbortError') {
          const timeoutError = new Error('The LAN bridge settings request timed out.');
          timeoutError.code = 'REQUEST_TIMEOUT';
          throw timeoutError;
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    function phaseDot(phase) {
      if (phase === 'running') return 'on';
      if (phase === 'failed') return 'failed';
      if (phase === 'starting') return 'starting';
      return 'idle';
    }

    const ERROR_LABEL_KEYS = {
      BRIDGE_EXTERNAL: 'errExternal',
      EXTERNAL_GONE: 'errExternalLost',
      BRIDGE_START_FAILED: 'errStartFailed',
      BRIDGE_NOT_CONFIGURED: 'errNotConfigured',
      CONFIG_INVALID: 'errConfigInvalid',
      STATE_INVALID: 'errConfigInvalid',
      INVALID_ARGUMENT: 'errInvalidArgument',
      REQUEST_TIMEOUT: 'errTimeout',
      LOCAL_TIMEOUT: 'errTimeout',
      AUTO_RUN_UNAVAILABLE: 'errAutoUnavailable',
      PEER_NOT_FOUND: 'errPeerNotFound',
      BRIDGE_NOT_RUNNING: 'errBridgeNotRunning',
      DAEMON_UNAVAILABLE: 'errBridgeNotRunning',
      DAEMON_NOT_READY: 'errBridgeNotRunning',
    };

    function toErrorRecord(error) {
      return {
        code: error && typeof error.code === 'string' ? error.code : null,
        raw: error instanceof Error ? error.message : String(error),
      };
    }

    function describeError(t, record) {
      if (!record) return null;
      const key = ERROR_LABEL_KEYS[record.code] ?? 'errGeneric';
      return { heading: t(key), raw: record.raw ?? '' };
    }

    function diagnosticLine(t, raw) {
      if (!raw) return null;
      return h('span', { className: 'lb-diagnostic' }, `${t('diagnostics')}: ${raw}`);
    }

    function BridgeIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18;
      return h('svg', {
        xmlns: 'http://www.w3.org/2000/svg',
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block', flex: 'none' },
      },
        h('rect', { x: 4, y: 6.5, width: 9.5, height: 9.5, rx: 3, fill: 'currentColor' }),
        h('rect', { x: 22.5, y: 20, width: 9.5, height: 9.5, rx: 3, fill: 'currentColor', opacity: props && props.active === false ? 0.7 : 1 }),
        h('path', { d: 'M15 11.25H23.5', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.7 }),
        h('path', { d: 'M21.1 8.9L23.6 11.25L21.1 13.6', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', opacity: 0.7 }),
        h('path', { d: 'M21 24.75H12.5', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.7 }),
        h('path', { d: 'M14.9 22.4L12.4 24.75L14.9 27.1', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', opacity: 0.7 }),
      );
    }

    function LanBridgeSection(props) {
      const fallbackT = useCallback((key) => {
        let zh = false;
        try {
          zh = typeof navigator !== 'undefined' && String(navigator.language || '').toLowerCase().startsWith('zh');
        } catch {
          // Keep the English fallback when navigator is unavailable.
        }
        return (zh ? DICTS.zh : DICTS.en)[key] ?? key;
      }, []);
      const t = typeof props.t === 'function' ? props.t : fallbackT;
      const [status, setStatus] = useState(undefined);
      const [initialLoading, setInitialLoading] = useState(true);
      const [busyAction, setBusyAction] = useState(null);
      const [error, setError] = useState(null);
      const [errorTitleKey, setErrorTitleKey] = useState('errorTitle');
      const [notice, setNotice] = useState(null);
      const [confirmingPeerId, setConfirmingPeerId] = useState(null);
      const [removingPeerId, setRemovingPeerId] = useState(null);
      const mounted = useRef(true);
      const busyRef = useRef(false);
      // Invalidates in-flight status reads whenever the user changes the
      // switch. A slow poll started before the click must not overwrite the
      // authoritative response after the click.
      const stateEpoch = useRef(0);

      const loadStatus = useCallback(async (quiet) => {
        const epoch = stateEpoch.current;
        if (!quiet) {
          setInitialLoading(true);
          setNotice(null);
          setConfirmingPeerId(null);
        }
        try {
          const payload = await request('/status');
          if (mounted.current && epoch === stateEpoch.current) {
            setStatus(payload.status);
            setError(null);
          }
        } catch (loadError) {
          if (mounted.current && epoch === stateEpoch.current) {
            setError(toErrorRecord(loadError));
            setErrorTitleKey('errorTitle');
          }
        } finally {
          if (mounted.current && !quiet && epoch === stateEpoch.current) setInitialLoading(false);
        }
      }, []);

      useEffect(() => {
        mounted.current = true;
        void loadStatus(false);
        const timer = setInterval(() => {
          if (!busyRef.current) void loadStatus(true);
        }, 20000);
        return () => {
          mounted.current = false;
          clearInterval(timer);
        };
      }, [loadStatus]);

      const updateSetting = useCallback(async (action, path, next) => {
        if (busyRef.current || typeof next !== 'boolean') return;
        stateEpoch.current += 1;
        busyRef.current = true;
        setBusyAction(action);
        setError(null);
        setNotice(null);
        setConfirmingPeerId(null);
        setErrorTitleKey('errorTitle');
        try {
          const payload = await request(path, {
            method: 'POST',
            body: JSON.stringify({ enabled: next }),
          });
          if (mounted.current) {
            setStatus(payload.status);
            setInitialLoading(false);
          }
        } catch (toggleError) {
          if (mounted.current) {
            setError(toErrorRecord(toggleError));
            setErrorTitleKey('errorTitle');
          }
          // A failed action can still leave the Host in a new phase (for
          // example a failed start). Re-read it immediately so the switch
          // reflects the authoritative state without waiting for the timer.
          try {
            const epoch = stateEpoch.current;
            const payload = await request('/status');
            if (mounted.current && epoch === stateEpoch.current) {
              setStatus(payload.status);
              setInitialLoading(false);
            }
          } catch {
            // Keep the action error; the next explicit refresh can retry.
          }
        } finally {
          busyRef.current = false;
          if (mounted.current) setBusyAction(null);
        }
      }, []);
      const setBridgeEnabled = useCallback(
        (next) => updateSetting('bridge', '/enabled', next),
        [updateSetting],
      );
      const setAutoRunEnabled = useCallback(
        (next) => updateSetting('autorun', '/autorun', next),
        [updateSetting],
      );
      const removePeer = useCallback(async (peerId) => {
        if (busyRef.current || typeof peerId !== 'string' || peerId.length === 0) return;
        stateEpoch.current += 1;
        busyRef.current = true;
        setBusyAction('peer');
        setRemovingPeerId(peerId);
        setError(null);
        setNotice(null);
        setErrorTitleKey('peerErrorTitle');
        try {
          const payload = await request('/peers/unpair', {
            method: 'POST',
            body: JSON.stringify({ peerId }),
          });
          if (mounted.current) {
            setStatus(payload.status);
            setInitialLoading(false);
            const notified = payload.remoteNotified === true;
            setNotice({
              tone: notified ? 'success' : 'warn',
              key: notified ? 'peerRemoved' : 'peerRemovedRemoteOffline',
            });
          }
        } catch (removeError) {
          if (mounted.current) {
            setError(toErrorRecord(removeError));
            setErrorTitleKey('peerErrorTitle');
          }
          // The peer may have been removed even if its response was lost.
          // Refresh immediately so the list matches the bridge's state.
          try {
            const epoch = stateEpoch.current;
            const payload = await request('/status');
            if (mounted.current && epoch === stateEpoch.current) {
              setStatus(payload.status);
              setInitialLoading(false);
            }
          } catch {
            // Keep the action error; the next explicit refresh can retry.
          }
        } finally {
          busyRef.current = false;
          if (mounted.current) {
            setBusyAction(null);
            setRemovingPeerId(null);
            setConfirmingPeerId(null);
          }
        }
      }, []);
      const busy = busyAction !== null;

      const phase = status?.phase ?? 'off';
      const external = status?.external === true;
      const preferenceEnabled = external || status?.preferenceEnabled === true;
      const phaseText = external
        ? t('stateExternal')
        : phase === 'running'
        ? t('stateOn')
        : phase === 'starting'
          ? t('stateStarting')
          : phase === 'failed'
            ? t('stateFailed')
            : t('stateOff');
      const hintText = external
        ? t('hintExternal')
        : phase === 'running'
        ? t('hintOn')
        : phase === 'starting'
          ? t('hintStarting')
          : phase === 'failed'
            ? t('hintFailed')
            : t('hintOff');
      const actionError = describeError(t, error);

      const header = h('header', { className: 'lb-head' },
        h('h2', { className: 'lb-title' }, t('title')),
        h('p', { className: 'lb-intro' }, t('intro')),
      );

      if (status === undefined && initialLoading) {
        return h('div', { className: 'lb-root' },
          h('style', null, CSS),
          header,
          h('section', { className: 'lb-card', 'aria-busy': 'true' },
            h('p', { className: 'lb-emptyLoading', role: 'status' }, t('hintLoading')),
          ),
        );
      }

      if (status === undefined) {
        const loadFailure = describeError(t, error);
        return h('div', { className: 'lb-root' },
          h('style', null, CSS),
          header,
          h('section', { className: 'lb-card' },
            h('div', { className: 'lb-banner', role: 'alert' },
              h('strong', null, t('loadError')),
              loadFailure ? h('span', null, loadFailure.heading) : null,
              diagnosticLine(t, loadFailure?.raw),
            ),
            h('div', { className: 'lb-actions' },
              h('button', { type: 'button', className: 'lb-button', onClick: () => void loadStatus(false) }, t('retry')),
            ),
          ),
        );
      }

      const addresses = Array.isArray(status.addresses) ? status.addresses : [];
      const peers = Array.isArray(status.pairedPeers) ? status.pairedPeers : [];
      const sharePath = status.share?.localPath;
      const running = phase === 'running';
      const starting = phase === 'starting';
      const failureCode = status.errorCode && ERROR_LABEL_KEYS[status.errorCode]
        ? status.errorCode
        : 'BRIDGE_START_FAILED';
      const startupFailure = status.error
        ? describeError(t, { code: failureCode, raw: status.error })
        : null;
      const automation = status.autoRun ?? {};
      const autoAvailable = automation.available === true;
      const autoEnabled = automation.enabled === true;
      const autoRunning = automation.running === true;
      const autoStateText = external || !autoAvailable
        ? t('autoStateUnavailable')
        : autoRunning
          ? t('autoStateWatching')
          : autoEnabled
            ? t('autoStateWaiting')
            : t('autoStateOff');
      const autoHintText = external
        ? t('autoHintExternal')
        : !autoAvailable
          ? t('autoHintUnavailable')
          : autoRunning
            ? t('autoHintWatching')
            : autoEnabled
              ? t('autoHintWaiting')
              : t('autoHintOff');
      const autoDot = autoRunning ? 'on' : (autoEnabled && autoAvailable && !external) ? 'starting' : 'idle';

      return h('div', { className: 'lb-root' },
        h('style', null, CSS),
        header,
        actionError
          ? h('div', { className: 'lb-banner', role: 'alert' },
              h('strong', null, t(errorTitleKey)),
              h('span', null, actionError.heading),
              diagnosticLine(t, actionError.raw),
            )
          : null,
        notice
          ? h('div', { className: 'lb-banner', 'data-tone': notice.tone, role: 'status' }, t(notice.key))
          : null,
        h('section', { className: 'lb-card', 'aria-busy': busy ? 'true' : 'false' },
          h('div', { className: 'lb-controlRow' },
            h('div', { className: 'lb-controlText' },
              h('div', { className: 'lb-controlTitle' },
                h('span', { className: 'lb-dot', 'data-state': phaseDot(phase), 'aria-hidden': 'true' }),
                h('span', null, t('switchLabel')),
                h('span', { className: 'lb-state', 'aria-live': 'polite' }, busyAction === 'bridge' ? t('applying') : phaseText),
              ),
              h('p', { className: 'lb-hint' }, hintText),
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'lb-switch',
              'aria-checked': preferenceEnabled ? 'true' : 'false',
              'aria-label': t('switchLabel'),
              disabled: external || busy || initialLoading,
              onClick: () => void setBridgeEnabled(!preferenceEnabled),
            }, h('span', { className: 'lb-switchThumb', 'aria-hidden': 'true' })),
          ),
          phase === 'failed' && startupFailure
            ? h('div', { className: 'lb-banner', role: 'alert' },
                h('strong', null, startupFailure.heading),
                diagnosticLine(t, startupFailure.raw),
              )
            : null,
          status.warning
            ? h('p', { className: 'lb-warning' }, `${t('warningPrefix')}${status.warning}`)
            : null,
          running
            ? h('div', { className: 'lb-details' },
                h('div', { className: 'lb-field' },
                  h('div', { className: 'lb-label' }, t('addresses')),
                  h('div', { className: 'lb-value' },
                    addresses.length === 0
                      ? h('span', { className: 'lb-sub' }, t('noAddress'))
                      : h('ul', { className: 'lb-list' },
                          addresses.map((entry) => h('li', { key: `${entry.interface}:${entry.address}`, className: 'lb-path' }, entry.url)),
                        ),
                  ),
                ),
                h('div', { className: 'lb-field' },
                  h('div', { className: 'lb-label' }, t('sharedFolder')),
                  h('div', { className: 'lb-value' },
                    sharePath ? h('div', { className: 'lb-path' }, sharePath) : null,
                    h('p', { className: 'lb-sub' }, t('shareHint')),
                  ),
                ),
                h('div', { className: 'lb-field' },
                  h('div', { className: 'lb-label' }, t('peers')),
                  h('div', { className: 'lb-value' },
                    peers.length === 0
                      ? h('span', { className: 'lb-sub' }, t('noPeers'))
                      : h('div', { className: 'lb-peers' },
                          h('ul', { className: 'lb-list' },
                            peers.map((peer) => {
                              const online = peer.online === true ? 'true' : peer.online === false ? 'false' : 'unknown';
                              const onlineText = online === 'true' ? t('peerOnline') : online === 'false' ? t('peerOffline') : t('peerUnknown');
                              const confirming = confirmingPeerId === peer.id;
                              return h('li', { key: peer.id, className: 'lb-peer' },
                                h('span', null, peer.displayName),
                                h('span', { className: 'lb-path' }, peer.address),
                                h('span', { className: 'lb-peerState', 'data-online': online }, onlineText),
                                h('span', { className: 'lb-peerActions' },
                                  confirming
                                    ? [
                                        h('button', {
                                          key: 'confirm',
                                          type: 'button',
                                          className: 'lb-button lb-buttonSmall lb-buttonDanger',
                                          'aria-label': `${t('confirmRemovePeer')} ${peer.displayName}`,
                                          disabled: busy || initialLoading,
                                          onClick: () => void removePeer(peer.id),
                                        }, removingPeerId === peer.id ? t('removingPeer') : t('confirmRemovePeer')),
                                        h('button', {
                                          key: 'cancel',
                                          type: 'button',
                                          className: 'lb-button lb-buttonSmall',
                                          'aria-label': `${t('cancelRemovePeer')} ${peer.displayName}`,
                                          disabled: busy || initialLoading,
                                          onClick: () => setConfirmingPeerId(null),
                                        }, t('cancelRemovePeer')),
                                      ]
                                    : h('button', {
                                        type: 'button',
                                        className: 'lb-button lb-buttonSmall',
                                        'aria-label': `${t('removePeer')} ${peer.displayName}`,
                                        disabled: busy || initialLoading,
                                        onClick: () => setConfirmingPeerId(peer.id),
                                      }, t('removePeer')),
                                ),
                              );
                            }),
                          ),
                          h('p', { className: 'lb-sub' }, t('removePeerHint')),
                        ),
                  ),
                ),
                h('div', { className: 'lb-field' },
                  h('div', { className: 'lb-label' }, t('discovery')),
                  h('div', { className: 'lb-value' },
                    status.discovery?.enabled
                      ? (status.discovery.listening ? t('discoveryOn') : t('discoveryOff'))
                      : t('discoveryDisabled'),
                    status.discovery?.enabled && status.discovery?.listening && status.discovery?.port
                      ? ` (UDP ${status.discovery.port})`
                      : '',
                  ),
                ),
                h('div', { className: 'lb-stats' },
                  h('div', { className: 'lb-stat' },
                    h('span', { className: 'lb-statLabel' }, t('unread')),
                    h('span', { className: 'lb-statValue' }, String(status.tasks?.inboxUnread ?? 0)),
                  ),
                  h('div', { className: 'lb-stat' },
                    h('span', { className: 'lb-statLabel' }, t('outboxOpen')),
                    h('span', { className: 'lb-statValue' }, String(status.tasks?.outboxOpen ?? 0)),
                  ),
                ),
              )
            : null,
          h('div', { className: 'lb-actions' },
            phase === 'failed' && preferenceEnabled && !external
              ? h('button', {
                  type: 'button',
                  className: 'lb-button',
                  disabled: busy || initialLoading,
                  onClick: () => void setBridgeEnabled(true),
                }, busyAction === 'bridge' ? t('applying') : t('retry'))
              : null,
            h('button', {
              type: 'button',
              className: 'lb-button',
              disabled: busy || starting || initialLoading,
              onClick: () => void loadStatus(false),
            }, busy ? t('applying') : t('refresh')),
          ),
        ),
        h('section', { className: 'lb-card', 'aria-busy': busyAction === 'autorun' ? 'true' : 'false' },
          h('div', { className: 'lb-controlRow' },
            h('div', { className: 'lb-controlText' },
              h('div', { className: 'lb-controlTitle' },
                h('span', { className: 'lb-dot', 'data-state': autoDot, 'aria-hidden': 'true' }),
                h('span', null, t('autoTitle')),
                h('span', { className: 'lb-state', 'aria-live': 'polite' },
                  busyAction === 'autorun' ? t('applying') : autoStateText),
              ),
              h('p', { className: 'lb-hint' }, autoHintText),
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'lb-switch',
              'aria-checked': autoEnabled ? 'true' : 'false',
              'aria-label': t('autoTitle'),
              disabled: external || !autoAvailable || busy || initialLoading,
              onClick: () => void setAutoRunEnabled(!autoEnabled),
            }, h('span', { className: 'lb-switchThumb', 'aria-hidden': 'true' })),
          ),
          autoAvailable && autoEnabled
            ? h('div', { className: 'lb-stats' },
                h('div', { className: 'lb-stat' },
                  h('span', { className: 'lb-statLabel' }, t('autoActive')),
                  h('span', { className: 'lb-statValue' }, String(automation.activeCount ?? 0)),
                ),
                h('div', { className: 'lb-stat' },
                  h('span', { className: 'lb-statLabel' }, t('autoProcessed')),
                  h('span', { className: 'lb-statValue' }, String(automation.processed ?? 0)),
                ),
              )
            : null,
          automation.lastError && autoEnabled && !external
            ? h('p', { className: 'lb-warning' }, `${t('autoLastError')}${automation.lastError}`)
            : null,
          h('p', { className: 'lb-note' }, t('autoNote')),
        ),
        h('p', { className: 'lb-note' }, t('fullDisable')),
      );
    }

    function apply(ctx) {
      const translate = ctx.locale.bind(NS);
      ctx.effect(() => {
        const disposers = [
          ctx.locale.register(NS, 'en', DICTS.en),
          ctx.locale.register(NS, 'zh', DICTS.zh),
          ctx.locale.register(NS, 'zh-CN', DICTS.zh),
        ];
        return () => {
          for (const dispose of disposers) {
            try {
              dispose();
            } catch {
              // The dictionary registration may already have been removed.
            }
          }
        };
      });

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'lan-bridge',
        order: 40,
        label: () => translate('nav'),
        locale: NS,
      }, LanBridgeSection));

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'lan-bridge',
        order: 40,
      }, BridgeIcon));
    }

    return {
      inject: ['locale', 'slots'],
      apply,
    };
  },
});
