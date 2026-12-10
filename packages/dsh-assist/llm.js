/** 无工具辅助模型调用：参与判断、记忆提炼只返回完整 JSON。 */
const str = (value) => typeof value === "string" ? value.trim() : "";
function error(code, message, cause) { const value = new Error(message, cause ? { cause } : undefined); value.code = code; return value; }
const identifier = (value) => str(typeof value === "object" && value ? value.id : value);

export function resolveModel(slot, catalog) {
  const fallback = catalog?.default ?? catalog?.data?.default ?? {};
  const selected = slot && typeof slot === "object" ? slot : {};
  const provider = identifier(selected.provider ?? selected.providerId) || identifier(fallback.provider ?? fallback.providerId);
  const model = identifier(selected.model ?? selected.modelId) || identifier(fallback.model ?? fallback.modelId);
  if (!provider || !model) throw error("MODEL_NOT_CONFIGURED", "未配置可用的模型提供商与模型");
  const effort = selected.reasoningEffort === undefined ? fallback.reasoningEffort : selected.reasoningEffort;
  return { provider, model, ...(str(effort) ? { reasoningEffort: str(effort) } : {}) };
}

function reasonOf(value) { return typeof value === "string" ? value : value?.kind ?? value?.type ?? ""; }
function deltaOf(event) { return typeof event.delta === "string" ? event.delta : typeof event.text === "string" ? event.text : event.delta?.text ?? ""; }
function trace(callback, value) {
  if (!callback) return;
  try { Promise.resolve(callback(value)).catch(() => {}); } catch {}
}

export async function auxiliaryJson(ctx, { slot, catalog, prompt, system, timeoutMs = 20_000, signal, maxTokens = 1000, onTrace } = {}) {
  if (!ctx?.llm?.stream) throw error("LLM_UNAVAILABLE", "宿主未提供 llm.stream");
  if (typeof prompt !== "string" || !prompt.trim()) throw error("INVALID_PROMPT", "辅助请求提示不能为空");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw error("INVALID_TIMEOUT", "timeoutMs 必须为正数");
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) throw error("INVALID_TOKEN_BUDGET", "maxTokens 必须为正整数");
  const model = resolveModel(slot, catalog);
  const controller = new AbortController();
  const startedAt = Date.now();
  let timer; let iterator; let usage; let completed = false;
  let rejectAbort;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  const abort = (failure) => { if (!controller.signal.aborted) { controller.abort(failure); rejectAbort(failure); } };
  const externalAbort = () => abort(error("ABORTED", "辅助模型请求已取消", signal?.reason));
  if (signal?.aborted) externalAbort(); else signal?.addEventListener("abort", externalAbort, { once: true });
  timer = setTimeout(() => abort(error("TIMEOUT", "辅助模型请求超时")), timeoutMs);
  trace(onTrace, { type: "model", status: "start", ...model, maxTokens });

  const work = async () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    const returned = await ctx.llm.stream({
      ...model, tools: [], messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      ...(system !== undefined ? { system } : {}), maxTokens, signal: controller.signal,
    });
    const stream = returned?.[Symbol.asyncIterator] ? returned : returned?.stream ?? returned?.data?.stream ?? returned?.data;
    if (!stream?.[Symbol.asyncIterator]) throw error("INVALID_STREAM", "llm.stream 未返回异步事件流");
    iterator = stream[Symbol.asyncIterator]();
    const blocks = new Map(); let currentBlock = "default"; let finished = false;
    const blockKey = (event) => String(event.index ?? event.blockIndex ?? event.blockId ?? event.id ?? currentBlock);
    const block = (key) => { if (!blocks.has(key)) blocks.set(key, { text: "", delta: false }); return blocks.get(key); };
    const outputLimit = Math.max(4096, Math.min(1_000_000, maxTokens * 32));
    let size = 0;
    while (true) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const next = await iterator.next();
      if (next.done) break;
      const event = next.value?.event ?? next.value;
      if (!event || typeof event !== "object") continue;
      const type = event.type;
      const item = event.block ?? event.data?.block;
      if (/tool[-_/]?(call|use)|function[-_/]?call/i.test(type ?? "") || /tool[-_/]?(call|use)/i.test(item?.type ?? "")) {
        throw error("TOOL_CALL_BLOCKED", "辅助模型请求不允许调用工具");
      }
      if (type === "block-start") { currentBlock = blockKey(event); block(currentBlock); }
      if (type === "text-delta") {
        const value = String(deltaOf(event)); const state = block(blockKey(event));
        state.delta = true; state.text += value; size += value.length;
      } else if (type === "block-end" && (item?.type === "text" || event.text !== undefined)) {
        const state = block(blockKey(event));
        if (!state.delta) { const value = typeof item?.text === "string" ? item.text : typeof event.text === "string" ? event.text : ""; state.text += value; size += value.length; }
      } else if (type === "usage") {
        usage = event.usage ?? event.data?.usage;
        trace(onTrace, { type: "model", status: "usage", ...model, usage });
      } else if (type === "error") {
        throw error("LLM_ERROR", event.failure?.message ?? event.error?.message ?? "辅助模型流失败");
      } else if (type === "finish") {
        const reason = reasonOf(event.reason ?? event.finishReason ?? event.data?.reason);
        if (reason === "stop") { finished = true; break; }
        if (["tool-calls", "tool-call", "tool_calls", "function_call"].includes(reason)) throw error("TOOL_CALL_BLOCKED", "辅助模型试图调用工具");
        if (["max-tokens", "max_tokens", "length"].includes(reason)) throw error("TOKEN_LIMIT", "辅助模型输出达到 token 上限，结果未完成");
        if (["aborted", "cancelled", "canceled"].includes(reason)) throw error("ABORTED", "辅助模型输出被取消");
        throw error("LLM_ERROR", event.reason?.failure?.message ?? event.failure?.message ?? `辅助模型未正常结束：${reason || "unknown"}`);
      }
      if (size > outputLimit) throw error("OUTPUT_LIMIT", "辅助模型输出超过本次预算允许的大小");
    }
    if (!finished) throw error("INCOMPLETE_STREAM", "辅助模型流结束但没有 finish.stop");
    let source = [...blocks.values()].map((value) => value.text).join("").trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(source);
    if (fence) source = fence[1].trim();
    let parsed;
    try { parsed = JSON.parse(source); } catch (failure) { throw error("INVALID_JSON", "辅助模型未返回有效 JSON", failure); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw error("INVALID_JSON", "辅助模型必须返回 JSON 对象");
    completed = true;
    return parsed;
  };

  try {
    const result = await Promise.race([work(), abortPromise]);
    trace(onTrace, { type: "model", status: "completed", ...model, usage, elapsedMs: Date.now() - startedAt });
    return result;
  } catch (failure) {
    if (!controller.signal.aborted) controller.abort(failure);
    trace(onTrace, { type: "model", status: "failed", ...model, usage, code: failure.code ?? "LLM_ERROR", elapsedMs: Date.now() - startedAt });
    throw failure;
  } finally {
    clearTimeout(timer); signal?.removeEventListener("abort", externalAbort);
    // 不等待忽略取消的生成器清理，避免一个悬挂的 next/return 阻塞外层截止时间。
    if (iterator?.return) try { Promise.resolve(iterator.return()).catch(() => {}); } catch {}
    if (!completed && !controller.signal.aborted) controller.abort();
  }
}
