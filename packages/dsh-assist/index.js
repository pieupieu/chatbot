/**
 * dsh-assist — 「全向助手」插件（第二阶段：微信链路 + 浏览器入口）
 *
 * 对外接口：
 *  - GET  /dsh-assist/ping                       存活/配置自检
 *  - POST /dsh-assist/selftest                   建会话 → prompt → 等 agent 跑完 → 回文本
 *  - GET  /dsh-assist/page?sessionId=...&limit=N 读会话历史
 *  - POST /dsh-assist/wechat/start|stop|status   微信适配器生命周期
 *  - POST /dsh-assist/wechat/ask                 适配器协议（status/outbox/readResult/receipt/入站），token 鉴权
 *  - POST /dsh-assist/dispatch                   浏览器/自测入口：{conversationId, text} → {text}
 *  - GET  /dsh-assist/ui                         浏览器聊天页
 *
 * 会话按 conversationId 复用，agent 预设 assist-chat（人格来自 room/AGENTS.md）。
 */
import { randomUUID, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createMemory } from "./memory.js";
import { SETTINGS_HTML } from "./settings.js";

export const name = "dsh-assist";
export const inject = ["webServer", "sessionController"];

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 把适配器要求的 Windows 路径统一成正斜杠，避免 JSON 转义。 */
const posix = (p) => p.replace(/\\/g, "/");

export function apply(ctx, config) {
  const base = {
    dataDir: config.dataDir ?? "F:/dsh/机器人/assist/data",
    room: config.room ?? "F:/dsh/机器人/assist/room",
    wechatDir: config.wechatDir ?? "C:/Users/p2459/AppData/Local/dsh-assist/wechat",
    agentPreset: config.agentPreset ?? "assist-chat",
    port: config.port ?? 3099,
    autoStartWechat: config.autoStartWechat !== false,
    replyTimeoutMs: config.replyTimeoutMs ?? 120_000,
  };
  const paths = {
    hostConfig: posix(path.join(base.wechatDir, "host", "config.json")),
    moduleFile: posix(path.join(base.wechatDir, "module.json")),
    python: path.join(base.wechatDir, "host", ".venv", "Scripts", "python.exe"),
    adapter: path.join(base.wechatDir, "app", "adapter.py"),
    tokenFile: path.join(base.dataDir, "wechat.token"),
    sessionsFile: path.join(base.dataDir, "wechat-sessions.json"),
    roomsFile: path.join(base.dataDir, "wechat-rooms.json"),
    whitelistFile: path.join(base.dataDir, "wechat-whitelist.json"),
    routerFile: path.join(base.dataDir, "model-router.json"),
    logDir: path.join(base.dataDir, "logs"),
    logFile: path.join(base.dataDir, "logs", "wechat-adapter.log"),
    pluginLogFile: path.join(base.dataDir, "logs", "dsh-assist.log"),
  };
  /** 适配器只接受 /dsh-world/worlds/<id>/wechat/ask 形式的本机地址。 */
  const askPath = "/dsh-world/worlds/assist/wechat/ask";

  ctx.logger.info("[dsh-assist] apply version=0.0.2 config=%o", base);

  for (const dir of [base.dataDir, paths.logDir, path.dirname(paths.hostConfig)]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}
  }

  // ---------- 小工具 ----------

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return fallback;
    }
  }

/**
 * 原子写 + 占用重试：Windows 上杀毒/索引器/别的进程短暂持有句柄时会 EPERM/EBUSY，
 * 裸 writeFileSync 会把改动直接丢掉，还让调用方误以为成功。这里失败重试 6 次，
 * 最后仍失败就抛错，由调用方明确回报给界面。
 */
  function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify(value, null, 2);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const retryable = new Set(["EPERM", "EBUSY", "EACCES", "EMFILE", "ENOENT"]);
    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.writeFileSync(tmp, text, "utf8");
        fs.renameSync(tmp, file);
        return;
      } catch (err) {
        lastError = err;
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        if (!retryable.has(err?.code)) break;
        sleepSync(80 * (attempt + 1));
      }
    }
    try {
      fs.writeFileSync(file, text, "utf8");
      return;
    } catch (err) {
      lastError = err;
    }
    const reason = lastError?.code ? `${lastError.code}: ${lastError.message}` : String(lastError?.message ?? lastError);
    throw new Error(`写入 ${file} 失败（文件可能被占用），${reason}`);
  }

  function sleepSync(ms) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {}
  }

  function ensureToken() {
    if (fs.existsSync(paths.tokenFile)) {
      const token = fs.readFileSync(paths.tokenFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/.test(token)) return token;
    }
    const token = randomBytes(32).toString("hex");
    fs.writeFileSync(paths.tokenFile, token, "utf8");
    return token;
  }

  function tailLog(lines = 30) {
    try {
      return fs.readFileSync(paths.logFile, "utf8").split(/\r?\n/).filter(Boolean).slice(-lines);
    } catch {
      return [];
    }
  }

  /** 插件自身的关键事件日志（入站/出站/回执/异常），便于真机排查。 */
  function plog(event, detail = "") {
    const line = `${new Date().toISOString()} ${event}${detail ? " " + detail : ""}\n`;
    try {
      fs.appendFileSync(paths.pluginLogFile, line, "utf8");
    } catch {}
  }

  // ---------- 白名单 / 观察 / 发件箱 ----------

  function loadWhitelist() {
    const existing = readJson(paths.whitelistFile, null);
    if (existing && Array.isArray(existing.chats)) return existing;
    const host = readJson(paths.hostConfig, {});
    const chats = (host.chats ?? []).map((chat) => ({
      id: chat.id,
      name: chat.name ?? chat.id,
      trigger: chat.id.endsWith("@chatroom") ? "all" : undefined,
      mode: "reply",
    }));
    const seeded = { chats };
    writeJson(paths.whitelistFile, seeded);
    return seeded;
  }

  function whitelistChatFor(chats, chatId) {
    return (chats.chats ?? []).find((chat) => chat.id === chatId);
  }

  /** 免打扰时段：这段时间群里只记录、不说话（私聊不受影响）。 */
  function quietSettings(data) {
    const quiet = data?.settings?.quietHours;
    return {
      enabled: quiet?.enabled === true,
      start: typeof quiet?.start === "string" ? quiet.start : "23:30",
      end: typeof quiet?.end === "string" ? quiet.end : "07:30",
    };
  }

  function inQuietHours(data, date = new Date()) {
    const quiet = quietSettings(data);
    if (!quiet.enabled) return false;
    const toMinutes = (value) => {
      const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
      if (!match) return null;
      return Math.min(23, Number(match[1])) * 60 + Math.min(59, Number(match[2]));
    };
    const start = toMinutes(quiet.start) ?? 23 * 60 + 30;
    const end = toMinutes(quiet.end) ?? 7 * 60 + 30;
    const now = date.getHours() * 60 + date.getMinutes();
    return start <= end ? now >= start && now < end : now >= start || now < end;
  }

  /** 主人（可配置）：群里/私聊里谁是主人，档案与插话都认这个。 */
  function masterSettings(data) {
    const raw = data?.settings?.master ?? {};
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "wxid_n2our3f9flkq22";
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "蒲璟泽";
    return { id, name };
  }

  /** 智能插话频率：默认每小时 6 次、两次之间至少 5 分钟，可配。 */
  function interjectSettings(data) {
    const raw = data?.settings?.interject ?? {};
    const num = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
    };
    return {
      enabled: raw.enabled !== false,
      maxPerHour: num(raw.maxPerHour, 6, 0, 60),
      minGapSeconds: num(raw.minGapSeconds, 300, 0, 3600),
    };
  }

  const interjectStateFile = path.join(base.dataDir, "interject-state.json");

  /** 档案整理节奏：每积累多少条新消息整理一次（强制整理走按钮/路由）。 */
  function memorySettings(data) {
    const raw = data?.settings?.memory ?? {};
    const n = Number(raw.updateEvery);
    return { updateEvery: Number.isFinite(n) ? Math.max(1, Math.min(50, Math.round(n))) : 6 };
  }

  function interjectGate(data, conversationId, now = Date.now()) {
    const cfg = interjectSettings(data);
    if (!cfg.enabled) return { ok: false, reason: "interject-disabled" };
    if (cfg.maxPerHour <= 0) return { ok: false, reason: "interject-off" };
    const state = readJson(interjectStateFile, {});
    const item = state[conversationId] ?? {};
    const times = (Array.isArray(item.times) ? item.times : []).map(Number).filter((t) => Number.isFinite(t) && now - t < 60 * 60 * 1000);
    if (times.length >= cfg.maxPerHour) return { ok: false, reason: `interject-hour-limit(${times.length}/${cfg.maxPerHour})` };
    const last = Number(item.lastAt ?? 0);
    if (last > 0 && now - last < cfg.minGapSeconds * 1000) {
      return { ok: false, reason: `interject-gap(${Math.round((now - last) / 1000)}s<${cfg.minGapSeconds}s)` };
    }
    return { ok: true, cfg };
  }

  function noteInterject(conversationId) {
    const now = Date.now();
    const state = readJson(interjectStateFile, {});
    const item = state[conversationId] ?? {};
    const times = (Array.isArray(item.times) ? item.times : []).map(Number).filter((t) => Number.isFinite(t) && now - t < 60 * 60 * 1000);
    times.push(now);
    state[conversationId] = { lastAt: now, times };
    writeJson(interjectStateFile, state);
  }

  /** 白名单增删改；改完同步进宿主 config.json（适配器只认 trigger: mention|all）。 */
  function whitelistMutate(action, chat, settings) {
    const data = loadWhitelist();
    const chats = data.chats ?? [];
    if (action === "settings") {
      const quiet = settings?.quietHours ?? {};
      const time = (value, fallback) => (/^\d{1,2}:\d{2}$/.test(String(value ?? "").trim()) ? String(value).trim() : fallback);
      const prev = data.settings ?? {};
      const next = { ...prev };
      if (settings?.quietHours !== undefined) {
        next.quietHours = {
          enabled: quiet.enabled === true,
          start: time(quiet.start, "23:30"),
          end: time(quiet.end, "07:30"),
        };
      }
      if (settings?.master !== undefined) {
        const raw = settings.master ?? {};
        next.master = {
          id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : masterSettings(data).id,
          name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : masterSettings(data).name,
        };
      }
      if (settings?.interject !== undefined) {
        const raw = settings.interject ?? {};
        next.interject = {
          enabled: raw.enabled !== false,
          maxPerHour: Math.max(0, Math.min(60, Math.round(Number(raw.maxPerHour ?? 6)) || 0)),
          minGapSeconds: Math.max(0, Math.min(3600, Math.round(Number(raw.minGapSeconds ?? 300)) || 0)),
        };
      }
      if (settings?.memory !== undefined) {
        const raw = settings.memory ?? {};
        next.memory = { updateEvery: Math.max(1, Math.min(50, Math.round(Number(raw.updateEvery ?? 6)) || 6)) };
      }
      data.settings = next;
      try {
        writeJson(paths.whitelistFile, data);
      } catch (err) {
        return { ok: false, error: `保存白名单失败：${err?.message ?? err}` };
      }
      return { ok: true, chats, settings: data.settings };
    }
    const id = typeof chat?.id === "string" ? chat.id.trim() : "";
    if (!id) return { ok: false, error: "缺少聊天 id（群 id 形如 xxx@chatroom，私聊是 wxid 或 filehelper）" };
    const group = id.endsWith("@chatroom");
    const index = chats.findIndex((item) => item.id === id);
    if (action === "remove") {
      if (index < 0) return { ok: false, error: "不在白名单里" };
      chats.splice(index, 1);
    } else {
      const mode = chat?.mode === "observe" ? "observe" : "reply";
      const rawTrigger = chat?.trigger === "mention" || chat?.trigger === "smart" ? chat.trigger : "all";
      const entry = { id, name: String(chat?.name ?? chats[index]?.name ?? id).trim() || id, mode };
      if (group) entry.trigger = rawTrigger;
      if (index >= 0) chats[index] = { ...chats[index], ...entry };
      else chats.push(entry);
    }
    try {
      writeJson(paths.whitelistFile, { ...data, chats });
    } catch (err) {
      return { ok: false, error: `保存白名单失败：${err?.message ?? err}` };
    }
    const synced = syncHostConfig();
    if (!synced.ok) {
      // 宿主配置没写成 = 适配器还在用旧模式，必须让界面看到失败，不能再假成功。
      return { ok: false, error: `白名单已保存，但写适配器配置失败：${synced.error}（稍后点“重载”可重试）`, chats, synced: false };
    }
    restartAdapterSoon("whitelist");
    return { ok: true, chats, synced: true };
  }

  /**
   * 适配器重读配置：先停再起；重启失败记日志并暴露到 status，
   * 避免出现「界面提示改了，适配器还在跑旧配置」。
   */
  let lastAdapterRestartError = null;
  function restartAdapterSoon(reason) {
    const spawn = () => {
      try {
        startAdapter();
        lastAdapterRestartError = null;
        plog("adapter-restart", `reason=${reason}`);
      } catch (err) {
        lastAdapterRestartError = String(err?.message ?? err);
        plog("adapter-restart-error", lastAdapterRestartError);
        ctx.logger.warn("[dsh-assist] adapter restart failed: %s", lastAdapterRestartError);
      }
    };
    if (!(child && child.exitCode === null)) {
      setTimeout(spawn, 200);
      return;
    }
    stopAdapter();
    setTimeout(spawn, 800);
  }

  /** 「smart」插话：被 @ 或明显在叫助手才接话，其余只观察。 */
  /** 只有 @ 到助手本人才回（adapter 传 mentionIds；也兼容 mentionAll）。 */
  function mentionsSelf(identity) {
    if (!identity || identity.mentionAll === true) return true;
    const self = hostSelfId();
    return (Array.isArray(identity.mentionIds) ? identity.mentionIds : []).some(
      (id) => typeof id === "string" && self && (id === self || id.includes(self)),
    );
  }

  function shouldInterject(identity, text) {
    const selfId = readJson(paths.hostConfig, {}).selfId;
    const mentions = new Set((identity?.mentionIds ?? []).map((item) => String(item).replace(/^wechat:/, "")));
    if (selfId && mentions.has(selfId)) return true;
    const master = masterSettings(loadWhitelist());
    const body = String(text ?? "");
    if (/助手|全向|小全|帮我看|帮我查|有没有人|谁来帮|问一下/.test(body)) return true;
    // 主人名字被点到、又是在问问题或找人帮忙时，也当作在叫助手。
    if (master.name && body.includes(master.name) && /[？?]|吗|呢|帮忙|看看|找谁/.test(body)) return true;
    return false;
  }

  // ---------- 互动统计（补关系网） ----------
  const interactionsFile = path.join(base.dataDir, "interactions.json");
  const interStateFile = path.join(base.dataDir, "interactions-state.json");

  /** 同群内 15 分钟内不同人の接话，记一对互动次数。 */
  function noteInteraction(identity) {
    try {
      if (identity?.group !== true) return;
      const conv = identity.conversationId || identity.conversationName;
      const rawSpeaker = identity.speakerId || identity.speakerName;
      if (!conv || !rawSpeaker) return;
      const speaker = String(rawSpeaker).replace(/^wechat:/, "");
      const name = identity.speakerName || speaker;
      const now = Date.now();
      const state = readJson(interStateFile, {});
      const prev = state[conv];
      if (prev && prev.speaker && prev.speaker !== speaker && now - Number(prev.at ?? 0) < 15 * 60 * 1000) {
        const data = readJson(interactionsFile, { pairs: {} });
        const pairs = (data.pairs = data.pairs ?? {});
        const key = [prev.speaker, speaker].sort().join("|");
        const entry = pairs[key] ?? (pairs[key] = { count: 0, names: {} });
        entry.count = Number(entry.count ?? 0) + 1;
        entry.names = { ...(entry.names ?? {}), [prev.speaker]: prev.name || prev.speaker, [speaker]: name };
        entry.lastAt = new Date().toISOString();
        writeJson(interactionsFile, data);
      }
      state[conv] = { speaker, name, at: now };
      writeJson(interStateFile, state);
    } catch (err) {
      ctx.logger.warn("[dsh-assist] interaction note failed: %s", err?.message ?? err);
    }
  }

  const outboxFile = () => path.join(base.dataDir, "wechat-outbox.json");
  const memory = createMemory(base);
  const observationsFile = path.join(base.dataDir, "observations.jsonl");
  const profileSessionFile = path.join(base.dataDir, "profile-session.json");
  let profileBusy = false;
  let profileTimer = null;

  function extractJson(text) {
    if (typeof text !== "string") return null;
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : text;
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  async function ensureProfileSession() {
    const saved = readJson(profileSessionFile, null);
    if (saved?.sessionId) return saved.sessionId;
    const created = await ctx.sessionController.create({ cwd: base.room, agentPreset: base.agentPreset });
    writeJson(profileSessionFile, { sessionId: created.sessionId, createdAt: new Date().toISOString() });
    return created.sessionId;
  }

  /** 把 offset 之后的新观察交给「档案整理员」提炼，合并进 people.json。 */
  async function runProfileUpdate(force = false) {
    if (profileBusy) return { ok: false, reason: "busy" };
    profileBusy = true;
    try {
      const raw = fs.existsSync(observationsFile) ? fs.readFileSync(observationsFile, "utf8") : "";
      const allLines = raw.split("\n").filter(Boolean);
      const state = memory.state();
      const offset = Number(state.offsetLines ?? 0);
      const pending = allLines.slice(offset);
      if (pending.length === 0) return { ok: true, reason: "nothing" };
      const need = memorySettings(loadWhitelist()).updateEvery;
      if (!force && pending.length < need) return { ok: true, reason: "waiting", pending: pending.length, need };
      const observations = pending
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .slice(-40);
      const prompt = memory.profilePrompt(observations);
      const sessionId = await ensureProfileSession();
      const ac = new AbortController();
      const afterSeq = await sessionCursor(sessionId, ac.signal);
      await ctx.sessionController.prompt(
        { requestId: randomUUID(), sessionId, mode: "queue", content: [{ type: "text", text: prompt }] },
        ac.signal,
      );
      const waited = await waitForReply(sessionId, 180_000, afterSeq);
      const patch = extractJson(waited.reply ?? "");
      if (patch) {
        const data = memory.load();
        memory.merge(data, patch);
        memory.save(data);
      }
      memory.saveState({
        offsetLines: allLines.length,
        lastProfileAt: new Date().toISOString(),
        lastResult: patch ? "merged" : `no-json:${(waited.reply ?? "").slice(0, 80)}`,
      });
      ctx.logger.info("[dsh-assist] profile update merged=%s observations=%d", Boolean(patch), observations.length);
      return { ok: true, merged: Boolean(patch), count: observations.length };
    } catch (err) {
      ctx.logger.warn("[dsh-assist] profile update failed: %s", err?.message ?? err);
      return { ok: false, error: String(err?.message ?? err) };
    } finally {
      profileBusy = false;
    }
  }
  function loadOutbox() {
    const raw = readJson(outboxFile(), { jobs: [] });
    return Array.isArray(raw.jobs) ? raw : { jobs: [] };
  }
  function saveOutbox(box) {
    writeJson(outboxFile(), box);
  }
  function observeFile() {
    return path.join(base.dataDir, "observations.jsonl");
  }
  function appendObservation(record) {
    try {
      fs.appendFileSync(observeFile(), JSON.stringify(record) + "\n", "utf8");
    } catch {}
  }

  function hostSelfId() {
    return readJson(paths.hostConfig, {}).selfId ?? null;
  }

  /** 把一条要发给微信的文字排进发件箱，等适配器来取。 */
  function enqueueSend(chatId, text) {
    return enqueueMessages(chatId, [{ type: "text", text: String(text).slice(0, 2000) }]);
  }

  /** 把一组消息（文字/图片）排进发件箱。 */
  function enqueueMessages(chatId, messages) {
    const box = loadOutbox();
    const job = {
      id: randomBytes(32).toString("hex"),
      accountId: hostSelfId(),
      chatId,
      messages: messages.slice(0, 16),
      createdAt: new Date().toISOString(),
      claimedAt: null,
    };
    box.jobs.push(job);
    saveOutbox(box);
    plog("enqueue", `${chatId} id=${job.id.slice(0, 8)} n=${job.messages.length}`);
    ctx.logger.info("[dsh-assist] enqueue send chat=%s id=%s messages=%d", chatId, job.id.slice(0, 8), job.messages.length);
    return job;
  }

  /** 清理卡住的发件箱任务：占坑超过 10 分钟没回执、或聊天已不在宿主配置里。 */
  function sweepOutbox() {
    try {
      const box = loadOutbox();
      const hostChats = new Set(((readJson(paths.hostConfig, {}).chats ?? []).map((chat) => chat.id)));
      const before = box.jobs.length;
      box.jobs = box.jobs.filter((job) => {
        if (!hostChats.has(job.chatId)) {
          ctx.logger.warn("[dsh-assist] outbox job dropped (chat not in host config) chat=%s", job.chatId);
          plog("sweep-drop", `chat=${job.chatId} id=${String(job.id).slice(0, 8)} reason=chat-not-in-host`);
          return false;
        }
        const claimed = job.claimedAt ? Date.parse(job.claimedAt) : 0;
        if (claimed && Date.now() - claimed > 10 * 60 * 1000) {
          ctx.logger.warn("[dsh-assist] outbox job dropped (no receipt 10min) chat=%s id=%s", job.chatId, String(job.id).slice(0, 8));
          plog("sweep-drop", `chat=${job.chatId} id=${String(job.id).slice(0, 8)} reason=claimed-10min`);
          return false;
        }
        return true;
      });
      if (box.jobs.length !== before) saveOutbox(box);
    } catch (err) {
      ctx.logger.warn("[dsh-assist] outbox sweep failed: %s", err?.message ?? err);
    }
  }

  /** 取走媒体工具为这段会话生成的图片。 */
  function drainQueuedImages(sessionId) {
    const file = path.join(base.dataDir, "media-queue.json");
    try {
      if (!fs.existsSync(file)) return [];
      const list = readJson(file, []);
      if (!Array.isArray(list)) return [];
      const mine = list.filter((item) => item.sessionId === sessionId);
      const rest = list.filter((item) => item.sessionId !== sessionId);
      writeJson(file, rest);
      return mine.map((item) => item.path).filter((p) => typeof p === "string" && fs.existsSync(p));
    } catch {
      return [];
    }
  }

  /** 按微信单条消息的字节上限切分长文本，尽量在换行处断开。 */
  function splitWechatText(input, maxBytes = 4000) {
    const text = String(input ?? "");
    if (!text) return [];
    const chunks = [];
    let rest = text;
    while (rest.length > 0) {
      if (Buffer.byteLength(rest, "utf8") <= maxBytes) {
        chunks.push(rest);
        break;
      }
      let cut = 0;
      let bytes = 0;
      for (const char of rest) {
        const size = Buffer.byteLength(char, "utf8");
        if (bytes + size > maxBytes) break;
        bytes += size;
        cut += char.length;
      }
      const slice = rest.slice(0, cut);
      const newline = slice.lastIndexOf("\n");
      const boundary = newline > cut * 0.6 ? newline + 1 : cut;
      chunks.push(rest.slice(0, boundary).trimEnd());
      rest = rest.slice(boundary).trimStart();
    }
    return chunks.filter(Boolean);
  }
  /** 把 markdown 清洗成微信里看着舒服的纯文本。 */
  function wechatPlainText(input) {
    let text = String(input ?? "");
    text = text.replace(/```[a-zA-Z0-9_-]*\n?/g, "");
    text = text.replace(/^#{1,6}\s+/gm, "");
    text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
    text = text.replace(/__([^_]+)__/g, "$1");
    text = text.replace(/\*([^*\n]+)\*/g, "$1");
    text = text.replace(/`([^`\n]+)`/g, "$1");
    text = text.replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm, "");
    text = text.replace(/^\s*\|(.+)\|\s*$/gm, (_m, row) => row.split("|").map((cell) => cell.trim()).join("  "));
    text = text.replace(/\[([^\]]+)\]\((\S+?)\)/g, (_m, label, url) => (label === url || !label ? url : `${label}（${url}）`));
    text = text.replace(/^\s*>\s?/gm, "");
    text = text.replace(/[ \t]+\n/g, "\n");
    text = text.replace(/\n{3,}/g, "\n\n");
    return text.trim();
  }
  /** 把回复里的 markdown 图片和工具刚生成的图片转成"文字 + 微信图片"消息。 */
  function messagesForReply(reply, sessionId) {
    const text = String(reply ?? "");
    const images = drainQueuedImages(sessionId);
    const stripped = text.replace(/!\[[^\]]*\]\(\s*<?([^)>\s]+)>?\s*\)/g, (_m, target) => {
      if (/\.(png|jpe?g|webp|gif)$/i.test(target) && path.isAbsolute(target) && fs.existsSync(target)) {
        images.push(target);
        return "";
      }
      return "";
    });
    const cleaned = wechatPlainText(stripped);
    const messages = [];
    for (const chunk of splitWechatText(cleaned)) messages.push({ type: "text", text: chunk });
    for (const image of images.slice(0, 4)) messages.push({ type: "image", path: image });
    return messages.length > 0 ? messages : null;
  }

  // ---------- 会话 / agent ----------

  let sessions = readJson(paths.sessionsFile, {});
  const sessionLocks = new Map();

  function sessionFor(conversationId) {
    return sessions[conversationId]?.sessionId;
  }

  /** 每个群/私聊一个常驻会话（侧栏里的「聊天框」），按 conversationId 复用并带标题。 */
  const rooms = readJson(paths.roomsFile, {});
  function saveRooms() {
    writeJson(paths.roomsFile, rooms);
  }
  function roomTitle(conversationId, identity) {
    const name = String(identity?.conversationName ?? "").trim() || (identity?.group ? "微信群" : "微信");
    return identity?.group ? `${name}（微信群）` : `${name}（微信）`;
  }
  async function ensureSession(conversationId, identity) {
    const existing = rooms[conversationId]?.sessionId ?? sessionFor(conversationId);
    if (existing) {
      const current = rooms[conversationId];
      if (!current) {
        const title = roomTitle(conversationId, identity);
        rooms[conversationId] = {
          sessionId: existing,
          title,
          chatId: conversationId,
          kind: identity?.group ? "group" : "private",
          createdAt: new Date().toISOString(),
          lastAt: new Date().toISOString(),
        };
        saveRooms();
        try {
          await ctx.sessionController.rename({ sessionId: existing, title });
        } catch (err) {
          ctx.logger.warn("[dsh-assist] rename adopted room failed conv=%s: %s", conversationId, String(err?.message ?? err));
        }
        plog("room-adopted", `${conversationId} title=${title}`);
      } else {
        current.lastAt = new Date().toISOString();
        saveRooms();
      }
      return existing;
    }
    const created = await ctx.sessionController.create({ cwd: base.room, agentPreset: base.agentPreset });
    const title = roomTitle(conversationId, identity);
    try {
      await ctx.sessionController.rename({ sessionId: created.sessionId, title });
    } catch (err) {
      ctx.logger.warn("[dsh-assist] rename room failed conv=%s: %s", conversationId, String(err?.message ?? err));
    }
    rooms[conversationId] = {
      sessionId: created.sessionId,
      title,
      chatId: conversationId,
      kind: identity?.group ? "group" : "private",
      createdAt: new Date().toISOString(),
      lastAt: new Date().toISOString(),
    };
    sessions[conversationId] = { sessionId: created.sessionId, createdAt: rooms[conversationId].createdAt };
    saveRooms();
    writeJson(paths.sessionsFile, sessions);
    plog("room-created", `${conversationId} title=${title}`);
    return created.sessionId;
  }
  /** 给白名单里还没有聊天框的群/人补一个常驻会话。 */
  async function syncRooms() {
    const whitelist = loadWhitelist();
    const created = [];
    for (const chat of whitelist.chats ?? []) {
      const chatId = chat.chatId ?? chat.id;
      if (!chatId || rooms[chatId]?.sessionId) continue;
      const identity = {
        channel: "wechat",
        conversationId: chatId,
        conversationName: chat.name || chatId,
        group: chatId.endsWith("@chatroom"),
      };
      await ensureSession(chatId, identity);
      created.push(chatId);
    }
    return created;
  }

  /** 同一个 conversation 内串行，避免同一会话并发 prompt。 */
  function withConversationLock(conversationId, fn) {
    const previous = sessionLocks.get(conversationId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const guard = run.catch(() => {});
    sessionLocks.set(conversationId, guard);
    guard.then(() => {
      if (sessionLocks.get(conversationId) === guard) sessionLocks.delete(conversationId);
    });
    return run;
  }

  /** wait 返回的 records 是最新在前的增量，取第一条 assistant 文本（可限定 seq 下限）。 */
  function lastAssistantText(records, minSeq = -1) {
    if (!Array.isArray(records)) return undefined;
    for (const rec of records) {
      if (rec?.type !== "event") continue;
      if (typeof rec.seq === "number" && rec.seq <= minSeq) continue;
      const ev = rec.event;
      if (ev?.type !== "assistant/message") continue;
      const message = ev?.data?.message ?? ev?.data;
      const blocks = message?.content;
      let hit;
      if (Array.isArray(blocks)) {
        hit = blocks
          .filter((b) => b && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("");
      } else if (typeof blocks === "string") {
        hit = blocks;
      }
      if (hit) return { text: hit, seq: rec.seq ?? -1 };
    }
    return undefined;
  }

  /** 本次提问的 user/message 事件 seq；晚到的上一轮回复 seq 比它小，必须忽略。 */
  async function promptFloorSeq(sessionId, afterSeq) {
    try {
      const snap = await ctx.sessionController.page({ address: { kind: "session", sessionId }, maxMessages: 8 });
      let best = -1;
      for (const rec of snap?.records ?? []) {
        if (rec?.event?.type !== "user/message") continue;
        if (typeof rec.seq !== "number" || rec.seq <= afterSeq) continue;
        if (rec.seq > best) best = rec.seq;
      }
      return best > 0 ? best : null;
    } catch {
      return null;
    }
  }

  /** 当前会话日志末尾 seq，作为 wait 的增量基线，避免把历史回复当成新回复。 */
  async function sessionCursor(sessionId, signal) {
    try {
      const snap = await ctx.sessionController.page(
        { address: { kind: "session", sessionId }, maxMessages: 1 },
        signal,
      );
      return typeof snap?.cursor === "number" ? snap.cursor : 0;
    } catch {
      return 0;
    }
  }

  async function waitForReply(sessionId, timeoutMs, afterSeq) {
    const deadline = Date.now() + timeoutMs;
    let last = {};
    let floor = null;
    let staleSkipped = 0;
    try {
      // 先等本次提问的 user/message 落盘（排队时可能晚几百毫秒）；它之前的 assistant 消息都是上一轮的迟到回复。
      const floorDeadline = Date.now() + 10_000;
      while (floor === null && Date.now() < floorDeadline) {
        floor = await promptFloorSeq(sessionId, afterSeq);
        if (floor === null) await sleep(250);
      }
      const minSeq = floor ?? afterSeq;
      while (Date.now() < deadline) {
        const ac = new AbortController();
        const value = await ctx.sessionController.wait({ sessionId, timeoutMs: 15_000, afterSeq }, ac.signal);
        last = value ?? {};
        const reply = lastAssistantText(last?.output?.records, minSeq);
        if (reply) return { reason: last?.reason, reply: reply.text, seq: reply.seq };
        if (lastAssistantText(last?.output?.records, afterSeq)) staleSkipped += 1;
        if (Date.now() < deadline) await sleep(400);
      }
      // 超时主动取消当前回合，避免迟到的回复串到下一轮提问。
      try {
        ctx.sessionController.cancel({ sessionId });
      } catch {}
      return { reason: "timeout", reply: null, staleSkipped };
    } catch (err) {
      try {
        ctx.sessionController.cancel({ sessionId });
      } catch {}
      return { reason: "error", reply: null, error: String(err?.message ?? err) };
    }
  }

  // ---------- 模型路由（轻 / 中 / 重） ----------
  const DEFAULT_ROUTER = {
    enabled: true,
    thresholds: { mediumChars: 80, heavyChars: 240 },
    light: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "low" },
    medium: { provider: "deepseek-account", model: "deepseek-v4-pro", reasoningEffort: "high" },
    heavy: { provider: "openrouter", model: "openai/gpt-6-astra", reasoningEffort: "medium" },
    heavyKeywords: [
      "分析", "为什么", "方案", "比较", "对比", "计算", "代码", "总结", "解释", "规划",
      "攻略", "原理", "评价", "策略", "计划", "写一段", "写个", "帮我写", "设计", "论证",
    ],
    mediumKeywords: [
      "建议", "推荐", "区别", "怎么办", "怎么选", "翻译", "查一下", "找一下", "搜一下",
      "搜索", "值得", "怎么做", "路线", "帮我看看",
    ],
  };

  function loadRouter() {
    const saved = readJson(paths.routerFile, null);
    if (!saved || typeof saved !== "object") {
      writeJson(paths.routerFile, DEFAULT_ROUTER);
      return DEFAULT_ROUTER;
    }
    // 兼容旧版 {chat, smart} 路由文件。
    const legacy = {};
    if (!saved.light && saved.chat) legacy.light = saved.chat;
    if (!saved.heavy && saved.smart) legacy.heavy = saved.smart;
    return { ...DEFAULT_ROUTER, ...saved, ...legacy };
  }

  /** 校验并补齐设置页提交的路由配置（缺的字段沿用当前值）。 */
  function normalizeRouter(input) {
    const current = loadRouter();
    const raw = input && typeof input === "object" ? input : {};
    const tier = (value, fallback) => {
      const v = value && typeof value === "object" ? value : {};
      const text = (x, d) => (typeof x === "string" && x.trim() ? x.trim() : d);
      return {
        provider: text(v.provider, fallback.provider),
        model: text(v.model, fallback.model),
        reasoningEffort: text(v.reasoningEffort, fallback.reasoningEffort),
      };
    };
    const list = (value, fallback) =>
      Array.isArray(value) ? value.map((x) => String(x).trim()).filter(Boolean) : fallback;
    const chars = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
    };
    const thresholds = raw.thresholds && typeof raw.thresholds === "object" ? raw.thresholds : {};
    const mediumChars = chars(thresholds.mediumChars, current.thresholds?.mediumChars ?? 80);
    let heavyChars = chars(thresholds.heavyChars, current.thresholds?.heavyChars ?? 240);
    if (heavyChars < mediumChars) heavyChars = mediumChars;
    return {
      ...current,
      enabled: raw.enabled === undefined ? current.enabled !== false : raw.enabled !== false,
      thresholds: { mediumChars, heavyChars },
      light: tier(raw.light, current.light ?? DEFAULT_ROUTER.light),
      medium: tier(raw.medium, current.medium ?? DEFAULT_ROUTER.medium),
      heavy: tier(raw.heavy, current.heavy ?? DEFAULT_ROUTER.heavy),
      heavyKeywords: list(raw.heavyKeywords, current.heavyKeywords ?? []),
      mediumKeywords: list(raw.mediumKeywords, current.mediumKeywords ?? []),
      imageModels: list(raw.imageModels, current.imageModels ?? []),
      visionModels: list(raw.visionModels, current.visionModels ?? []),
      updatedAt: new Date().toISOString(),
    };
  }

  /** 按内容挑模型：日常闲聊走便宜快模型，中等请求用 DeepSeek Pro，重活/长文走 GPT。 */
  function pickModel(text) {
    const router = loadRouter();
    if (router.enabled === false) return null;
    const body = typeof text === "string" ? text : JSON.stringify(text ?? "");
    const length = body.length;
    const hit = (list) => (list ?? []).some((keyword) => body.includes(keyword));
    if (hit(router.heavyKeywords) || length >= (router.thresholds?.heavyChars ?? 240)) return router.heavy ?? null;
    if (hit(router.mediumKeywords) || length >= (router.thresholds?.mediumChars ?? 80)) return router.medium ?? null;
    return router.light ?? null;
  }

  /** 逐条消息切换会话模型；失败不影响正常回复。 */
  async function applyModel(sessionId, selection) {
    if (!selection?.provider || !selection?.model) return null;
    try {
      await ctx.sessionController.selectModel({
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      });
      return selection;
    } catch (err) {
      const line = `${new Date().toISOString()} ${selection.provider}/${selection.model} ${String(err?.message ?? err)}\n`;
      try {
        fs.appendFileSync(path.join(base.dataDir, "logs", "model-select.log"), line, "utf8");
      } catch {}
      ctx.logger.warn("[dsh-assist] select model failed: %s", err?.message ?? err);
      return null;
    }
  }

  /** 重档（openrouter）最多等 90s，然后降级中档；中/轻档 120s。两段合计仍在适配器 190s 之内。 */
  function replyTimeoutFor(selection) {
    const baseMs = Number(base.replyTimeoutMs) || 120_000;
    if (selection?.provider === "openrouter") return 90_000;
    return Math.min(baseMs, 150_000);
  }

  /** 重档（OpenRouter）全局串行，避免并发时互相挤占导致超时。 */
  let heavyQueue = Promise.resolve();
  function withHeavySlot(fn) {
    const run = heavyQueue.then(fn, fn);
    heavyQueue = run.catch(() => {});
    return run;
  }

  /** 交给 agent 一条消息并等回复。routingText 是用户原话，模型路由只看它，不看拼好的上下文。 */
  async function askAgent(conversationId, content, routingText, identity) {
    return withConversationLock(conversationId, async () => {
      const sessionId = await ensureSession(conversationId, identity);
      const picked = await applyModel(sessionId, pickModel(routingText ?? content));
      const promptText = typeof content === "string" ? [{ type: "text", text: content }] : content;
      const askOnce = async (timeoutMs) => {
        const ac = new AbortController();
        const afterSeq = await sessionCursor(sessionId, ac.signal);
        const started = Date.now();
        await ctx.sessionController.prompt(
          { requestId: randomUUID(), sessionId, mode: "queue", content: promptText },
          ac.signal,
        );
        const waited = await waitForReply(sessionId, timeoutMs ?? replyTimeoutFor(current), afterSeq);
        if (!waited.reply) {
          const line = `${new Date().toISOString()} ${conversationId} 空回复 reason=${waited.reason} ${Date.now() - started}ms model=${current?.provider ?? "-"}/${current?.model ?? "-"} stale=${waited.staleSkipped ?? 0} error=${waited.error ?? "-"}\n`;
          try {
            fs.appendFileSync(path.join(base.dataDir, "logs", "reply.log"), line, "utf8");
          } catch {}
        }
        return { sessionId, reply: waited.reply, reason: waited.reason, error: waited.error, model: current };
      };
      let current = picked;
      const runWithSlot = (timeoutMs) => (current?.provider === "openrouter" ? withHeavySlot(() => askOnce(timeoutMs)) : askOnce(timeoutMs));
      let result = await runWithSlot();
      // 重档模型慢到超时（适配器最多等 190s），自动降级到中档再问一次，避免给用户空回复。
      const router = loadRouter();
      if (!result.reply && result.reason === "timeout" && picked?.provider === "openrouter" && router.medium) {
        current = await applyModel(sessionId, router.medium);
        try {
          fs.appendFileSync(path.join(base.dataDir, "logs", "reply.log"), `${new Date().toISOString()} ${conversationId} 重档超时降级中档 model=${current?.provider ?? "-"}/${current?.model ?? "-"}\n`, "utf8");
        } catch {}
        result = await runWithSlot(75_000);
        result.fallback = true;
      }
      return result;
    });
  }

  /** 从入站消息里取适配器落盘的图片/表情包绝对路径（目录名与 Python 端 saveImage 一致）。 */
  function incomingMediaFiles(message) {
    const host = readJson(paths.hostConfig, {});
    const moduleFile = host.moduleFile || paths.moduleFile;
    if (!host.selfId || !moduleFile) return [];
    const identity = message.identity ?? {};
    const conversationId = identity.conversationId || identity.speakerId || "";
    if (!conversationId) return [];
    const kind = conversationId.endsWith("@chatroom") ? "group" : "private";
    const key = createHash("sha256")
      .update(JSON.stringify(["wechat", host.selfId, kind, conversationId]))
      .digest("hex");
    const root = path.join(path.dirname(moduleFile), "wechat-incoming", key);
    const files = [];
    for (const entry of message.media ?? []) {
      const file = entry?.image?.file;
      if (typeof file !== "string" || !file) continue;
      const abs = path.join(root, file);
      if (!fs.existsSync(abs)) continue;
      files.push({ path: abs, label: entry.type === "动画表情" ? "表情包" : "图片" });
    }
    return files;
  }

  function inboundText(message, mediaFiles = []) {
    const identity = message.identity ?? {};
    const group = identity.conversationType === "group";
    const who = identity.speakerName || identity.speakerId || "某人";
    const room = identity.conversationName || identity.conversationId || "";
    const head = group ? `【微信群「${room}」· ${who}】` : `【微信私聊 · ${who}】`;
    const text = typeof message.text === "string" ? message.text : "";
    const notes = mediaFiles
      .map((item) => `\n【对方发来${item.label}，先用 assist_image_read 看一下这个文件再回复：${item.path}】`)
      .join("");
    return `${head}${text}${notes}`;
  }

  // ---------- 微信适配器 ----------

  let child = null;
  let stopping = false;
  let restarts = 0;
  let logFd = null;
  let startedAt = null;
  let lastExit = null;

  /** 适配器回调地址：端口随宿主实际监听端口走（桌面版每次启动端口不同）。 */
  function askOrigin() {
    try {
      const origin = ctx.webServer?.getOrigin?.();
      if (typeof origin === "string" && origin) return origin;
    } catch {}
    return `http://127.0.0.1:${base.port}`;
  }

  function writeModuleFile() {
    const token = ensureToken();
    writeJson(paths.moduleFile, {
      origin: askOrigin(),
      path: askPath,
      token,
      protocol: 3,
      references: true,
      adapterClaims: true,
      accountId: readJson(paths.hostConfig, {}).selfId,
      writtenAt: new Date().toISOString(),
    });
  }

  /** 把白名单聊天写进宿主 config.json（id/name/trigger），moduleFile 指向本插件。 */
  function syncHostConfig() {
    const host = readJson(paths.hostConfig, null);
    if (!host) return { ok: false, error: `缺少 ${paths.hostConfig}` };
    const whitelist = loadWhitelist();
    // 宿主配置只保留白名单里的聊天：白名单删掉的聊天要真的从适配器侧消失，
    // 否则会一直去轮询早已不存在的测试群。
    const source = (whitelist.chats ?? []).length ? whitelist.chats : (host.chats ?? []);
    host.chats = source.map((chat) => {
      const out = { id: chat.id, name: chat.name ?? chat.id };
      if (chat.id.endsWith("@chatroom")) {
        // smart 在适配器侧按 all 收（观察要全量），是否接话由插件判断。
        out.trigger = chat.trigger === "mention" ? "mention" : "all";
      } else if (chat.trigger) {
        out.trigger = chat.trigger;
      }
      return out;
    });
    host.moduleFile = paths.moduleFile;
    try {
      writeJson(paths.hostConfig, host);
    } catch (err) {
      return { ok: false, error: `写入 ${paths.hostConfig} 失败：${err?.message ?? err}` };
    }
    return { ok: true, chats: host.chats };
  }

  function adapterStatus() {
    const box = loadOutbox();
    const whitelist = loadWhitelist();
    return {
      running: child !== null && child.exitCode === null && !child.killed,
      pid: child?.pid ?? null,
      startedAt,
      restarts,
      lastExit,
      token: fs.existsSync(paths.tokenFile) ? `${fs.readFileSync(paths.tokenFile, "utf8").slice(0, 8)}…` : null,
      askPath,
      moduleFile: paths.moduleFile,
      hostConfig: paths.hostConfig,
      python: paths.python,
      whitelist: whitelist.chats ?? [],
      pendingOutbox: box.jobs.length,
      inboundProcessed: processedInbound.size,
      lastAdapterRestartError,
      logTail: tailLog(15),
    };
  }

  /** 停适配器后跑一次 chats 命令，列出微信里最近的会话（用于选群 id）。 */
  function scanChats() {
    return new Promise((resolve, reject) => {
      execFile(
        paths.python,
        ["-X", "utf8", "-u", paths.adapter, "chats", "--config", paths.hostConfig],
        { cwd: base.wechatDir, windowsHide: true, timeout: 90_000 },
        (err, stdout, stderr) => {
          const text = `${stdout || ""}\n${stderr || ""}`;
          const line = text.split(/\r?\n/).map((row) => row.trim()).filter((row) => row.startsWith("{")).pop();
          if (!line) return reject(new Error((text.trim().slice(-300) || "适配器没有输出聊天列表")));
          try {
            const data = JSON.parse(line);
            const rows = Array.isArray(data.chats) ? data.chats : Array.isArray(data) ? data : [];
            resolve(rows.slice(0, 400).map((row) => {
              const id = String(row.id ?? row.chatId ?? "");
              return {
                id,
                name: String(row.name ?? row.chatName ?? id),
                type: id.endsWith("@chatroom") ? "group" : "private",
              };
            }));
          } catch (error) {
            reject(error);
          }
        },
      );
    });
  }

  /** 停适配器后确认一条"结果未确认"的消息（发件 outgoing:<64hex> 或入站 message__...:N），解除该聊天的入站暂缓。 */
  function acknowledgeOutgoing(chatId, messageKey) {
    return new Promise((resolve) => {
      execFile(
        paths.python,
        ["-X", "utf8", "-u", paths.adapter, "acknowledge", "--config", paths.hostConfig, "--chat", chatId, "--message-id", messageKey],
        { cwd: base.wechatDir, windowsHide: true, timeout: 90_000 },
        (err, stdout, stderr) => {
          const text = `${stdout || ""}\n${stderr || ""}`.trim();
          resolve({ ok: !err, output: text.split(/\r?\n/).slice(-3).join("\n") });
        },
      );
    });
  }

  function startAdapter() {
    if (child && child.exitCode === null) return { ok: true, already: true, status: adapterStatus() };
    if (!fs.existsSync(paths.python)) return { ok: false, error: `缺少微信适配器 Python 环境：${paths.python}` };
    if (!fs.existsSync(paths.adapter)) return { ok: false, error: `缺少适配器脚本：${paths.adapter}` };
    writeModuleFile();
    const synced = syncHostConfig();
    if (!synced.ok) return synced;

    stopping = false;
    const logStream = fs.createWriteStream(paths.logFile, { flags: "a" });
    logFd = null;
    const started = Date.now();
    child = spawn(
      paths.python,
      ["-X", "utf8", "-u", path.join(base.wechatDir, "app", "adapter.py"), "watch", "--config", path.join(base.wechatDir, "host", "config.json"), "--allow-send"],
      { cwd: base.wechatDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);
    startedAt = new Date().toISOString();
    ctx.logger.info("[dsh-assist] wechat adapter started pid=%s", child.pid);
    plog("adapter-start", `pid=${child.pid}`);

    child.on("exit", (code) => {
      lastExit = { code, at: new Date().toISOString() };
      ctx.logger.info("[dsh-assist] wechat adapter exited code=%s", code);
      plog("adapter-exit", `code=${code}`);
      child = null;
      if (stopping) return;
      restarts += 1;
      const delay = Date.now() - started < 10_000 ? Math.min(60_000, 5000 * restarts) : 3000;
      setTimeout(() => {
        if (!stopping && (!child || child.exitCode !== null)) startAdapter();
      }, delay);
    });
    return { ok: true, pid: child.pid };
  }

  function stopAdapter() {
    stopping = true;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {}
    }
    child = null;
    return { ok: true };
  }

  // 启动时就拉起适配器（微信没登录时它会自己轮询重连，不影响其它功能）
  try {
    loadWhitelist();
  } catch (err) {
    ctx.logger.warn("[dsh-assist] whitelist init failed: %s", err?.message ?? err);
  }
  profileTimer = setInterval(() => {
    runProfileUpdate().catch(() => {});
  }, 10 * 60 * 1000);
  ctx.effect(() => () => clearInterval(profileTimer), "dsh-assist: profile timer");
  const outboxTimer = setInterval(() => sweepOutbox(), 60 * 1000);
  ctx.effect(() => () => clearInterval(outboxTimer), "dsh-assist: outbox timer");
  if (base.autoStartWechat) {
    setTimeout(() => {
      try {
        const r = startAdapter();
        if (!r.ok) ctx.logger.warn("[dsh-assist] wechat adapter not started: %s", r.error);
      } catch (err) {
        ctx.logger.warn("[dsh-assist] wechat adapter start failed: %s", err?.message ?? err);
      }
    }, 2000);
    ctx.effect(() => () => stopAdapter(), "dsh-assist: wechat adapter lifecycle");
  }

  // ---------- 适配器 ask 协议 ----------

  function authorized(req) {
    const header = req.headers["x-dsh-world-token"] ?? req.headers["x-assist-token"];
    if (typeof header !== "string") return false;
    const token = fs.existsSync(paths.tokenFile) ? fs.readFileSync(paths.tokenFile, "utf8").trim() : "";
    if (header.length !== token.length) return false;
    try {
      return timingSafeEqual(Buffer.from(header), Buffer.from(token));
    } catch {
      return false;
    }
  }

  // 入站去重：适配器超时重试会用同一个 id 再调一次，只处理第一次。
  const processedInbound = new Set();
  const processedOrder = [];
  function markInbound(id) {
    if (!id) return true;
    if (processedInbound.has(id)) return false;
    processedInbound.add(id);
    processedOrder.push(id);
    if (processedOrder.length > 2000) processedInbound.delete(processedOrder.shift());
    return true;
  }

  async function handleWechatAsk(req, res) {
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    let body;
    try {
      body = JSON.parse(await readBody(req) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid json" });
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 400, { error: "invalid body" });
    }
    try {
      if (body.status !== undefined) {
        return sendJson(res, 200, { accepted: true, ok: true });
      }
      if (body.outbox !== undefined) {
        const binding = body.outbox ?? {};
        const box = loadOutbox();
        const chats = new Set((binding.chats ?? []).map((c) => c.id));
        let job = null;
        for (const candidate of box.jobs) {
          if (candidate.accountId && binding.accountId && candidate.accountId !== binding.accountId) continue;
          if (!chats.has(candidate.chatId)) continue;
          if (candidate.claimedAt && Date.now() - Date.parse(candidate.claimedAt) < 180_000) continue;
          candidate.claimedAt = new Date().toISOString();
          job = candidate;
          break;
        }
        if (job) saveOutbox(box);
        return sendJson(res, 200, {
          accepted: true,
          settings: { contextMessages: 8, bufferSeconds: 3 },
          ...(job ? { job: { id: job.id, accountId: job.accountId, chatId: job.chatId, messages: job.messages } } : {}),
        });
      }
      if (body.readResult !== undefined) {
        return sendJson(res, 200, { accepted: true, ok: true, readAccepted: true });
      }
      if (body.receipt !== undefined) {
        const receipt = body.receipt ?? {};
        const box = loadOutbox();
        const index = box.jobs.findIndex((item) => item.id === receipt.id);
        if (index >= 0) {
          const total = box.jobs[index].messages?.length ?? 1;
          if (receipt.status === "sent" || receipt.status === "failed" || Number(receipt.confirmed) >= total) {
            ctx.logger.info("[dsh-assist] receipt %s status=%s confirmed=%s", String(receipt.id).slice(0, 8), receipt.status, receipt.confirmed);
            plog("receipt", `${String(receipt.id).slice(0, 8)} status=${receipt.status} confirmed=${receipt.confirmed}/${total}`);
            box.jobs.splice(index, 1);
            saveOutbox(box);
          }
        }
        return sendJson(res, 200, { accepted: true, ok: true });
      }
      // 入站消息
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const mediaFiles = incomingMediaFiles(body);
      if (!text && mediaFiles.length === 0) return sendJson(res, 200, { accepted: false, reason: "empty text" });
      if (!markInbound(typeof body.id === "string" ? body.id : "")) {
        ctx.logger.info("[dsh-assist] duplicate inbound skipped id=%s", String(body.id).slice(0, 8));
        return sendJson(res, 200, { accepted: true, text: "", duplicate: true });
      }
      const identity = body.identity ?? {};
      const conversationId = identity.conversationId || identity.speakerId || "unknown";
      const whitelist = loadWhitelist();
      const chat = whitelistChatFor(whitelist, conversationId);
      appendObservation({ at: new Date().toISOString(), conversationId, identity, text, media: mediaFiles.length });
      setTimeout(() => runProfileUpdate().catch(() => {}), 500);
      if (!chat) {
        ctx.logger.info("[dsh-assist] inbound ignored (not whitelisted) conv=%s", conversationId);
        return sendJson(res, 200, { accepted: true, text: "" });
      }
      if (identity.group === true) noteInteraction(identity);
      plog("inbound", `${conversationId} len=${text.length} media=${mediaFiles.length} group=${identity.group === true}`);
      if ((chat.mode ?? "reply") === "observe") {
        ctx.logger.info("[dsh-assist] observe-only message conv=%s len=%d media=%d", conversationId, text.length, mediaFiles.length);
        plog("skip", `${conversationId} reason=observe`);
        return sendJson(res, 200, { accepted: true, text: "" });
      }
      if (identity.group === true && inQuietHours(whitelist)) {
        ctx.logger.info("[dsh-assist] quiet hours skip conv=%s len=%d", conversationId, text.length);
        plog("skip", `${conversationId} reason=quiet-hours`);
        return sendJson(res, 200, { accepted: true, text: "" });
      }
      if ((chat.trigger ?? "all") === "mention" && !mentionsSelf(identity)) {
        ctx.logger.info("[dsh-assist] mention-only skip conv=%s", conversationId);
        plog("skip", `${conversationId} reason=mention-only`);
        return sendJson(res, 200, { accepted: true, text: "" });
      }
      // 智能插话：被 @ 就直接答；只是关键词/点名触发时走频率闸门，避免刷屏。
      let selfInterjected = false;
      if (identity.group === true && (chat.trigger ?? "all") === "smart" && !mentionsSelf(identity)) {
        if (!shouldInterject(identity, text)) {
          ctx.logger.info("[dsh-assist] smart skip conv=%s len=%d", conversationId, text.length);
          plog("skip", `${conversationId} reason=smart-no-trigger`);
          return sendJson(res, 200, { accepted: true, text: "" });
        }
        const gate = interjectGate(whitelist, conversationId);
        if (!gate.ok) {
          ctx.logger.info("[dsh-assist] interject rate-limited conv=%s reason=%s", conversationId, gate.reason);
          plog("skip", `${conversationId} reason=${gate.reason}`);
          return sendJson(res, 200, { accepted: true, text: "" });
        }
        selfInterjected = true;
      }
      const master = masterSettings(whitelist);
      const speaker = String(identity.speakerId ?? "").replace(/^wechat:/, "");
      const masterTag = speaker && speaker === master.id ? `【说话的人是主人本人（${master.name}）】\n` : "";
      const profileContext = masterTag + memory.contextFor(identity);
      const inbound = inboundText(body, mediaFiles);
      const probe = await askAgent(conversationId, profileContext + inbound, inbound, identity);
      const reply = probe.reply?.trim();
      if (!reply) {
        ctx.logger.warn("[dsh-assist] agent reply empty conv=%s reason=%s", conversationId, probe.reason);
        plog("reply-empty", `${conversationId} reason=${probe.reason}`);
        if (identity.group !== true) {
          enqueueMessages(conversationId, [{ type: "text", text: "这条我卡了一下，你再说一遍，或者稍晚点问我？" }]);
        }
        return sendJson(res, 200, { accepted: true, text: "" });
      }
      const outbound = messagesForReply(reply, probe.sessionId);
      if (outbound) enqueueMessages(conversationId, outbound);
      if (selfInterjected) noteInterject(conversationId);
      plog("reply", `${conversationId} len=${reply.length} out=${outbound ? outbound.length : 0}`);
      return sendJson(res, 200, { accepted: true, text: reply.slice(0, 2000) });
    } catch (err) {
      ctx.logger.warn("[dsh-assist] ask failed: %s", err?.message ?? err);
      plog("ask-error", String(err?.message ?? err).slice(0, 300));
      return sendJson(res, 200, { accepted: false, reason: String(err?.message ?? err) });
    }
  }

  // ---------- 浏览器入口 ----------

  const UI_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>全向助手</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif; background:#101418; color:#e8edf2; }
  header { padding:14px 18px; border-bottom:1px solid #223; display:flex; gap:12px; align-items:center; }
  header b { font-size:16px; } header small { color:#7d8b99; }
  #log { padding:16px 18px; height:calc(100vh - 132px); overflow-y:auto; }
  .msg { max-width:76%; margin:8px 0; padding:9px 13px; border-radius:12px; white-space:pre-wrap; word-break:break-word; }
  .me { margin-left:auto; background:#1f6feb; }
  .ai { background:#1b2530; }
  .sys { text-align:center; color:#7d8b99; font-size:13px; margin:6px 0; }
  footer { position:fixed; bottom:0; left:0; right:0; display:flex; gap:8px; padding:10px 14px; background:#0c1014; border-top:1px solid #223; }
  textarea { flex:1; height:44px; resize:none; border-radius:10px; border:1px solid #2a3644; background:#121a22; color:#e8edf2; padding:9px 12px; font:inherit; }
  button { border:0; border-radius:10px; padding:0 18px; background:#1f6feb; color:#fff; font:inherit; cursor:pointer; }
  button:disabled { opacity:.5; cursor:default; }
  button.mini { padding:6px 12px; background:#243244; font-size:13px; }
  #panel, #panel2 { position:fixed; inset:0; background:rgba(6,9,12,.72); display:none; align-items:center; justify-content:center; z-index:9; }
  #panel.open, #panel2.open { display:flex; }
  #box { width:min(560px,92vw); max-height:80vh; overflow:auto; background:#141c24; border:1px solid #2a3644; border-radius:14px; padding:16px 18px; }
  #box h3 { margin:0 0 10px; font-size:15px; }
  #box table { width:100%; border-collapse:collapse; font-size:13px; }
  #box td { padding:6px 4px; border-top:1px solid #223040; vertical-align:middle; }
  #box select, #box input { background:#0e151c; color:#e8edf2; border:1px solid #2a3644; border-radius:8px; padding:5px 7px; font:inherit; font-size:13px; }
  #box input { width:100%; }
  #box .row { display:flex; gap:8px; margin-top:10px; flex-wrap:wrap; }
  #box .hint { color:#7d8b99; font-size:12px; margin-top:8px; line-height:1.5; }
</style></head>
<body>
<header><b>全向助手</b><small id="status">连接中…</small><a class="mini" href="/dsh-assist/settings" target="_blank" style="text-decoration:none;padding:6px 12px;background:#243244;border-radius:8px;color:#e6e8ec;font-size:13px">设置</a><button id="wlBtn" class="mini">白名单</button><button id="pplBtn" class="mini">群友档案</button></header>
<div id="log"><div class="sys">直接打字聊天；微信登录后这里也同步微信会话。</div></div>
<footer><textarea id="input" placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"></textarea><button id="send">发送</button></footer>
<div id="panel"><div id="box">
  <h3>白名单（微信里允许观察/回复的聊天）</h3>
  <table id="wlList"></table>
  <div class="row">
    <input id="wlId" placeholder="群 id（xxx@chatroom）或私聊 wxid / filehelper" />
    <input id="wlName" placeholder="备注名（可选）" style="width:150px" />
    <button id="wlAdd" class="mini">添加（先只观察）</button>
  </div>
  <div class="hint">只观察=记录消息、给群友建档但不说话；回复=会接话。群聊 trigger：all 每条都收，mention 只收 @ 助手，smart 只在被叫到时插话。<br>群 id 可以先用 /dsh-assist/wechat/chats 查（需要在微信里点开一次该群）。</div>
  <div class="row">
    <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="qhEnabled" style="width:auto" /> 夜间免打扰（群里只记录不说话）</label>
    <input id="qhStart" placeholder="23:30" style="width:78px" /> 到
    <input id="qhEnd" placeholder="07:30" style="width:78px" />
  </div>
  <div class="row">
    <button id="wlScan" class="mini">扫描聊天列表</button>
    <select id="wlPick" style="flex:1"><option value="">（点「扫描聊天」后可选群或人）</option></select>
  </div>
  <div class="row"><button id="wlClose" class="mini">关闭</button><button id="wlReload" class="mini">刷新</button></div>
</div></div>
<div id="panel2"><div id="box">
  <h3>群友档案（我是这样理解他们的）</h3>
  <div id="pplGraph" class="hint"></div>
  <div id="pplList"></div>
  <div class="hint">档案由观察到的群消息自动整理，越用越准。想立刻按最新观察重算一遍，点下面的按钮。</div>
  <div class="row"><button id="pplRefresh" class="mini">立即整理档案</button><button id="pplClose" class="mini">关闭</button></div>
</div></div>
<script>
const log = document.getElementById('log');
const input = document.getElementById('input');
const send = document.getElementById('send');
const state = document.getElementById('status');
function add(text, cls) {
  const div = document.createElement('div');
  div.className = 'msg ' + cls;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}
function sys(text) { const d = document.createElement('div'); d.className='sys'; d.textContent=text; log.appendChild(d); log.scrollTop=log.scrollHeight; }
async function refresh() {
  try {
    const r = await fetch('/dsh-assist/wechat/status', { cache:'no-store' });
    const j = await r.json();
    state.textContent = '微信适配器：' + (j.running ? '运行中 pid ' + j.pid : '未运行') + ' · 模型：deepseek-flash';
    state.title = j.logTail ? j.logTail.join('\\n') : '';
  } catch { state.textContent = '状态不可用'; }
}
async function sendText() {
  const text = input.value.trim();
  if (!text) return;
  input.value = ''; input.style.height = '44px';
  add(text, 'me');
  send.disabled = true;
  try {
    const r = await fetch('/dsh-assist/dispatch', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ conversationId:'ui', text }) });
    const j = await r.json();
    if (j.text) add(j.text, 'ai'); else add('（没有回复：' + (j.error || j.reason || '未知原因') + '）', 'sys');
  } catch (e) { add('（请求失败：' + e.message + '）', 'sys'); }
  send.disabled = false; refresh();
}
const panel = document.getElementById('panel');
const wlList = document.getElementById('wlList');
async function loadWhitelist() {
  try {
    const r = await fetch('/dsh-assist/whitelist', { cache:'no-store' });
    const j = await r.json();
    const quiet = j.quietHours || {};
    document.getElementById('qhEnabled').checked = quiet.enabled === true;
    document.getElementById('qhStart').value = quiet.start || '23:30';
    document.getElementById('qhEnd').value = quiet.end || '07:30';
    wlList.innerHTML = '';
    (j.chats || []).forEach((c) => {
      const tr = document.createElement('tr');
      const idTd = document.createElement('td');
      idTd.textContent = (c.name && c.name !== c.id ? c.name + '（' + c.id + '）' : c.id);
      const modeTd = document.createElement('td');
      const ms = document.createElement('select');
      [['reply','回复'],['observe','只观察']].forEach((pair) => {
        const o = document.createElement('option');
        o.value = pair[0]; o.textContent = pair[1];
        if ((c.mode || 'reply') === pair[0]) o.selected = true;
        ms.appendChild(o);
      });
      ms.onchange = () => mutate('update', Object.assign({}, c, { mode: ms.value }));
      modeTd.appendChild(ms);
      const trigTd = document.createElement('td');
      if (c.id.endsWith('@chatroom')) {
        const ts = document.createElement('select');
        [['all','全部'],['mention','@我'],['smart','智能插话']].forEach((pair) => {
          const o = document.createElement('option');
          o.value = pair[0]; o.textContent = pair[1];
          if ((c.trigger || 'all') === pair[0]) o.selected = true;
          ts.appendChild(o);
        });
        ts.onchange = () => mutate('update', Object.assign({}, c, { trigger: ts.value }));
        trigTd.appendChild(ts);
      }
      const delTd = document.createElement('td');
      const del = document.createElement('button');
      del.className = 'mini'; del.textContent = '删除';
      del.onclick = () => mutate('remove', { id: c.id });
      delTd.appendChild(del);
      tr.appendChild(idTd); tr.appendChild(modeTd); tr.appendChild(trigTd); tr.appendChild(delTd);
      wlList.appendChild(tr);
    });
  } catch (e) { sys('白名单读取失败：' + e.message); }
}
async function mutate(action, chat) {
  try {
    const r = await fetch('/dsh-assist/whitelist', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ action: action, chat: chat }) });
    const j = await r.json();
    if (!j.ok) sys('白名单操作失败：' + (j.error || '未知'));
    await loadWhitelist();
  } catch (e) { sys('白名单操作失败：' + e.message); }
}
document.getElementById('wlBtn').onclick = () => { panel.classList.add('open'); loadWhitelist(); };
async function saveQuiet() {
  const settings = { quietHours: {
    enabled: document.getElementById('qhEnabled').checked,
    start: document.getElementById('qhStart').value.trim(),
    end: document.getElementById('qhEnd').value.trim(),
  } };
  try {
    const r = await fetch('/dsh-assist/whitelist', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ action:'settings', settings }) });
    const j = await r.json();
    if (!j.ok) sys('免打扰设置失败：' + (j.error || '未知'));
  } catch (e) { sys('免打扰设置失败：' + e.message); }
}
['qhEnabled','qhStart','qhEnd'].forEach((id) => { document.getElementById(id).onchange = saveQuiet; });
document.getElementById('wlClose').onclick = () => panel.classList.remove('open');
document.getElementById('wlReload').onclick = loadWhitelist;

// ---- 群友档案 ----
const panel2 = document.getElementById('panel2');
const pplList = document.getElementById('pplList');
function personLine(label, value) {
  if (!value) return '';
  return label + '：' + value + '\\n';
}
async function loadPeople() {
  try {
    const r = await fetch('/dsh-assist/people', { cache: 'no-store' });
    const j = await r.json();
    pplList.innerHTML = '';
    const people = Object.entries(j.people || {});
    if (!people.length) {
      const d = document.createElement('div');
      d.className = 'hint';
      d.textContent = '还没有档案。等白名单群里有消息后，我会自动整理。';
      pplList.appendChild(d);
      return;
    }
    const lines = [];
    people.forEach((pair) => {
      const p = pair[1] || {};
      (p.relations || []).forEach((rel) => {
        if (rel && rel.to) lines.push((p.name || pair[0]) + ' → ' + rel.to + '：' + (rel.relation || '认识'));
      });
    });
    const graph = document.getElementById('pplGraph');
    graph.textContent = lines.length ? '关系网：' + lines.join('；') : '';
    people.forEach((pair) => {
      const p = pair[1] || {};
      const card = document.createElement('div');
      card.className = 'hint';
      card.style.cssText = 'margin:10px 0;padding:10px 12px;border:1px solid #223040;border-radius:10px;color:#c9d4df;line-height:1.6';
      card.textContent = (p.name || pair[0]) + '\\n'
        + (personLine('别名', (p.aliases || []).join('、')))
        + (personLine('画像', p.profile))
        + (personLine('关心的事', (p.interests || []).join('、')))
        + (personLine('最近在张罗', (p.needs || []).join('、')))
        + (personLine('说话风格', p.style))
        + (personLine('关系', p.relations))
        + (personLine('最近观察', p.notes));
      pplList.appendChild(card);
    });
  } catch (e) { pplList.textContent = '档案读取失败：' + e.message; }
}
async function updateProfile() {
  const btn = document.getElementById('pplRefresh');
  btn.disabled = true; btn.textContent = '整理中…';
  try {
    const r = await fetch('/dsh-assist/profile/update', { method: 'POST' });
    const j = await r.json();
    sys(j.ok ? '档案已按最新观察整理' : '整理没成功：' + (j.error || '未知原因'));
    await loadPeople();
  } catch (e) { sys('整理失败：' + e.message); }
  btn.disabled = false; btn.textContent = '立即整理档案';
}
const wlPick = document.getElementById('wlPick');
document.getElementById('wlScan').onclick = async () => {
  const btn = document.getElementById('wlScan');
  btn.disabled = true; btn.textContent = '扫描中…（会暂停适配器几秒）';
  try {
    const r = await fetch('/dsh-assist/wechat/chats', { cache: 'no-store' });
    const j = await r.json();
    if (!j.ok) { sys('扫描失败：' + (j.error || '未知')); return; }
    wlPick.innerHTML = '';
    const empty = document.createElement('option');
    empty.value = ''; empty.textContent = '（选一个群或人）';
    wlPick.appendChild(empty);
    (j.chats || []).forEach((c) => {
      const o = document.createElement('option');
      o.value = c.id; o.textContent = (c.type === 'group' ? '群 ' : '') + c.name + '（' + c.id + '）';
      wlPick.appendChild(o);
    });
    sys('扫到 ' + (j.chats || []).length + ' 个聊天');
  } catch (e) { sys('扫描失败：' + e.message); }
  btn.disabled = false; btn.textContent = '扫描聊天列表';
};
wlPick.onchange = () => {
  const sel = wlPick.options[wlPick.selectedIndex];
  if (!sel || !sel.value) return;
  document.getElementById('wlId').value = sel.value;
  document.getElementById('wlName').value = sel.textContent.replace(/^群 /, '').replace(/（.*$/, '');
};
document.getElementById('pplBtn').onclick = () => { panel2.classList.add('open'); loadPeople(); };
document.getElementById('pplClose').onclick = () => panel2.classList.remove('open');
document.getElementById('pplRefresh').onclick = updateProfile;
document.getElementById('wlAdd').onclick = async () => {
  const id = document.getElementById('wlId').value.trim();
  const name = document.getElementById('wlName').value.trim();
  if (!id) return;
  await mutate('add', { id: id, name: name, mode: 'observe', trigger: 'all' });
  document.getElementById('wlId').value = '';
  document.getElementById('wlName').value = '';
};
send.onclick = sendText;
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); } });
setInterval(refresh, 5000); refresh();
</script></body></html>`;

  // ---------- 路由 ----------

  ctx.effect(
    () => {
      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/ping",
        handler: async (req, res) => {
          sendJson(res, 200, { ok: true, plugin: name, version: "0.0.2", ...base, askPath, pythonReady: fs.existsSync(paths.python) });
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/models",
        handler: async (req, res) => {
          try {
            const catalog = await ctx.sessionController.modelCatalog();
            sendJson(res, 200, {
              ok: true,
              default: catalog.default,
              providers: (catalog.groups ?? []).map((g) => ({
                id: g.id,
                name: g.name,
                models: (g.models ?? []).map((m) => ({
                  id: m.id,
                  name: m.name,
                  reasoning: m.reasoning?.efforts?.map((e) => e.id) ?? [],
                  defaultEffort: m.reasoning?.defaultEffort ?? null,
                })),
              })),
              failures: catalog.failures,
            });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/settings",
        handler: async (req, res) => {
          if (req.method === "GET") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(SETTINGS_HTML);
            return;
          }
          if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "use GET or POST" });
          try {
            const body = JSON.parse((await readBody(req)) || "{}");
            const next = normalizeRouter(body.router ?? body);
            fs.mkdirSync(path.dirname(paths.routerFile), { recursive: true });
            fs.writeFileSync(paths.routerFile, JSON.stringify(next, null, 2), "utf8");
            plog("settings", `router saved enabled=${next.enabled} light=${next.light?.provider}/${next.light?.model}`);
            sendJson(res, 200, { ok: true, router: next });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/settings/data",
        handler: async (req, res) => {
          try {
            sendJson(res, 200, { ok: true, router: loadRouter(), routerFile: paths.routerFile });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/rooms",
        handler: async (req, res) => {
          try {
            const whitelist = loadWhitelist();
            const byChat = new Map((whitelist.chats ?? []).map((c) => [c.chatId ?? c.id, c]));
            const list = Object.entries(rooms)
              .map(([chatId, room]) => {
                const chat = byChat.get(chatId);
                return {
                  chatId,
                  sessionId: room.sessionId,
                  title: room.title ?? chat?.name ?? chatId,
                  kind: chatId.endsWith("@chatroom") ? "group" : "private",
                  mode: chat?.mode ?? null,
                  trigger: chat?.trigger ?? null,
                  whitelisted: Boolean(chat),
                  createdAt: room.createdAt ?? null,
                  lastAt: room.lastAt ?? null,
                };
              })
              .sort((a, b) => String(b.lastAt ?? "").localeCompare(String(a.lastAt ?? "")));
            sendJson(res, 200, { ok: true, rooms: list, roomsFile: paths.roomsFile });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/rooms/sync",
        handler: async (req, res) => {
          if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "use POST" });
          try {
            const created = await syncRooms();
            plog("rooms-sync", `created=${created.join(",") || "-"}`);
            sendJson(res, 200, { ok: true, created, rooms: Object.keys(rooms) });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/page",
        handler: async (req, res) => {
          try {
            const url = new URL(req.url, "http://127.0.0.1");
            const sessionId = url.searchParams.get("sessionId");
            if (!sessionId) return sendJson(res, 400, { ok: false, error: "missing sessionId" });
            const limit = Number(url.searchParams.get("limit") ?? "40");
            const ac = new AbortController();
            const page = await ctx.sessionController.page({ address: { kind: "session", sessionId }, maxMessages: limit }, ac.signal);
            sendJson(res, 200, { ok: true, sessionId, cursor: page.cursor, hasMore: page.hasMore, records: page.records });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/selftest",
        handler: async (req, res) => {
          const started = Date.now();
          try {
            const raw = await readBody(req).catch(() => "{}");
            const input = raw ? JSON.parse(raw) : {};
            const prompt = input.prompt ?? "回复两个字：你好";
            const agentPreset = input.agentPreset ?? base.agentPreset;
            const conversationId = input.conversationId ?? `selftest:${randomUUID()}`;
            const created = await ctx.sessionController.create({ cwd: base.room, agentPreset });
            sessions[conversationId] = { sessionId: created.sessionId, createdAt: new Date().toISOString() };
            writeJson(paths.sessionsFile, sessions);
            const ac = new AbortController();
            const afterSeq = await sessionCursor(created.sessionId, ac.signal);
            await ctx.sessionController.prompt(
              { requestId: randomUUID(), sessionId: created.sessionId, mode: "queue", content: [{ type: "text", text: prompt }] },
              ac.signal,
            );
            const waited = await waitForReply(created.sessionId, 180_000, afterSeq);
            const out = {
              ok: waited.reason === "idle",
              sessionId: created.sessionId,
              preset: agentPreset,
              prompt,
              reason: waited.reason,
              reply: waited.reply ?? null,
              elapsedMs: Date.now() - started,
            };
            if (waited.error) out.error = waited.error;
            sendJson(res, out.ok ? 200 : 503, out);
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err), elapsedMs: Date.now() - started });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/ask",
        handler: handleWechatAsk,
      });

      ctx.webServer.register({
        kind: "exact",
        path: askPath,
        handler: handleWechatAsk,
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/status",
        handler: async (req, res) => sendJson(res, 200, adapterStatus()),
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/start",
        handler: async (req, res) => {
          try {
            sendJson(res, 200, startAdapter());
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/stop",
        handler: async (req, res) => sendJson(res, 200, stopAdapter()),
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/people",
        handler: async (req, res) => {
          const data = memory.load();
          sendJson(res, 200, { ok: true, people: data.people ?? {}, groups: data.groups ?? {}, state: memory.state(), updatedAt: data.updatedAt });
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/profile/update",
        handler: async (req, res) => {
          const result = await runProfileUpdate(true);
          sendJson(res, 200, result);
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/context",
        handler: async (req, res) => {
          try {
            const body = req.method === "GET" ? {} : JSON.parse((await readBody(req)) || "{}");
            const identity = body.identity ?? body;
            sendJson(res, 200, { ok: true, context: identity ? memory.contextFor(identity) : "" });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/dispatch",
        handler: async (req, res) => {
          const started = Date.now();
          try {
            const body = JSON.parse((await readBody(req)) || "{}");
            const text = body.text ?? body.prompt;
            if (typeof text !== "string" || !text.trim()) return sendJson(res, 400, { ok: false, error: "empty text" });
            const conversationId = body.conversationId ?? "ui";
            const group = conversationId.endsWith("@chatroom") || body.group === true;
            const identity = { channel: "wechat", conversationId, group, conversationType: group ? "group" : "private", conversationName: body.name ?? body.title ?? conversationId };
            const result = await askAgent(conversationId, body.wechat === true ? inboundText(body) : text, text, identity);            let job = null;
            if (body.send === true && result.reply) {
              const entry = whitelistChatFor(loadWhitelist(), conversationId);
              const messages = messagesForReply(result.reply, result.sessionId);
              if (messages && (!entry || (entry.mode ?? "reply") === "reply")) job = enqueueMessages(conversationId, messages);
            }
            sendJson(res, 200, {
              ok: Boolean(result.reply),
              conversationId,
              sessionId: result.sessionId,
              text: result.reply,
              model: result.model ?? null,
              reason: result.reason,
              error: result.error,
              jobId: job ? job.id : null,
              elapsedMs: Date.now() - started,
            });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err), elapsedMs: Date.now() - started });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/whitelist",
        handler: async (req, res) => {
          try {
            if (req.method === "GET") {
              const data = loadWhitelist();
              return sendJson(res, 200, { ok: true, chats: data.chats ?? [], settings: data.settings ?? {}, quietHours: quietSettings(data) });
            }
            const body = JSON.parse((await readBody(req)) || "{}");
            if (body.action === "settings") {
              return sendJson(res, 200, whitelistMutate("settings", null, body.settings ?? {}));
            }
            const action = body.action;
            if (action !== "add" && action !== "update" && action !== "remove") {
              return sendJson(res, 400, { ok: false, error: "action 必须是 add / update / remove / settings" });
            }
            if (action !== "remove") {
              const rawMode = body.chat?.mode;
              const rawTrigger = body.chat?.trigger;
              if (rawMode !== undefined && rawMode !== "reply" && rawMode !== "observe") {
                return sendJson(res, 400, { ok: false, error: "mode 只能是 reply（回复）或 observe（只观察）" });
              }
              if (rawTrigger !== undefined && rawTrigger !== "all" && rawTrigger !== "mention" && rawTrigger !== "smart") {
                return sendJson(res, 400, { ok: false, error: "群触发只能是 all（全部）/ mention（被@）/ smart（智能插话）" });
              }
            }
            sendJson(res, 200, whitelistMutate(action, body.chat ?? {}));
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/reload",
        handler: async (req, res) => {
          try {
            const synced = syncHostConfig();
            if (!synced.ok) {
              return sendJson(res, 500, { ok: false, error: synced.error });
            }
            restartAdapterSoon("manual-reload");
            sendJson(res, 200, { ok: true, chats: synced.chats, restarts });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/chats",
        handler: async (req, res) => {
          const wasRunning = Boolean(child && child.exitCode === null);
          try {
            if (wasRunning) {
              stopAdapter();
              await new Promise((resolve) => setTimeout(resolve, 1200));
            }
            const chats = await scanChats();
            sendJson(res, 200, { ok: true, chats });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          } finally {
            if (wasRunning) setTimeout(() => startAdapter(), 300);
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/wechat/acknowledge",
        handler: async (req, res) => {
          const wasRunning = Boolean(child && child.exitCode === null);
          try {
            if (req.method !== "POST") {
              return sendJson(res, 405, { ok: false, error: "use POST" });
            }
            const body = JSON.parse((await readBody(req)) || "{}");
            const chatId = String(body.chatId ?? body.chat ?? "");
            const rawId = String(body.outgoingId ?? body.messageId ?? body.id ?? "").trim();
            const lower = rawId.toLowerCase();
            const isOutgoing = /^outgoing:[0-9a-f]{64}$/.test(lower) || /^[0-9a-f]{64}$/.test(lower);
            const messageKey = isOutgoing ? (lower.startsWith("outgoing:") ? lower : `outgoing:${lower}`) : rawId;
            if (!chatId || !messageKey) {
              return sendJson(res, 400, { ok: false, error: "需要 chatId 和消息 id（发件 64 位十六进制，或入站 message__...:N）" });
            }
            if (wasRunning) {
              stopAdapter();
              await new Promise((resolve) => setTimeout(resolve, 1200));
            }
            const result = await acknowledgeOutgoing(chatId, messageKey);
            sendJson(res, 200, { ...result, chatId, outgoingId: messageKey });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          } finally {
            if (wasRunning) setTimeout(() => startAdapter(), 300);
          }
        },
      });

      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/text/clean",
        handler: async (req, res) => {
          try {
            if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "use POST" });
            const body = JSON.parse((await readBody(req)) || "{}");
            const cleaned = wechatPlainText(body.text ?? "");
            sendJson(res, 200, { ok: true, text: cleaned, chunks: splitWechatText(cleaned) });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      });
      ctx.webServer.register({
        kind: "exact",
        path: "/dsh-assist/ui",
        handler: async (req, res) => {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(UI_HTML);
        },
      });

      ctx.logger.info("[dsh-assist] routes registered: ping, page, selftest, dispatch, ui, wechat/status|start|stop|ask");
    },
    "dsh-assist: http routes",
  );
}


