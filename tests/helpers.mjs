import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { createAssist } from '../packages/dsh-assist/index.js';

export function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export async function until(predicate, { timeoutMs = 1500, message = '条件未在期限内满足' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

export function inboundMessage({ id = randomUUID(), text = '今天的安排是什么？', chatId = 'room-a@chatroom', speakerId = 'alice', speakerName = '小甲', mentionIds = [], timestamp = '2026-12-10T01:00:00.000Z', ...rest } = {}) {
  return { id, text, timestamp, ...rest,
    identity: { conversationId: chatId, conversationName: chatId, group: chatId.endsWith('@chatroom'), speakerId, speakerName, mentionIds, ...(rest.identity ?? {}) } };
}

/** Real plugin/modules/files, fake DSH model/session boundary; no network or child processes. */
export function createHarness(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-assist-integration-'));
  const base = { dataDir: path.join(directory, 'data'), room: path.join(directory, 'room'), wechatDir: path.join(directory, 'wechat'),
    autoStartWechat: false, replyTimeoutMs: 2000, ...options.base };
  const chats = options.chats ?? [{ id: 'room-a@chatroom', name: '测试群甲', mode: 'reply', trigger: 'smart' }, { id: 'room-b@chatroom', name: '测试群乙', mode: 'reply', trigger: 'smart' }];
  const hostFile = path.join(base.wechatDir, 'host', 'config.json');
  write(hostFile, { selfId: options.accountId ?? 'bot-a', chats });
  write(path.join(base.dataDir, 'wechat-whitelist.json'), { chats });
  const hooks = { onReply: options.onReply, onAux: options.onAux };
  const calls = { creates: [], renames: [], prompts: [], waits: [], pages: [], selections: [], cancels: [], auxiliary: [], warnings: [] };
  const sessions = new Map();
  const session = id => { if (!sessions.has(id)) sessions.set(id, { records: [], seq: 0, pending: Promise.resolve() }); return sessions.get(id); };
  const ctx = {
    logger: { warn: (...args) => calls.warnings.push(args) },
    webServer: { getOrigin: () => 'http://127.0.0.1:3099', register: () => () => {} },
    sessionController: {
      async modelCatalog() { return { default: { provider: 'fixture', model: 'chat' }, groups: [{ id: 'fixture', name: '测试提供商', models: [{ id: 'chat', name: '测试聊天模型' }] }] }; },
      async create(input) { calls.creates.push(input); const sessionId = `fixture-session-${calls.creates.length}`; session(sessionId); return { sessionId }; },
      async rename(input) { calls.renames.push(input); return { ok: true }; },
      async selectModel(input) { calls.selections.push(input); return { ok: true }; },
      async page(input) {
        calls.pages.push(input); const state = session(input.address.sessionId);
        return { records: [...state.records], cursor: state.seq };
      },
      async prompt(input, signal) {
        const state = session(input.sessionId), prompt = input.content.map(block => block.text ?? '').join('');
        calls.prompts.push({ ...input, prompt, signal });
        state.records.push({ seq: ++state.seq, event: { type: 'user', data: { requestId: input.requestId, content: input.content } } });
        state.pending = Promise.resolve().then(async () => {
          const value = hooks.onReply ? await hooks.onReply({ ...input, prompt, signal, calls, session: state }) : '收到，我来处理。';
          if (signal?.aborted) return;
          state.records.push({ seq: ++state.seq, event: { type: 'assistant', data: { content: [{ type: 'text', text: String(value ?? '') }] } } });
        });
        state.pending.catch(() => {});
        return { accepted: true };
      },
      async wait(input, signal) {
        calls.waits.push(input); const state = session(input.sessionId);
        await state.pending;
        if (signal?.aborted) throw signal.reason ?? new Error('cancelled');
        return { reason: 'idle', output: { records: state.records.filter(record => record.seq > input.afterSeq) }, cursor: state.seq };
      },
      async cancel(input) { calls.cancels.push(input); return { ok: true }; },
    },
    llm: {
      async *stream(input) {
        const prompt = input.messages.flatMap(message => message.content).map(block => block.text ?? '').join('');
        const purpose = prompt.includes('记忆整理器') ? 'memory' : 'decision';
        calls.auxiliary.push({ ...input, prompt, purpose });
        const value = hooks.onAux ? await hooks.onAux({ ...input, prompt, purpose, calls }) : purpose === 'memory' ? { entries: [] } : { action: 'skip', reasonCode: 'fixture-skip', targetMessageIds: [], taskKind: 'chat' };
        if (input.signal?.aborted) throw input.signal.reason ?? new Error('cancelled');
        yield { type: 'text-delta', index: 0, text: typeof value === 'string' ? value : JSON.stringify(value) };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  };
  let service = createAssist(ctx, base);
  if (options.config) service.configStore.update(options.config);
  let closed = false;
  const harness = {
    directory, base, hostFile, hooks, calls, ctx, sessions,
    get service() { return service; },
    message: inboundMessage,
    receive(input) { return service.ingest(inboundMessage(input)); },
    async flush(chatId = 'room-a@chatroom') { return service.autonomy.flush(JSON.stringify(['wechat', readJson(hostFile).selfId, chatId])); },
    marker(sessionId) { return readJson(path.join(base.dataDir, 'media-turns', `${createHash('sha256').update(sessionId).digest('hex')}.json`)); },
    writeMedia({ sessionId, turnId, id = randomUUID(), image = path.join(base.dataDir, 'images', `${id}.png`) }) {
      fs.mkdirSync(path.dirname(image), { recursive: true });
      fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));
      const file = path.join(base.dataDir, 'media-queue', `${id}.json`);
      write(file, { id, sessionId, turnId, path: image, at: new Date().toISOString(), status: 'pending' });
      return { id, file, image };
    },
    async request(url, { method = 'GET', body, raw, token = true, headers = {} } = {}) {
      const req = Readable.from([Buffer.from(raw ?? (body === undefined ? '' : JSON.stringify(body)))]);
      req.method = method; req.url = url;
      req.headers = { host: '127.0.0.1:3099', ...(token ? { 'x-dsh-world-token': token === true ? fs.readFileSync(service.paths.token, 'utf8').trim() : token } : {}), ...headers };
      let status = 200, responseHeaders = {}, output = '';
      const res = { writeHead(code, values) { status = code; responseHeaders = values; }, end(value = '') { output += value; } };
      await service.handler(req, res);
      return { status, headers: responseHeaders, body: responseHeaders['content-type']?.includes('application/json') ? JSON.parse(output) : output };
    },
    async restart() { await service.close(); service = createAssist(ctx, base); return service; },
    async close() { if (!closed) { closed = true; await service.close(); fs.rmSync(directory, { recursive: true, force: true }); } },
  };
  t.after(() => harness.close());
  return harness;
}

export function extractionRows(prompt) {
  const source = prompt.split('\n消息：\n').at(-1);
  return JSON.parse(source);
}

export function extractEveryMessage({ prompt }) {
  return { entries: extractionRows(prompt).map(row => ({ subjectId: row.subjectId, kind: 'fact', factKey: row.messageId, content: row.text, sourceMessageIds: [row.messageId] })) };
}
