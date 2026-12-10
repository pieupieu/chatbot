import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson, codedError } from './storage.js';
import { inQuietHours } from './config.js';

const cleanId = value => String(value ?? '').replace(/^wechat:/, '');
export function normalizeMessage(body, accountId = '') {
  const raw = body.identity ?? {};
  const conversationId = cleanId(raw.conversationId || raw.chatId || raw.speakerId);
  const group = raw.group === true || raw.conversationType === 'group' || conversationId.endsWith('@chatroom');
  const id = typeof body.id === 'string' ? body.id : typeof body.messageId === 'string' ? body.messageId : '';
  const identity = { ...raw, platform: 'wechat', accountId: cleanId(accountId || raw.accountId), conversationId,
    conversationType: group ? 'group' : 'private', group, speakerId: cleanId(raw.speakerId || (!group ? conversationId : '')),
    mentionIds: (Array.isArray(raw.mentionIds) ? raw.mentionIds : []).map(cleanId) };
  return { messageId: id, id, platform: 'wechat', accountId: identity.accountId, conversationId,
    speakerId: identity.speakerId, speakerName: String(raw.speakerName || identity.speakerId),
    timestamp: typeof body.timestamp === 'string' && Number.isFinite(Date.parse(body.timestamp)) ? body.timestamp : null,
    receivedAt: new Date().toISOString(),
    text: typeof body.text === 'string' ? body.text.slice(0, 30000) : '', identity,
    media: Array.isArray(body.media) ? body.media : [], key: JSON.stringify(['wechat', identity.accountId, conversationId]) };
}

export function classifyRequest(message, { persona, botId, lastReply, now = Date.now(), continuationSeconds = 90 }) {
  const identity = message.identity;
  if (!identity.group) return 'direct';
  if (botId && identity.mentionIds?.includes(cleanId(botId))) return 'direct';
  const reply = identity.replyTo ?? message.replyTo;
  if (botId && (identity.replyToBot === true || cleanId(identity.replyToSpeakerId || reply?.speakerId) === cleanId(botId))) return 'direct';
  // Typed nicknames are context for the semantic judge, never a substitute for real mention IDs.
  const addressingSomeoneElse = identity.mentionIds?.some(id => id !== cleanId(botId));
  if (lastReply && now - lastReply.at <= continuationSeconds * 1000 && lastReply.speakerId === message.speakerId &&
      !addressingSomeoneElse && /^(继续(?:讲|说|解释|分析|往下|吧|。|！|!|$)|再(?:详细|具体|解释|说|展开|举个)|(?:那|这|所以|为什么|怎么|能不能|可不可以|意思是).*(?:[？?]|怎么|为什么|能否|解释|说明|展开))/u.test(message.text.trim())) return 'continuation';
  return 'autonomous';
}

/** Only admission and scheduling live here; the reply callback owns actual model/session/transport work. */
export function createAutonomy({ base, getPolicy, getPersona, getBotId, getRecent, judge, reply, onRecord = () => {}, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  const file = path.join(base.dataDir, 'participation-state.json');
  const persistent = readJson(file, { chats: {} });
  const states = new Map();
  let closed = false;
  const record = (type, message, reason, details = {}) => onRecord({ type, chatId: message.conversationId, reason, details });
  function state(key) {
    if (!states.has(key)) states.set(key, { pending: [], timer: null, firstAt: 0, version: 0, running: null, waitingIds: new Set(), lastReply: null });
    return states.get(key);
  }
  function limits(key) {
    const entry = persistent.chats[key] ??= { judgments: [], replies: [] };
    entry.judgments = (entry.judgments ?? []).filter(t => now() - t < 3600000);
    entry.replies = (entry.replies ?? []).filter(t => now() - t.at < 3600000);
    return entry;
  }
  function schedule(key, immediate = false) {
    const s = state(key);
    if (closed || !s.pending.length || s.running) return;
    if (s.timer) clearTimer(s.timer);
    const policy = getPolicy(s.pending.at(-1).conversationId);
    const delay = immediate ? 0 : Math.max(0, Math.min(policy.autonomy.batchMs, s.firstAt + policy.autonomy.maxBatchMs - now()));
    s.timer = setTimer(() => { s.timer = null; void flush(key).catch(e => record('error', s.pending.at(-1) ?? { conversationId: key }, e.code || 'scheduler-error', { error: e.message })); }, delay);
    s.timer?.unref?.();
  }
  function ingest(message) {
    const policy = getPolicy(message.conversationId);
    const s = state(message.key);
    s.version += 1;
    const category = classifyRequest(message, { persona: getPersona(), botId: getBotId(), lastReply: s.lastReply, now: now(), continuationSeconds: policy.autonomy.continuationSeconds });
    if (policy.mode !== 'reply') { record('skip', message, policy.mode); return { accepted: true, category, reason: policy.mode }; }
    if (inQuietHours(policy, new Date(now())) && (category === 'autonomous' || !policy.quietHours.directAllowed)) {
      record('skip', message, 'quiet-hours'); return { accepted: true, category, reason: 'quiet-hours' };
    }
    if (category === 'autonomous' && (policy.paused || policy.participation === 'mention')) {
      const reason = policy.paused ? 'autonomy-paused' : 'mention-only'; record('skip', message, reason); return { accepted: true, category, reason };
    }
    if (category === 'autonomous' && policy.participation === 'all') message = { ...message, category: 'direct' };
    else message = { ...message, category };
    if (message.category !== 'autonomous' && s.pending.filter(m => m.category !== 'autonomous').length >= 64) {
      record('error', message, 'queue-full'); return { accepted: false, category: message.category, reason: 'queue-full' };
    }
    if (!s.pending.length) s.firstAt = now();
    s.pending.push(message);
    const ordinary = s.pending.filter(m => m.category === 'autonomous');
    if (ordinary.length > 40) { const removed = new Set(ordinary.slice(0, ordinary.length - 40)); s.pending = s.pending.filter(m => !removed.has(m)); record('skip', message, 'ordinary-batch-compacted'); }
    if (s.running?.category === 'autonomous' && message.category !== 'autonomous') s.running.controller.abort(codedError('PREEMPTED', '直接请求优先'));
    schedule(message.key, message.category !== 'autonomous');
    return { accepted: true, category: message.category, pending: true };
  }
  async function flush(key) {
    const s = state(key);
    if (s.timer) clearTimer(s.timer); s.timer = null;
    if (closed || s.running || !s.pending.length) return null;
    const direct = s.pending.filter(m => m.category !== 'autonomous');
    const batch = direct.length ? direct.splice(0, 8) : s.pending.slice();
    const selected = new Set(batch);
    s.pending = s.pending.filter(m => !selected.has(m));
    // A direct reply will include recent context; do not queue an extra unsolicited response to the same backlog.
    if (batch[0].category !== 'autonomous') s.pending = s.pending.filter(m => m.category !== 'autonomous');
    const message = batch.at(-1), policy = getPolicy(message.conversationId), category = message.category;
    const version = s.version, controller = new AbortController(), started = now();
    s.running = { category, controller };
    let reservation = null;
    const valid = () => {
      const current = getPolicy(message.conversationId), quiet = inQuietHours(current, new Date(now()));
      return !closed && !controller.signal.aborted && current.mode === 'reply' && (!quiet || (category !== 'autonomous' && current.quietHours.directAllowed)) &&
        (category !== 'autonomous' || (s.version === version && now() - started < policy.autonomy.candidateTtlSeconds * 1000 && !current.paused && current.participation !== 'mention'));
    };
    try {
      if (!valid()) return null;
      let decision = { action: 'reply', reasonCode: category, targetMessageIds: batch.map(m => m.messageId).filter(Boolean), taskKind: 'chat' };
      if (category === 'autonomous') {
        const rate = limits(key), last = rate.replies.at(-1)?.at;
        let reason = null;
        if (rate.replies.length >= policy.autonomy.maxPerHour) reason = 'hourly-budget';
        else if (last !== undefined && now() - last < policy.autonomy.minGapSeconds * 1000) reason = 'reply-cooldown';
        else if (rate.judgments.length >= policy.autonomy.judgmentMaxPerHour) reason = 'judgment-budget';
        else if (!batch.some(m => m.waitRetry) && rate.judgments.length && now() - rate.judgments.at(-1) < policy.autonomy.judgmentCooldownSeconds * 1000) reason = 'judgment-cooldown';
        if (reason) { record('skip', message, reason); return null; }
        rate.judgments.push(now()); writeJson(file, persistent);
        decision = await judge({ message, batch, context: getRecent(message), policy, signal: controller.signal });
        if (!['reply', 'wait', 'skip'].includes(decision?.action)) throw codedError('INVALID_DECISION', '参与判断不是 reply/wait/skip');
        const ids = new Set(getRecent(message).map(m => m.messageId).filter(Boolean));
        if (!Array.isArray(decision.targetMessageIds) || decision.targetMessageIds.some(id => !ids.has(id))) throw codedError('INVALID_DECISION', '参与判断引用了不存在的消息');
        if (decision.action === 'reply' && !decision.targetMessageIds.length) throw codedError('INVALID_DECISION', '主动回复没有明确的目标消息');
        record('decision', message, String(decision.reasonCode || decision.action).slice(0, 120), { action: decision.action, targetMessageIds: decision.targetMessageIds, taskKind: decision.taskKind });
        if (!valid()) { record('skip', message, 'candidate-changed'); return null; }
        if (decision.action === 'wait') {
          const waitKey = batch.map(m => m.messageId || m.timestamp).join('|');
          if (!batch.some(m => m.waitRetry) && !s.waitingIds.has(waitKey)) { s.waitingIds.add(waitKey); s.pending.unshift(...batch.map(m => ({ ...m, waitRetry: true }))); s.firstAt = now(); }
          else record('skip', message, 'wait-exhausted');
          return null;
        }
        if (decision.action === 'skip') return null;
        reservation = { id: randomUUID(), at: now(), status: 'reserved' };
        rate.replies.push(reservation); writeJson(file, persistent);
      }
      if (!valid()) return null;
      const result = await reply({ message, batch, context: getRecent(message), policy, category, decision, signal: controller.signal, valid,
        candidateExpiresAt: category === 'autonomous' ? started + policy.autonomy.candidateTtlSeconds * 1000 : undefined });
      if (result?.queued || result?.delivered) {
        s.lastReply = { at: now(), speakerId: message.speakerId };
        if (reservation) { reservation.status = 'queued'; writeJson(file, persistent); reservation = null; }
      }
      return result;
    } catch (error) {
      record('error', message, controller.signal.aborted ? 'turn-cancelled' : error.code || 'turn-failed', { error: String(error.message).slice(0, 300), category });
      return { ok: false, error: error.message, code: error.code };
    } finally {
      if (reservation) { const rate = limits(key); rate.replies = rate.replies.filter(x => x.id !== reservation.id); writeJson(file, persistent); }
      s.running = null; s.firstAt = now();
      if (s.waitingIds.size > 100) s.waitingIds.clear();
      schedule(key, s.pending.some(m => m.category !== 'autonomous'));
    }
  }
  function cancelAll(reason = '设置或记忆已更新') {
    for (const s of states.values()) { s.running?.controller.abort(codedError('STATE_CHANGED', reason)); if (s.timer) clearTimer(s.timer); s.timer = null; s.pending = []; }
  }
  function status() { return { active: [...states.values()].filter(s => s.running).length, pending: [...states.values()].reduce((n, s) => n + s.pending.length, 0), chats: Object.keys(persistent.chats).length }; }
  return { ingest, flush, cancelAll, status, close() { closed = true; cancelAll('插件已停用'); } };
}
