import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, deferred, extractEveryMessage, extractionRows, readJson, readLines } from './helpers.mjs';

test('未知聊天和已禁用聊天均不记录上下文、观察或记忆', async t => {
  const h = createHarness(t, { chats: [{ id: 'disabled@chatroom', mode: 'disabled', trigger: 'smart' }] });
  for (const chatId of ['disabled@chatroom', 'unknown@chatroom']) {
    const response = await h.request('/dsh-assist/wechat/ask', { method: 'POST', body: h.message({ chatId, text: '这段话不能进入记忆' }) });
    assert.equal(response.status, 200);
    assert.equal(response.body.reason, 'not-enabled');
  }
  assert.deepEqual(readJson(h.service.paths.recent, {}), {});
  assert.deepEqual(readLines(h.service.paths.observations), []);
  assert.deepEqual(readJson(h.service.paths.processed, []), []);
  assert.equal(h.service.memory.listEntries().entries.length, 0);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.auxiliary.length, 0);
});

test('仅观察聊天保存真实身份和原消息，但不进行判断或排队回复', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'observe', trigger: 'smart' }] });
  const result = h.receive({ id: 'observe-1', text: '我喜欢不加糖的咖啡', mentionIds: ['bot-a'] });
  assert.equal(result.reason, 'observe');
  assert.equal(result.text, '');
  assert.equal(await h.flush(), null);
  const observations = readLines(h.service.paths.observations);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].accountId, 'bot-a');
  assert.equal(observations[0].conversationId, 'room-a@chatroom');
  assert.equal(observations[0].speakerId, 'alice');
  assert.equal(observations[0].messageId, 'observe-1');
  assert.equal(Object.values(readJson(h.service.paths.recent))[0][0].text, '我喜欢不加糖的咖啡');
  assert.equal(h.calls.auxiliary.length, 0);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.service.outbox.list().length, 0);
});

test('同账号同聊天消息去重持久化，重启后保持，换账号不误去重', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'observe' }] });
  assert.equal(h.receive({ id: 'repeat-1' }).reason, 'observe');
  assert.equal(h.receive({ id: 'repeat-1' }).duplicate, true);
  assert.equal(readLines(h.service.paths.observations).length, 1);
  await h.restart();
  assert.equal(h.receive({ id: 'repeat-1' }).duplicate, true);
  assert.equal(readLines(h.service.paths.observations).length, 1);
  const host = readJson(h.hostFile); host.selfId = 'bot-b'; fs.writeFileSync(h.hostFile, JSON.stringify(host));
  await h.restart();
  assert.equal(h.receive({ id: 'repeat-1' }).duplicate, undefined);
  assert.deepEqual(readLines(h.service.paths.observations).map(row => row.accountId), ['bot-a', 'bot-b']);
});

test('真实 @ 直接请求绕过参与判断，只生成一个持久出站任务', async t => {
  const h = createHarness(t);
  assert.equal(h.receive({ id: 'direct-1', mentionIds: ['bot-a'] }).category, 'direct');
  const result = await h.flush();
  assert.equal(result.ok, true);
  assert.equal(result.queued, true);
  assert.equal(result.job.status, 'queued');
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.auxiliary.length, 0);
  assert.equal(h.receive({ id: 'direct-1', mentionIds: ['bot-a'] }).duplicate, true);
  assert.equal(await h.flush(), null);
  const jobs = h.service.outbox.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].chatId, 'room-a@chatroom');
  assert.deepEqual(jobs[0].sourceMessageIds, ['direct-1']);
  assert.deepEqual(jobs[0].messages, [{ type: 'text', text: '收到，我来处理。' }]);
  assert.equal(h.marker(jobs[0].sessionId).active, false);
});

test('协议 3 的领取与明确回执形成 queued → claimed → sent，重启保留事实', async t => {
  const h = createHarness(t);
  h.receive({ id: 'receipt-1', mentionIds: ['bot-a'] });
  const generated = await h.flush();
  const call = body => h.request('/dsh-world/worlds/assist/wechat/ask', { method: 'POST', body });
  assert.equal((await call({ outbox: { accountId: 'another-bot', chats: [{ id: 'room-a@chatroom' }] } })).body.job, undefined);
  assert.equal(h.service.outbox.list()[0].status, 'queued');
  const polled = await call({ outbox: { accountId: 'bot-a', chats: [{ id: 'room-a@chatroom' }] } });
  assert.equal(polled.status, 200);
  assert.equal(polled.body.accepted, true);
  assert.deepEqual(polled.body.settings, { contextMessages: 8, bufferSeconds: 3 });
  assert.deepEqual(Object.keys(polled.body.job).sort(), ['accountId', 'chatId', 'id', 'messages']);
  assert.match(polled.body.job.id, /^[0-9a-f]{64}$/);
  assert.equal(polled.body.job.id, generated.job.id);
  assert.equal(h.service.outbox.list()[0].status, 'claimed');
  assert.equal((await call({ outbox: { accountId: 'bot-a', chats: [{ id: 'room-a@chatroom' }] } })).body.job, undefined);
  await call({ receipt: { id: generated.job.id, status: 'sent', confirmed: 1 } });
  assert.equal(h.service.outbox.list()[0].status, 'sent');
  await h.restart();
  assert.equal(h.service.outbox.list()[0].status, 'sent');
  assert.equal((await call({ outbox: { accountId: 'bot-a' } })).body.job, undefined);
});

test('退出插件保留尚未领取的出站任务，重启可继续领取', async t => {
  const h = createHarness(t);
  h.receive({ id: 'restart-queued', mentionIds: ['bot-a'] });
  const result = await h.flush();
  await h.restart();
  assert.equal(h.service.outbox.list()[0].status, 'queued');
  const polled = await h.service.wechat({ outbox: { accountId: 'bot-a', chats: [{ id: 'room-a@chatroom' }] } });
  assert.equal(polled.job.id, result.job.id);
});

test('图片在出站任务持久化后消费，错回合隔离，别的会话保持原位', async t => {
  const h = createHarness(t);
  let current, stale, elsewhere, durableSawQueue = false;
  h.hooks.onReply = ({ sessionId }) => {
    const marker = h.marker(sessionId);
    assert.equal(marker.active, true);
    current = h.writeMedia({ sessionId, turnId: marker.turnId });
    stale = h.writeMedia({ sessionId, turnId: 'old-turn' });
    elsewhere = h.writeMedia({ sessionId: 'another-session', turnId: marker.turnId });
    return '图片已生成，等待发送。';
  };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === path.join(h.base.dataDir, 'wechat-outbox.json')) durableSawQueue = fs.existsSync(current.file);
    return rename(source, destination);
  });
  const result = await h.service.dispatch({ text: '画一只猫', conversationId: 'room-a@chatroom', group: true, send: true });
  assert.equal(result.queued, true);
  assert.equal(durableSawQueue, true);
  assert.deepEqual(result.job.messages, [{ type: 'text', text: '图片已生成，等待发送。' }, { type: 'image', path: current.image }]);
  assert.equal(fs.existsSync(current.file), false);
  assert.equal(fs.existsSync(current.image), true);
  assert.equal(fs.existsSync(stale.file), false);
  assert.equal(fs.existsSync(elsewhere.file), true);
  assert.ok(readLines(path.join(h.base.dataDir, 'media-queue-audit.jsonl')).some(row => row.reason === 'media-turn-mismatch'));
  assert.equal(h.marker(result.sessionId).active, false);
});

test('出站持久化失败时不消费媒体，也不回报已经排队', async t => {
  const h = createHarness(t); let media;
  h.hooks.onReply = ({ sessionId }) => {
    media = h.writeMedia({ sessionId, turnId: h.marker(sessionId).turnId });
    return '生成结果';
  };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === path.join(h.base.dataDir, 'wechat-outbox.json')) throw Object.assign(new Error('模拟磁盘已满'), { code: 'ENOSPC' });
    return rename(source, destination);
  });
  const response = await h.request('/dsh-assist/dispatch', { method: 'POST', body: { text: '生成图片', conversationId: 'room-a@chatroom', group: true, send: true } });
  assert.equal(response.status, 500);
  assert.equal(response.body.ok, false);
  assert.match(response.body.error, /模拟磁盘已满/);
  assert.equal(response.body.queued, undefined);
  assert.equal(fs.existsSync(media.file), true);
  assert.equal(h.service.outbox.list().length, 0);
  assert.equal(h.marker('fixture-session-1').active, false);
});

test('出站已持久化但媒体任务清理失败时保留成功事实并写错误记录', async t => {
  const h = createHarness(t); let media;
  h.hooks.onReply = ({ sessionId }) => {
    media = h.writeMedia({ sessionId, turnId: h.marker(sessionId).turnId });
    return '图片已生成';
  };
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (media && file === media.file) throw Object.assign(new Error('模拟清理被占用'), { code: 'EBUSY' });
    return remove(file, options);
  });
  const result = await h.service.dispatch({ text: '画图', conversationId: 'room-a@chatroom', group: true, send: true });
  assert.equal(result.queued, true);
  assert.equal(h.service.outbox.list().length, 1);
  assert.equal(fs.existsSync(media.file), true);
  assert.ok(readLines(h.service.paths.records).some(row => row.type === 'error' && JSON.stringify(row).includes('模拟清理被占用')));
});

test('人工记忆修改取消在途生成并使旧版本待发任务失效', async t => {
  const h = createHarness(t);
  const old = await h.service.dispatch({ text: '先生成一个待发回复', conversationId: 'room-a@chatroom', group: true, send: true });
  const started = deferred(), release = deferred(); let runningSignal, sessionId;
  h.hooks.onReply = input => { runningSignal = input.signal; sessionId = input.sessionId; started.resolve(); return release.promise; };
  const inflight = h.service.dispatch({ text: '使用旧记忆生成', conversationId: 'room-a@chatroom', group: true, send: true }).then(value => ({ value }), error => ({ error }));
  await started.promise;
  const changed = await h.request('/dsh-assist/memories', { method: 'POST', body: { expectedRevision: 0, entry: { subjectId: 'alice', conversationId: 'room-a@chatroom', scope: { type: 'conversation', conversationId: 'room-a@chatroom' }, kind: 'preference', factKey: 'coffee', content: '现在喜欢无糖咖啡' } } });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.ok, true);
  assert.equal(changed.body.revision, 1);
  const cancelled = await inflight;
  release.resolve('这段迟到的旧记忆回复不能发送');
  assert.equal(cancelled.error?.code, 'ABORTED');
  assert.equal(runningSignal.aborted, true);
  assert.ok(h.calls.cancels.some(call => call.sessionId === sessionId));
  assert.equal(h.marker(sessionId).active, false);
  assert.equal(h.service.outbox.list().length, 1);
  assert.equal(h.service.outbox.list()[0].id, old.job.id);
  assert.equal(h.service.outbox.list()[0].status, 'cancelled');
  assert.equal((await h.service.wechat({ outbox: { accountId: 'bot-a' } })).job, undefined);
});

test('整理按账号聊天分批，超过 batchSize 从最旧观察开始推进', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'observe' }, { id: 'room-b@chatroom', mode: 'observe' }], config: { memory: { batchSize: 3 } }, onAux: extractEveryMessage });
  for (const [id, chatId] of [['a-1', 'room-a@chatroom'], ['b-1', 'room-b@chatroom'], ['a-2', 'room-a@chatroom'], ['b-2', 'room-b@chatroom'], ['a-3', 'room-a@chatroom']]) h.receive({ id, chatId, text: `明确事实 ${id}` });
  const first = await h.service.runProfileUpdate(true);
  assert.equal(first.processed, 3);
  assert.equal(first.pending, 2);
  assert.equal(h.service.memory.state().offsetLines, 3);
  assert.equal(h.calls.auxiliary.length, 2);
  const batches = h.calls.auxiliary.map(call => extractionRows(call.prompt));
  assert.deepEqual(batches.map(batch => batch.map(row => row.messageId)), [['a-1', 'a-2'], ['b-1']]);
  for (const batch of batches) assert.equal(new Set(batch.map(row => JSON.stringify([row.accountId, row.conversationId]))).size, 1);
  assert.deepEqual(h.service.memory.listEntries().entries.flatMap(entry => entry.sourceMessageIds).sort(), ['a-1', 'a-2', 'b-1']);
  const second = await h.service.runProfileUpdate(true);
  assert.equal(second.processed, 2);
  assert.equal(second.pending, 0);
  assert.equal(h.service.memory.state().offsetLines, 5);
  const entries = h.service.memory.listEntries().entries;
  assert.equal(entries.length, 5);
  for (const entry of entries) assert.equal(entry.scope.conversationId, entry.sourceMessageIds[0].startsWith('a-') ? 'room-a@chatroom' : 'room-b@chatroom');
  assert.equal(h.calls.prompts.length, 0);
});

for (const [label, broken, code] of [['非 JSON', '不是 JSON', 'INVALID_JSON'], ['无 entries 对象', {}, 'INVALID_MEMORY_PATCH']]) {
  test(`档案返回${label}不推进游标，修复后可重试同一批`, async t => {
    const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'observe' }], onAux: () => broken });
    h.receive({ id: 'profile-retry', text: '我将于明年搬家' });
    await assert.rejects(h.service.runProfileUpdate(true), error => error.code === code);
    assert.equal(h.service.memory.state().offsetLines, 0);
    assert.equal(h.service.memory.listEntries().entries.length, 0);
    h.hooks.onAux = extractEveryMessage;
    assert.equal((await h.service.runProfileUpdate(true)).processed, 1);
    assert.equal(h.service.memory.state().offsetLines, 1);
    assert.equal(h.service.memory.listEntries().entries.length, 1);
    assert.deepEqual(h.calls.auxiliary.map(call => extractionRows(call.prompt)[0].messageId), ['profile-retry', 'profile-retry']);
  });
}

test('同批第二个聊天失败不移动全局游标，重试不会重复首个聊天的记忆', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'observe' }, { id: 'room-b@chatroom', mode: 'observe' }] });
  h.receive({ id: 'partial-a', text: '甲群事实', chatId: 'room-a@chatroom' });
  h.receive({ id: 'partial-b', text: '乙群事实', chatId: 'room-b@chatroom' });
  h.hooks.onAux = input => extractionRows(input.prompt)[0].conversationId === 'room-b@chatroom' ? 'bad JSON' : extractEveryMessage(input);
  await assert.rejects(h.service.runProfileUpdate(true), error => error.code === 'INVALID_JSON');
  assert.equal(h.service.memory.state().offsetLines, 0);
  assert.equal(h.service.memory.listEntries().entries.length, 1);
  h.hooks.onAux = extractEveryMessage;
  const retried = await h.service.runProfileUpdate(true);
  assert.equal(retried.processed, 2);
  assert.equal(h.service.memory.state().offsetLines, 2);
  assert.equal(h.service.memory.listEntries().entries.length, 2);
});

test('后台记忆整理遇到待发消息时延后，不取消刚生成的回复', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'reply' }, { id: 'room-b@chatroom', mode: 'observe' }], config: { memory: { updateEvery: 1 } }, onAux: extractEveryMessage });
  h.receive({ id: 'background-memory', chatId: 'room-b@chatroom', text: '待整理事实' });
  const reply = await h.service.dispatch({ text: '待发送', conversationId: 'room-a@chatroom', send: true });
  const result = await h.service.runProfileUpdate(false);
  assert.equal(result.skipped, true);
  assert.equal(h.calls.auxiliary.length, 0);
  assert.equal(h.service.memory.state().offsetLines, 0);
  assert.equal(h.service.outbox.list().find(job => job.id === reply.job.id).status, 'queued');
});

test('后台记忆整理遇到进行中的会话时延后，不中途撤销回复', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'reply' }, { id: 'room-b@chatroom', mode: 'observe' }], config: { memory: { updateEvery: 1 } }, onAux: extractEveryMessage });
  h.receive({ id: 'background-inflight', chatId: 'room-b@chatroom', text: '待整理事实' });
  const started = deferred(), release = deferred(); let signal;
  h.hooks.onReply = input => { signal = input.signal; started.resolve(); return release.promise; };
  const reply = h.service.dispatch({ text: '正在思考', conversationId: 'room-a@chatroom', send: false });
  await started.promise;
  const result = await h.service.runProfileUpdate(false);
  assert.equal(result.skipped, true);
  assert.equal(h.calls.auxiliary.length, 0);
  assert.equal(signal.aborted, false);
  release.resolve('完整回复');
  assert.equal((await reply).text, '完整回复');
  assert.equal(h.service.memory.state().offsetLines, 0);
});

test('后台整理启动后新回复进入待发队列，整理提交前再次检查并延后', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'reply' }, { id: 'room-b@chatroom', mode: 'observe' }], config: { memory: { updateEvery: 1 } } });
  h.receive({ id: 'profile-before-reply', chatId: 'room-b@chatroom', text: '这条事实稍后再整理' });
  const started = deferred(), release = deferred();
  h.hooks.onAux = async input => { started.resolve(); await release.promise; return extractEveryMessage(input); };
  const profile = h.service.runProfileUpdate(false).then(value => ({ value }), error => ({ error }));
  await started.promise;
  const reply = await h.service.dispatch({ text: '这是整理期间收到的新请求', conversationId: 'room-a@chatroom', send: true });
  release.resolve();
  const outcome = await profile;
  assert.equal(h.service.outbox.list().find(job => job.id === reply.job.id).status, 'queued');
  assert.equal(h.service.memory.getRevision(), 0);
  assert.equal(h.service.memory.state().offsetLines, 0);
  assert.ok(outcome.value?.skipped || ['ABORTED', 'STATE_CHANGED'].includes(outcome.error?.code));
});

test('真实请求处理器拒绝错误适配器 token 与跨站设置写入', async t => {
  const h = createHarness(t);
  const denied = await h.request('/dsh-assist/wechat/ask', { method: 'POST', token: 'wrong-token', body: h.message() });
  assert.equal(denied.status, 401);
  assert.equal(readLines(h.service.paths.observations).length, 0);
  const previous = h.service.configStore.load().revision;
  const forged = await h.request('/dsh-assist/config', { method: 'POST', body: { patch: { runtime: { paused: true } } }, headers: { origin: 'https://unrelated.example' } });
  assert.equal(forged.status, 403);
  assert.equal(h.service.configStore.load().revision, previous);
});

test('删除来源后，后续参与判断和最终回复都不重新注入旧原文', async t => {
  const h = createHarness(t, { chats: [{ id: 'room-a@chatroom', mode: 'observe', trigger: 'smart' }] });
  h.receive({ id: 'old-fact', text: '旧事实唯一标记：紫色茶杯七号' });
  const observations = readLines(h.service.paths.observations);
  const merged = h.service.memory.mergePatch({ entries: [{ subjectId: 'alice', kind: 'fact', factKey: 'cup', content: '紫色茶杯七号', sourceMessageIds: ['old-fact'] }] }, { observations });
  const entry = merged.entries[0];
  await h.request('/dsh-assist/memories', { method: 'DELETE', body: { id: entry.id, expectedRevision: entry.revision } });
  await h.service.updateConfig({ chatOverrides: { 'room-a@chatroom': { mode: 'reply', participation: 'autonomous' } } });
  h.hooks.onAux = () => ({ action: 'reply', reasonCode: 'unanswered-question', targetMessageIds: ['new-question'], taskKind: 'question' });
  h.receive({ id: 'new-question', text: '有人知道明天的安排吗？' });
  const result = await h.flush();
  assert.equal(result.queued, true);
  assert.equal(h.calls.auxiliary.some(call => call.prompt.includes('紫色茶杯七号')), false);
  assert.equal(h.calls.prompts.some(call => call.prompt.includes('紫色茶杯七号')), false);
});

test('主人绑定更新后，旧主人不能依靠启动时缓存继续读私有记忆', async t => {
  const h = createHarness(t, { config: { master: { id: 'owner-old', name: '旧主人' } } });
  await h.restart();
  await h.request('/dsh-assist/memories', { method: 'POST', body: { entry: { subjectId: 'owner-old', kind: 'fact', content: '只属于主人可见的内容', scope: { type: 'private' } } } });
  const oldContext = await h.request('/dsh-assist/context', { method: 'POST', body: { speakerId: 'owner-old', conversationId: 'owner-old' } });
  assert.match(oldContext.body.context, /只属于主人可见的内容/);
  await h.service.updateConfig({ master: { id: 'owner-new', name: '新主人' } });
  const denied = await h.request('/dsh-assist/context', { method: 'POST', body: { speakerId: 'owner-old', conversationId: 'owner-old' } });
  assert.equal(denied.body.context.includes('只属于主人可见的内容'), false);
  const allowed = await h.request('/dsh-assist/context', { method: 'POST', body: { speakerId: 'owner-new', conversationId: 'owner-new' } });
  assert.match(allowed.body.context, /只属于主人可见的内容/);
});

test('本地测试使用独立会话，不把未投递的测试回答混入微信会话', async t => {
  const h = createHarness(t);
  const preview = await h.service.dispatch({ conversationId: 'room-a@chatroom', text: '这是一条仅本地测试', send: false });
  assert.equal(h.service.outbox.list().length, 0);
  h.receive({ id: 'real-message', text: '请回复真正的群消息', mentionIds: ['bot-a'] });
  const delivered = await h.flush();
  assert.equal(delivered.queued, true);
  assert.notEqual(delivered.sessionId, preview.sessionId);
  assert.equal(h.service.listRooms()[0].sessionId, delivered.sessionId);
});
