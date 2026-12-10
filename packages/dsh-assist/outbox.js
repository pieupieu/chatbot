import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendJsonLine, codedError, readJson, writeJson } from './storage.js';

const CLAIM_TIMEOUT_MS = 180_000;
const STATUSES = new Set(['queued', 'claimed', 'sent', 'failed', 'unknown', 'cancelled']);
const CANCELLABLE = new Set(['queued', 'claimed', 'unknown']);

function dataDirectory(base) {
  const directory = typeof base === 'string' ? base : base?.dataDir;
  if (typeof directory !== 'string' || !directory.trim()) throw codedError('OUTBOX_CONFIG', '发件箱缺少 dataDir');
  return path.resolve(directory);
}

function dateValue(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function safeRecord(callback, record) {
  try {
    const result = callback(record);
    if (typeof result?.catch === 'function') result.catch(() => {});
  } catch { /* 日志回调失败不回滚已持久化的发送状态。 */ }
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 16) {
    throw codedError('OUTBOX_MESSAGES', '每个发件任务需要 1–16 条消息');
  }
  return messages.map((message) => {
    if (message?.type === 'text' && typeof message.text === 'string' && message.text.trim()) {
      if (Buffer.byteLength(message.text, 'utf8') > 4094) throw codedError('OUTBOX_MESSAGES', '微信单条文字超过 4094 UTF-8 字节，请先分段');
      return { type: 'text', text: message.text };
    }
    if (message?.type === 'image' && typeof message.path === 'string' && message.path.trim()) return { type: 'image', path: message.path };
    throw codedError('OUTBOX_MESSAGES', '消息必须使用原适配器的 {type:text,text} 或 {type:image,path} 格式');
  });
}

/** 保留 protocol 3 的文件和发送格式；状态及回执只增补，终态任务不删除。 */
export function createOutbox(base, { now = () => Date.now(), authorize = () => true, onRecord = () => {} } = {}) {
  const file = path.join(dataDirectory(base), 'wechat-outbox.json');
  const iso = () => new Date(now()).toISOString();

  function record(events, job, event, reason) {
    events.push({ event, at: iso(), jobId: job.id, accountId: job.accountId, conversationId: job.chatId,
      sessionId: job.sessionId, turnId: job.turnId, status: job.status, confirmed: job.confirmed ?? 0, ...(reason ? { reason } : {}) });
  }

  function transition(events, job, status, reason) {
    if (job.status === status && job.reason === reason) return;
    job.status = status;
    job.updatedAt = iso();
    if (reason) job.reason = reason;
    else delete job.reason;
    if (status === 'cancelled') job.cancelledAt = iso();
    if (status === 'sent') job.sentAt = iso();
    if (status === 'failed') job.failedAt = iso();
    if (status === 'unknown') job.unknownAt = iso();
    record(events, job, `outbox-${status}`, reason);
  }

  function reconcile(box, events) {
    for (const job of box.jobs) {
      if (!job || typeof job !== 'object' || Array.isArray(job)) throw codedError('OUTBOX_FORMAT', '发件箱包含无效任务，原文件已保留');
      if (!job.chatId && job.conversationId) job.chatId = job.conversationId;
      if (!job.conversationId && job.chatId) job.conversationId = job.chatId;
      if (!STATUSES.has(job.status)) {
        // 旧版已经领走的任务无法确定是否发出，绝不能重新排队。
        const invalidStatus = job.status != null && job.status !== '';
        transition(events, job, job.claimedAt || invalidStatus ? 'unknown' : 'queued', invalidStatus ? 'unrecognized-status' : job.claimedAt ? 'legacy-claimed-unconfirmed' : undefined);
        job.origin ??= 'legacy';
      }
      job.confirmed ??= 0;
      if (job.status === 'claimed') {
        const claimed = dateValue(job.claimedAt);
        if (!Number.isFinite(claimed) || now() - claimed >= CLAIM_TIMEOUT_MS) {
          transition(events, job, 'unknown', 'receipt-timeout');
          continue;
        }
      }
      if ((job.status === 'queued' || job.status === 'claimed') && job.expiresAt != null) {
        const expiry = dateValue(job.expiresAt);
        if (!Number.isFinite(expiry) || now() >= expiry) transition(events, job, 'cancelled', 'expired');
      }
    }
  }

  // 所有读改写均为同步操作且每次重读，多个本进程实例不会拿缓存覆盖对方。
  function transaction(operation) {
    const box = readJson(file, { version: 2, jobs: [] });
    if (!box || typeof box !== 'object' || !Array.isArray(box.jobs)) throw codedError('OUTBOX_FORMAT', '发件箱格式错误，原文件已保留');
    const before = JSON.stringify(box);
    const events = [];
    reconcile(box, events);
    box.version = 2;
    const result = operation(box, events);
    if (JSON.stringify(box) !== before) writeJson(file, box);
    for (const event of events) safeRecord(onRecord, event);
    return structuredClone(result);
  }

  function acceptReceipt(box, events, input) {
    if (!input || typeof input !== 'object' || typeof input.id !== 'string') return { ok: false, code: 'OUTBOX_RECEIPT', error: '回执缺少任务 id' };
    const job = box.jobs.find((candidate) => candidate.id === input.id);
    if (!job) return { ok: false, code: 'OUTBOX_NOT_FOUND', error: '回执对应任务不存在' };
    if ((input.accountId != null && input.accountId !== job.accountId) || (input.chatId != null && input.chatId !== job.chatId)) {
      return { ok: false, code: 'OUTBOX_RECEIPT_IDENTITY', error: '回执账号或聊天与任务不匹配' };
    }
    if (!job.claimedAt) return { ok: false, code: 'OUTBOX_NOT_CLAIMED', error: '任务尚未领取，不能接受发送回执' };
    if (!['sent', 'failed', 'unknown', 'partial', 'pending'].includes(input.status)) return { ok: false, code: 'OUTBOX_RECEIPT', error: '回执状态无效' };
    const hasCount = typeof input.confirmed === 'number' || (typeof input.confirmed === 'string' && /^\d+$/.test(input.confirmed));
    const confirmed = hasCount ? Number(input.confirmed) : null;
    if (hasCount && (!Number.isInteger(confirmed) || confirmed < 0 || confirmed > job.messages.length)) {
      return { ok: false, code: 'OUTBOX_RECEIPT', error: '回执确认数量无效' };
    }
    if (JSON.stringify(job.lastReceipt) === JSON.stringify(input)) return { ok: true, duplicate: true, job };
    job.lastReceipt = structuredClone(input);
    job.receiptAt = iso();
    job.confirmed = Math.max(Number(job.confirmed) || 0, confirmed ?? 0);
    // 完整确认数是唯一送达依据；status:sent 本身不足以证明所有分段已发出。
    if (job.confirmed === job.messages.length) transition(events, job, 'sent');
    else if (job.status !== 'sent' && input.status === 'failed') transition(events, job, 'failed', 'adapter-reported-failure');
    else if (job.status !== 'sent' && (input.status === 'sent' || input.status === 'unknown')) transition(events, job, 'unknown', 'incomplete-confirmation');
    record(events, job, 'outbox-receipt', input.status);
    return { ok: true, job };
  }

  return {
    enqueue(input) {
      if (!input || typeof input.conversationId !== 'string' || !input.conversationId.trim()) throw codedError('OUTBOX_CHAT', '发件任务缺少 conversationId');
      const messages = normalizeMessages(input.messages);
      let expiresAt = null;
      if (input.expiresAt != null) {
        const expiry = dateValue(input.expiresAt);
        if (!Number.isFinite(expiry)) throw codedError('OUTBOX_EXPIRY', 'expiresAt 不是有效时间');
        expiresAt = new Date(expiry).toISOString();
      }
      const identity = {
        accountId: typeof input.accountId === 'string' && input.accountId ? input.accountId : null,
        conversationId: input.conversationId.trim(),
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : null,
        turnId: typeof input.turnId === 'string' ? input.turnId : null,
        origin: typeof input.origin === 'string' ? input.origin : 'assistant',
      };
      const dedupeKey = identity.sessionId && identity.turnId
        ? createHash('sha256').update(JSON.stringify({ ...identity, messages })).digest('hex') : null;
      return transaction((box, events) => {
        const existing = dedupeKey && box.jobs.find((job) => job.dedupeKey === dedupeKey);
        if (existing) return existing;
        const job = {
          id: randomBytes(32).toString('hex'), ...identity, chatId: identity.conversationId,
          memoryRevision: input.memoryRevision ?? null,
          messages, sourceMessageIds: Array.isArray(input.sourceMessageIds) ? input.sourceMessageIds.filter((id) => typeof id === 'string') : [],
          createdAt: iso(), updatedAt: iso(), claimedAt: null, expiresAt,
          status: 'queued', confirmed: 0, dedupeKey,
        };
        box.jobs.push(job);
        record(events, job, 'outbox-queued');
        return job;
      });
    },
    poll({ accountId, chats, receipt: incomingReceipt, receipts } = {}) {
      return transaction((box, events) => {
        const received = [...(incomingReceipt ? [incomingReceipt] : []), ...(Array.isArray(receipts) ? receipts : [])];
        for (const input of received) acceptReceipt(box, events, accountId && input ? { ...input, accountId } : input);
        const allowedChats = Array.isArray(chats) ? new Set(chats.map((chat) => typeof chat === 'string' ? chat : chat?.id).filter(Boolean)) : null;
        let selected = null;
        for (const job of box.jobs) {
          if (job.status !== 'queued' && job.status !== 'claimed') continue;
          let permission;
          try { permission = authorize(structuredClone(job)); }
          catch (error) { permission = { ok: false, reason: `authorization-error: ${error.message}` }; }
          if (!(permission === true || permission?.ok === true)) {
            transition(events, job, 'cancelled', permission?.reason || 'authorization-changed');
            continue;
          }
          if (job.status !== 'queued' || selected) continue;
          // 账号未绑定的旧任务不能交给任意当前账号；账号之间只等待、不转移。
          if (!job.accountId) { transition(events, job, 'cancelled', 'account-unbound'); continue; }
          if (typeof accountId !== 'string' || !accountId || job.accountId !== accountId) continue;
          if (allowedChats && !allowedChats.has(job.chatId)) continue;
          job.claimedAt = iso();
          transition(events, job, 'claimed');
          selected = job;
        }
        return { ok: true, jobs: selected ? [selected] : [] };
      });
    },
    receipt(input) { return transaction((box, events) => acceptReceipt(box, events, input)); },
    list() { return transaction((box) => box.jobs); },
    invalidate(predicate, reason = 'invalidated') {
      if (typeof predicate !== 'function') throw codedError('OUTBOX_INVALIDATE', 'invalidate 需要筛选函数');
      return transaction((box, events) => {
        const jobs = [];
        for (const job of box.jobs) {
          if (CANCELLABLE.has(job.status) && predicate(structuredClone(job))) {
            transition(events, job, 'cancelled', String(reason));
            jobs.push(job);
          }
        }
        return { ok: true, count: jobs.length, jobs };
      });
    },
    pendingCount() { return transaction((box) => box.jobs.filter((job) => job.status === 'queued' || job.status === 'claimed').length); },
  };
}

/** 只查看当前回合媒体，绝不在入箱持久化前删除。旧无回合队列移入隔离目录。 */
export function peekMedia(base, sessionId, turnId, { onRecord = () => {}, now = () => Date.now() } = {}) {
  const dataDir = dataDirectory(base);
  const queueDir = path.join(dataDir, 'media-queue');
  const quarantineDir = path.join(dataDir, 'media-quarantine');
  const messages = [], files = [], quarantined = [];
  function isolate(file, reason) {
    if (!fs.existsSync(file)) return;
    fs.mkdirSync(quarantineDir, { recursive: true });
    const destination = path.join(quarantineDir, `${now()}-${randomUUID()}-${path.basename(file)}`);
    try { fs.renameSync(file, destination); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const record = { event: 'media-quarantined', at: new Date(now()).toISOString(), file: destination, reason };
    quarantined.push(record);
    appendJsonLine(path.join(dataDir, 'media-queue-audit.jsonl'), record);
    safeRecord(onRecord, record);
  }
  const legacy = path.join(dataDir, 'media-queue.json');
  // 旧数组没有可核实的回合关联，保留原文件供核对，不自动挂入新回合。
  if (fs.existsSync(legacy)) isolate(legacy, 'legacy-media-queue-without-verifiable-turn');
  if (typeof sessionId !== 'string' || !sessionId || typeof turnId !== 'string' || !turnId) {
    return { messages, files, quarantined };
  }
  if (!fs.existsSync(queueDir)) return { messages, files, quarantined };
  for (const name of fs.readdirSync(queueDir).filter((name) => name.endsWith('.json')).sort()) {
    const file = path.join(queueDir, name);
    let item;
    try { item = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') isolate(file, 'invalid-media-task'); continue; }
    if (!item || item.status !== 'pending' || typeof item.id !== 'string' || `${item.id}.json` !== name || typeof item.sessionId !== 'string' || !item.sessionId || typeof item.turnId !== 'string' || !item.turnId || typeof item.path !== 'string' || !item.path) {
      isolate(file, 'invalid-media-task');
      continue;
    }
    if (item.sessionId !== sessionId) continue;
    if (item.turnId !== turnId) { isolate(file, 'media-turn-mismatch'); continue; }
    try { if (!fs.statSync(item.path).isFile()) throw new Error('not a file'); }
    catch { isolate(file, 'media-file-missing'); continue; }
    messages.push({ type: 'image', path: item.path });
    files.push(file);
  }
  return { messages, files, quarantined };
}

/** 只在 enqueue 已成功后调用；删除失败返回错误，原任务文件留待核对。 */
export function commitMedia(files) {
  if (!Array.isArray(files)) throw codedError('OUTBOX_MEDIA_FILES', 'commitMedia 需要任务文件列表');
  const committed = [], errors = [];
  for (const file of files) {
    if (typeof file !== 'string' || path.basename(path.dirname(file)) !== 'media-queue' || !file.endsWith('.json')) {
      errors.push({ file, error: '不是媒体队列任务文件' });
      continue;
    }
    try { fs.rmSync(file, { force: true }); committed.push(file); }
    catch (error) { errors.push({ file, error: error.message }); }
  }
  return { ok: errors.length === 0, committed, errors };
}
