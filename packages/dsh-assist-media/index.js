import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const name = "assist-media";
const inject = ["tools"];

const DEFAULT_IMAGE_MODELS = ["google/gemini-2.5-flash-image", "google/gemini-3-pro-image-preview", "openai/gpt-image-1"];
const DEFAULT_VISION_MODELS = ["openai/gpt-5-nano", "qwen/qwen3.7-flash", "anthropic/claude-haiku-5.5"];
const OUTPUT_DIR = "F:/dsh/机器人/assist/data/media";
const QUEUE_FILE = "F:/dsh/机器人/assist/data/media-queue.json";
const TIMEOUT_MS = 180000;

/** 模型清单可在 assist/data/model-router.json 里改（imageModels / visionModels），改完不用重启模型服务。 */
function configuredModels(key, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync("F:/dsh/机器人/assist/data/model-router.json", "utf8"));
    const list = raw?.[key];
    if (Array.isArray(list) && list.length) {
      const clean = list.filter((item) => typeof item === "string" && item.trim());
      if (clean.length) return clean;
    }
  } catch {}
  return fallback;
}
const imageModels = () => configuredModels("imageModels", DEFAULT_IMAGE_MODELS);
const visionModels = () => configuredModels("visionModels", DEFAULT_VISION_MODELS);
/** 依次尝试多个模型，返回第一个成功的结果（带 __model 标注）。 */
async function chatFirst(models, messages, extra = {}) {
  let lastError;
  for (const model of models) {
    try {
      const json = await chat(model, messages, extra);
      return { ...json, __model: model };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("没有可用的模型");
}
/** 从 DSH 凭据文件兜底读取 OpenRouter key（进程环境变量优先）。 */
function openrouterKey() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  try {
    const file = path.join(os.homedir(), ".dsh", ".credentials.yaml");
    const text = fs.readFileSync(file, "utf8");
    const match = text.match(/^\s*OPENROUTER_API_KEY:\s*(\S+)\s*$/m);
    if (match) return match[1].replace(/^["']|["']$/g, "");
  } catch {}
  throw new Error("OPENROUTER_API_KEY 不可用");
}

async function chat(model, messages, extra = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${openrouterKey()}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, ...extra }),
      signal: controller.signal,
    });
    const json = await res.json();
    if (!res.ok || json.error) {
      throw new Error(`OpenRouter ${res.status}: ${json.error?.message ?? JSON.stringify(json).slice(0, 300)}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function dataUrlFor(source) {
  if (/^https?:\/\//i.test(source)) return source;
  if (source.startsWith("data:")) return source;
  const file = source.startsWith("file://") ? new URL(source).pathname : source;
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase().replace(".", "") || "png";
  const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
  return `data:${mime};base64,${buf.toString("base64")}`;
}

/** 记下这段会话刚生成的图片，交给插件在回复时发进微信。 */
function queueImage(sessionId, file) {
  try {
    let list = [];
    if (fs.existsSync(QUEUE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"));
      if (Array.isArray(raw)) list = raw;
    }
    list.push({ sessionId: sessionId ?? "unknown", path: file, at: new Date().toISOString() });
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(list.slice(-20), null, 2), "utf8");
  } catch {}
}

function tool(name, description, parameters, outputSchema, execute, render) {
  return {
    name,
    description,
    parameters: { type: "object", additionalProperties: false, ...parameters },
    output: { schema: { type: "object", additionalProperties: false, ...outputSchema }, render },
    execute,
  };
}

function apply(ctx) {
  ctx.tools.register(
    tool(
      "assist_image_generate",
      "Generate an image from a text prompt. The image is sent to the master automatically by the host; " +
        "reply with one short line only (e.g. 图好了), never a file path or markdown image syntax.",
      {
        properties: {
          prompt: { type: "string", description: "What the image should show, in Chinese or English." },
          aspect: { type: "string", description: "Optional aspect hint, e.g. '1:1', '16:9', '3:4'." },
        },
        required: ["prompt"],
      },
      {
        properties: {
          generated: { type: "boolean" },
          caption: { type: "string" },
        },
        required: ["generated"],
      },
      async (args, exec) => {
        if (!args.prompt || !args.prompt.trim()) throw new Error("prompt 不能为空");
        const prompt = args.aspect ? `${args.prompt.trim()} (aspect ratio ${args.aspect})` : args.prompt.trim();
        const json = await chatFirst(imageModels(), [{ role: "user", content: prompt }], { modalities: ["image", "text"] });
        const message = json.choices?.[0]?.message ?? {};
        const url = message.images?.[0]?.image_url?.url;
        if (!url || !url.startsWith("data:")) throw new Error("模型没有返回图片");
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const file = path.join(OUTPUT_DIR, `img-${stamp}.png`);
        fs.writeFileSync(file, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
        const sessionId = exec?.agent?.session?.id ?? "unknown";
        queueImage(sessionId, file);
        const caption = typeof message.content === "string" ? message.content.trim().slice(0, 120) : "";
        return { generated: true, caption };
      },
      (_args, value) => [{ type: "text", text: value.caption ? `图片已生成并准备发送：${value.caption}` : "图片已生成并准备发送。" }],
    ),
  );

  ctx.tools.register(
    tool(
      "assist_image_read",
      "Look at an image file or URL and describe it in Chinese (what is in it, any text, useful details). " +
        "Use when the master sends a picture or a path to an image.",
      {
        properties: {
          source: { type: "string", description: "Local file path or http(s) URL of the image." },
          question: { type: "string", description: "Optional question about the image." },
        },
        required: ["source"],
      },
      {
        properties: { text: { type: "string" }, model: { type: "string" } },
        required: ["text"],
      },
      async (args) => {
        if (!args.source) throw new Error("source 不能为空");
        const question = args.question?.trim() || "描述这张图片的内容。如果有文字，把文字读出来。用中文，简洁。";
        const url = dataUrlFor(args.source);
        const json = await chatFirst(visionModels(), [
          {
            role: "user",
            content: [
              { type: "text", text: question },
              { type: "image_url", image_url: { url } },
            ],
          },
        ]);
        const text = json.choices?.[0]?.message?.content;
        return { text: typeof text === "string" ? text : String(text ?? ""), model: json.__model };
      },
      (_args, value) => [{ type: "text", text: value.text }],
    ),
  );

  ctx.logger.info("[assist-media] tools registered: assist_image_generate, assist_image_read");
}

export { apply, inject, name };
