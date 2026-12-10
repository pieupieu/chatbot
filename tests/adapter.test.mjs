import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAdapter, ASK_PATH } from "../packages/dsh-assist/adapter.js";

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.exitCode = null;
    this.killed = false;
    this.killCalls = 0;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
  }
  kill() {
    this.killCalls += 1;
    this.killed = true;
    // Deliberately no exit: kill() returning does not mean the OS process has exited.
    return true;
  }
  finish(code = 0, signal = null) {
    this.exitCode = code;
    this.emit("exit", code, signal);
    this.stdout.end();
    this.stderr.end();
  }
}

function fixture(t, { chats = [{ id: "test@chatroom", name: "测试群", mode: "reply", trigger: "smart" }], failFirst = false, origin = "http://127.0.0.1:54321" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assist-adapter-test-"));
  const base = { dataDir: path.join(dir, "data"), wechatDir: path.join(dir, "wechat"), python: path.join(dir, "fake-python"), port: 3099 };
  fs.mkdirSync(path.join(base.wechatDir, "host"), { recursive: true });
  fs.mkdirSync(path.join(base.wechatDir, "app"), { recursive: true });
  fs.writeFileSync(base.python, "");
  fs.writeFileSync(path.join(base.wechatDir, "app", "adapter.py"), "# test fixture, never executed\n");
  fs.writeFileSync(path.join(base.wechatDir, "host", "config.json"), JSON.stringify({ selfId: "test-self", chats: [{ id: "old@chatroom", name: "旧群" }] }));
  const children = [], calls = [], records = [];
  const adapter = createAdapter({
    ctx: { webServer: { getOrigin: () => origin } },
    base, token: "test-token-not-a-credential", getChats: () => chats,
    record: (entry) => records.push(entry),
    dependencies: {
      spawn(file, args, options) {
        const child = new FakeChild(1001 + children.length);
        children.push(child);
        calls.push({ file, args, options });
        queueMicrotask(() => {
          if (failFirst && children.indexOf(child) === 0) child.emit("error", new Error("fixture spawn failed"));
          else child.emit("spawn");
        });
        return child;
      },
    },
  });
  t.after(async () => {
    const closed = adapter.close();
    await nextTurn();
    for (const child of children) if (child.exitCode === null) child.finish(0);
    await closed;
    await nextTurn();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { adapter, base, children, calls, records, chats };
}

test("adapter stop waits for exit before allowing a queued start", async (t) => {
  const { adapter, children } = fixture(t);
  await adapter.start();
  const first = children[0];
  assert.equal(adapter.status().running, true);
  const stopped = adapter.stop();
  let restarted = false;
  const started = adapter.start().then((result) => { restarted = true; return result; });
  await nextTurn();
  assert.equal(first.killCalls, 1);
  assert.equal(children.length, 1, "a second child must not start after kill but before exit");
  assert.equal(restarted, false);
  first.finish(0, "SIGTERM");
  await stopped;
  await started;
  assert.equal(children.length, 2);
  assert.equal(adapter.status().pid, children[1].pid);
  assert.equal(adapter.status().running, true);
});

test("adapter reload also waits for the retiring child to exit", async (t) => {
  const { adapter, children } = fixture(t);
  await adapter.start();
  const reloaded = adapter.reload();
  await nextTurn();
  assert.equal(children[0].killCalls, 1);
  assert.equal(children.length, 1);
  children[0].finish(0, "SIGTERM");
  const result = await reloaded;
  assert.equal(result.pid, children[1].pid);
  assert.equal(children.length, 2);
});

test("spawn error clears the failed child and its late exit cannot clear the replacement", async (t) => {
  const { adapter, children, records } = fixture(t, { failFirst: true });
  await assert.rejects(adapter.start(), /fixture spawn failed/);
  assert.equal(adapter.status().running, false);
  assert.equal(adapter.status().pid, null);
  assert.match(adapter.status().lastError, /fixture spawn failed/);
  assert.ok(records.some((record) => record.type === "error" && record.reason === "adapter-start"));
  const first = children[0];
  const replacement = await adapter.start();
  assert.equal(replacement.pid, children[1].pid);
  assert.equal(adapter.status().running, true);
  first.finish(1);
  assert.equal(adapter.status().pid, children[1].pid, "old exit must not erase the active child");
  assert.equal(adapter.status().running, true);
  assert.equal(adapter.status().restarts, 0, "late failed-child exit must not schedule another restart");
});

test("empty whitelist really clears adapter host chats", async (t) => {
  const { adapter } = fixture(t, { chats: [] });
  const result = adapter.sync();
  assert.equal(result.ok, true);
  assert.deepEqual(result.chats, []);
  const saved = JSON.parse(fs.readFileSync(adapter.paths.hostConfig, "utf8"));
  assert.deepEqual(saved.chats, []);
  assert.equal(saved.selfId, "test-self", "unrelated adapter configuration must be preserved");
});

test("module callback uses the live origin and excluded chats stay excluded", async (t) => {
  const { adapter } = fixture(t, { origin: "http://127.0.0.1:61234", chats: [
    { id: "disabled@chatroom", mode: "disabled" },
    { id: "observe@chatroom", name: "旁听群", mode: "observe", trigger: "mention" },
    { id: "wxid-person", name: "私聊", mode: "reply" },
  ] });
  adapter.sync();
  const saved = JSON.parse(fs.readFileSync(adapter.paths.moduleFile, "utf8"));
  assert.equal(saved.origin, "http://127.0.0.1:61234");
  assert.notEqual(saved.origin, "http://127.0.0.1:3099");
  assert.equal(saved.path, ASK_PATH);
  assert.equal(saved.accountId, "test-self");
  assert.equal(saved.protocol, 3);
  const host = JSON.parse(fs.readFileSync(adapter.paths.hostConfig, "utf8"));
  assert.deepEqual(host.chats, [
    { id: "observe@chatroom", name: "旁听群", trigger: "all" },
    { id: "wxid-person", name: "私聊" },
  ]);
  assert.equal(host.moduleFile, adapter.paths.moduleFile.replace(/\\/g, "/"));
});

test("callback origin falls back to the configured port only when no live origin exists", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assist-origin-test-"));
  const base = { dataDir: path.join(dir, "data"), wechatDir: path.join(dir, "wechat"), port: 45678 };
  fs.mkdirSync(path.join(base.wechatDir, "host"), { recursive: true });
  fs.writeFileSync(path.join(base.wechatDir, "host", "config.json"), JSON.stringify({ selfId: "self", chats: [] }));
  const fallback = createAdapter({ ctx: { webServer: {} }, base, token: "fixture", getChats: () => [], record() {} });
  t.after(async () => { await fallback.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fallback.sync();
  assert.equal(JSON.parse(fs.readFileSync(fallback.paths.moduleFile, "utf8")).origin, "http://127.0.0.1:45678");
});

