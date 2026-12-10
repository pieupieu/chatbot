import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMemory } from "../packages/dsh-assist/memory.js";

function setup(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "assist-memory-test-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { memory: createMemory({ dataDir, accountId: "bot-account", ...options }), dataDir };
}
function message(id, overrides = {}) {
  return { messageId: id, platform: "wechat", accountId: "bot-account", conversationId: "group-a@chatroom", conversationType: "group", speakerId: "wxid_alice", speakerName: "小王", timestamp: "2026-12-10T00:00:00Z", text: "我周末去杭州", ...overrides };
}
function fact(id, overrides = {}) {
  return { subjectId: "wxid_alice", subjectName: "小王", kind: "event", factKey: "travel-plan", content: "计划本周末去杭州", sourceMessageIds: [id], ...overrides };
}
const groupA = { platform: "wechat", accountId: "bot-account", conversationId: "group-a@chatroom", group: true, speakerId: "wxid_alice" };

function extract(memory, id = "msg-a", overrides = {}, rowOverrides = {}) {
  return memory.mergePatch({ entries: [fact(id, overrides)] }, { observations: [message(id, rowOverrides)] }).entries[0];
}

test("提炼保留真实身份、消息证据和事实时间，不按名称建立主键", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  assert.equal(entry.subjectId, "wxid_alice");
  assert.equal(entry.accountId, "bot-account");
  assert.equal(entry.conversationId, "group-a@chatroom");
  assert.deepEqual(entry.sourceMessageIds, ["msg-a"]);
  assert.equal(entry.sourceAt, "2026-12-10T00:00:00.000Z");
  assert.equal(entry.status, "active");
  assert.equal(entry.scope.type, "conversation");
  assert.match(memory.contextFor(groupA), /杭州/);
});

test("同名人物和同名聊天使用稳定 ID，不串档案", (t) => {
  const { memory } = setup(t);
  extract(memory, "m1");
  extract(memory, "m2", { subjectId: "wxid_bob", content: "计划去成都" }, { speakerId: "wxid_bob", conversationId: "group-b@chatroom", conversationName: "同名群" });
  assert.equal(memory.listEntries().entries.length, 2);
  assert.match(memory.contextFor(groupA), /杭州/);
  assert.doesNotMatch(memory.contextFor(groupA), /成都/);
  assert.match(memory.contextFor({ ...groupA, conversationId: "group-b@chatroom", speakerId: "wxid_bob" }), /成都/);
});

test("账号隔离，即使群 id 和人 id 相同也不串记忆", (t) => {
  const { memory } = setup(t);
  extract(memory);
  assert.equal(memory.contextFor({ ...groupA, accountId: "other-account" }), "");
});

test("私有记忆仅主人私聊可见；默认私有条目不进入群", (t) => {
  const { memory } = setup(t);
  memory.upsertEntry({ subjectId: "wxid_owner", content: "主人的私人事项" });
  assert.equal(memory.contextFor(groupA), "");
  assert.equal(memory.contextFor({ ...groupA, group: false, conversationId: "wxid_owner" }), "");
  assert.match(memory.contextFor({ ...groupA, group: false, conversationId: "wxid_owner", isOwner: true }), /私人事项/);
  assert.equal(memory.contextFor({ ...groupA, isOwner: true }), "");
});

test("显式共享仅作用于指定聊天，兼容 scope.conversationId", (t) => {
  const { memory } = setup(t);
  memory.upsertEntry({ subjectId: "wxid_owner", content: "允许群 A 知道的安排", scope: { type: "shared", conversationId: "group-a@chatroom" } });
  assert.match(memory.contextFor(groupA), /群 A/);
  assert.equal(memory.contextFor({ ...groupA, conversationId: "group-b@chatroom" }), "");
});

test("模型不能通过 scope shared 扩大自动提炼的可见范围", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory, "m", { scope: { type: "shared" } });
  assert.equal(entry.scope.type, "conversation");
  assert.equal(memory.contextFor({ ...groupA, conversationId: "group-b@chatroom" }), "");
});

test("缺乏消息来源或稳定身份的自动结果只能待确认", (t) => {
  const { memory } = setup(t);
  const result = memory.mergePatch({ entries: [{ subjectId: "wxid_alice", content: "未能证实的事实" }] });
  assert.equal(result.entries[0].status, "pending");
  assert.deepEqual(result.entries[0].sourceMessageIds, []);
  assert.equal(result.entries[0].sourceAt, null);
  assert.equal(memory.contextFor({ ...groupA, isOwner: true }), "");
});

test("虚构来源或跨聊天来源使整个提炼事务失败，不部分提交", (t) => {
  const { memory } = setup(t);
  assert.throws(() => memory.mergePatch({ entries: [fact("m1"), fact("fake")] }, { observations: [message("m1")] }), { code: "INVALID_MEMORY_SOURCE" });
  assert.equal(memory.listEntries().entries.length, 0);
  assert.throws(() => memory.mergePatch({ entries: [fact("m1", { sourceMessageIds: ["m1", "m2"] })] }, { observations: [message("m1"), message("m2", { conversationId: "other@chatroom" })] }), { code: "INVALID_MEMORY_SCOPE" });
  assert.equal(memory.getRevision(), 0);
});

test("自动更正形成同一条目的新版本，重放同一来源幂等", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  const updated = extract(memory, "msg-b", { id: entry.id, expectedRevision: 1, content: "周末改去苏州" }, { text: "改去苏州了", timestamp: "2026-12-10T00:02:00Z" });
  assert.equal(updated.id, entry.id);
  assert.equal(updated.revision, 2);
  assert.equal(updated.history[0].status, "superseded");
  assert.match(memory.contextFor(groupA), /苏州/);
  assert.doesNotMatch(memory.contextFor(groupA), /杭州/);
  const revision = memory.getRevision();
  const replay = memory.mergePatch({ entries: [fact("msg-b", { content: "周末改去苏州" })] }, { observations: [message("msg-b", { timestamp: "2026-12-10T00:02:00Z" })] });
  assert.equal(replay.skipped, 1);
  assert.equal(memory.getRevision(), revision);
});

test("旧事实晚到不会覆盖较新的自动事实", (t) => {
  const { memory } = setup(t);
  extract(memory, "m-new", { content: "新计划" }, { timestamp: "2026-12-10T01:00:00Z" });
  const result = memory.mergePatch({ entries: [fact("m-old")] }, { observations: [message("m-old")] });
  assert.equal(result.pending, 1);
  assert.match(memory.contextFor(groupA), /新计划/);
  assert.doesNotMatch(memory.contextFor(groupA), /杭州/);
});

test("人工更正默认受保护，未固定也不能被自动覆盖", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  const edited = memory.upsertEntry({ id: entry.id, content: "人工确认：周末去成都" }, { expectedRevision: 1 }).entry;
  assert.equal(edited.origin, "manual");
  assert.equal(edited.pinned, false);
  const result = memory.mergePatch({ entries: [fact("m2", { id: entry.id, content: "周末去苏州" })] }, { observations: [message("m2")] });
  assert.equal(result.pending, 1);
  assert.equal(result.entries[0].conflictsWith, entry.id);
  assert.match(memory.contextFor(groupA), /成都/);
  assert.doesNotMatch(memory.contextFor(groupA), /苏州/);
});

test("人工修正主体后，旧主体的同一证据不能悄悄新建有效事实", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  memory.upsertEntry({ id: entry.id, subjectId: "wxid_bob", subjectName: "另一个小王", content: "实际上是乙去杭州" }, { expectedRevision: 1 });
  const result = memory.mergePatch({ entries: [fact("msg-a")] }, { observations: [message("msg-a")] });
  assert.equal(result.pending, 1);
  assert.equal(memory.listEntries({ status: "active" }).entries.length, 1);
  assert.equal(memory.listEntries({ status: "active" }).entries[0].subjectId, "wxid_bob");
});

test("编辑和删除都要求条目版本；全局 revision 改变用于在途失效", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  assert.throws(() => memory.upsertEntry({ id: entry.id, content: "覆盖" }), { code: "REVISION_CONFLICT" });
  assert.throws(() => memory.deleteEntry(entry.id), { code: "REVISION_CONFLICT" });
  const before = memory.getRevision();
  const edit = memory.upsertEntry({ id: entry.id, content: "新事实" }, { expectedRevision: 1 });
  assert.ok(edit.revision > before);
  assert.throws(() => memory.deleteEntry(entry.id, { expectedRevision: 1 }), { code: "REVISION_CONFLICT" });
  const removed = memory.deleteEntry(entry.id, { expectedRevision: 2 });
  assert.ok(removed.revision > edit.revision);
});

test("删除清空正文和历史，旧消息换一种措辞提炼也不复活", (t) => {
  const { memory, dataDir } = setup(t);
  const entry = extract(memory);
  memory.deleteEntry(entry.id, { expectedRevision: 1 });
  assert.equal(memory.contextFor(groupA), "");
  const result = memory.mergePatch({ entries: [fact("msg-a", { content: "周末杭州出行安排" })] }, { observations: [message("msg-a")] });
  assert.equal(result.skipped, 1);
  assert.equal(memory.listEntries().entries.length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, "people.json"), "utf8"), /杭州/);
  const reopened = createMemory({ dataDir, accountId: "bot-account" });
  assert.equal(reopened.contextFor(groupA), "");
  assert.equal(reopened.isSourceSuppressed("msg-a", groupA), true);
});

test("删除更正后的条目也屏蔽旧版本和关联冲突副本的来源", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  const update = extract(memory, "m2", { content: "苏州", id: entry.id }, { timestamp: "2026-12-10T01:00:00Z" });
  memory.upsertEntry({ id: entry.id, content: "成都" }, { expectedRevision: update.revision });
  memory.mergePatch({ entries: [fact("m3", { content: "重庆" })] }, { observations: [message("m3", { timestamp: "2026-12-10T02:00:00Z" })] });
  memory.deleteEntry(entry.id, { expectedRevision: 3 });
  for (const id of ["msg-a", "m2", "m3"]) {
    assert.equal(memory.isSourceSuppressed(id, groupA), true);
    assert.equal(memory.mergePatch({ entries: [fact(id, { content: "重提旧安排" })] }, { observations: [message(id)] }).skipped, 1);
  }
});

test("人工纠正和删除同步过滤短期消息；同 messageId 其他账号不受影响", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  memory.upsertEntry({ id: entry.id, content: "纠正后的事实" }, { expectedRevision: 1 });
  const input = [message("msg-a"), message("m2"), message("msg-a", { accountId: "other-account" })];
  const result = memory.filterContextObservations(input, groupA);
  assert.deepEqual(result, [input[1], input[2]]);
  assert.equal(memory.isSourceSuppressed("msg-a", groupA), true);
  assert.equal(memory.isSourceSuppressed("msg-a", { ...groupA, accountId: "other-account" }), false);
  assert.doesNotMatch(memory.profilePrompt([message("msg-a")]), /我周末去杭州/);
});

test("固定防止自动替换并清除过期日期，已过期条目不入上下文", (t) => {
  const { memory } = setup(t);
  const expired = memory.upsertEntry({ subjectId: "wxid_alice", content: "已过期的事", scope: { type: "conversation", conversationId: groupA.conversationId }, expiresAt: "2020-01-01T00:00:00Z" }).entry;
  assert.equal(memory.contextFor(groupA), "");
  const pinned = memory.upsertEntry({ id: expired.id, pinned: true }, { expectedRevision: 1 }).entry;
  assert.equal(pinned.expiresAt, null);
  assert.match(memory.contextFor(groupA), /已过期的事/);
});

test("旧 people.json 仅迁移一次，来源未知且默认私有，不使用同名匹配", (t) => {
  const { memory, dataDir } = setup(t);
  fs.writeFileSync(path.join(dataDir, "people.json"), JSON.stringify({ people: { wxid_alice: { name: "小王", profile: "旧画像", interests: ["咖啡"], notes: "旧备注", relations: [{ to: "乙", relation: "同事" }] } }, groups: { "同名群": { topics: ["旧话题"] } } }));
  const first = memory.listEntries();
  assert.equal(first.entries.length, 5);
  assert.ok(first.entries.every((entry) => entry.origin === "legacy" && entry.scope.type === "private" && entry.sourceMessageIds.length === 0 && entry.sourceAt === null));
  assert.equal(memory.contextFor(groupA), "");
  assert.match(memory.contextFor({ ...groupA, group: false, conversationId: "wxid_owner", isOwner: true }), /旧画像/);
  assert.equal(memory.getRevision(), first.revision);
  const file = JSON.parse(fs.readFileSync(path.join(dataDir, "people.json"), "utf8"));
  assert.equal(file.schemaVersion, 2);
  assert.equal(file.people, undefined);
  memory.deleteEntry(first.entries[0].id, { expectedRevision: 1 });
  assert.equal(createMemory({ dataDir }).listEntries().entries.length, 4);
});

test("旧 merge/save/state 调用可用，旧格式不会覆盖新条目", (t) => {
  const { memory } = setup(t);
  const data = memory.load();
  memory.merge(data, { people: [{ id: "wxid_alice", name: "小王", notes: "旧接口导入" }] });
  memory.save(data);
  assert.equal(memory.listEntries().entries[0].status, "pending");
  memory.saveState({ offsetLines: 40, lastProfileAt: "2026-12-10" });
  assert.equal(memory.state().offsetLines, 40);
  assert.throws(() => memory.save({ people: {} }), { code: "REVISION_CONFLICT" });
});

test("序列化失败或原子替换失败不截断旧事实，临时文件会清理", (t) => {
  const { memory, dataDir } = setup(t);
  const entry = extract(memory);
  const before = fs.readFileSync(memory.peopleFile);
  const original = fs.renameSync;
  fs.renameSync = () => { const error = new Error("模拟磁盘故障"); error.code = "EIO"; throw error; };
  try {
    assert.throws(() => memory.upsertEntry({ id: entry.id, content: "新内容" }, { expectedRevision: 1 }), { code: "MEMORY_WRITE_FAILED" });
  } finally { fs.renameSync = original; }
  assert.deepEqual(fs.readFileSync(memory.peopleFile), before);
  assert.equal(fs.readdirSync(dataDir).filter((name) => name.endsWith(".tmp")).length, 0);
  assert.equal(memory.getRevision(), 1);
});

test("损坏存储明确报错，不把记忆当空文件覆盖", (t) => {
  const { memory } = setup(t);
  fs.writeFileSync(memory.peopleFile, "{broken-json");
  assert.throws(() => memory.upsertEntry({ subjectId: "alice", content: "新内容" }), { code: "MEMORY_READ_FAILED" });
  assert.equal(fs.readFileSync(memory.peopleFile, "utf8"), "{broken-json");
});

test("提炼提示保留群、账号、消息 ID、时间，拒绝基于互动次数推断关系", (t) => {
  const { memory } = setup(t);
  const prompt = memory.profilePrompt([message("msg-evidence")]);
  for (const value of ["bot-account", "group-a@chatroom", "wxid_alice", "msg-evidence", "2026-12-10T00:00:00.000Z"]) assert.ok(prompt.includes(value));
  assert.match(prompt, /互动次数/);
  assert.equal(memory.personKey({ speakerName: "小王" }), "unknown");
});

test("已改为私有的群来源记忆不会再注入该群的档案整理提示", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory);
  memory.upsertEntry({ id: entry.id, scope: { type: "private" }, content: "主人设置的私密更正" }, { expectedRevision: 1 });
  const prompt = memory.profilePrompt([message("fresh", { text: "新话题" })]);
  assert.doesNotMatch(prompt, /主人设置的私密更正/);
  assert.match(memory.contextFor({ ...groupA, group: false, conversationId: "owner", isOwner: true }), /私密更正/);
});

test("自动更正也让旧证据退出短期上下文，旧批次重放不回滚新事实", (t) => {
  const { memory } = setup(t);
  const entry = extract(memory, "old", {}, { timestamp: null });
  extract(memory, "new", { id: entry.id, content: "更正为苏州" }, { timestamp: null });
  assert.equal(memory.isSourceSuppressed("old", groupA), true);
  assert.equal(memory.isSourceSuppressed("new", groupA), false);
  const replay = memory.mergePatch({ entries: [fact("old")] }, { observations: [message("old", { timestamp: null })] });
  assert.equal(replay.skipped, 1);
  assert.match(memory.contextFor(groupA), /苏州/);
});
