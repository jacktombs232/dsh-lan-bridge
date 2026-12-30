import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { BridgeError } from './errors.js';
import { newIdentity, randomToken } from './security.js';

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** A small cross-platform lock file that prevents two daemons sharing one state file. */
export class FileLock {
  constructor(lockPath) {
    this.lockPath = lockPath;
    this.held = false;
  }

  /**
   * Acquire the lock. `waitMs` only waits when the current lock belongs to this
   * same process (a previous fiber/instance that is still shutting down); locks
   * owned by other processes fail immediately so callers can fall back to the
   * already-running daemon.
   */
  async acquire({ waitMs = 0 } = {}) {
    await fsp.mkdir(path.dirname(this.lockPath), { recursive: true });
    const deadline = Date.now() + Math.max(0, waitMs);
    let staleRetries = 0;
    for (;;) {
      try {
        const handle = await fsp.open(this.lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
        await handle.close();
        this.held = true;
        return;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        let info;
        let corrupt = false;
        try {
          info = JSON.parse(await fsp.readFile(this.lockPath, 'utf8'));
        } catch {
          corrupt = true;
        }
        if (!corrupt && processAlive(info?.pid)) {
          if (info.pid === process.pid && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            continue;
          }
          throw new BridgeError(
            409,
            'BRIDGE_LOCKED',
            `Another LAN bridge process (pid ${info.pid}) is already using this state directory`,
          );
        }
        if (corrupt) {
          const stat = await fsp.stat(this.lockPath).catch(() => undefined);
          if (stat && Date.now() - stat.mtimeMs < 30000) {
            if (Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
              continue;
            }
            throw new BridgeError(409, 'BRIDGE_LOCKED', 'Another LAN bridge process is starting with this state directory');
          }
        }
        if (staleRetries >= 3) {
          throw new BridgeError(409, 'BRIDGE_LOCKED', 'Could not reclaim a stale LAN bridge state lock');
        }
        staleRetries += 1;
        await fsp.unlink(this.lockPath).catch(() => {});
      }
    }
  }

  async release() {
    if (!this.held) return;
    this.held = false;
    try {
      const info = JSON.parse(await fsp.readFile(this.lockPath, 'utf8'));
      if (info?.pid === process.pid) await fsp.unlink(this.lockPath);
    } catch {
      // The lock no longer belongs to this process or is already gone.
    }
  }
}

function newState() {
  const identity = newIdentity();
  return {
    schema: 1,
    node: {
      id: identity.id,
      privateKeyPem: identity.privateKeyPem,
      publicKeyPem: identity.publicKeyPem,
      adminToken: randomToken(32),
      createdAt: new Date().toISOString(),
    },
    peers: [],
    tasks: [],
    files: [],
  };
}

function validateState(value, statePath) {
  const fail = (reason) => {
    throw new BridgeError(500, 'STATE_INVALID', `State file ${statePath} is invalid: ${reason}. It was not modified.`);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('expected an object');
  if (value.schema !== 1) fail('unsupported schema');
  if (!value.node || typeof value.node !== 'object') fail('missing node identity');
  for (const field of ['id', 'privateKeyPem', 'publicKeyPem', 'adminToken']) {
    if (typeof value.node[field] !== 'string' || value.node[field].length === 0) fail(`missing node.${field}`);
  }
  if (!Array.isArray(value.peers)) fail('peers must be an array');
  if (!Array.isArray(value.tasks)) fail('tasks must be an array');
  if (!Array.isArray(value.files)) fail('files must be an array');
  return value;
}

/** Durable JSON state with atomic replace and serialized writes. */
export class Store {
  constructor(statePath) {
    this.statePath = statePath;
    this.state = undefined;
    this.writeChain = Promise.resolve();
  }

  async loadOrCreate() {
    if (fs.existsSync(this.statePath)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8').replace(/^\uFEFF/, ''));
      } catch (error) {
        throw new BridgeError(500, 'STATE_INVALID', `Cannot parse state file ${this.statePath}: ${error.message}. It was not modified.`);
      }
      this.state = validateState(parsed, this.statePath);
    } else {
      this.state = newState();
      await this.save();
    }
    return this.state;
  }

  async save() {
    if (!this.state) throw new BridgeError(500, 'STATE_UNAVAILABLE', 'State has not been loaded');
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`;
    const statePath = this.statePath;
    const run = this.writeChain.then(async () => {
      await fsp.mkdir(path.dirname(statePath), { recursive: true });
      const temp = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      try {
        await fsp.writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600 });
        await fsp.rename(temp, statePath);
      } catch (error) {
        await fsp.unlink(temp).catch(() => {});
        throw error;
      }
    });
    this.writeChain = run.catch(() => {});
    return run;
  }
}
