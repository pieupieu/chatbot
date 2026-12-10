import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { SETTINGS_HTML } from "../packages/dsh-assist/settings.js";
import { DEFAULT_CONFIG } from "../packages/dsh-assist/config.js";

const require = createRequire(import.meta.url);
let chromium;
try {
  chromium = require("playwright").chromium;
} catch {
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

test("served console contains syntactically valid executable script", () => {
  const script = SETTINGS_HTML.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(SETTINGS_HTML, /name="viewport"/);
});

function merge(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key];
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== "object") target[key] = {};
      merge(target[key], value);
    } else target[key] = value;
  }
  return target;
}

async function fixture(t, { width = 1200, failModels = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const config = structuredClone(DEFAULT_CONFIG);
  config.revision = 1;
  config.router.light = { provider: "local", model: "chat", reasoningEffort: "" };
  config.chatOverrides["test@chatroom"] = { mode: "reply", activity: "active", quietHours: { enabled: true } };
  const entries = [{
    id: "memory-1", revision: 7, subjectId: "wxid_a", subjectName: "测试群友",
    kind: "preference", content: '<img src="x" onerror="window.unexpectedExecution=true"> 喜欢探索游戏',
    scope: { type: "conversation", conversationId: "test@chatroom" },
    status: "active", origin: "auto", pinned: false, sourceMessageIds: ["message_1"],
    sourceAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
  }];
  const calls = [];
  const controller = { conflict: false, configFailure: false };
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (url.origin !== "http://assist.test") return route.abort();
    if (path === "/dsh-assist/settings") return route.fulfill({ contentType: "text/html; charset=utf-8", body: SETTINGS_HTML });
    const method = req.method();
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    calls.push({ path, method, body });
    let result = { ok: true };
    let status = 200;
    if (path === "/dsh-assist/config") {
      if (method === "POST") {
        if (controller.conflict || body.expectedRevision !== config.revision) { status = 409; result = { ok: false, error: "配置版本冲突" }; }
        else if (controller.configFailure) { status = 503; result = { ok: false, error: "保存暂不可用" }; }
        else { merge(config, body.patch); config.revision += 1; }
      }
      if (status === 200) result = { ok: true, config, revision: config.revision };
    } else if (path === "/dsh-assist/status") result = { ok: true, adapter: { running: false }, pendingOutbox: 0, memory: {}, autonomy: {} };
    else if (path === "/dsh-assist/whitelist") result = { ok: true, chats: [{ id: "test@chatroom", name: "测试群", mode: config.chatOverrides["test@chatroom"]?.mode ?? "reply" }] };
    else if (path === "/dsh-assist/rooms") result = { ok: true, rooms: [{ chatId: "test@chatroom", title: "测试群", sessionId: "session-test" }] };
    else if (path === "/dsh-assist/models") {
      if (failModels) { status = 503; result = { ok: false, error: "模型目录暂不可用" }; }
      else result = { ok: true, providers: [{ id: "local", name: "本地模型", models: [{ id: "chat", name: "聊天模型", reasoning: ["low", "high"] }] }] };
    } else if (path === "/dsh-assist/memories") {
      if (method === "POST") {
        const index = entries.findIndex((e) => e.id === body.entry.id);
        if (index >= 0) {
          if (body.expectedRevision !== entries[index].revision) { status = 409; result = { ok: false, error: "记忆版本冲突" }; }
          else { entries[index] = { ...body.entry, revision: entries[index].revision + 1 }; result = { ok: true, entry: entries[index] }; }
        } else { entries.push({ ...body.entry, id: "memory-2", revision: 1 }); result = { ok: true, entry: entries.at(-1) }; }
      } else if (method === "DELETE") {
        const index = entries.findIndex((e) => e.id === body.id);
        if (index < 0 || body.expectedRevision !== entries[index].revision) { status = 409; result = { ok: false, error: "记忆版本冲突" }; }
        else entries.splice(index, 1);
      } else result = { ok: true, revision: 100, entries };
    } else if (path === "/dsh-assist/dispatch") result = { ok: true, reply: "测试回复", sessionId: "session-test", queued: Boolean(body.send) };
    else if (path === "/dsh-assist/page") result = { ok: true, records: [
      { type: "event", seq: 2, event: { type: "assistant/message", data: { message: { content: [{ type: "text", text: "已有回复" }] } } } },
      { type: "event", seq: 1, event: { type: "user/message", data: { message: { content: [{ type: "text", text: "已有问题" }] } } } },
    ] };
    else if (path === "/dsh-assist/records") result = { ok: true, records: [{ at: "2026-12-10T00:00:00Z", type: "decision", chatId: "test@chatroom", reason: "already-answered", details: { result: "skip" } }] };
    return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(result) });
  });
  page.on("dialog", async (dialog) => { await dialog.dismiss(); });
  await page.goto("http://assist.test/dsh-assist/settings");
  await page.getByText("配置版本 1", { exact: true }).waitFor({ state: "attached" });
  return { page, config, calls, controller, entries, errors };
}

test("all six pages render at 320px and untrusted memory stays text", { skip: !browserReady }, async (t) => {
  const { page, errors } = await fixture(t, { width: 320 });
  for (const name of ["概览", "聊天", "助手", "记忆", "能力", "记录"]) {
    await page.locator(".nav").getByRole("button", { name, exact: true }).click();
    await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
    const dimensions = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
    assert.ok(dimensions.scroll <= dimensions.width + 1, name + " must not overflow the viewport");
  }
  await page.locator('.nav [data-tab="memory"]').click();
  assert.equal(await page.locator("img").count(), 0);
  assert.equal(await page.evaluate(() => window.unexpectedExecution), undefined);
  assert.deepEqual(errors, []);
});

test("unsaved drafts survive tab changes and a 409 never clears input", { skip: !browserReady }, async (t) => {
  const { page, controller, calls, errors } = await fixture(t);
  await page.locator('.nav [data-tab="persona"]').click();
  await page.getByLabel("名称", { exact: true }).fill("未保存的名字");
  await page.locator('.nav [data-tab="abilities"]').click();
  await page.locator('.nav [data-tab="persona"]').click();
  assert.equal(await page.getByLabel("名称", { exact: true }).inputValue(), "未保存的名字");
  controller.conflict = true;
  await page.getByRole("button", { name: "保存助手设置", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "配置版本冲突" }).waitFor();
  assert.equal(await page.getByLabel("名称", { exact: true }).inputValue(), "未保存的名字");
  assert.equal(await page.getByRole("button", { name: "保存助手设置", exact: true }).isEnabled(), true);
  const before = calls.length;
  await page.locator(".topbar").getByRole("button", { name: "刷新", exact: true }).click();
  assert.equal(calls.length, before, "cancelled discard must not refresh resources");
  assert.equal(await page.getByLabel("名称", { exact: true }).inputValue(), "未保存的名字");
  assert.deepEqual(errors, []);
});

test("chat inheritance sends null deletions without changing other defaults", { skip: !browserReady }, async (t) => {
  const { page, calls, config, errors } = await fixture(t);
  await page.locator('.nav [data-tab="chats"]').click();
  await page.getByLabel("选择聊天", { exact: true }).selectOption("test@chatroom");
  await page.getByLabel("活跃程度", { exact: true }).selectOption("__inherit__");
  await page.getByLabel("夜间免打扰", { exact: true }).selectOption("__inherit__");
  await page.getByRole("button", { name: "保存聊天设置", exact: true }).click();
  await page.getByText("配置版本 2", { exact: true }).waitFor();
  const write = calls.find((c) => c.path === "/dsh-assist/config" && c.method === "POST");
  assert.deepEqual(write.body, { expectedRevision: 1, patch: { chatOverrides: { "test@chatroom": { activity: null, quietHours: { enabled: null } } } } });
  assert.equal(config.defaults.activity, "natural");
  assert.equal(config.chatOverrides["test@chatroom"].activity, undefined);
  assert.deepEqual(errors, []);
});

test("memory edits and deletion use entry revision, not collection revision", { skip: !browserReady }, async (t) => {
  const { page, calls, entries, errors } = await fixture(t);
  await page.locator('.nav [data-tab="memory"]').click();
  await page.getByRole("button", { name: "查看与编辑", exact: true }).click();
  await page.getByLabel("记忆内容", { exact: true }).fill("喜欢合作探索游戏");
  await page.getByLabel("固定这条记忆", { exact: true }).check();
  await page.getByRole("button", { name: "保存记忆", exact: true }).click();
  await page.getByText("记忆已保存。", { exact: true }).waitFor();
  const write = calls.find((c) => c.path === "/dsh-assist/memories" && c.method === "POST");
  assert.equal(write.body.expectedRevision, 7);
  assert.equal(write.body.entry.pinned, true);
  assert.equal(write.body.entry.origin, "manual");
  assert.equal(entries[0].revision, 8);
  page.removeAllListeners("dialog");
  page.on("dialog", async (dialog) => dialog.accept());
  await page.getByRole("button", { name: "删除记忆", exact: true }).click();
  await page.getByText("记忆已删除。", { exact: true }).waitFor();
  const deletion = calls.find((c) => c.path === "/dsh-assist/memories" && c.method === "DELETE");
  assert.deepEqual(deletion.body, { id: "memory-1", expectedRevision: 8 });
  assert.equal(entries.length, 0);
  assert.deepEqual(errors, []);
});

test("partial fetch failures stay visible and failed saves restore controls", { skip: !browserReady }, async (t) => {
  const { page, controller, errors } = await fixture(t, { failModels: true });
  await page.locator('.nav [data-tab="abilities"]').click();
  await page.getByText("models：模型目录暂不可用", { exact: true }).waitFor();
  controller.configFailure = true;
  await page.getByLabel("生图模型", { exact: false }).fill("example/model");
  await page.getByRole("button", { name: "保存能力设置", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "保存暂不可用" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "保存能力设置", exact: true }).isEnabled(), true);
  assert.equal(await page.getByLabel("生图模型", { exact: false }).inputValue(), "example/model");
  assert.deepEqual(errors, []);
});

test("chat history is readable and local testing does not request WeChat send until toggled", { skip: !browserReady }, async (t) => {
  const { page, calls, errors } = await fixture(t);
  await page.locator('.nav [data-tab="chats"]').click();
  await page.getByLabel("选择聊天", { exact: true }).selectOption("test@chatroom");
  await page.getByRole("button", { name: "刷新会话历史", exact: true }).click();
  await page.getByText("已有回复", { exact: true }).waitFor();
  assert.deepEqual(await page.locator(".chat-bubble p").allTextContents(), ["已有问题", "已有回复"]);
  await page.getByLabel("测试消息", { exact: true }).fill("本地试一下");
  await page.getByRole("button", { name: "仅在这里测试", exact: true }).click();
  await page.getByText("本地测试完成，未请求发送到微信。", { exact: true }).waitFor();
  assert.equal(calls.find((c) => c.path === "/dsh-assist/dispatch").body.send, false);
  await page.getByLabel("把回复发送到此微信聊天", { exact: true }).check();
  await page.getByLabel("测试消息", { exact: true }).fill("明确发送");
  await page.getByRole("button", { name: "生成并排队发送到微信", exact: true }).click();
  await page.getByText("回复已生成并排入微信发件箱。送达结果请查看记录页。", { exact: true }).waitFor();
  const dispatches = calls.filter((c) => c.path === "/dsh-assist/dispatch");
  assert.equal(dispatches.at(-1).body.send, true);
  assert.equal(dispatches.at(-1).body.conversationId, "test@chatroom");
  assert.deepEqual(errors, []);
});

