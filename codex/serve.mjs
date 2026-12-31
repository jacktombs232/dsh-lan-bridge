#!/usr/bin/env node
import { openCodexNode } from './runtime.mjs';

try {
  const node = await openCodexNode();
  console.log(`Codex 桥接器已运行。配置：${node.config.configPath}`);
  console.log(`自动接单：${node.worker?.running ? '已开启' : '未开启或由另一个进程负责'}。按 Ctrl+C 停止。`);
  const keepAlive = setInterval(() => {}, 60000);
  await new Promise(resolve => {
    let closing = false;
    const stop = async () => {
      if (closing) return;
      closing = true;
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
      try { await node.close(); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
      clearInterval(keepAlive); resolve();
    };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  });
} catch (error) { console.error(error.message); process.exitCode = 1; }
