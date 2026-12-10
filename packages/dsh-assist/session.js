/** 一个 DSH 会话回合：按 requestId/user seq 关联，等 idle 后才交付最终文本。 */
import { randomUUID } from "node:crypto";

function error(code, message, cause) { const value = new Error(message, cause ? { cause } : undefined); value.code = code; return value; }
const reasonOf = (value) => typeof value === "string" ? value : value?.kind ?? value?.type ?? "";
function unwrap(value) { return value?.data && !value.records && !value.output && value.reason === undefined && value.cursor === undefined ? value.data : value; }
const eventOf = (record) => record?.event ?? record;
const seqOf = (record) => Number.isFinite(record?.seq) ? record.seq : Number.isFinite(record?.event?.seq) ? record.event.seq : -1;
const recordsOf = (value) => { const data = unwrap(value); return data?.output?.records ?? data?.records ?? []; };
const messageOf = (record) => { const event = eventOf(record); return event?.data?.message ?? event?.data ?? event?.message ?? {}; };
const typeOf = (record) => {
  const event = eventOf(record); const type = event?.type ?? "";
  if (["assistant", "assistant/message"].includes(type)) return "assistant";
  if (["user", "user/message"].includes(type)) return "user";
  return messageOf(record)?.role ?? type;
};
const requestOf = (record) => record?.requestId ?? eventOf(record)?.requestId ?? eventOf(record)?.data?.requestId ?? messageOf(record)?.requestId ?? messageOf(record)?.source?.rpcId ?? eventOf(record)?.data?.source?.rpcId;
const deltaOf = (event) => typeof event.delta === "string" ? event.delta : typeof event.text === "string" ? event.text : event.delta?.text ?? "";

function streamItems(stream) {
  if (Array.isArray(stream)) return stream;
  if (Array.isArray(stream?.chunks)) return stream.chunks;
  if (Array.isArray(stream?.events)) return stream.events;
  if (Array.isArray(stream?.items)) return stream.items;
  return stream ? [stream] : [];
}
function textFromStream(stream) {
  const blocks = new Map(); let current = "default";
  const state = (event) => { const key = String(event.index ?? event.blockIndex ?? event.blockId ?? current); if (!blocks.has(key)) blocks.set(key, { text: "", delta: false }); return blocks.get(key); };
  for (const raw of streamItems(stream)) {
    const event = raw?.type === "chunk" ? raw.chunk ?? raw.data ?? raw.event : raw?.event ?? raw;
    if (!event) continue;
    if (event.type === "block-start") { current = String(event.index ?? event.blockIndex ?? event.blockId ?? current); state(event); }
    else if (event.type === "text-chunks") { const target = state(event); target.delta = true; target.text += (event.texts ?? []).join(""); }
    else if (event.type === "text-delta") { const target = state(event); target.delta = true; target.text += deltaOf(event); }
    else if (event.type === "block-end" && event.block?.type === "text") { const target = state(event); if (!target.delta) target.text += event.block.text ?? ""; }
    else if (event.type === "text" && typeof event.text === "string") { const target = state(event); if (!target.delta) target.text += event.text; }
  }
  return [...blocks.values()].map((block) => block.text).join("");
}
function messageText(record) {
  const message = messageOf(record); const event = eventOf(record);
  const content = message.content ?? event?.data?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const value = content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("");
    if (value) return value;
  }
  return textFromStream(message.stream ?? event?.data?.stream);
}
function hasToolActivity(record) {
  const event = eventOf(record); const message = messageOf(record);
  if (/tool[-_/](call|use|result)|function[-_]call/i.test(event?.type ?? "")) return true;
  if (message.tool_calls?.length || message.toolCalls?.length) return true;
  if (Array.isArray(message.content) && message.content.some((block) => /tool[-_](call|use|result)/i.test(block?.type ?? ""))) return true;
  return streamItems(message.stream ?? event?.data?.stream).some((raw) => {
    const item = raw?.type === "chunk" ? raw.chunk ?? raw.data ?? raw.event : raw?.event ?? raw;
    return /tool[-_/]?(call|use|result)/i.test(item?.type ?? "") || /tool[-_/]?(call|use)/i.test(item?.block?.type ?? "") || (item?.type === "finish" && ["tool-calls", "tool_calls", "tool-call"].includes(reasonOf(item.reason)));
  });
}


function hasIncompleteFinish(record) {
  const message = messageOf(record);
  const explicit = message.finishReason ?? message.stopReason;
  if (explicit && reasonOf(explicit) !== 'stop') return true;
  return streamItems(message.stream ?? eventOf(record)?.data?.stream).some((raw) => {
    const item = raw?.type === 'chunk' ? raw.chunk ?? raw.data ?? raw.event : raw?.event ?? raw;
    return item?.type === 'finish' && reasonOf(item.reason ?? item.finishReason) !== 'stop';
  });
}

export async function runSessionTurn(sc, { sessionId, prompt, model, timeoutMs = 120_000, signal, onStarted } = {}) {
  if (!sc?.page || !sc?.prompt || !sc?.wait) throw error("SESSION_UNAVAILABLE", "宿主会话接口不完整");
  if (!sessionId || typeof prompt !== "string" || !prompt.trim()) throw error("INVALID_PROMPT", "会话 ID 和提示词不能为空");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw error("INVALID_TIMEOUT", "timeoutMs 必须为正数");
  const requestId = randomUUID(); const controller = new AbortController(); const startedAt = Date.now();
  let timer; let rejectAbort; let requested = false;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  const abort = (failure) => { if (!controller.signal.aborted) { controller.abort(failure); rejectAbort(failure); } };
  const externalAbort = () => abort(error("ABORTED", "会话回合已取消", signal?.reason));
  if (signal?.aborted) externalAbort(); else signal?.addEventListener("abort", externalAbort, { once: true });
  timer = setTimeout(() => abort(error("TIMEOUT", "等待会话最终回复超时")), timeoutMs);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let cancelled = false;
  const cancel = async (again = false) => {
    if ((!again && cancelled) || !sc.cancel) return;
    cancelled = true;
    let cancelTimer;
    try {
      await Promise.race([
        Promise.resolve().then(() => sc.cancel({ sessionId, requestId })),
        new Promise((resolve) => { cancelTimer = setTimeout(resolve, 1000); }),
      ]);
    } catch {} finally { clearTimeout(cancelTimer); }
  };

  const work = async () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (model) {
      if (!model.provider || !model.model || !sc.selectModel) throw error("MODEL_SELECTION_FAILED", "会话模型配置或选择接口不完整");
      try { await sc.selectModel({ sessionId, ...model }, controller.signal); }
      catch (failure) { throw error("MODEL_SELECTION_FAILED", `选择会话模型失败：${failure.message ?? failure}`, failure); }
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    const baseline = unwrap(await sc.page({ address: { kind: "session", sessionId }, maxMessages: 16 }, controller.signal));
    if (controller.signal.aborted) throw controller.signal.reason;
    const baselineRecords = recordsOf(baseline);
    const afterSeq = Number.isFinite(baseline?.cursor) ? baseline.cursor : Math.max(0, ...baselineRecords.map(seqOf));
    const records = new Map();
    const collect = (value) => { for (const record of recordsOf(value)) { const seq = seqOf(record); if (seq > afterSeq) records.set(seq, record); } };
    requested = true;
    await sc.prompt({ requestId, sessionId, mode: "queue", content: [{ type: "text", text: prompt }] }, controller.signal);
    if (controller.signal.aborted) { await cancel(true); throw controller.signal.reason; }
    try { await onStarted?.({ sessionId, requestId, afterSeq, model }); } catch {}
    let floor = null; let cursor = afterSeq;
    const locateFloor = () => {
      const users = [...records.values()].filter((record) => typeOf(record) === "user");
      const exact = users.find((record) => requestOf(record) === requestId);
      const matching = users.filter((record) => !requestOf(record) && messageText(record).trim() === prompt.trim()).sort((a, b) => seqOf(a) - seqOf(b));
      if (exact) floor = seqOf(exact); else if (floor === null && matching.length) floor = seqOf(matching[0]);
    };
    const page = async () => {
      if (controller.signal.aborted) throw controller.signal.reason;
      const snapshot = await sc.page({ address: { kind: "session", sessionId }, maxMessages: 16 }, controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      collect(snapshot); locateFloor();
    };
    // 用户消息事件可能异步写入，先读一次以捕获本次请求的 seq。
    await page();
    while (true) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) throw error("TIMEOUT", "等待会话最终回复超时");
      const value = unwrap(await sc.wait({ sessionId, timeoutMs: Math.min(15_000, remaining), afterSeq: cursor }, controller.signal));
      if (controller.signal.aborted) throw controller.signal.reason;
      collect(value); locateFloor();
      if (records.size) cursor = Math.max(cursor, ...records.keys());
      const reason = reasonOf(value?.reason);
      if (["input-required", "input_required", "approval-required"].includes(reason)) throw error("INPUT_REQUIRED", "会话等待用户输入或批准");
      if (["aborted", "cancelled", "canceled"].includes(reason)) throw error("ABORTED", "会话回合被取消");
      if (["error", "failed"].includes(reason)) throw error("SESSION_ERROR", value.error?.message ?? value.reason?.failure?.message ?? "会话执行失败");
      if (reason === "idle") {
        await page();
        if (floor !== null) {
          const nextUser = [...records.values()].filter((record) => typeOf(record) === "user" && seqOf(record) > floor).sort((a, b) => seqOf(a) - seqOf(b))[0];
          const ceiling = nextUser ? seqOf(nextUser) : Infinity;
          const within = [...records.values()].filter((record) => seqOf(record) > floor && seqOf(record) < ceiling);
          const assistants = within.filter((record) => typeOf(record) === "assistant").sort((a, b) => seqOf(b) - seqOf(a));
          const last = assistants[0];
          if (last) {
            const text = messageText(last).trim();
            const unfinishedTools = hasToolActivity(last) || hasIncompleteFinish(last) || within.some((record) => seqOf(record) > seqOf(last) && hasToolActivity(record));
            if (text && !unfinishedTools) return { text, requestId, seq: seqOf(last) };
            throw error("NO_FINAL_REPLY", "会话已空闲，但本次请求没有可投递的最终文本");
          }
        }
      }
      await pause(Math.min(25, Math.max(1, timeoutMs - (Date.now() - startedAt))));
    }
  };

  try { return await Promise.race([work(), abortPromise]); }
  catch (failure) {
    if (!controller.signal.aborted) controller.abort(failure);
    if (requested || ["TIMEOUT", "ABORTED", "INPUT_REQUIRED"].includes(failure.code)) await cancel();
    throw failure;
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", externalAbort); }
}
