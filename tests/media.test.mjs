import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { apply, createMediaService, resolveDataDir } from "../packages/dsh-assist-media/index.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yjhsAAAAASUVORK5CYII=", "base64");
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const imageReply = (source = `data:image/png;base64,${PNG.toString("base64")}`) => response({ choices: [{ message: { content: "一张图片", images: [{ image_url: { url: source } }] } }] });
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const context = (sessionId = "session-1", signal) => ({ agent: { session: { id: sessionId } }, ...(signal ? { signal } : {}) });

function fixture(t, settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assist-media-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writeConfig = (next) => fs.writeFileSync(path.join(dir, "assist-config.json"), JSON.stringify(next));
  writeConfig({ router: { imageModels: ["image-test"], visionModels: ["vision-test"] }, ...settings });
  const turnFile = (sessionId) => path.join(dir, "media-turns", `${createHash("sha256").update(sessionId).digest("hex")}.json`);
  const turn = (sessionId = "session-1", patch = {}) => {
    const value = { sessionId, turnId: "turn-1", memoryRevision: 0, createdAt: new Date().toISOString(), deadlineAt: Date.now() + 10_000, active: true, ...patch };
    fs.mkdirSync(path.dirname(turnFile(sessionId)), { recursive: true });
    fs.writeFileSync(turnFile(sessionId), JSON.stringify(value));
    return value;
  };
  const service = (fetch, config = {}, dependencies = {}) => {
    const value = createMediaService({ dataDir: dir, ...config }, { env: { OPENROUTER_API_KEY: "test-only-key" }, fetch, ...dependencies });
    t.after(() => value.dispose());
    return value;
  };
  const queued = () => fs.existsSync(path.join(dir, "media-queue")) ? fs.readdirSync(path.join(dir, "media-queue")).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(fs.readFileSync(path.join(dir, "media-queue", name), "utf8"))) : [];
  return { dir, turn, turnFile, writeConfig, service, queued };
}

test("数据目录遵循插件配置、环境变量、已存在旧目录、用户目录的优先级", () => {
  const homeDir = path.join(os.tmpdir(), "media-home");
  const environmentPath = path.join(os.tmpdir(), "media-env");
  const configuredPath = path.join(os.tmpdir(), "media-config");
  assert.equal(resolveDataDir({ dataDir: configuredPath }, { env: { DSH_ASSIST_DATA_DIR: environmentPath }, homeDir, existsSync: () => true }), configuredPath);
  assert.equal(resolveDataDir({}, { env: { DSH_ASSIST_DATA_DIR: environmentPath }, homeDir, existsSync: () => true }), environmentPath);
  assert.equal(resolveDataDir({}, { env: {}, homeDir, existsSync: () => true }), path.resolve("F:/dsh/机器人/assist/data"));
  assert.equal(resolveDataDir({}, { env: {}, homeDir, existsSync: () => false }), path.join(homeDir, ".dsh", "assist", "data"));
});

test("生图收到 HTTP 200 但无图时尝试下一模型，队列同时绑定 session 与 turn", async (t) => {
  const f = fixture(t, { router: { imageModels: ["empty", "good"] } });
  f.turn();
  const models = [];
  const media = f.service(async (_url, options) => {
    const model = JSON.parse(options.body).model;
    models.push(model);
    return model === "empty" ? response({ choices: [{ message: { content: "没有图片" } }] }) : imageReply();
  });
  const result = await media.generate({ prompt: "画猫" }, context());
  assert.deepEqual(models, ["empty", "good"]);
  assert.equal(result.generated, true);
  assert.equal(result.queued, true);
  assert.equal(result.model, "good");
  assert.equal(result.path, undefined);
  const [item] = f.queued();
  assert.equal(item.sessionId, "session-1");
  assert.equal(item.turnId, "turn-1");
  assert.equal(item.status, "pending");
  assert.deepEqual(fs.readFileSync(item.path), PNG);
  assert.equal(fs.existsSync(path.join(f.dir, "media-queue.json")), false);
});

test("没有绑定 marker 的桌面对话及缺少 session ID 均仅返回本地文件", async (t) => {
  const f = fixture(t);
  const media = f.service(async () => imageReply());
  for (const exec of [context("desktop-session"), undefined]) {
    const result = await media.generate({ prompt: "画猫" }, exec);
    assert.equal(result.generated, true);
    assert.equal(result.queued, false);
    assert.deepEqual(fs.readFileSync(result.path), PNG);
  }
  assert.deepEqual(f.queued(), []);
});

test("已有失活、过期或错误身份 marker 不能退回普通桌面模式", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const media = f.service(async () => { calls += 1; return imageReply(); });
  for (const patch of [{ active: false }, { deadlineAt: Date.now() - 1000 }, { turnId: "" }]) {
    f.turn("session-1", patch);
    await assert.rejects(media.generate({ prompt: "画猫" }, context()), (error) => /MEDIA_TURN_REQUIRED|MEDIA_TIMEOUT/.test(error.code));
  }
  f.turn();
  fs.writeFileSync(f.turnFile("session-1"), JSON.stringify({ sessionId: "someone-else", turnId: "turn-1", active: true, deadlineAt: Date.now() + 5000 }));
  await assert.rejects(media.generate({ prompt: "画猫" }, context()), { code: "MEDIA_TURN_REQUIRED" });
  assert.equal(calls, 0);
  assert.deepEqual(f.queued(), []);
});

test("生成途中回合或记忆修订变化，迟到图片不得入队", async (t) => {
  const f = fixture(t);
  for (const patch of [{ turnId: "turn-2" }, { memoryRevision: 1 }, { active: false }]) {
    f.turn();
    const media = f.service(async () => { f.turn("session-1", patch); return imageReply(); });
    await assert.rejects(media.generate({ prompt: "画猫" }, context()), { code: "MEDIA_TURN_CHANGED" });
    assert.deepEqual(f.queued(), []);
  }
  assert.equal(fs.existsSync(path.join(f.dir, "media")), false);
});

test("exec.signal 取消时停止请求，不继续模型回退或保存图片", async (t) => {
  const f = fixture(t, { router: { imageModels: ["slow", "fallback"] } });
  f.turn();
  const controller = new AbortController();
  let calls = 0;
  let actualSignal;
  const media = f.service((_url, options) => {
    calls += 1;
    actualSignal = options.signal;
    queueMicrotask(() => controller.abort(new Error("用户取消")));
    return new Promise(() => {});
  });
  await assert.rejects(media.generate({ prompt: "画猫" }, context("session-1", controller.signal)), /用户取消/);
  assert.equal(calls, 1);
  assert.equal(actualSignal.aborted, true);
  assert.deepEqual(f.queued(), []);
});

test("总预算约束所有模型，即使 fetch 不响应取消也会结束", async (t) => {
  const f = fixture(t, { router: { imageModels: ["slow-1", "slow-2", "slow-3"] }, media: { totalTimeoutMs: 90, attemptTimeoutMs: 90 } });
  f.turn();
  const signals = [];
  const media = f.service((_url, options) => { signals.push(options.signal); return new Promise(() => {}); });
  const started = Date.now();
  await assert.rejects(media.generate({ prompt: "画猫" }, context()), (error) => /MEDIA_TIMEOUT|MEDIA_MODELS_FAILED/.test(error.code));
  assert.ok(Date.now() - started < 600, "全部回退共用一个短预算");
  assert.ok(signals.length >= 2 && signals.length <= 3);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.deepEqual(f.queued(), []);
});

test("主插件 deadline 会进一步缩短媒体总预算", async (t) => {
  const f = fixture(t, { media: { totalTimeoutMs: 10_000 } });
  f.turn("session-1", { deadlineAt: new Date(Date.now() + 60).toISOString() });
  const media = f.service(() => new Promise(() => {}));
  const started = Date.now();
  await assert.rejects(media.generate({ prompt: "画猫" }, context()), (error) => /MEDIA_TIMEOUT|MEDIA_MODELS_FAILED/.test(error.code));
  assert.ok(Date.now() - started < 500);
});

test("队列提交失败必须报错，清除本次图片与半成品，不谎称成功", async (t) => {
  const f = fixture(t);
  f.turn();
  const io = { ...fs, renameSync(from, to) {
    if (path.dirname(to) === path.join(f.dir, "media-queue")) throw Object.assign(new Error("磁盘写入失败"), { code: "ENOSPC" });
    return fs.renameSync(from, to);
  } };
  const media = f.service(async () => imageReply(), {}, { fs: io });
  await assert.rejects(media.generate({ prompt: "画猫" }, context()), { code: "MEDIA_QUEUE_FAILED" });
  assert.deepEqual(f.queued(), []);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, "media")), []);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, "media-queue")), []);
});

test("多个媒体实例并行生成使用独立任务文件，彼此不覆盖队列", async (t) => {
  const f = fixture(t);
  f.turn("first-session", { turnId: "first-turn" });
  f.turn("second-session", { turnId: "second-turn" });
  const first = f.service(async () => imageReply());
  const second = f.service(async () => imageReply());
  await Promise.all([
    first.generate({ prompt: "画猫" }, context("first-session")),
    second.generate({ prompt: "画狗" }, context("second-session")),
  ]);
  const items = f.queued();
  assert.equal(items.length, 2);
  assert.equal(new Set(items.map((item) => item.id)).size, 2);
  assert.deepEqual(new Set(items.map((item) => `${item.sessionId}/${item.turnId}`)), new Set(["first-session/first-turn", "second-session/second-turn"]));
});

test("识图解析带空格与中文的 file URL，按真实 GIF 内容提供 MIME，并跳过空文本结果", async (t) => {
  const f = fixture(t, { router: { visionModels: ["empty", "good"] } });
  const file = path.join(f.dir, "猫咪 图片.png");
  fs.writeFileSync(file, GIF);
  const requests = [];
  const media = f.service(async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return response({ choices: [{ message: { content: body.model === "empty" ? "   " : [{ type: "text", text: "一张 GIF 图片" }] } }] });
  });
  const result = await media.read({ source: pathToFileURL(file).href }, context("desktop"));
  assert.equal(result.text, "一张 GIF 图片");
  assert.equal(result.model, "good");
  assert.equal(requests.length, 2);
  assert.ok(requests.every((body) => body.messages[0].content[1].image_url.url.startsWith("data:image/gif;base64,")));
});

test("生成模型返回 HTTP 图片时下载图片，保存真实格式，下载不携带模型密钥", async (t) => {
  const f = fixture(t);
  f.turn();
  const requests = [];
  const media = f.service(async (url, options) => {
    requests.push({ url, options });
    if (url.startsWith("https://openrouter.ai/")) return imageReply("https://image.example.test/picture");
    return new Response(GIF, { headers: { "content-type": "image/gif" } });
  });
  const result = await media.generate({ prompt: "画猫" }, context());
  assert.equal(result.queued, true);
  const [item] = f.queued();
  assert.equal(path.extname(item.path), ".gif");
  assert.deepEqual(fs.readFileSync(item.path), GIF);
  assert.equal(requests[1].options.headers, undefined);
  assert.ok(requests[1].options.signal);
});

test("HTTP 图片下载有独立短超时，无效图片继续尝试后续模型", async (t) => {
  const f = fixture(t, { router: { imageModels: ["slow-download", "bad-image", "good"] }, media: { totalTimeoutMs: 1200, downloadTimeoutMs: 25 } });
  f.turn();
  const models = [];
  let downloadSignal;
  const media = f.service(async (url, options) => {
    if (url.startsWith("https://image.example.test/")) { downloadSignal = options.signal; return new Promise(() => {}); }
    const model = JSON.parse(options.body).model;
    models.push(model);
    if (model === "slow-download") return imageReply("https://image.example.test/picture");
    if (model === "bad-image") return imageReply("data:image/png;base64,aGVsbG8=");
    return imageReply();
  });
  const result = await media.generate({ prompt: "画猫" }, context());
  assert.equal(result.model, "good");
  assert.deepEqual(models, ["slow-download", "bad-image", "good"]);
  assert.equal(downloadSignal.aborted, true);
  assert.equal(f.queued().length, 1);
});

test("工具开关与模型配置按次读取，支持旧 model-router.json", async (t) => {
  const f = fixture(t, { tools: { imageGenerate: false, imageRead: false } });
  let calls = 0;
  const media = f.service(async (_url, options) => {
    calls += 1;
    assert.equal(JSON.parse(options.body).model, "legacy-image");
    return imageReply();
  });
  await assert.rejects(media.generate({ prompt: "画猫" }, context()), { code: "MEDIA_DISABLED" });
  await assert.rejects(media.read({ source: "unused.png" }, context()), { code: "MEDIA_DISABLED" });
  assert.equal(calls, 0);
  f.writeConfig({ tools: { imageGenerate: true } });
  fs.writeFileSync(path.join(f.dir, "model-router.json"), JSON.stringify({ imageModels: ["legacy-image"] }));
  const result = await media.generate({ prompt: "画猫" }, context());
  assert.equal(result.queued, false);
  assert.equal(calls, 1);
});

test("工具注册保持名称和签名，卸载清理注册项，桌面结果不称已发送", (t) => {
  const f = fixture(t);
  const registered = [];
  const removed = [];
  let cleanup;
  apply({
    tools: { register(definition) { registered.push(definition); return () => removed.push(definition.name); } },
    effect(callback) { cleanup = callback(); },
    logger: { info() {} },
  }, { dataDir: f.dir });
  assert.deepEqual(registered.map((item) => item.name), ["assist_image_generate", "assist_image_read"]);
  const generated = registered[0].output.render({}, { generated: true, queued: false, path: "/tmp/picture.png", caption: "猫" });
  assert.match(generated[0].text, /未加入微信队列/);
  assert.match(generated[0].text, /\/tmp\/picture.png/);
  cleanup();
  assert.deepEqual(new Set(removed), new Set(["assist_image_generate", "assist_image_read"]));
});

test("新配置的模型优先于损坏的旧路由文件", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, "model-router.json"), "旧文件损坏");
  const media = f.service(async (_url, options) => {
    assert.equal(JSON.parse(options.body).model, "image-test");
    return imageReply();
  });
  assert.equal((await media.generate({ prompt: "画猫" }, context())).generated, true);
});
