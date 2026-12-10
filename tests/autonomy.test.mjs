import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeMessage, classifyRequest, createAutonomy } from '../packages/dsh-assist/autonomy.js';
import { DEFAULT_CONFIG } from '../packages/dsh-assist/config.js';

function fixture(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assist-autonomy-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let currentTime = Date.parse('2026-12-10T12:00:00Z');
  const policy = { ...structuredClone(DEFAULT_CONFIG.defaults), paused: false, configRevision: 1 };
  policy.autonomy.judgmentCooldownSeconds = 0;
  policy.autonomy.minGapSeconds = 0;
  const recent = []; const records = []; const timers = []; const replies = []; const judgments = [];
  const options = {
    base: { dataDir }, getPolicy: () => policy, getPersona: () => DEFAULT_CONFIG.persona, getBotId: () => 'bot',
    getRecent: () => recent, now: () => currentTime,
    setTimer: (fn, delay) => { const timer = { fn, delay, cancelled: false, unref() {} }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cancelled = true; }, onRecord: (entry) => records.push(entry),
    judge: async (args) => { judgments.push(args); return { action: 'reply', reasonCode: 'useful', targetMessageIds: [args.message.messageId], taskKind: 'chat' }; },
    reply: async (args) => { replies.push(args); return { queued: args.valid() }; },
    ...overrides,
  };
  const engine = createAutonomy(options); t.after(() => engine.close());
  const make = (id, text = '有人知道吗', identity = {}) => normalizeMessage({ id, text, timestamp: new Date(currentTime).toISOString(), identity: { conversationId: 'g@chatroom', speakerId: 'alice', group: true, mentionIds: [], ...identity } }, 'bot');
  const add = (id, text, identity) => { const message = make(id, text, identity); recent.push(message); engine.ingest(message); return message; };
  return { engine, options, policy, recent, records, timers, replies, judgments, make, add, time: () => currentTime, advance: (ms) => { currentTime += ms; }, setTime: (value) => { currentTime = Date.parse(value); } };
}

test('真实 mention ID 与引用助手直接处理，@所有人不自动视作单独请求', (t) => {
  const f = fixture(t);
  const classify = (message) => classifyRequest(message, { persona: DEFAULT_CONFIG.persona, botId: 'bot' });
  assert.equal(classify(f.make('m1', '问题', { mentionIds: ['wechat:bot'] })), 'direct');
  assert.equal(classify(f.make('m2', '问题', { replyToSpeakerId: 'bot' })), 'direct');
  assert.equal(classify(f.make('m3', '@所有人 有空吗', { mentionAll: true })), 'autonomous');
});

test('手打 @昵称需要语义判断，不当成可靠 mention ID', (t) => {
  const f = fixture(t);
  assert.equal(classifyRequest(f.make('m', '@小全，你看呢'), { persona: DEFAULT_CONFIG.persona, botId: 'bot' }), 'autonomous');
});

test('同一人短时间内说“好的”或转向别人，不自动绕过参与判断', (t) => {
  const f = fixture(t);
  const lastReply = { at: f.time(), speakerId: 'alice' };
  for (const text of ['好的', '嗯', '那你们周末去吗']) assert.equal(classifyRequest(f.make(text, text), { persona: DEFAULT_CONFIG.persona, botId: 'bot', lastReply, now: f.time(), continuationSeconds: 90 }), 'autonomous');
});

test('缺失原消息时间保持未知，收件时间不能冒充事实时间', () => {
  const normalized = normalizeMessage({ id: 'm', text: '消息', identity: { conversationId: 'g@chatroom', speakerId: 'alice' } }, 'bot');
  assert.equal(normalized.timestamp, null);
  assert.ok(Number.isFinite(Date.parse(normalized.receivedAt)));
});

test('停用和观察模式即使被 @ 也不执行判断或回答', async (t) => {
  const f = fixture(t);
  for (const mode of ['disabled', 'observe']) {
    f.policy.mode = mode;
    const message = f.add(mode, '请回答', { mentionIds: ['bot'] });
    await f.engine.flush(message.key);
  }
  assert.equal(f.replies.length, 0);
  assert.equal(f.judgments.length, 0);
});

test('自主预算耗尽停止判断调用，直接请求不受主动预算影响', async (t) => {
  const f = fixture(t); f.policy.autonomy.maxPerHour = 1;
  const first = f.add('m1'); await f.engine.flush(first.key);
  const second = f.add('m2'); await f.engine.flush(second.key);
  assert.equal(f.judgments.length, 1);
  assert.equal(f.replies.length, 1);
  assert.ok(f.records.some((record) => record.reason === 'hourly-budget'));
  const direct = f.add('m3', '请回答', { mentionIds: ['bot'] }); await f.engine.flush(direct.key);
  assert.equal(f.replies.length, 2);
});

test('wait 同批次允许第二次判断，即使仍在普通判断冷却内', async (t) => {
  let calls = 0;
  const f = fixture(t, { judge: async ({ message }) => ({ action: ++calls === 1 ? 'wait' : 'reply', targetMessageIds: [message.messageId] }) });
  f.policy.autonomy.judgmentCooldownSeconds = 15;
  const message = f.add('m1'); await f.engine.flush(message.key);
  const next = f.timers.filter((timer) => !timer.cancelled).at(-1);
  assert.ok(next.delay >= 0);
  f.advance(next.delay); await f.engine.flush(message.key);
  assert.equal(calls, 2);
  assert.equal(f.replies.length, 1);
});

test('同批次最多 wait 一次，持续 wait 最终会退出', async (t) => {
  let calls = 0;
  const f = fixture(t, { judge: async ({ message }) => { calls++; return { action: 'wait', targetMessageIds: [message.messageId] }; } });
  const message = f.add('m1'); await f.engine.flush(message.key);
  f.advance(3000); await f.engine.flush(message.key);
  assert.equal(calls, 2);
  assert.equal(f.engine.status().pending, 0);
  assert.ok(f.records.some((record) => record.reason === 'wait-exhausted'));
});

test('生成期间进入完全静默时段，直接请求的投递资格也失效', async (t) => {
  let eligible;
  let f;
  f = fixture(t, { reply: async (args) => { f.setTime('2026-12-10T15:31:00Z'); eligible = args.valid(); return { queued: eligible }; } });
  f.setTime('2026-12-10T15:29:00Z');
  f.policy.quietHours.enabled = true; f.policy.quietHours.directAllowed = false;
  const message = f.add('m1', '请回答', { mentionIds: ['bot'] }); await f.engine.flush(message.key);
  assert.equal(eligible, false);
});

test('生成期间新消息使主动候选过期；失效不会留下频率名额', async (t) => {
  let validAfterNewMessage;
  let f;
  f = fixture(t, { reply: async (args) => { if (args.message.messageId === 'm1') f.add('m2', '已经解决'); validAfterNewMessage = args.valid(); return { queued: validAfterNewMessage }; } });
  const message = f.add('m1'); await f.engine.flush(message.key);
  assert.equal(validAfterNewMessage, false);
  const persisted = JSON.parse(fs.readFileSync(path.join(f.options.base.dataDir, 'participation-state.json'), 'utf8'));
  assert.equal(persisted.chats[message.key].replies.length, 0);
});

test('主动候选超过时效不投递', async (t) => {
  let eligible; let f;
  f = fixture(t, { reply: async (args) => { f.advance(91_000); eligible = args.valid(); return { queued: eligible }; } });
  const message = f.add('m'); await f.engine.flush(message.key);
  assert.equal(eligible, false);
});

test('判断引用不存在的消息时不调用回复', async (t) => {
  const f = fixture(t, { judge: async () => ({ action: 'reply', targetMessageIds: ['imaginary'] }) });
  const message = f.add('m'); const result = await f.engine.flush(message.key);
  assert.equal(result.code, 'INVALID_DECISION');
  assert.equal(f.replies.length, 0);
});

test('繁忙时不能默默截掉已接受的直接请求', (t) => {
  const f = fixture(t);
  let accepted = 0;
  for (let i = 0; i < 80; i++) {
    const message = f.make(`m-${i}`, `问题 ${i}`, { mentionIds: ['bot'] });
    f.recent.push(message);
    const result = f.engine.ingest(message);
    if (result.pending) accepted++;
    else assert.equal(result.reason, 'queue-full');
  }
  assert.equal(f.engine.status().pending, accepted);
});

test('重启后主动发言名额仍保留，不会重新获得整小时预算', async (t) => {
  const f = fixture(t); f.policy.autonomy.maxPerHour = 1;
  const message = f.add('m1'); await f.engine.flush(message.key);
  f.engine.close();
  const second = createAutonomy(f.options); t.after(() => second.close());
  const newMessage = f.make('m2'); f.recent.push(newMessage); second.ingest(newMessage); await second.flush(newMessage.key);
  assert.equal(f.replies.length, 1);
});
