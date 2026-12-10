import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { readJson, writeJson, codedError } from './storage.js';

export const ASK_PATH = '/dsh-world/worlds/assist/wechat/ask';
export function adapterPaths(base) {
  return { hostConfig: path.join(base.wechatDir, 'host', 'config.json'), moduleFile: path.join(base.wechatDir, 'module.json'),
    python: base.python || path.join(base.wechatDir, 'host', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    adapter: path.join(base.wechatDir, 'app', 'adapter.py'), logFile: path.join(base.dataDir, 'logs', 'wechat-adapter.log') };
}
export function createAdapter({ ctx, base, token, getChats, record, dependencies = {} }) {
  const paths = adapterPaths(base), spawnChild = dependencies.spawn ?? spawn, runFile = dependencies.execFile ?? execFile;
  let child = null, stopping = true, closing = false, restartTimer = null, lifecycle = Promise.resolve();
  let startedAt = null, lastExit = null, lastError = null, restarts = 0, lastSync = null;
  const host = () => readJson(paths.hostConfig, {});
  function sync() {
    if (!fs.existsSync(paths.hostConfig)) return lastSync = { ok: false, error: `缺少微信适配器配置：${paths.hostConfig}` };
    const config = host();
    // An explicitly empty whitelist remains empty. Receive all selected groups for context; decide replies in the plugin.
    config.chats = getChats().filter(c => c.mode !== 'disabled').map(c => ({ id: c.id, name: c.name || c.id, ...(c.id.endsWith('@chatroom') ? { trigger: 'all' } : {}) }));
    config.moduleFile = paths.moduleFile.replace(/\\/g, '/');
    writeJson(paths.hostConfig, config);
    const origin = ctx.webServer?.getOrigin?.() || `http://127.0.0.1:${base.port}`;
    writeJson(paths.moduleFile, { origin, path: ASK_PATH, token, protocol: 3, references: true, adapterClaims: true, accountId: config.selfId, writtenAt: new Date().toISOString() });
    return lastSync = { ok: true, chats: config.chats };
  }
  function status() { return { running: !!child && child.exitCode === null && !child.killed, pid: child?.pid ?? null, startedAt, lastExit, lastError, restarts, lastSync,
    ready: fs.existsSync(paths.python) && fs.existsSync(paths.adapter) && fs.existsSync(paths.hostConfig), ...paths }; }
  async function stopInner() {
    stopping = true; clearTimeout(restartTimer); restartTimer = null;
    const active = child;
    if (!active) return { ok: true };
    await new Promise((resolve, reject) => {
      let timer;
      const done = () => { clearTimeout(timer); if (child === active) child = null; resolve(); };
      if (active.exitCode !== null) return done();
      active.once('exit', done);
      timer = setTimeout(() => { active.removeListener('exit', done); reject(codedError('ADAPTER_STOP_TIMEOUT', '适配器尚未退出，未启动第二个实例')); }, 5000);
      try { active.kill(); } catch (error) { clearTimeout(timer); active.removeListener('exit', done); reject(error); }
    });
    record({ type: 'adapter', reason: 'stopped' }); return { ok: true };
  }
  async function startInner() {
    if (closing) throw codedError('DISPOSED', '插件已停止');
    if (child && child.exitCode === null) return { ok: true, already: true, status: status() };
    for (const item of ['python', 'adapter', 'hostConfig']) if (!fs.existsSync(paths[item])) throw codedError('ADAPTER_NOT_READY', `缺少 ${paths[item]}`);
    const synced = sync(); if (!synced.ok) throw codedError('ADAPTER_SYNC_FAILED', synced.error);
    stopping = false; clearTimeout(restartTimer);
    fs.mkdirSync(path.dirname(paths.logFile), { recursive: true });
    const stream = fs.createWriteStream(paths.logFile, { flags: 'a' });
    stream.on('error', error => { lastError = error.message; });
    const active = spawnChild(paths.python, ['-X', 'utf8', '-u', paths.adapter, 'watch', '--config', paths.hostConfig, '--allow-send'], { cwd: base.wechatDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = active; startedAt = new Date().toISOString(); lastError = null;
    active.stdout?.pipe(stream, { end: false }); active.stderr?.pipe(stream, { end: false });
    active.once('error', error => { lastError = error.message; if (child === active) child = null; stream.end(); record({ type: 'error', reason: 'adapter-start', details: { error: error.message } }); });
    active.once('exit', (code, signal) => {
      stream.end(); lastExit = { code, signal, at: new Date().toISOString() };
      if (child !== active) return;
      child = null;
      if (!stopping && !closing) {
        restarts += 1;
        restartTimer = setTimeout(() => { restartTimer = null; if (!stopping && !closing) void start().catch(error => { lastError = error.message; }); }, Math.min(60000, 3000 * restarts));
        restartTimer.unref?.();
      }
    });
    await new Promise((resolve, reject) => { active.once('spawn', resolve); active.once('error', reject); });
    record({ type: 'adapter', reason: 'started', details: { pid: active.pid } }); return { ok: true, pid: active.pid };
  }
  function serialized(fn) { const run = lifecycle.catch(() => {}).then(fn); lifecycle = run; return run; }
  const start = () => serialized(startInner), stop = () => serialized(stopInner);
  const reload = () => serialized(async () => { await stopInner(); return startInner(); });
  function command(args) {
    return serialized(async () => {
      const running = status().running; if (running) await stopInner();
      try {
        return await new Promise((resolve, reject) => runFile(paths.python, ['-X', 'utf8', '-u', paths.adapter, ...args, '--config', paths.hostConfig], { cwd: base.wechatDir, windowsHide: true, timeout: 90000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (error) return reject(codedError('ADAPTER_COMMAND_FAILED', String(stderr || error.message).slice(-500)));
          const line = String(stdout).split(/\r?\n/).filter(line => line.trim().startsWith('{') || line.trim().startsWith('[')).at(-1);
          try { resolve(line ? JSON.parse(line) : { ok: true, output: String(stdout).trim() }); } catch { reject(codedError('INVALID_ADAPTER_OUTPUT', '适配器没有返回有效 JSON')); }
        }));
      } finally { if (running && !closing) await startInner(); }
    });
  }
  return { paths, host, sync, status, start, stop, reload, command, async close() { closing = true; return stop(); } };
}
