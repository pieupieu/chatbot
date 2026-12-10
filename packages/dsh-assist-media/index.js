import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const name = "assist-media";
export const inject = ["tools"];

const LEGACY_DATA_DIR = "F:/dsh/机器人/assist/data";
const DEFAULT_IMAGE_MODELS = ["google/gemini-2.5-flash-image", "google/gemini-3-pro-image-preview", "openai/gpt-image-1"];
const DEFAULT_VISION_MODELS = ["openai/gpt-5-nano", "qwen/qwen3.7-flash", "anthropic/claude-haiku-5.5"];
const API_URL = "https://openrouter.ai/api/v1/chat/completions";
const MIME_EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };

function fail(message, code = "MEDIA_ERROR") {
  return Object.assign(new Error(message), { code });
}

/** 同主插件共用数据目录；旧 F 盘目录只在已经存在时用于迁移兼容。 */
export function resolveDataDir(config = {}, dependencies = {}) {
  const env = dependencies.env ?? process.env;
  const exists = dependencies.existsSync ?? fs.existsSync;
  const homeDir = dependencies.homeDir ?? os.homedir();
  const configured = typeof config.dataDir === "string" ? config.dataDir.trim() : "";
  const fromEnv = typeof env.DSH_ASSIST_DATA_DIR === "string" ? env.DSH_ASSIST_DATA_DIR.trim() : "";
  return path.resolve(configured || fromEnv || (exists(LEGACY_DATA_DIR) ? LEGACY_DATA_DIR : path.join(homeDir, ".dsh", "assist", "data")));
}

function modelList(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  const models = [...new Set(value.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
  return models.length ? models : fallback;
}

function positive(value, fallback, max = 300_000) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(max, Math.round(number)) : fallback;
}

function timestamp(value) {
  return typeof value === "number" ? value : Date.parse(value);
}

/** 用图片内容识别格式，避免把 JPEG/GIF 字节强行命名成 PNG。 */
function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 6 && /^(GIF87a|GIF89a)$/.test(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  throw fail("文件没有可识别的 PNG、JPEG、GIF 或 WebP 图片内容", "MEDIA_INVALID_IMAGE");
}

function abortReason(signal) {
  return signal.reason instanceof Error ? signal.reason : fail("媒体任务已取消", "MEDIA_CANCELLED");
}

/** 即使某个 fetch 实现忽略 signal，调用者也不会一直等下去。 */
async function withinTimeout(operation, timeoutMs, parentSignal) {
  if (parentSignal?.aborted) throw abortReason(parentSignal);
  const controller = new AbortController();
  let rejectAbort;
  const aborted = new Promise((_resolve, reject) => { rejectAbort = reject; });
  const abort = (reason) => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    rejectAbort(reason);
  };
  const onParentAbort = () => abort(abortReason(parentSignal));
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => abort(fail("本次媒体模型请求超时", "MEDIA_ATTEMPT_TIMEOUT")), Math.max(1, timeoutMs));
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        return operation(controller.signal);
      }),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

function answerText(message) {
  if (typeof message?.content === "string") return message.content.trim();
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n").trim();
}

function generatedSource(message) {
  const images = [...(Array.isArray(message?.images) ? message.images : []), ...(Array.isArray(message?.content) ? message.content : [])];
  return images.map((item) => item?.image_url?.url).find((url) => typeof url === "string" && /^(data:|https?:\/\/)/i.test(url));
}

/** 可注入 fetch/fs 做离线验证；普通 DSH 会话仍可生图，但不会伪造微信队列。 */
export function createMediaService(config = {}, dependencies = {}) {
  const io = dependencies.fs ?? fs;
  const fetcher = dependencies.fetch ?? globalThis.fetch;
  const env = dependencies.env ?? process.env;
  const homeDir = dependencies.homeDir ?? os.homedir();
  const now = dependencies.now ?? Date.now;
  const uuid = dependencies.randomUUID ?? randomUUID;
  const dataDir = resolveDataDir(config, { env, homeDir, existsSync: io.existsSync.bind(io) });
  const outputDir = path.join(dataDir, "media");
  const queueDir = path.join(dataDir, "media-queue");
  const running = new Set();
  let disposed = false;

  function readObject(file, optional = false) {
    try {
      const value = JSON.parse(io.readFileSync(file, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要 JSON 对象");
      return value;
    } catch (error) {
      if (optional && error?.code === "ENOENT") return null;
      throw fail(`无法读取 ${path.basename(file)}：${error?.message ?? error}`, "MEDIA_STATE_INVALID");
    }
  }

  function settings(kind) {
    const saved = readObject(path.join(dataDir, "assist-config.json"), true) ?? {};
    const switches = { ...(config.tools ?? {}), ...(saved.tools ?? {}) };
    if (switches[kind] === false) throw fail(kind === "imageGenerate" ? "生图工具已关闭" : "识图工具已关闭", "MEDIA_DISABLED");
    const modelKey = kind === "imageGenerate" ? "imageModels" : "visionModels";
    // 新配置已给出本次模型列表时，不再依赖可能过期或损坏的旧路由文件。
    const legacy = saved.router?.[modelKey] == null && config.router?.[modelKey] == null
      ? readObject(path.join(dataDir, "model-router.json"), true) ?? {} : {};
    const media = { ...(config.media ?? {}), ...(saved.media ?? {}) };
    return {
      imageModels: modelList(saved.router?.imageModels ?? config.router?.imageModels ?? legacy.imageModels, DEFAULT_IMAGE_MODELS),
      visionModels: modelList(saved.router?.visionModels ?? config.router?.visionModels ?? legacy.visionModels, DEFAULT_VISION_MODELS),
      totalTimeoutMs: positive(media.totalTimeoutMs ?? config.totalTimeoutMs, 60_000),
      attemptTimeoutMs: positive(media.attemptTimeoutMs ?? config.attemptTimeoutMs, 30_000),
      downloadTimeoutMs: positive(media.downloadTimeoutMs ?? config.downloadTimeoutMs, 15_000),
      maxImageBytes: positive(media.maxImageBytes ?? config.maxImageBytes, 20 * 1024 * 1024, 100 * 1024 * 1024),
    };
  }

  function key() {
    if (typeof env.OPENROUTER_API_KEY === "string" && env.OPENROUTER_API_KEY.trim()) return env.OPENROUTER_API_KEY.trim();
    try {
      const contents = io.readFileSync(path.join(homeDir, ".dsh", ".credentials.yaml"), "utf8");
      const match = contents.match(/^\s*OPENROUTER_API_KEY\s*:\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#]+))\s*(?:#.*)?$/m);
      if (match) return match[1] ?? match[2] ?? match[3];
    } catch (error) {
      if (error?.code !== "ENOENT") throw fail("无法读取 OpenRouter 凭据文件", "MEDIA_CREDENTIALS");
    }
    throw fail("OPENROUTER_API_KEY 不可用", "MEDIA_CREDENTIALS");
  }

  function captureTurn(exec, options) {
    if (disposed) throw fail("媒体插件已停止", "MEDIA_CANCELLED");
    const sessionId = typeof exec?.agent?.session?.id === "string" && exec.agent.session.id.trim() ? exec.agent.session.id : null;
    const turnFile = sessionId ? path.join(dataDir, "media-turns", `${createHash("sha256").update(sessionId).digest("hex")}.json`) : null;
    // 只有从未被主插件绑定的普通桌面会话，才允许不进微信队列。
    const captured = turnFile ? readObject(turnFile, true) : null;
    if (captured && (captured.sessionId !== sessionId || typeof captured.turnId !== "string" || !captured.turnId.trim() || captured.active !== true)) {
      throw fail("当前会话的媒体回合已失效，媒体任务未启动", "MEDIA_TURN_REQUIRED");
    }
    const deadlineAt = captured ? timestamp(captured.deadlineAt) : Infinity;
    if (captured && !Number.isFinite(deadlineAt)) throw fail("媒体回合缺少有效截止时间", "MEDIA_TURN_REQUIRED");
    const deadline = Math.min(deadlineAt, now() + options.totalTimeoutMs);
    if (deadline <= now()) throw fail("当前媒体回合已超时", "MEDIA_TIMEOUT");
    const controller = new AbortController();
    const signal = exec?.signal;
    const onAbort = () => { if (!controller.signal.aborted) controller.abort(abortReason(signal)); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });
    const assertActive = () => {
      if (controller.signal.aborted) throw abortReason(controller.signal);
      if (now() >= deadline) throw fail("媒体任务总时间预算已耗尽", "MEDIA_TIMEOUT");
      if (!captured) return;
      const current = readObject(turnFile);
      if (current.active !== true || current.sessionId !== sessionId || current.turnId !== captured.turnId || current.memoryRevision !== captured.memoryRevision) {
        throw fail("媒体回合已取消或更换，已丢弃迟到结果", "MEDIA_TURN_CHANGED");
      }
    };
    const abort = (reason) => { if (!controller.signal.aborted) controller.abort(reason); };
    const timer = setTimeout(() => abort(fail("媒体任务总时间预算已耗尽", "MEDIA_TIMEOUT")), Math.max(1, deadline - now()));
    const watcher = captured ? setInterval(() => {
      try { assertActive(); } catch (error) { abort(error); }
    }, 100) : null;
    running.add(controller);
    return {
      sessionId,
      turnId: captured?.turnId ?? null,
      bound: Boolean(captured),
      signal: controller.signal,
      remaining: () => Math.max(0, deadline - now()),
      assertActive,
      close() {
        clearTimeout(timer);
        if (watcher) clearInterval(watcher);
        signal?.removeEventListener?.("abort", onAbort);
        running.delete(controller);
      },
    };
  }

  async function download(url, signal, options) {
    return withinTimeout(async (downloadSignal) => {
      const response = await fetcher(url, { signal: downloadSignal });
      if (!response.ok) throw fail(`图片下载失败：HTTP ${response.status}`, "MEDIA_DOWNLOAD");
      if (Number(response.headers?.get?.("content-length")) > options.maxImageBytes) throw fail("图片超过大小限制", "MEDIA_TOO_LARGE");
      let bytes;
      if (response.body?.getReader) {
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > options.maxImageBytes) { await reader.cancel().catch(() => {}); throw fail("图片超过大小限制", "MEDIA_TOO_LARGE"); }
            chunks.push(Buffer.from(chunk.value));
          }
        } finally { reader.releaseLock(); }
        bytes = Buffer.concat(chunks);
      } else {
        bytes = Buffer.from(await response.arrayBuffer());
      }
      if (bytes.length > options.maxImageBytes) throw fail("图片超过大小限制", "MEDIA_TOO_LARGE");
      return { bytes, mime: imageMime(bytes) };
    }, options.downloadTimeoutMs, signal);
  }

  async function readImage(source, signal, options) {
    if (/^https?:\/\//i.test(source)) return download(source, signal, options);
    let bytes;
    if (/^data:/i.test(source)) {
      const match = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([a-z0-9+/\s]*={0,2})$/i.exec(source);
      if (!match || !match[2].trim()) throw fail("模型返回了无效的图片 data URL", "MEDIA_INVALID_IMAGE");
      const encoded = match[2].replace(/\s/g, "");
      if (encoded.length > Math.ceil(options.maxImageBytes / 3) * 4 + 4) throw fail("图片超过大小限制", "MEDIA_TOO_LARGE");
      bytes = Buffer.from(encoded, "base64");
      if (bytes.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) throw fail("图片 base64 编码无效", "MEDIA_INVALID_IMAGE");
    } else {
      const file = /^file:/i.test(source) ? fileURLToPath(new URL(source)) : source;
      const stat = io.statSync(file);
      if (!stat.isFile() || stat.size > options.maxImageBytes) throw fail("图片不是文件或超过大小限制", "MEDIA_TOO_LARGE");
      bytes = io.readFileSync(file);
    }
    if (bytes.length > options.maxImageBytes) throw fail("图片超过大小限制", "MEDIA_TOO_LARGE");
    return { bytes, mime: imageMime(bytes) };
  }

  async function firstValid(models, messages, extra, validate, turn, options) {
    const apiKey = key();
    const errors = [];
    for (let index = 0; index < models.length; index += 1) {
      turn.assertActive();
      const model = models[index];
      const attemptMs = Math.max(1, Math.min(options.attemptTimeoutMs, Math.floor(turn.remaining() / (models.length - index))));
      try {
        const result = await withinTimeout(async (signal) => {
          const response = await fetcher(API_URL, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({ model, messages, ...extra }),
            signal,
          });
          const json = await response.json();
          if (!response.ok || json?.error) throw fail(`OpenRouter HTTP ${response.status}：${String(json?.error?.message ?? "请求失败").slice(0, 250)}`, "MEDIA_PROVIDER");
          const value = await validate(json?.choices?.[0]?.message, signal);
          return { ...value, model };
        }, attemptMs, turn.signal);
        turn.assertActive();
        return result;
      } catch (error) {
        turn.assertActive();
        errors.push(`${model}: ${String(error?.message ?? error).slice(0, 250)}`);
      }
    }
    throw fail(`全部媒体模型失败：${errors.join("；")}`, "MEDIA_MODELS_FAILED");
  }

  function saveImage(image, turn) {
    turn.assertActive();
    const id = uuid();
    const file = path.join(outputDir, `img-${id}${MIME_EXTENSIONS[image.mime]}`);
    const queueFile = path.join(queueDir, `${id}.json`);
    const temporary = path.join(queueDir, `.${id}.${uuid()}.tmp`);
    let imageWritten = false;
    let queued = false;
    try {
      io.mkdirSync(outputDir, { recursive: true });
      io.writeFileSync(file, image.bytes, { flag: "wx" });
      imageWritten = true;
      turn.assertActive();
      if (!turn.bound) return { path: file, queued: false };
      io.mkdirSync(queueDir, { recursive: true });
      const item = { id, sessionId: turn.sessionId, turnId: turn.turnId, path: file, at: new Date(now()).toISOString(), status: "pending" };
      io.writeFileSync(temporary, JSON.stringify(item), { encoding: "utf8", flag: "wx" });
      turn.assertActive();
      io.renameSync(temporary, queueFile);
      queued = true;
      turn.assertActive();
      return { queued: true };
    } catch (error) {
      try { io.rmSync(temporary, { force: true }); } catch {}
      if (queued) { try { io.rmSync(queueFile, { force: true }); } catch {} }
      if (imageWritten) { try { io.rmSync(file, { force: true }); } catch {} }
      if (error?.code?.startsWith?.("MEDIA_")) throw error;
      throw fail(`图片未能保存${turn.bound ? "到发送队列" : "到本地"}：${error?.message ?? error}`, "MEDIA_QUEUE_FAILED");
    }
  }

  return {
    dataDir,
    async generate(args, exec) {
      if (typeof args?.prompt !== "string" || !args.prompt.trim()) throw fail("prompt 不能为空", "MEDIA_INPUT");
      const options = settings("imageGenerate");
      const turn = captureTurn(exec, options);
      try {
        const prompt = typeof args.aspect === "string" && args.aspect.trim() ? `${args.prompt.trim()} (aspect ratio ${args.aspect.trim()})` : args.prompt.trim();
        const image = await firstValid(options.imageModels, [{ role: "user", content: prompt }], { modalities: ["image", "text"] }, async (message, signal) => {
          const source = generatedSource(message);
          if (!source) throw fail("模型没有返回图片", "MEDIA_EMPTY_RESULT");
          const result = await readImage(source, signal, options);
          return { ...result, caption: answerText(message).slice(0, 120) };
        }, turn, options);
        return { generated: true, ...saveImage(image, turn), caption: image.caption, model: image.model };
      } finally { turn.close(); }
    },
    async read(args, exec) {
      if (typeof args?.source !== "string" || !args.source.trim()) throw fail("source 不能为空", "MEDIA_INPUT");
      const options = settings("imageRead");
      const turn = captureTurn(exec, options);
      try {
        turn.assertActive();
        const image = await withinTimeout((signal) => readImage(args.source.trim(), signal, options), turn.remaining(), turn.signal);
        const question = typeof args.question === "string" && args.question.trim() ? args.question.trim() : "描述这张图片的内容。如果有文字，把文字读出来。用中文，简洁。";
        const messages = [{ role: "user", content: [{ type: "text", text: question }, { type: "image_url", image_url: { url: `data:${image.mime};base64,${image.bytes.toString("base64")}` } }] }];
        return await firstValid(options.visionModels, messages, {}, async (message) => {
          const text = answerText(message);
          if (!text) throw fail("模型没有返回识图文本", "MEDIA_EMPTY_RESULT");
          return { text };
        }, turn, options);
      } finally { turn.close(); }
    },
    dispose() {
      disposed = true;
      for (const controller of running) controller.abort(fail("媒体插件已停止", "MEDIA_CANCELLED"));
    },
  };
}

function tool(toolName, description, parameters, outputSchema, execute, render) {
  return { name: toolName, description, parameters: { type: "object", additionalProperties: false, ...parameters }, output: { schema: { type: "object", additionalProperties: false, ...outputSchema }, render }, execute };
}

export function apply(ctx, config = {}) {
  const media = createMediaService(config);
  const disposers = [];
  const register = (definition) => {
    const off = ctx.tools.register(definition);
    if (typeof off === "function") disposers.push(off);
    else if (typeof off?.dispose === "function") disposers.push(() => off.dispose());
  };
  register(tool("assist_image_generate", "根据描述生成图片。已绑定的微信回合会加入本回合发送队列（待发送不等于已送达）；普通桌面对话返回本地图片路径，不会自动发微信。", {
    properties: { prompt: { type: "string", description: "图片内容，中英文均可。" }, aspect: { type: "string", description: "可选比例，如 1:1、16:9。" } }, required: ["prompt"],
  }, {
    properties: { generated: { type: "boolean" }, queued: { type: "boolean" }, path: { type: "string" }, caption: { type: "string" }, model: { type: "string" } }, required: ["generated", "queued"],
  }, (args, exec) => media.generate(args, exec), (_args, value) => [{ type: "text", text: value.queued
    ? `图片已生成并进入当前回合发送队列，尚未确认送达。${value.caption ? ` ${value.caption}` : ""}`
    : `图片已保存到本地，未加入微信队列。${value.caption ? ` ${value.caption}` : ""}\n文件：${value.path}\n![生成图片](<${value.path}>)` }]));
  register(tool("assist_image_read", "读取图片文件或 HTTP(S) URL，描述内容、文字和细节。", {
    properties: { source: { type: "string", description: "本地文件路径、file URL 或 HTTP(S) 图片 URL。" }, question: { type: "string", description: "可选，想了解的图片问题。" } }, required: ["source"],
  }, { properties: { text: { type: "string" }, model: { type: "string" } }, required: ["text", "model"] }, (args, exec) => media.read(args, exec), (_args, value) => [{ type: "text", text: value.text }]));
  if (typeof ctx.effect === "function") ctx.effect(() => () => {
    media.dispose();
    for (const off of disposers.reverse()) { try { off(); } catch {} }
  }, "assist-media: tools and active requests");
  ctx.logger.info("[assist-media] tools registered: assist_image_generate, assist_image_read");
}
