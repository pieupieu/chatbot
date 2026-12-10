import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createOutbox, peekMedia, commitMedia } from '../packages/dsh-assist/outbox.js';

function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assist-outbox-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 10, 1);
  const now = () => clock;
  const base = { dataDir };
  const records = [];
  const make = () => createOutbox(base, { now, onRecord: (value) => records.push(value), ...options });
  return { base, dataDir, now, advance(ms) { clock += ms; }, make, outbox: make(), records };
}

const request = (patch = {}) => ({ accountId: 'account-a', conversationId: 'group-a@chatroom', sessionId: 'session-a', turnId: 'turn-a', memoryRevision: 2, origin: 'reply', messages: [{ type: 'text', text: '你好' }], ...patch });
const binding = (patch = {}) => ({ accountId: 'account-a', chats: [{ id: 'group-a@chatroom' }], ...patch });

function mediaTask(f, patch = {}) {
  const id = randomUUID();
  fs.mkdirSync(path.join(f.dataDir, 'media'), { recursive: true });
  fs.mkdirSync(path.join(f.dataDir, 'media-queue'), { recursive: true });
  const image = path.join(f.dataDir, 'media', `${id}.png`);
  fs.writeFileSync(image, 'test-image');
  const value = { id, sessionId: 'session-a', turnId: 'turn-a', path: image, at: new Date(f.now()).toISOString(), status: 'pending', ...patch };
  const file = path.join(f.dataDir, 'media-queue', `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(value));
  return { value, file };
}

test('protocol 3 任务格式保持原样，领取与完整回执在重启后持久保留', (t) => {
  const f = fixture(t);
  const job = f.outbox.enqueue(request());
  assert.match(job.id, /^[0-9a-f]{64}$/);
  assert.equal(job.chatId, 'group-a@chatroom');
  assert.deepEqual(job.messages, [{ type: 'text', text: '你好' }]);
  assert.equal(f.make().list()[0].status, 'queued');
  const polled = f.outbox.poll(binding());
  assert.equal(polled.jobs.length, 1);
  assert.equal(polled.jobs[0].id, job.id);
  assert.equal(f.make().list()[0].status, 'claimed');
  const delivered = f.outbox.receipt({ id: job.id, status: 'sent', confirmed: 1 });
  assert.equal(delivered.job.status, 'sent');
  const stored = f.make().list()[0];
  assert.equal(stored.status, 'sent');
  assert.deepEqual(stored.lastReceipt, { id: job.id, status: 'sent', confirmed: 1 });
  assert.equal(f.outbox.pendingCount(), 0);
  assert.equal(f.outbox.list().length, 1);
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
});

test('status:sent 但缺少完整确认数时标记 unknown，失败回执不删除任务', (t) => {
  const f = fixture(t);
  const first = f.outbox.enqueue(request());
  f.outbox.poll(binding());
  assert.equal(f.outbox.receipt({ id: first.id, status: 'sent' }).job.status, 'unknown');
  const second = f.outbox.enqueue(request({ turnId: 'turn-b' }));
  f.outbox.poll(binding());
  assert.equal(f.outbox.receipt({ id: second.id, status: 'failed', confirmed: 0, error: '发送失败' }).job.status, 'failed');
  const afterRestart = f.make().list();
  assert.deepEqual(afterRestart.map((job) => job.status), ['unknown', 'failed']);
  assert.equal(afterRestart[1].lastReceipt.error, '发送失败');
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
});

test('领取超过 180 秒无回执成为 unknown，重启和重复 enqueue 均不自动重发', (t) => {
  const f = fixture(t);
  const job = f.outbox.enqueue(request());
  f.outbox.poll(binding());
  f.advance(180_000);
  assert.deepEqual(f.make().poll(binding()).jobs, []);
  const stored = f.make().list()[0];
  assert.equal(stored.status, 'unknown');
  assert.equal(stored.reason, 'receipt-timeout');
  const repeated = f.outbox.enqueue(request());
  assert.equal(repeated.id, job.id);
  assert.equal(repeated.status, 'unknown');
  assert.equal(f.outbox.list().length, 1);
});

test('unknown 收到迟到但完整的确认可恢复 sent，并且不再领取', (t) => {
  const f = fixture(t);
  const job = f.outbox.enqueue(request());
  f.outbox.poll(binding());
  f.advance(180_001);
  assert.equal(f.outbox.list()[0].status, 'unknown');
  assert.equal(f.outbox.receipt({ id: job.id, status: 'sent', confirmed: 1 }).job.status, 'sent');
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
});

test('部分确认保持真实数量，不足量 sent 为 unknown，重复回执不重复记账', (t) => {
  const f = fixture(t);
  const job = f.outbox.enqueue(request({ messages: [{ type: 'text', text: '第一句' }, { type: 'text', text: '第二句' }] }));
  f.outbox.poll(binding());
  const partial = { id: job.id, status: 'sent', confirmed: 1 };
  assert.equal(f.outbox.receipt(partial).job.status, 'unknown');
  const before = f.records.length;
  assert.equal(f.outbox.receipt(partial).duplicate, true);
  assert.equal(f.records.length, before);
  assert.equal(f.outbox.receipt({ id: job.id, status: 'failed', confirmed: 0 }).job.confirmed, 1);
  assert.equal(f.outbox.receipt({ id: job.id, status: 'sent', confirmed: 2 }).job.status, 'sent');
  assert.equal(f.outbox.receipt({ id: job.id, status: 'failed', confirmed: 0 }).job.status, 'sent');
});

test('领取时重新核对群模式或记忆修订，未通过的任务取消', (t) => {
  let enabled = true;
  const f = fixture(t, { authorize: () => enabled ? true : { ok: false, reason: 'memory-revision-changed' } });
  f.outbox.enqueue(request());
  enabled = false;
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
  assert.equal(f.outbox.list()[0].status, 'cancelled');
  assert.equal(f.outbox.list()[0].reason, 'memory-revision-changed');
  enabled = true;
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
});

test('账号与聊天列表严格筛选，每次只领取一个任务', (t) => {
  const f = fixture(t);
  const a = f.outbox.enqueue(request());
  const b = f.outbox.enqueue(request({ accountId: 'account-b', turnId: 'turn-b' }));
  const c = f.outbox.enqueue(request({ conversationId: 'group-c@chatroom', turnId: 'turn-c' }));
  assert.deepEqual(f.outbox.poll(binding({ accountId: 'unrelated' })).jobs, []);
  assert.deepEqual(f.outbox.poll(binding({ chats: [] })).jobs, []);
  assert.deepEqual(f.outbox.poll(binding()).jobs.map((job) => job.id), [a.id]);
  assert.deepEqual(f.outbox.poll(binding({ accountId: 'account-b' })).jobs.map((job) => job.id), [b.id]);
  assert.deepEqual(f.outbox.poll(binding({ chats: [{ id: 'group-c@chatroom' }] })).jobs.map((job) => job.id), [c.id]);
});

test('错账号回执不能确认其他账号的任务', (t) => {
  const f = fixture(t);
  const job = f.outbox.enqueue(request());
  f.outbox.poll(binding());
  assert.equal(f.outbox.receipt({ id: job.id, status: 'sent', confirmed: 1, accountId: 'account-b' }).ok, false);
  f.outbox.poll(binding({ accountId: 'account-b', receipt: { id: job.id, status: 'sent', confirmed: 1 } }));
  assert.equal(f.outbox.list()[0].status, 'claimed');
  f.outbox.poll(binding({ receipts: [{ id: job.id, status: 'sent', confirmed: 1 }] }));
  assert.equal(f.outbox.list()[0].status, 'sent');
});

test('过期与主动撤销持久化且只影响选中的未完成任务', (t) => {
  const f = fixture(t);
  f.outbox.enqueue(request({ expiresAt: f.now() + 1000 }));
  const second = f.outbox.enqueue(request({ turnId: 'turn-b' }));
  f.advance(1001);
  assert.equal(f.outbox.list()[0].status, 'cancelled');
  assert.equal(f.outbox.list()[0].reason, 'expired');
  assert.equal(f.outbox.invalidate((job) => job.id === second.id, '群改成只观察').count, 1);
  assert.equal(f.make().list()[1].reason, '群改成只观察');
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
});

test('撤销已领取任务保留撤销时间，若已实际发送则按真实回执标记 sent', (t) => {
  const f = fixture(t);
  const job = f.outbox.enqueue(request());
  f.outbox.poll(binding());
  f.outbox.invalidate(() => true, '停用群聊');
  const final = f.outbox.receipt({ id: job.id, status: 'sent', confirmed: 1 }).job;
  assert.equal(final.status, 'sent');
  assert.ok(final.cancelledAt);
  assert.deepEqual(f.outbox.poll(binding()).jobs, []);
});

test('旧版已领取任务迁为 unknown，原来未领取任务保留待发格式', (t) => {
  const f = fixture(t);
  const old = (id, claimedAt) => ({ id: id.repeat(64), accountId: 'account-a', chatId: 'group-a@chatroom', messages: [{ type: 'text', text: '旧消息' }], createdAt: new Date(f.now()).toISOString(), claimedAt });
  fs.writeFileSync(path.join(f.dataDir, 'wechat-outbox.json'), JSON.stringify({ jobs: [old('a', new Date(f.now()).toISOString()), old('b', null)] }));
  const jobs = f.outbox.list();
  assert.deepEqual(jobs.map((job) => job.status), ['unknown', 'queued']);
  assert.equal(f.outbox.poll(binding()).jobs[0].id, 'b'.repeat(64));
});

test('媒体只按 session+turn 读取，旧数组和同会话过期回合显式隔离并留日志', (t) => {
  const f = fixture(t);
  const current = mediaTask(f);
  const stale = mediaTask(f, { turnId: 'old-turn' });
  const other = mediaTask(f, { sessionId: 'other-session' });
  const legacy = [{ sessionId: 'session-a', path: current.value.path, at: new Date(f.now()).toISOString() }];
  fs.writeFileSync(path.join(f.dataDir, 'media-queue.json'), JSON.stringify(legacy));
  const peeked = peekMedia(f.base, 'session-a', 'turn-a', { now: f.now });
  assert.deepEqual(peeked.messages, [{ type: 'image', path: current.value.path }]);
  assert.deepEqual(peeked.files, [current.file]);
  assert.equal(fs.existsSync(current.file), true);
  assert.equal(fs.existsSync(other.file), true);
  assert.equal(fs.existsSync(stale.file), false);
  assert.equal(peeked.quarantined.length, 2);
  assert.equal(fs.readdirSync(path.join(f.dataDir, 'media-quarantine')).length, 2);
  assert.match(fs.readFileSync(path.join(f.dataDir, 'media-queue-audit.jsonl'), 'utf8'), /legacy-media-queue-without-verifiable-turn/);
});

test('媒体只有在发件箱持久化成功之后才消费，清理不删除图片本体', (t) => {
  const f = fixture(t);
  const current = mediaTask(f);
  const peeked = peekMedia(f.base, 'session-a', 'turn-a');
  assert.equal(fs.existsSync(current.file), true);
  const job = f.outbox.enqueue(request({ messages: peeked.messages }));
  assert.equal(fs.existsSync(current.file), true);
  assert.equal(f.make().list()[0].id, job.id);
  assert.equal(commitMedia(peeked.files).ok, true);
  assert.equal(fs.existsSync(current.file), false);
  assert.equal(fs.existsSync(current.value.path), true);
  assert.deepEqual(f.make().list()[0].messages, peeked.messages);
});

test('入箱或领取写盘失败时不返回成功、不消费媒体、不发成功日志', (t) => {
  const f = fixture(t);
  const current = mediaTask(f);
  const peeked = peekMedia(f.base, 'session-a', 'turn-a');
  const originalRename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(f.dataDir, 'wechat-outbox.json')) throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' });
    return originalRename(from, to);
  });
  assert.throws(() => f.outbox.enqueue(request({ messages: peeked.messages })), /磁盘满/);
  assert.equal(fs.existsSync(current.file), true);
  assert.equal(f.records.length, 0);
  mock.mock.restore();
  f.outbox.enqueue(request({ messages: peeked.messages }));
  const recordCount = f.records.length;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(f.dataDir, 'wechat-outbox.json')) throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' });
    return originalRename(from, to);
  });
  assert.throws(() => f.outbox.poll(binding()), /磁盘满/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'wechat-outbox.json'), 'utf8')).jobs[0].status, 'queued');
  assert.equal(f.records.length, recordCount);
});

test('不默默截断消息，也不把 kind 字段误当适配器的 type', (t) => {
  const f = fixture(t);
  assert.throws(() => f.outbox.enqueue(request({ messages: [{ kind: 'text', text: '错误协议' }] })), { code: 'OUTBOX_MESSAGES' });
  assert.throws(() => f.outbox.enqueue(request({ messages: Array.from({ length: 17 }, () => ({ type: 'text', text: '一条' })) })), { code: 'OUTBOX_MESSAGES' });
  assert.throws(() => f.outbox.enqueue(request({ messages: [{ type: 'text', text: '中'.repeat(1400) }] })), { code: 'OUTBOX_MESSAGES' });
  assert.equal(f.outbox.list().length, 0);
});
