/**
 * 人物档案与群记忆：从观察到的消息里提炼「谁是谁、关心什么、和谁什么关系」，
 * 存成 people.json，并在回复前拼成一小段档案上下文。
 */
import fs from "node:fs";
import path from "node:path";

const MAX_PEOPLE = 500;

export function createMemory(base) {
  const peopleFile = path.join(base.dataDir, "people.json");
  const stateFile = path.join(base.dataDir, "profile-state.json");
  const MAX_NOTE = 300;

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return fallback;
    }
  }

  // 原子写 + 占用重试：Windows 上文件偶发被别的进程占住（EPERM/EBUSY），
  // 直接覆盖写会丢档案，这里重试后再失败就抛出，让调用方知道没存上。
  function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify(value, null, 2);
    const retryable = new Set(["EPERM", "EBUSY", "EACCES", "EMFILE", "ENOENT"]);
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.writeFileSync(file, text, "utf8");
        return;
      } catch (err) {
        lastError = err;
        if (!retryable.has(err?.code)) break;
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80 * (attempt + 1));
        } catch {}
      }
    }
    throw new Error(`写入 ${file} 失败：${lastError?.message ?? lastError}`);
  }

  /** 备注去重：同一句话被模型重复提炼时只留一份。 */
  function dedupeNotes(notes) {
    if (typeof notes !== "string" || !notes.trim()) return "";
    const seen = new Set();
    const parts = [];
    for (const raw of notes.split(/[；;]/)) {
      const part = raw.trim();
      if (!part) continue;
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(part);
    }
    return parts.join("；").slice(-MAX_NOTE);
  }

  function normalize(data) {
    for (const person of Object.values(data?.people ?? {})) {
      if (person && typeof person === "object") person.notes = dedupeNotes(person.notes);
    }
    return data;
  }

  function load() {
    const data = readJson(peopleFile, null);
    if (data && typeof data === "object" && data.people) return normalize(data);
    return { people: {}, groups: {}, updatedAt: null };
  }

  function save(data) {
    data.updatedAt = new Date().toISOString();
    writeJson(peopleFile, data);
  }

  function state() {
    return readJson(stateFile, { observationsSinceProfile: 0, lastProfileAt: null });
  }

  function saveState(next) {
    writeJson(stateFile, next);
  }

  function personKey(identity) {
    const speakerId = identity?.speakerId ?? "";
    const wxid = speakerId.startsWith("wechat:") ? speakerId.slice(7) : speakerId;
    return wxid || identity?.speakerName || "unknown";
  }

  /** 把模型提炼的增量并进档案（数组求并集，notes 截断）。 */
  function merge(data, patch) {
    if (!patch || typeof patch !== "object") return data;
    const people = data.people ?? (data.people = {});
    for (const entry of Array.isArray(patch.people) ? patch.people : []) {
      if (!entry || typeof entry.id !== "string" || !entry.id) continue;
      const key = entry.id;
      const current = people[key] ?? (people[key] = { id: key, aliases: [], interests: [], relations: [], notes: "" });
      if (typeof entry.name === "string" && entry.name.trim()) current.name = entry.name.trim();
      const pushUnique = (field, values) => {
        if (!Array.isArray(values)) return;
        const set = new Set(current[field] ?? []);
        for (const value of values) if (typeof value === "string" && value.trim()) set.add(value.trim());
        current[field] = [...set].slice(0, 12);
      };
      pushUnique("aliases", entry.aliases);
      pushUnique("interests", entry.interests);
      for (const rel of Array.isArray(entry.relations) ? entry.relations : []) {
        if (!rel || typeof rel.to !== "string" || typeof rel.relation !== "string") continue;
        const exists = (current.relations ?? []).some((item) => item.to === rel.to && item.relation === rel.relation);
        if (!exists) current.relations.push({ to: rel.to, relation: rel.relation });
      }
      if (Array.isArray(current.relations)) current.relations = current.relations.slice(0, 12);
      if (typeof entry.style === "string" && entry.style.trim()) current.style = entry.style.trim().slice(0, 80);
      if (typeof entry.profile === "string" && entry.profile.trim()) current.profile = entry.profile.trim().slice(0, 120);
      if (Array.isArray(entry.needs)) pushUnique("needs", entry.needs);
      if (typeof entry.notes === "string" && entry.notes.trim()) {
        current.notes = dedupeNotes([current.notes, entry.notes.trim()].join("；"));
      }
      current.lastSeen = new Date().toISOString();
    }
    const groups = data.groups ?? (data.groups = {});
    const group = patch.group;
    if (group && typeof group === "object" && typeof group.name === "string" && group.name.trim()) {
      const current = groups[group.name] ?? (groups[group.name] = { topics: [] });
      const set = new Set(current.topics ?? []);
      for (const topic of Array.isArray(group.topics) ? group.topics : []) {
        if (typeof topic === "string" && topic.trim()) set.add(topic.trim());
      }
      current.topics = [...set].slice(0, 10);
      current.lastSeen = new Date().toISOString();
    }
    const keys = Object.keys(people);
    if (keys.length > MAX_PEOPLE) {
      keys
        .sort((a, b) => String(people[a].lastSeen ?? "").localeCompare(String(people[b].lastSeen ?? "")))
        .slice(0, keys.length - MAX_PEOPLE)
        .forEach((key) => delete people[key]);
    }
    return data;
  }

  /** 互动统计：谁常和谁在同一段对话里接话（群聊），用来补关系网。 */
  const interactionsFile = path.join(base.dataDir, "interactions.json");

  function loadInteractions() {
    const data = readJson(interactionsFile, {});
    return data && typeof data === "object" ? data : {};
  }

  /** 给某条入站消息找档案上下文：说话人 + 所在群。 */
  function contextFor(identity) {
    const data = load();
    const lines = [];
    const key = personKey(identity);
    const speakerName = identity?.speakerName;
    let person = data.people?.[key];
    if (!person && speakerName) {
      person = Object.values(data.people ?? {}).find(
        (entry) =>
          entry &&
          (entry.name === speakerName ||
            entry.id === speakerName ||
            (Array.isArray(entry.aliases) && entry.aliases.includes(speakerName))),
      );
    }
    if (person) {
      const parts = [person.name ?? speakerName ?? key];
      if (person.aliases?.length) parts.push(`别名：${person.aliases.join("、")}`);
      if (person.style) parts.push(`说话${person.style}`);
      if (person.interests?.length) parts.push(`关心：${person.interests.join("、")}`);
      if (person.profile) parts.push(`画像：${person.profile}`);
      if (person.needs?.length) parts.push(`最近在张罗：${person.needs.join("、")}`);
      if (person.relations?.length) parts.push(`关系：${person.relations.map((r) => `${r.to}（${r.relation}）`).join("、")}`);
      const partners = partnerList([key, speakerName, person.name, person.id]);
      if (partners.length) parts.push(`常互动：${partners.join("、")}`);
      if (person.notes) parts.push(`备注：${person.notes}`);
      lines.push(`- ${parts.join("；")}`);
    } else if (speakerName) {
      lines.push(`- ${speakerName}（新面孔，暂不了解）`);
    }
    const room = identity?.conversationName;
    if (room) {
      const group = data.groups?.[room];
      if (group?.topics?.length) lines.push(`- 群「${room}」最近话题：${group.topics.join("、")}`);
    }
    if (!lines.length) return "";
    return `【已知道的人与群】\n${lines.join("\n")}\n`;
  }

  /** 某人的常互动对象（按次数排序，取前 limit 个）；ids 可传 wxid/名称/别名多个候选。 */
  function partnerList(candidates, limit = 3) {
    const strip = (value) => String(value ?? "").replace(/^wechat:/, "");
    const me = new Set((Array.isArray(candidates) ? candidates : [candidates]).map(strip).filter(Boolean));
    if (!me.size) return [];
    const all = loadInteractions();
    const pairs = all.pairs ?? {};
    const counter = new Map();
    for (const [pairKey, entry] of Object.entries(pairs)) {
      const [a, b] = pairKey.split("|").map(strip);
      const other = me.has(a) ? b : me.has(b) ? a : null;
      if (!other) continue;
      const count = Number(entry?.count ?? 0);
      if (count < 2) continue;
      const names = entry?.names ?? {};
      const name = names[other] || names[`wechat:${other}`] || other;
      const prev = counter.get(other);
      counter.set(other, { name, count: (prev?.count ?? 0) + count });
    }
    return [...counter.values()]
      .sort((x, y) => y.count - x.count)
      .slice(0, limit)
      .map((item) => `${item.name}（${item.count}次）`);
  }


  /** 把最近观察整理成给「档案整理员」的提示词。 */
  function profilePrompt(observations) {
    const seen = new Set();
    const rows = [];
    for (const row of observations) {
      const identity = row.identity ?? {};
      const who = identity.speakerName || personKey(identity);
      const room = identity.conversationName || identity.conversationId || "";
      const key = `${room}|${who}|${row.text ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(`${who}：${row.text ?? ""}`);
    }
    return `你是「全向助手」的档案整理员。根据下面的新消息，提炼并只输出一个 JSON 对象，不要任何解释：
{"people":[{"id":"发言人的 wxid 或名称","name":"称呼","aliases":["别名"],"profile":"一句话画像（身份/年龄段/职业/生活状态，只在消息有线索时写）","style":"说话风格一句话","interests":["关心的事"],"needs":["最近在张罗/需要的东西"],"relations":[{"to":"某人或群名","relation":"关系"}],"notes":"值得长期记住的事实"}],"group":{"name":"群名","topics":["最近聊的主题"]}}
规则：只写消息里明确出现的信息；id 用消息开头【】里给的 wxid/名称；没有新信息就输出 {"people":[],"group":{}}。

消息：
${rows.join("\n")}`;
  }

  return { load, save, state, saveState, merge, personKey, contextFor, profilePrompt, peopleFile };
}
