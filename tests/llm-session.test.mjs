import test from "node:test";
import assert from "node:assert/strict";
import { auxiliaryJson, resolveModel } from "../packages/dsh-assist/llm.js";
import { runSessionTurn } from "../packages/dsh-assist/session.js";

const catalog = { default: { provider: "provider-a", model: "model-a", reasoningEffort: "low" } };
const finish = (kind) => ({ type: "finish", reason: { kind } });
const options = { catalog, prompt: "返回 JSON", system: "只返回 JSON", timeoutMs: 500, maxTokens: 123 };
function llm(events) {
  const calls = [];
  return { calls, ctx: { llm: { stream(input) { calls.push(input); return (async function* () { for (const event of events) yield event; })(); } } } };
}

test("辅助模型解析完整 JSON，传 tools=[] 与明确预算，并记录 usage", async () => {
  const fake = llm([{ type: "text-delta", index: 0, delta: '{"decision":"skip"}' }, { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } }, finish("stop")]);
  const traces = [];
  const result = await auxiliaryJson(fake.ctx, { ...options, onTrace: (entry) => traces.push(entry) });
  assert.deepEqual(result, { decision: "skip" });
  assert.deepEqual(fake.calls[0].tools, []);
  assert.deepEqual(fake.calls[0].messages, [{ role: "user", content: [{ type: "text", text: options.prompt }] }]);
  assert.equal(fake.calls[0].system, options.system);
  assert.equal(fake.calls[0].maxTokens, 123);
  assert.equal(fake.calls[0].provider, "provider-a");
  assert.equal(fake.calls[0].reasoningEffort, "low");
  assert.ok(fake.calls[0].signal instanceof AbortSignal);
  assert.ok(traces.some((entry) => entry.usage?.outputTokens === 5));
});

test("block-end 不重复已收到的 delta，缺 delta 时使用完整 text block", async () => {
  const fake = llm([
    { type: "block-start", index: 0, block: { type: "text" } },
    { type: "text-delta", index: 0, delta: '{"ok":' },
    { type: "block-end", index: 0, block: { type: "text", text: '{"ok":' } },
    { type: "block-end", index: 1, block: { type: "text", text: "true}" } }, finish("stop"),
  ]);
  assert.deepEqual(await auxiliaryJson(fake.ctx, options), { ok: true });
});

test("完整 json 围栏可解析；前导说明、数组和无效 JSON 均拒绝", async () => {
  assert.deepEqual(await auxiliaryJson(llm([{ type: "text-delta", delta: '```json\n{"x":1}\n```' }, finish("stop")]).ctx, options), { x: 1 });
  for (const text of ['下面是结果：{"x":1}', '[1,2]', '{broken']) {
    await assert.rejects(auxiliaryJson(llm([{ type: "text-delta", delta: text }, finish("stop")]).ctx, options), { code: "INVALID_JSON" });
  }
});

test("没有 finish.stop 时，即便 JSON 已完整也不接受", async () => {
  await assert.rejects(auxiliaryJson(llm([{ type: "text-delta", delta: '{"ok":true}' }]).ctx, options), { code: "INCOMPLETE_STREAM" });
});

test("工具调用事件与 tool-calls 终止均拒绝，绝不执行工具", async () => {
  let executed = 0;
  for (const events of [[{ type: "tool-call", name: "send" }], [finish("tool-calls")], [{ type: "block-end", block: { type: "tool-use", name: "send" } }]]) {
    const fake = llm(events); fake.ctx.tools = { execute() { executed++; } };
    await assert.rejects(auxiliaryJson(fake.ctx, options), { code: "TOOL_CALL_BLOCKED" });
  }
  assert.equal(executed, 0);
});

test("截断、模型错误、模型取消返回明确错误码", async () => {
  for (const [reason, code] of [["max-tokens", "TOKEN_LIMIT"], ["error", "LLM_ERROR"], ["aborted", "ABORTED"]]) {
    await assert.rejects(auxiliaryJson(llm([{ type: "text-delta", delta: '{"ok":true}' }, finish(reason)]).ctx, options), { code });
  }
});

test("外层超时能结束不响应 AbortSignal 的异步迭代器", async () => {
  let signal;
  const ctx = { llm: { stream(input) { signal = input.signal; return { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}), return: () => new Promise(() => {}) }; } }; } } };
  const started = Date.now();
  await assert.rejects(auxiliaryJson(ctx, { ...options, timeoutMs: 20 }), { code: "TIMEOUT" });
  assert.equal(signal.aborted, true);
  assert.ok(Date.now() - started < 500);
});

test("外部取消及时返回，预先取消不发起模型调用", async () => {
  const ac = new AbortController(); ac.abort();
  const fake = llm([]);
  await assert.rejects(auxiliaryJson(fake.ctx, { ...options, signal: ac.signal }), { code: "ABORTED" });
  assert.equal(fake.calls.length, 0);
});

test("无效 token 预算拒绝；超大文本即使模型不遵守预算也终止", async () => {
  await assert.rejects(auxiliaryJson(llm([]).ctx, { ...options, maxTokens: 0 }), { code: "INVALID_TOKEN_BUDGET" });
  await assert.rejects(auxiliaryJson(llm([{ type: "text-delta", delta: "x".repeat(5000) }, finish("stop")]).ctx, { ...options, maxTokens: 1 }), { code: "OUTPUT_LIMIT" });
  assert.deepEqual(resolveModel({ provider: "p", model: "m", reasoningEffort: "high" }, catalog), { provider: "p", model: "m", reasoningEffort: "high" });
  assert.throws(() => resolveModel(null, {}), { code: "MODEL_NOT_CONFIGURED" });
});

const record = (seq, type, data, nestedSeq = false) => nestedSeq ? { type: "event", event: { seq, type, data } } : { type: "event", seq, event: { type, data } };
function controller(steps = [], customize = {}) {
  const state = { events: [record(3, "assistant/message", { content: [{ type: "text", text: "历史回复" }] })], request: null, calls: { page: 0, prompt: 0, wait: 0, cancel: 0, selectModel: 0 }, cancelled: false };
  const sc = {
    async page() { state.calls.page++; return { cursor: Math.max(...state.events.map((r) => r.seq ?? r.event.seq)), records: [...state.events].reverse() }; },
    async selectModel() { state.calls.selectModel++; },
    async prompt(input) { state.calls.prompt++; state.request = input; state.events.push(record(4, "user/message", { requestId: input.requestId, content: input.content })); },
    async wait() {
      const step = steps[state.calls.wait++] ?? { reason: "running", events: [] };
      if (step.hang) return new Promise(() => {});
      state.events.push(...(typeof step.events === "function" ? step.events(state) : step.events ?? []));
      return { reason: step.reason, output: { records: [...state.events].reverse() } };
    },
    async cancel() { state.calls.cancel++; await new Promise((resolve) => setTimeout(resolve, 2)); state.cancelled = true; },
    ...customize,
  };
  return { sc, state };
}
const turn = { sessionId: "s1", prompt: "本次问题", timeoutMs: 300 };

test("会话不返回工具前过程文本，必须 idle 后返回最新最终回复", async () => {
  const fake = controller([
    { reason: "running", events: [record(5, "assistant/message", { content: [{ type: "text", text: "我先查一下" }] }), record(6, "tool/call", { name: "search" })] },
    { reason: "idle", events: [record(7, "tool/result", {}), record(8, "assistant/message", { message: { content: [{ type: "text", text: "最终答案" }] } })] },
  ]);
  let started;
  const result = await runSessionTurn(fake.sc, { ...turn, model: { provider: "p", model: "m" }, onStarted: (info) => { started = info; } });
  assert.equal(result.text, "最终答案");
  assert.equal(result.seq, 8);
  assert.equal(result.requestId, fake.state.request.requestId);
  assert.equal(started.afterSeq, 3);
  assert.equal(fake.state.calls.wait, 2);
  assert.equal(fake.state.calls.cancel, 0);
  assert.equal(fake.state.calls.selectModel, 1);
});

test("支持 event.seq、assistant/user 简短类型和 compact stream", async () => {
  const fake = controller([{ reason: "idle", events: [record(8, "assistant", { stream: [{ type: "text-chunks", texts: ["最终", "回复"] }, { type: "chunk", chunk: { type: "text-delta", delta: "。" } }] }, true)] }]);
  fake.sc.prompt = async (input) => { fake.state.request = input; fake.state.events.push(record(4, "user", { message: { requestId: input.requestId, content: input.content } }, true)); };
  assert.equal((await runSessionTurn(fake.sc, turn)).text, "最终回复。");
});

test("用户事件不带 requestId 时以实际文本匹配，忽略本次用户 seq 以前迟到回复", async () => {
  const fake = controller([{ reason: "idle", events: [record(7, "assistant", { content: "属于本次的回复" })] }]);
  fake.sc.prompt = async (input) => { fake.state.request = input; fake.state.events.push(record(4, "assistant", { content: "上一轮迟到回复" }), record(6, "user", { content: input.content })); };
  assert.equal((await runSessionTurn(fake.sc, turn)).text, "属于本次的回复");
});

test("空闲时只有工具前文本也不能投递，并等待 cancel 完成", async () => {
  const fake = controller([{ reason: "idle", events: [record(5, "assistant", { content: "我去操作" }), record(6, "tool/call", {})] }]);
  await assert.rejects(runSessionTurn(fake.sc, turn), { code: "NO_FINAL_REPLY" });
  assert.equal(fake.state.cancelled, true);
});

test("最后一条 assistant 自带 tool call 时，不回退投递更早过程文本", async () => {
  const fake = controller([{ reason: "idle", events: [record(5, "assistant", { content: "先查一下" }), record(7, "assistant", { content: [{ type: "text", text: "调用工具" }, { type: "tool_use", name: "send" }] })] }]);
  await assert.rejects(runSessionTurn(fake.sc, turn), { code: "NO_FINAL_REPLY" });
});

test("并发下一条用户消息的回答不能误认为本轮回答", async () => {
  const fake = controller([{ reason: "idle", events: [record(5, "assistant", { content: "本轮答案" }), record(6, "user", { content: "其他问题", requestId: "other" }), record(7, "assistant", { content: "其他问题答案" })] }]);
  assert.equal((await runSessionTurn(fake.sc, turn)).text, "本轮答案");
});

test("等待审批或会话取消时抛明确码并 await cancel", async () => {
  for (const [reason, code] of [["input-required", "INPUT_REQUIRED"], ["aborted", "ABORTED"], ["error", "SESSION_ERROR"]]) {
    const fake = controller([{ reason }]);
    await assert.rejects(runSessionTurn(fake.sc, turn), { code });
    assert.equal(fake.state.cancelled, true);
  }
});

test("模型选择失败不吞掉，不继续 prompt，也不取消其他既有回合", async () => {
  const fake = controller([], { async selectModel() { throw new Error("模型不存在"); } });
  await assert.rejects(runSessionTurn(fake.sc, { ...turn, model: { provider: "p", model: "missing" } }), { code: "MODEL_SELECTION_FAILED" });
  assert.equal(fake.state.calls.prompt, 0);
  assert.equal(fake.state.calls.cancel, 0);
});

test("会话 wait 即使不响应取消也受外层总超时限制", async () => {
  const fake = controller([{ hang: true }]);
  await assert.rejects(runSessionTurn(fake.sc, { ...turn, timeoutMs: 20 }), { code: "TIMEOUT" });
  assert.equal(fake.state.cancelled, true);
});

test("无法找到本次用户事件时不能把历史 assistant 当成最终回复", async () => {
  const fake = controller([{ reason: "idle", events: [record(8, "assistant", { content: "无归属文本" })] }], { async prompt() {} });
  await assert.rejects(runSessionTurn(fake.sc, { ...turn, timeoutMs: 20 }), { code: "TIMEOUT" });
  assert.equal(fake.state.calls.cancel, 1);
});

test("外部取消等待会话，并等待宿主 cancel", async () => {
  const ac = new AbortController();
  const fake = controller([{ hang: true }]);
  const promise = runSessionTurn(fake.sc, { ...turn, signal: ac.signal, onStarted: () => setTimeout(() => ac.abort(), 5) });
  await assert.rejects(promise, { code: "ABORTED" });
  assert.equal(fake.state.cancelled, true);
});

test("模型选择在外层超时后才返回，也不会继续发出 prompt", async () => {
  let release;
  const fake = controller([], { selectModel: () => new Promise((resolve) => { release = resolve; }) });
  await assert.rejects(runSessionTurn(fake.sc, { ...turn, timeoutMs: 15, model: { provider: "p", model: "m" } }), { code: "TIMEOUT" });
  release(); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(fake.state.calls.prompt, 0);
});

test("忽略 signal 的 prompt 迟到接受时再取消一次，避免幽灵回合", async () => {
  let release;
  const fake = controller([], { prompt: () => new Promise((resolve) => { release = resolve; }) });
  await assert.rejects(runSessionTurn(fake.sc, { ...turn, timeoutMs: 15 }), { code: "TIMEOUT" });
  assert.equal(fake.state.calls.cancel, 1);
  release(); await new Promise((resolve) => setTimeout(resolve, 8));
  assert.equal(fake.state.calls.cancel, 2);
  assert.equal(fake.state.calls.wait, 0);
});

test('官方持久化 source.rpcId 关联本次请求，支持服务端规范化后的用户正文', async () => {
  const fake = controller([{ reason: 'idle', events: [record(9, 'assistant', { stream: [{ type: 'text-chunks', texts: ['官方流最终', '答案'] }] }, true)] }]);
  fake.sc.prompt = async (input) => {
    fake.state.request = input;
    fake.state.events.push(record(5, 'user', { content: [{ type: 'text', text: '服务端规范化过的正文' }], source: { type: 'rpc', rpcId: input.requestId } }, true));
  };
  const result = await runSessionTurn(fake.sc, turn);
  assert.equal(result.text, '官方流最终答案');
  assert.equal(result.seq, 9);
});

test('即使 wait 已 idle，截断或错误终止的 assistant 流也不能作为完整答案', async () => {
  for (const kind of ['max-tokens', 'error', 'aborted']) {
    const fake = controller([{ reason: 'idle', events: [record(8, 'assistant', { stream: [{ type: 'text-chunks', texts: ['未完成的部分答案'] }, { type: 'chunk', chunk: finish(kind) }] })] }]);
    await assert.rejects(runSessionTurn(fake.sc, turn), { code: 'NO_FINAL_REPLY' });
    assert.equal(fake.state.cancelled, true);
  }
});
