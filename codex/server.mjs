#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { createMcpSession } from '../lib/mcp.js';
import { openCodexNode } from './runtime.mjs';

let node;
try {
  node = await openCodexNode();
  const session = createMcpSession({ client: node.client, write: m => process.stdout.write(JSON.stringify(m) + '\n') });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  await new Promise(resolve => {
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      process.off('SIGINT', shutdown); process.off('SIGTERM', shutdown);
      rl.close();
      const deadline = Date.now() + 2000;
      while (session.active.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
      session.abortAll();
      try { await node.close(); }
      catch (error) { process.stderr.write(`[codex-lan-bridge] shutdown: ${error.message}\n`); }
      resolve();
    };
    rl.on('line', line => session.handleLine(line));
    rl.on('close', shutdown);
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    if (process.stdin.readableEnded) void shutdown();
  });
} catch (error) {
  process.stderr.write(`[codex-lan-bridge] ${error.message}\n`);
  process.exitCode = 1;
} finally { await node?.close(); }
