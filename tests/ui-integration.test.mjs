import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { createAssist } from "../packages/dsh-assist/index.js";

// Real Chromium talks to the actual HTTP handler. Only DSH/WeChat dependencies are fake.
const require = createRequire(import.meta.url);
let chromium;
try { chromium = require("playwright").chromium; }
catch {
  try {
    if (process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES) chromium = require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES + "/playwright").chromium;
  } catch {}
}
const executablePath = [
  process.env.ASSIST_TEST_CHROMIUM,
  fs.existsSync("/usr/lib/chromium/chromium") ? "/usr/bin/chromium" : undefined,
  chromium?.executablePath(),
].find((file) => file && fs.existsSync(file));
const browserReady = Boolean(chromium && executablePath);
let browser;
test.before(async () => {
  if (browserReady) browser = await chromium.launch({ headless: true, executablePath, args: ["--no-sandbox"] });
});
test.after(async () => { await browser?.close(); });

const GROUP = "integration@chatroom";
const event = (seq, type, data) => ({ type: "event", event: { seq, type, data } });
function fakeDSH({ pageEnvelope = "records", llmText = '{"entries":[]}' } = {}) {
  const sessions = new Map();
  const calls = { create: [], rename: [], prompt: [], wait: [], page: [], selectModel: [], cancel: [], llm: [], spawn: [] };
  const controls = { pageEnvelope, llmText };
  const sc = {
    async modelCatalog() {
      return { default: { provider: "fake", model: "chat" }, groups: [{ id: "fake", name: "测试提供商", models: [{ id: "chat", name: "测试模型" }, { id: "heavy", name: "复杂模型" }] }] };
    },
    async create(input) {
      calls.create.push(input);
      const sessionId = "fake-session-" + calls.create.length;
      sessions.set(sessionId, { records: [
        event(1, "user/message", { message: { content: [{ type: "text", text: "先前的测试问题" }] } }),
        event(2, "assistant/message", { message: { content: [{ type: "text", text: "先前的测试回答" }] } }),
      ], pending: null });
      return { sessionId };
    },
    async rename(input) { calls.rename.push(input); },
    async selectModel(input) { calls.selectModel.push(input); },
    async page(input) {
      calls.page.push(input);
      const session = sessions.get(input.address.sessionId);
      assert.ok(session, "page must address a real fake session");
      const records = [...session.records].reverse();
      const value = { cursor: Math.max(0, ...records.map((r) => r.event.seq)), records };
      return controls.pageEnvelope === "data" ? { data: value } : controls.pageEnvelope === "output" ? { cursor: value.cursor, output: { records } } : value;
    },
    async prompt(input) {
      calls.prompt.push(input);
      const session = sessions.get(input.sessionId);
      const seq = Math.max(0, ...session.records.map((r) => r.event.seq)) + 1;
      session.records.push(event(seq, "user/message", { requestId: input.requestId, content: input.content }));
      session.pending = input;
    },
    async wait(input) {
      calls.wait.push(input);
      const session = sessions.get(input.sessionId);
      if (session.pending) {
        const seq = Math.max(...session.records.map((r) => r.event.seq)) + 1;
        session.records.push(event(seq, "assistant/message", { requestId: session.pending.requestId, message: { content: [{ type: "text", text: "真实后端集成测试的最终回复" }] } }));
        session.pending = null;
      }
      return { reason: "idle", output: { records: [...session.records].reverse() } };
    },
    async cancel(input) { calls.cancel.push(input); },
  };
  return { calls, controls, sessions, ctx: {
    sessionController: sc,
    llm: { stream(input) {
      calls.llm.push(input);
      return (async function* () {
        yield { type: "text-delta", delta: controls.llmText };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    } },
    logger: { warn() {} },
  } };
}

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assist-ui-integration-"));
  const dataDir = path.join(root, "data"), wechatDir = path.join(root, "wechat");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(wechatDir, "host"), { recursive: true });
  fs.writeFileSync(path.join(wechatDir, "host", "config.json"), JSON.stringify({ selfId: "wxid_fake_bot", chats: [] }));
  fs.writeFileSync(path.join(dataDir, "wechat-whitelist.json"), JSON.stringify({ chats: [{ id: GROUP, name: "集成测试群", mode: "reply", trigger: "smart" }] }));
  const fake = fakeDSH(options);
  let origin = "";
  fake.ctx.webServer = { getOrigin: () => origin };
  const forbidProcess = (...args) => { fake.calls.spawn.push(args); throw new Error("Integration tests must never start WeChat or external commands"); };
  const service = createAssist(fake.ctx, {
    dataDir, workspace: path.join(root, "room"), wechatDir,
    autoStartWechat: false, replyTimeoutMs: 5000,
    adapterDependencies: { spawn: forbidProcess, execFile: forbidProcess },
  });
  const server = http.createServer(service.handler);
  let context;
  t.after(async () => {
    await context?.close();
    await service.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fake.calls.spawn.length, 0, "no real or fake WeChat process may be launched");
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  origin = "http://127.0.0.1:" + server.address().port;
  service.start();
  context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [], requests = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("dialog", (dialog) => dialog.dismiss());
  page.on("request", (request) => {
    if (request.url().startsWith(origin + "/dsh-assist/")) requests.push({ pathname: new URL(request.url()).pathname, method: request.method(), body: request.postData() ? JSON.parse(request.postData()) : null });
  });
  // No route interception: page scripts, reads, writes and errors use the real server.
  await page.goto(origin + "/dsh-assist/settings");
  await page.getByText("配置版本 " + service.configStore.load().revision, { exact: true }).waitFor();
  const api = async (suffix, method = "GET", body) => {
    const response = await fetch(origin + "/dsh-assist" + suffix, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { page, api, service, fake, requests, errors };
}

const tab = (page, name) => page.locator('.nav [data-tab="' + name + '"]').click();
const allowDialogs = (page) => { page.removeAllListeners("dialog"); page.on("dialog", (dialog) => dialog.accept()); };

test("真实配置保存、群级覆盖和嵌套继承经过 HTTP 持久化", { skip: !browserReady }, async (t) => {
  const { page, api, service, errors } = await fixture(t);
  await tab(page, "persona");
  await page.getByLabel("名称", { exact: true }).fill("集成测试助手");
  await page.getByRole("button", { name: "保存助手设置", exact: true }).click();
  await page.getByText("设置已保存。后续消息按新配置处理。", { exact: true }).waitFor();
  let saved = (await api("/config")).body;
  assert.equal(saved.config.persona.name, "集成测试助手");
  const personaRevision = saved.revision;

  await tab(page, "chats");
  await page.getByLabel("活跃程度", { exact: true }).selectOption("quiet");
  await page.getByRole("button", { name: "保存聊天设置", exact: true }).click();
  await page.getByText("配置版本 " + (personaRevision + 1), { exact: true }).waitFor();
  await page.getByLabel("选择聊天", { exact: true }).selectOption(GROUP);
  await page.getByLabel("活跃程度", { exact: true }).selectOption("active");
  await page.getByLabel("夜间免打扰", { exact: true }).selectOption("true");
  await page.getByRole("button", { name: "保存聊天设置", exact: true }).click();
  await page.getByText("配置版本 " + (personaRevision + 2), { exact: true }).waitFor();
  saved = (await api("/config")).body;
  assert.equal(saved.config.defaults.activity, "quiet");
  assert.equal(saved.config.chatOverrides[GROUP].activity, "active");
  assert.equal(saved.config.chatOverrides[GROUP].quietHours.enabled, true);
  assert.equal(service.configStore.policy(GROUP).quietHours.start, "23:30");

  await page.getByLabel("活跃程度", { exact: true }).selectOption("__inherit__");
  await page.getByLabel("夜间免打扰", { exact: true }).selectOption("__inherit__");
  await page.getByRole("button", { name: "保存聊天设置", exact: true }).click();
  await page.getByText("配置版本 " + (personaRevision + 3), { exact: true }).waitFor();
  saved = (await api("/config")).body;
  assert.equal(saved.config.chatOverrides[GROUP].activity, undefined);
  assert.equal(saved.config.chatOverrides[GROUP].quietHours?.enabled, undefined);
  assert.equal(service.configStore.policy(GROUP).activity, "quiet");
  assert.equal(service.configStore.policy(GROUP).quietHours.enabled, false);
  const host = JSON.parse(fs.readFileSync(service.paths.hostConfig, "utf8"));
  assert.deepEqual(host.chats, [{ id: GROUP, name: "集成测试群", trigger: "all" }]);

  const conflict = await api("/config", "POST", { patch: { persona: { name: "旧版本不得覆盖" } }, expectedRevision: personaRevision });
  assert.equal(conflict.status, 409);
  assert.equal((await api("/config")).body.config.persona.name, "集成测试助手");
  assert.deepEqual(errors, []);
});

test("真实记忆 CRUD 使用条目版本，范围与 q 查询生效，冲突保留草稿", { skip: !browserReady }, async (t) => {
  const { page, api, requests, errors } = await fixture(t);
  await tab(page, "memory");
  await page.getByRole("button", { name: "新增记忆", exact: true }).click();
  await page.getByLabel("主体 ID", { exact: true }).fill("wxid_integration_person");
  await page.getByLabel("显示名", { exact: true }).fill("集成测试用户");
  await page.getByLabel("类型", { exact: true }).selectOption("relationship");
  await page.getByLabel("记忆内容", { exact: true }).fill("和小李一起做周末项目");
  await page.getByLabel("使用范围", { exact: true }).selectOption("conversation");
  await page.getByLabel("可使用这条记忆的聊天", { exact: true }).fill(GROUP + ",second@chatroom");
  await page.getByRole("button", { name: "保存记忆", exact: true }).click();
  await page.getByText("记忆已保存。", { exact: true }).waitFor();
  let listing = (await api("/memories")).body;
  const first = listing.entries[0];
  assert.equal(first.kind, "relationship");
  assert.equal(first.origin, "manual");
  assert.deepEqual(first.scope.conversationIds, [GROUP, "second@chatroom"]);
  assert.equal(first.revision, 1);
  assert.equal(requests.find((r) => r.pathname.endsWith("/memories") && r.method === "POST").body.expectedRevision, undefined);
  const shared = await api("/memories", "POST", { entry: { subjectId: "wxid_other", subjectName: "另一位用户", kind: "fact", content: "喜欢茶", scope: { type: "shared" } } });
  assert.equal(shared.status, 200);
  listing = (await api("/memories")).body;
  assert.equal(listing.revision, 2);
  assert.equal((await api("/memories?scope=conversation&q=" + encodeURIComponent("周末"))).body.entries.length, 1);
  assert.equal((await api("/memories?scope=conversation&q=" + encodeURIComponent("不存在的搜索词"))).body.entries.length, 0);
  assert.deepEqual((await api("/memories?scope=shared")).body.entries.map((entry) => entry.id), [shared.body.entry.id]);

  await page.getByLabel("记忆内容", { exact: true }).fill("和小李一起做开源周末项目");
  await page.getByLabel("固定这条记忆", { exact: true }).check();
  await page.getByRole("button", { name: "保存记忆", exact: true }).click();
  await page.getByText("条目版本：2", { exact: false }).waitFor();
  let writes = requests.filter((r) => r.pathname.endsWith("/memories") && r.method === "POST");
  assert.equal(writes.at(-1).body.expectedRevision, 1);
  let current = (await api("/memories")).body.entries.find((entry) => entry.id === first.id);
  assert.equal(current.revision, 2);
  assert.equal(current.pinned, true);
  const external = await api("/memories", "POST", { entry: { ...current, content: "其他页面已经修正的内容" }, expectedRevision: 2 });
  assert.equal(external.body.entry.revision, 3);
  await page.getByLabel("记忆内容", { exact: true }).fill("尚未保存的本页草稿");
  await page.getByRole("button", { name: "保存记忆", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "内容已在其他位置更新" }).waitFor();
  assert.equal(await page.getByLabel("记忆内容", { exact: true }).inputValue(), "尚未保存的本页草稿");
  assert.equal(await page.getByRole("button", { name: "保存记忆", exact: true }).isEnabled(), true);
  current = (await api("/memories")).body.entries.find((entry) => entry.id === first.id);
  assert.equal(current.content, "其他页面已经修正的内容");

  allowDialogs(page);
  await page.getByRole("button", { name: "刷新记忆", exact: true }).click();
  await page.getByText("记忆已刷新。", { exact: true }).waitFor();
  await page.locator(".memory-list .card").filter({ hasText: "集成测试用户" }).getByRole("button", { name: "查看与编辑", exact: true }).click();
  await page.getByRole("button", { name: "删除记忆", exact: true }).click();
  await page.getByText("记忆已删除。", { exact: true }).waitFor();
  const deletion = requests.find((r) => r.pathname.endsWith("/memories") && r.method === "DELETE");
  assert.deepEqual(deletion.body, { id: first.id, expectedRevision: 3 });
  assert.equal((await api("/memories")).body.entries.some((entry) => entry.id === first.id), false);
  const deleted = (await api("/memories?status=deleted")).body.entries.find((entry) => entry.id === first.id);
  assert.equal(deleted.content, "");
  assert.equal(deleted.revision, 4);
  assert.deepEqual(errors, []);
});

test("真实 profile/update 拒绝模型无效 JSON，错误在 UI 可见且游标不前移", { skip: !browserReady }, async (t) => {
  const { page, api, service, fake, errors } = await fixture(t, { llmText: "{broken" });
  const config = (await api("/config")).body;
  await api("/config", "POST", { patch: { chatOverrides: { [GROUP]: { mode: "observe" } } }, expectedRevision: config.revision });
  service.ingest({ id: "observed-message-1", text: "我周末想学做饭", identity: { conversationId: GROUP, conversationName: "集成测试群", speakerId: "wxid_person", speakerName: "群友", group: true } });
  const before = service.memory.state();
  await tab(page, "memory");
  const responsePromise = page.waitForResponse((response) => response.url().endsWith("/profile/update"));
  await page.getByRole("button", { name: "立即整理新消息", exact: true }).click();
  const response = await responsePromise;
  assert.equal(response.status(), 400);
  const result = await response.json();
  assert.equal(result.code, "INVALID_JSON");
  await page.getByRole("alert").filter({ hasText: result.error }).waitFor();
  assert.equal(await page.getByRole("button", { name: "立即整理新消息", exact: true }).isEnabled(), true);
  assert.equal(service.memory.state().offsetLines, before.offsetLines);
  assert.equal(service.memory.getRevision(), 0);
  assert.ok(fake.calls.llm.length > 0);
  assert.ok(fake.calls.llm.every((call) => call.tools.length === 0));
  assert.equal((await api("/status")).body.pendingOutbox, 0);
  assert.deepEqual(errors, []);
});

test("真实房间补建与历史封装兼容，本地 dispatch 只显示最终回复且从不入箱", { skip: !browserReady }, async (t) => {
  const { page, api, service, fake, requests, errors } = await fixture(t, { pageEnvelope: "output" });
  await tab(page, "chats");
  await page.getByLabel("选择聊天", { exact: true }).selectOption(GROUP);
  assert.equal(await page.getByRole("button", { name: "刷新会话历史", exact: true }).isEnabled(), false);
  await page.getByRole("button", { name: "补建聊天会话", exact: true }).click();
  await page.getByText("已补建 1 个会话。", { exact: true }).waitFor();
  const rooms = (await api("/rooms")).body.rooms;
  assert.ok(rooms[0].sessionId);
  assert.equal(fake.calls.create.length, 1);
  await page.getByRole("button", { name: "刷新会话历史", exact: true }).click();
  await page.getByText("先前的测试回答", { exact: true }).waitFor();
  assert.deepEqual(await page.locator(".chat-bubble p").allTextContents(), ["先前的测试问题", "先前的测试回答"]);
  fake.controls.pageEnvelope = "data";
  await page.getByRole("button", { name: "刷新会话历史", exact: true }).click();
  await page.getByText("已读取最近的会话文本。此处包含用户和助手消息，不展示工具过程事件。", { exact: true }).waitFor();
  assert.deepEqual(await page.locator(".chat-bubble p").allTextContents(), ["先前的测试问题", "先前的测试回答"]);

  await page.getByLabel("测试消息", { exact: true }).fill("这是默认本地测试");
  await page.getByRole("button", { name: "仅在这里测试", exact: true }).click();
  await page.getByText("本地测试完成，未请求发送到微信。", { exact: true }).waitFor();
  await page.getByText("真实后端集成测试的最终回复", { exact: true }).waitFor();
  const dispatch = requests.find((request) => request.pathname.endsWith("/dispatch"));
  assert.equal(dispatch.body.send, false);
  assert.equal(dispatch.body.conversationId, GROUP);
  assert.equal(fake.calls.prompt.length, 1);
  assert.ok(fake.calls.wait.length > 0);
  assert.deepEqual(service.outbox.list(), []);
  assert.equal((await api("/status")).body.pendingOutbox, 0);

  const absentSend = await api("/dispatch", "POST", { conversationId: GROUP, text: "未显式设置 send 也只能本地测试" });
  assert.equal(absentSend.status, 200);
  assert.equal(absentSend.body.queued, false);
  assert.equal(absentSend.body.reply, "真实后端集成测试的最终回复");
  assert.deepEqual(service.outbox.list(), []);
  assert.deepEqual(errors, []);
});

test("真实保存后的适配器同步失败提示保留，同时关闭自动路由使用普通回复模型", { skip: !browserReady }, async (t) => {
  const { page, api, service, fake, errors } = await fixture(t);
  await tab(page, "abilities");
  await page.getByLabel("回答模型选择方式", { exact: true }).selectOption("fixed");
  await page.getByLabel("普通回复提供商", { exact: true }).selectOption("fake");
  await page.getByLabel("普通回复模型", { exact: true }).selectOption("heavy");
  fs.rmSync(service.paths.hostConfig);
  await page.getByRole("button", { name: "保存能力设置", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "设置已保存，微信适配器未同步" }).waitFor();
  const saved = (await api("/config")).body;
  assert.equal(saved.config.router.enabled, false);
  assert.equal(saved.config.router.light.model, "heavy");
  const result = await api("/dispatch", "POST", { conversationId: GROUP, text: "你好", send: false });
  assert.equal(result.status, 200);
  assert.equal(fake.calls.selectModel.at(-1).model, "heavy");
  assert.deepEqual(service.outbox.list(), []);
  assert.deepEqual(errors, []);
});
