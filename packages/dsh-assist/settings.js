/**
 * The standalone page and DSH sidebar use this same UI.
 * No external assets, build step, or browser dependencies are required.
 */
export function mountAssistUI(document, window) {
  "use strict";
  const API = "/dsh-assist";
  const clone = (value) => JSON.parse(JSON.stringify(value ?? {}));
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const merge = (base, over) => {
    const out = clone(base);
    for (const [key, value] of Object.entries(over ?? {})) {
      if (value === null) continue;
      out[key] = isObject(value) ? merge(isObject(out[key]) ? out[key] : {}, value) : clone(value);
    }
    return out;
  };
  const diff = (before, after) => {
    const out = {};
    for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
      if (!(key in (after ?? {}))) out[key] = null;
      else if (isObject(after[key])) {
        const nested = diff(isObject(before?.[key]) ? before[key] : {}, after[key]);
        if (Object.keys(nested).length) out[key] = nested;
      } else if (JSON.stringify(before?.[key]) !== JSON.stringify(after[key])) out[key] = after[key];
    }
    return out;
  };
  const get = (obj, path) => path.split(".").reduce((item, key) => item?.[key], obj);
  const set = (obj, path, value) => {
    const keys = path.split(".");
    let item = obj;
    for (const key of keys.slice(0, -1)) item = item[key] ?? (item[key] = {});
    if (value === undefined) delete item[keys.at(-1)];
    else item[keys.at(-1)] = value;
  };
  const splitList = (value) => String(value ?? "").split(/[\n,，]/).map((x) => x.trim()).filter(Boolean);
  const time = (value) => {
    if (!value) return "未记录";
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString("zh-CN", { hour12: false });
  };
  const state = {
    config: null, revision: null, status: null, rooms: [], chats: [], models: [],
    memories: [], records: [], tab: "overview", selectedChat: "__defaults__",
    dirty: new Set(), busy: new Set(), loaded: new Set(), drafts: {}, errors: {}, notice: null,
    memoryQuery: "", memoryScope: "", recordType: "", selectedMemory: null, chatTests: {},
  };
  const tabs = [
    ["overview", "概览", "连接与运行状态"], ["chats", "聊天", "按群和私聊调整表现"],
    ["persona", "助手", "一个身份，一种人格"], ["memory", "记忆", "查看、纠正与遗忘"],
    ["abilities", "能力", "模型与工具"], ["records", "记录", "理解每一次决策"],
  ];
  const modeNames = { disabled: "停用", observe: "只观察", reply: "参与聊天" };
  const activityNames = { quiet: "安静", natural: "自然", active: "活跃" };
  const statusNames = { active: "生效", pending: "待确认", superseded: "已被替代", deleted: "已删除" };
  const root = document.getElementById("app");
  let nav, content, noticeBox, revisionLabel, pauseButton, dirtyLabel;

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value === undefined || value === null) continue;
      if (key === "className") node.className = value;
      else if (key === "text") node.textContent = String(value);
      else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key in node && !key.startsWith("aria")) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child !== null && child !== undefined) node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }
  function button(label, action, options = {}) {
    return el("button", { type: "button", className: options.className ?? "button", disabled: options.disabled, onclick: (event) => action(event.currentTarget), ...options, text: label });
  }
  const hint = (text) => el("p", { className: "hint", text });
  const badge = (text, tone = "") => el("span", { className: "badge " + tone, text });
  const row = (...items) => el("div", { className: "row" }, ...items);
  const grid = (...items) => el("div", { className: "form-grid" }, ...items);
  const card = (title, ...items) => el("section", { className: "card" }, title ? el("h2", { text: title }) : null, ...items);
  let fieldCounter = 0;
  const field = (title, control, help) => {
    const target = control.matches("input,select,textarea") ? control : control.querySelector("input,select,textarea");
    if (target && !target.id) target.id = "assist-field-" + (++fieldCounter);
    return el("div", { className: "field" }, el("label", { className: "field-label", htmlFor: target?.id, text: title }), control, help ? hint(help) : null);
  };
  function input(value, change, attrs = {}) {
    return el("input", { type: "text", value: value ?? "", oninput: (event) => change(event.target.value), ...attrs });
  }
  function textarea(value, change, attrs = {}) {
    return el("textarea", { rows: 4, value: value ?? "", oninput: (event) => change(event.target.value), ...attrs });
  }
  function select(value, options, change, attrs = {}) {
    const node = el("select", { onchange: (event) => change(event.target.value), ...attrs });
    for (const [id, label] of options) node.append(el("option", { value: id, text: label }));
    if (value !== undefined && !options.some(([id]) => String(id) === String(value))) node.append(el("option", { value, text: String(value) + "（保留当前值）" }));
    node.value = value ?? "";
    return node;
  }
  function checkbox(value, change, title) {
    return el("label", { className: "check" }, el("input", { type: "checkbox", checked: Boolean(value), onchange: (event) => change(event.target.checked) }), el("span", { text: title }));
  }
  function number(value, change, min, max, attrs = {}) {
    return input(value, (v) => change(v === "" ? "" : Number(v)), { type: "number", min, max, step: 1, ...attrs });
  }
  function notify(text, error = false) {
    state.notice = text ? { text, error } : null;
    noticeBox.replaceChildren();
    noticeBox.hidden = !text;
    noticeBox.className = "notice" + (error ? " error" : "");
    noticeBox.setAttribute("role", error ? "alert" : "status");
    if (text) noticeBox.append(el("span", { text }), button("关闭", () => notify(""), { className: "plain" }));
  }
  function markDirty(tab) {
    state.dirty.add(tab);
    updateChrome();
  }
  function updateChrome() {
    revisionLabel.textContent = state.revision === null ? "正在连接" : "配置版本 " + state.revision;
    dirtyLabel.textContent = state.dirty.size ? "有未保存的修改" : "";
    pauseButton.textContent = state.config?.runtime?.paused ? "恢复主动参与" : "暂停主动参与";
    pauseButton.disabled = !state.config || state.busy.has("pause");
    for (const item of nav.children) {
      const id = item.dataset.tab;
      item.setAttribute("aria-current", state.tab === id ? "page" : "false");
      item.classList.toggle("active", state.tab === id);
      item.querySelector(".nav-dot").hidden = !state.dirty.has(id);
    }
  }
  async function api(path, options = {}, timeoutMs = 25000) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.headers ?? {}) };
      const response = await window.fetch(API + path, { cache: "no-store", ...options, headers, signal: controller.signal });
      let data;
      try { data = await response.json(); } catch { throw new Error("服务器返回的内容无法读取（HTTP " + response.status + "）"); }
      if (!response.ok || data?.ok === false) {
        const detail = data?.error ?? data?.message ?? data?.reason ?? "请求失败";
        const prefix = response.status === 409 ? "内容已在其他位置更新。你的修改仍保留；请核对并刷新后再保存。" : "";
        throw new Error(prefix + (prefix ? " " : "") + String(detail));
      }
      return data;
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("请求超时，当前结果未确认。请先刷新状态，勿连续重复操作。");
      throw error;
    } finally {
      window.clearTimeout(timer);
    }
  }
  const post = (path, body = {}, timeoutMs) => api(path, { method: "POST", body: JSON.stringify(body) }, timeoutMs);
  async function action(key, target, fn) {
    if (state.busy.has(key)) return;
    const area = target?.closest("[data-form]") ?? target;
    if (key.startsWith("save-") && area && !validateControls(area)) return;
    state.busy.add(key);
    const controls = area ? [area, ...area.querySelectorAll("input,select,textarea,button")].filter((node) => "disabled" in node) : [];
    const prior = controls.map((node) => [node, node.disabled]);
    for (const [node] of prior) node.disabled = true;
    const label = target?.textContent;
    if (target) target.textContent = "处理中…";
    updateChrome();
    try {
      await fn();
    } catch (error) {
      notify(String(error?.message ?? error), true);
    } finally {
      state.busy.delete(key);
      for (const [node, disabled] of prior) node.disabled = disabled;
      if (target) target.textContent = label;
      updateChrome();
    }
  }
  function receiveConfig(data) {
    if (!data?.config || data.revision === undefined) throw new Error("配置接口返回不完整，未覆盖当前表单。");
    state.config = data.config;
    state.revision = data.revision;
    for (const tab of ["persona", "chats", "abilities"]) if (!state.dirty.has(tab)) delete state.drafts[tab];
    delete state.errors.config;
  }
  async function saveConfig(patch) {
    const data = await post("/config", { patch, expectedRevision: state.revision });
    receiveConfig(data);
    return data;
  }
  function saveNotice(data, ordinary = "设置已保存。后续消息按新配置处理。") {
    if (data?.warning || data?.adapterSync?.ok === false) {
      notify(data.warning || "设置已保存，但微信适配器同步失败：" + (data.adapterSync.error || "原因未提供"), true);
      return;
    }
    const pending = data?.pendingRestart || data?.requiresRestart || data?.pendingReload;
    notify(pending ? "设置已保存，宿主相关部分等待重载或重启；当前运行状态请查看概览。" : ordinary);
  }
  async function loadResource(name, path) {
    try {
      const data = await api(path);
      if (name === "config") receiveConfig(data);
      else if (name === "status") state.status = data;
      else if (name === "chats") state.chats = data.chats ?? [];
      else if (name === "rooms") state.rooms = data.rooms ?? [];
      else if (name === "models") state.models = data.providers ?? [];
      else if (name === "memories") state.memories = data.entries ?? [];
      else if (name === "records") state.records = data.records ?? [];
      state.loaded.add(name);
      delete state.errors[name];
      return true;
    } catch (error) {
      state.errors[name] = String(error?.message ?? error);
      return false;
    }
  }
  async function refreshAll(target, discard = false) {
    if (state.dirty.size && !discard && !window.confirm("刷新将放弃尚未保存的修改，是否继续？")) return;
    await action("refresh", target, async () => {
      if (state.dirty.size) {
        state.dirty.clear();
        state.drafts = {};
        state.selectedMemory = null;
      }
      await Promise.all([
        loadResource("config", "/config"), loadResource("status", "/status"),
        loadResource("chats", "/whitelist"), loadResource("rooms", "/rooms"),
        loadResource("models", "/models"), loadResource("memories", "/memories"),
        loadResource("records", "/records"),
      ]);
      render();
      if (Object.keys(state.errors).length) notify("部分数据未能读取。页面已标出失败项，可刷新重试。", true);
      else notify("已刷新当前状态与配置。");
    });
  }
  function errorCard(resources) {
    const failures = resources.filter((key) => state.errors[key]);
    return failures.length ? card("读取未完成", ...failures.map((key) => el("p", { className: "error-text", text: key + "：" + state.errors[key] }))) : document.createDocumentFragment();
  }
  function requireConfig() {
    if (state.config) return true;
    content.append(card("尚未读取配置", hint("为避免用默认值覆盖真实设置，配置读取成功前不开放编辑。"), button("重新读取", (b) => refreshAll(b))));
    return false;
  }
  function changeTab(tab) {
    state.tab = tab;
    render();
  }
  function chatList() {
    const map = new Map();
    for (const room of state.rooms) {
      const id = room.chatId ?? room.id;
      if (id) map.set(id, { ...room, id, name: room.title ?? id, whitelisted: false });
    }
    for (const chat of state.chats) {
      const id = chat.id ?? chat.chatId;
      if (id) map.set(id, { ...map.get(id), ...chat, id, name: chat.name ?? map.get(id)?.name ?? id, whitelisted: true });
    }
    return [...map.values()];
  }
  function effective(chatId) {
    return merge(state.config?.defaults ?? {}, state.config?.chatOverrides?.[chatId] ?? {});
  }
  function render() {
    content.replaceChildren();
    updateChrome();
    const tab = tabs.find(([id]) => id === state.tab);
    content.append(el("div", { className: "page-heading" }, el("h1", { text: tab[1] }), hint(tab[2])));
    if (state.tab === "overview") renderOverview();
    else if (state.tab === "chats") renderChats();
    else if (state.tab === "persona") renderPersona();
    else if (state.tab === "memory") renderMemory();
    else if (state.tab === "abilities") renderAbilities();
    else renderRecords();
  }

  function renderOverview() {
    content.append(errorCard(["config", "status"]));
    const status = state.status ?? {};
    const adapter = status.adapter ?? {};
    const value = (v) => v === undefined || v === null ? "未读取" : String(v);
    content.append(el("div", { className: "metric-grid" },
      card("微信连接", el("strong", { className: "metric", text: state.status ? (adapter.running ? "运行中" : "未运行") : "未读取" }), hint(adapter.pid ? "进程 " + adapter.pid : "启动状态以宿主回报为准")),
      card("主动参与", el("strong", { className: "metric", text: state.config ? (state.config.runtime?.paused ? "已暂停" : "已开放") : "未读取" }), hint("仍受每个聊天的模式和免打扰限制")),
      card("待发送", el("strong", { className: "metric", text: value(status.pendingOutbox ?? adapter.pendingOutbox) }), hint("排队与实际送达分别记录")),
      card("记忆条目", el("strong", { className: "metric", text: !state.loaded.has("memories") || state.errors.memories ? "未读取" : String(state.memories.filter((e) => e.status !== "deleted").length) }), hint("自动提取，可随时纠正和删除"))
    ));
    const lifecycle = async (kind, target) => action("adapter", target, async () => {
      const data = await post("/wechat/" + kind);
      await loadResource("status", "/status");
      render();
      notify(data.error ? String(data.error) : "操作已提交，连接状态已刷新。", Boolean(data.error));
    });
    content.append(card("连接与恢复", row(
      button("启动微信连接", (b) => lifecycle("start", b), { className: "button primary" }),
      button("停止微信连接", (b) => lifecycle("stop", b)),
      button("重载连接配置", (b) => lifecycle("reload", b)),
      button("刷新运行状态", (b) => action("status", b, async () => {
        const ok = await loadResource("status", "/status");
        render();
        if (!ok) throw new Error(state.errors.status);
        notify("运行状态已刷新。");
      }))
    ), hint("这里控制的是微信适配器。插件逻辑升级仍需要重启桌面宿主。"),
    adapter.lastError || adapter.lastAdapterRestartError ? el("p", { className: "error-text", text: adapter.lastError ?? adapter.lastAdapterRestartError }) : null,
    adapter.lastSync?.ok === false ? el("p", { className: "error-text", text: "配置同步失败：" + adapter.lastSync.error }) : null,
    adapter.lastExit ? hint("最近退出：" + JSON.stringify(adapter.lastExit)) : null));
    const pending = status.autonomy?.pending ?? status.autonomy?.pendingCount;
    const paths = status.paths ?? {};
    content.append(card("当前工作", hint(pending === undefined ? "参与判断和发送结果请查看记录页。" : "等待参与判断：" + pending),
      row(button("查看聊天设置", () => changeTab("chats")), button("查看决策与回执", () => changeTab("records")))));
    const locations = Object.entries(paths).filter(([key]) => ["dataDir", "room", "workspace", "wechatDir", "configFile"].includes(key));
    if (locations.length) content.append(el("details", { className: "card" }, el("summary", { text: "运行位置" }), ...locations.map(([key, path]) => hint(key + "：" + path))));
  }

  function draftForChat() {
    if (!state.drafts.chats || state.drafts.chats.id !== state.selectedChat) {
      const global = state.selectedChat === "__defaults__";
      const original = clone(global ? state.config.defaults : state.config.chatOverrides?.[state.selectedChat]);
      state.drafts.chats = { id: state.selectedChat, global, original, value: clone(original) };
    }
    return state.drafts.chats;
  }
  function chooseChat(id) {
    if (state.dirty.has("chats") && !window.confirm("切换聊天将放弃当前聊天未保存的修改，是否继续？")) return;
    state.selectedChat = id;
    if (state.chatTests[id]) state.chatTests[id].send = false;
    state.dirty.delete("chats");
    delete state.drafts.chats;
    render();
  }
  function renderChats() {
    content.append(errorCard(["config", "chats", "rooms"]));
    if (!requireConfig()) return;
    const list = chatList();
    const options = [["__defaults__", "全局默认设置"], ...list.map((c) => [c.id, c.name + (c.whitelisted ? "" : " · 未启用")])];
    const picker = select(state.selectedChat, options, chooseChat, { "aria-label": "选择聊天" });
    const addId = input("", () => {}, { placeholder: "群 ID、微信 ID 或 filehelper", "aria-label": "聊天 ID" });
    const addName = input("", () => {}, { placeholder: "备注名（可选）", "aria-label": "聊天备注名" });
    const addBox = card("添加聊天", hint("新聊天先只观察，再由你开启参与；请使用稳定 ID。"), grid(field("聊天 ID", addId), field("备注名", addName)));
    addBox.dataset.form = "add-chat";
    addBox.append(button("添加为只观察", (b) => action("add-chat", b, async () => {
      const id = addId.value.trim();
      if (!id) throw new Error("请先填写聊天 ID。");
      if (state.dirty.has("chats")) throw new Error("请先保存或放弃正在编辑的聊天设置，再添加聊天。");
      const saved = await post("/whitelist", { action: "add", chat: { id, name: addName.value.trim() || id, mode: "observe", trigger: "smart" } });
      await Promise.all([loadResource("chats", "/whitelist"), loadResource("config", "/config"), loadResource("rooms", "/rooms")]);
      state.selectedChat = id;
      delete state.drafts.chats;
      render();
      saveNotice(saved, "已添加为只观察。可在参与方式中开启回复。");
    })));
    content.append(card("", row(field("当前编辑", picker), button("补建聊天会话", (b) => action("sync", b, async () => {
      const result = await post("/rooms/sync");
      await loadResource("rooms", "/rooms");
      render();
      notify("已补建 " + (result.created?.length ?? 0) + " 个会话。");
    })))), addBox);
    const draft = draftForChat();
    const selected = list.find((c) => c.id === draft.id);
    const editBox = card(draft.global ? "所有聊天的默认行为" : selected?.name ?? draft.id);
    editBox.dataset.form = "chat-settings";
    const patch = (path, value) => { set(draft.value, path, value); markDirty("chats"); };
    function enumField(path, title, values, help) {
      const current = get(draft.value, path);
      const inherited = get(state.config.defaults, path);
      const choices = draft.global ? values : [["__inherit__", "跟随全局（" + (values.find(([v]) => String(v) === String(inherited))?.[1] ?? String(inherited ?? "未设置")) + "）"], ...values];
      const value = current === undefined && !draft.global ? "__inherit__" : String(current ?? values[0][0]);
      return field(title, select(value, choices, (v) => patch(path, v === "__inherit__" ? undefined : ["true", "false"].includes(v) ? v === "true" : v)), help);
    }
    function numericField(path, title, min, max, help) {
      const current = get(draft.value, path);
      const inherited = get(state.config.defaults, path);
      const control = number(current ?? inherited ?? min, (v) => patch(path, v), min, max, { disabled: !draft.global && current === undefined });
      const inherit = draft.global ? null : checkbox(current !== undefined, (on) => {
        control.disabled = !on;
        patch(path, on ? Number(control.value) : undefined);
      }, "本聊天单独设置");
      return field(title, el("div", {}, control, inherit), help);
    }
    editBox.append(hint(draft.global ? "未单独覆盖的聊天会使用这里的设置。新聊天仍会先设置为只观察。" : "选择“跟随全局”会删除本聊天的对应覆盖。修改不会影响其他聊天。"));
    if (!draft.global) editBox.append(row(badge("聊天 ID：" + draft.id), badge(selected?.whitelisted ? "已启用接入" : "未在白名单", selected?.whitelisted ? "" : "warn")));
    editBox.append(grid(
      enumField("mode", "参与方式", Object.entries(modeNames), "停用不记录；只观察可记忆但不回复，@ 也不例外。"),
      enumField("participation", "回复策略", [["autonomous", "自主判断"], ["mention", "仅被叫到"], ["all", "每条都回（兼容模式）"]]),
      enumField("activity", "活跃程度", Object.entries(activityNames)),
      enumField("replyStyle", "回复长度", [["brief", "简短自然"], ["normal", "适中"], ["detailed", "充分展开"]]),
      enumField("memoryEnabled", "自动记忆", [["true", "开启"], ["false", "关闭"]]),
      enumField("quietHours.enabled", "夜间免打扰", [["false", "关闭"], ["true", "开启"]]),
      enumField("quietHours.directAllowed", "免打扰期间被明确叫到", [["true", "允许直接对话"], ["false", "完全静默"]])
    ));
    const quiet = el("div", { className: "form-grid" });
    for (const [key, title, type] of [["start", "开始时间", "time"], ["end", "结束时间", "time"], ["timezone", "时区", "text"]]) {
      const path = "quietHours." + key;
      const own = get(draft.value, path);
      const fallback = get(state.config.defaults, path) ?? (key === "timezone" ? "Asia/Shanghai" : "");
      const control = input(own ?? fallback, (v) => patch(path, v), { type, disabled: !draft.global && own === undefined });
      quiet.append(field(title, el("div", {}, control, draft.global ? null : checkbox(own !== undefined, (on) => {
        control.disabled = !on; patch(path, on ? control.value : undefined);
      }, "本聊天单独设置"))));
    }
    editBox.append(quiet, el("details", {}, el("summary", { text: "高级频率和上下文参数" }), grid(
      numericField("autonomy.maxPerHour", "每小时主动插话上限", 0, 60),
      numericField("autonomy.minGapSeconds", "主动插话间隔（秒）", 0, 3600, "直接请求和明确连续追问不受主动间隔限制。"),
      numericField("autonomy.batchMs", "短消息合并窗口（毫秒）", 0, 15000),
      numericField("autonomy.maxBatchMs", "累计合并上限（毫秒）", 0, 30000),
      numericField("autonomy.continuationSeconds", "承接对话窗口（秒）", 0, 600),
      numericField("autonomy.candidateTtlSeconds", "主动回复有效期（秒）", 5, 600),
      numericField("autonomy.judgmentMaxPerHour", "每小时参与判断预算", 0, 600),
      numericField("autonomy.judgmentCooldownSeconds", "参与判断最小间隔（秒）", 0, 300)
    )));
    const save = button("保存聊天设置", (b) => action("save-chat", b, async () => {
      if (!validateControls(editBox)) return;
      const patchValue = diff(draft.original, draft.value);
      const patchBody = draft.global ? { defaults: patchValue } : { chatOverrides: { [draft.id]: patchValue } };
      const result = await saveConfig(patchBody);
      state.dirty.delete("chats");
      delete state.drafts.chats;
      await loadResource("chats", "/whitelist");
      render();
      saveNotice(result);
    }), { className: "button primary", disabled: !draft.global && !selected?.whitelisted });
    editBox.append(row(save, button("放弃未保存修改", () => {
      if (state.dirty.has("chats") && !window.confirm("放弃当前聊天未保存的修改？")) return;
      state.dirty.delete("chats"); delete state.drafts.chats; render();
    })));
    if (!draft.global) {
      editBox.append(row(
        button("全部恢复继承", (b) => action("inherit-chat", b, async () => {
          if (!window.confirm("清除这个聊天的全部专属设置并跟随全局？")) return;
          const result = await saveConfig({ chatOverrides: { [draft.id]: null } });
          state.dirty.delete("chats"); delete state.drafts.chats;
          await loadResource("chats", "/whitelist"); render(); saveNotice(result);
        }), { disabled: !selected?.whitelisted }),
        button("移出白名单", (b) => action("remove-chat", b, async () => {
          if (!window.confirm("移出后停止接收该聊天的新消息。已有会话和记忆仍保留，是否继续？")) return;
          const saved = await post("/whitelist", { action: "remove", chat: { id: draft.id } });
          state.dirty.delete("chats"); delete state.drafts.chats; state.selectedChat = "__defaults__";
          await Promise.all([loadResource("chats", "/whitelist"), loadResource("config", "/config")]);
          render(); saveNotice(saved, "已移出白名单。历史记忆可在记忆页单独管理。");
        }), { className: "button danger", disabled: !selected?.whitelisted }),
        selected?.sessionId ? button("打开 DSH 会话", () => {
          if (window.parent !== window) {
            window.parent.postMessage({ type: "dsh-assist:open-session", sessionId: selected.sessionId }, window.location.origin);
          } else notify("请从 DSH 侧栏打开本页，再使用“打开 DSH 会话”。");
        }) : null
      ));
    }
    content.append(editBox);
    if (!draft.global && selected) content.append(chatTestPanel(selected));
  }

  function chatTestPanel(chat) {
    const test = state.chatTests[chat.id] ?? (state.chatTests[chat.id] = { prompt: "", send: false, history: [], loaded: false, sessionId: chat.sessionId ?? null });
    if (!test.sessionId && chat.sessionId) test.sessionId = chat.sessionId;
    const box = card("会话历史与测试对话");
    box.dataset.form = "chat-test";
    box.append(hint("目标：" + chat.name + "（" + chat.id + "）。测试会调用模型；默认只在此显示回复。"));
    const history = el("div", { className: "chat-history", role: "log", "aria-label": "当前聊天的会话历史" });
    if (!test.history.length) history.append(hint(test.loaded ? "本次没有读到可显示的文本消息。" : "点击刷新历史读取已有 DSH 会话，或在下方开始测试。"));
    for (const message of test.history) history.append(el("div", { className: "chat-bubble " + (message.role === "user" ? "user" : "assistant") }, el("strong", { text: message.role === "user" ? "用户" : "助手" }), el("p", { text: message.text })));
    box.append(history, row(button("刷新会话历史", (b) => action("history:" + chat.id, b, async () => {
      if (!test.sessionId) throw new Error("这个聊天还没有会话。请先补建会话或发送本地测试。 ");
      const page = await api("/page?sessionId=" + encodeURIComponent(test.sessionId) + "&limit=40");
      const records = page.records ?? page.output?.records ?? page.data?.records ?? page.data?.output?.records ?? [];
      test.history = records.map((record) => {
        const event = record.event ?? record;
        const kind = event.type;
        const role = ["user/message", "user"].includes(kind) ? "user" : ["assistant/message", "assistant"].includes(kind) ? "assistant" : null;
        if (!role) return null;
        const value = event.data?.message ?? event.data ?? {};
        const blocks = typeof value === "string" ? value : value.content;
        const text = typeof blocks === "string" ? blocks : Array.isArray(blocks) ? blocks.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n") : "";
        return text ? { role, text, seq: typeof record.seq === "number" ? record.seq : typeof event.seq === "number" ? event.seq : 0 } : null;
      }).filter(Boolean).sort((a, b) => a.seq - b.seq);
      test.loaded = true;
      if (state.tab === "chats" && state.selectedChat === chat.id) render();
      notify("已读取最近的会话文本。此处包含用户和助手消息，不展示工具过程事件。");
    }), { disabled: !test.sessionId })));
    const prompt = textarea(test.prompt, (value) => { test.prompt = value; }, { rows: 3, placeholder: "输入测试内容…", "aria-label": "测试消息" });
    box.append(field("测试消息", prompt), checkbox(test.send, (value) => {
      test.send = value;
      submit.textContent = value ? "生成并排队发送到微信" : "仅在这里测试";
    }, "把回复发送到此微信聊天"), hint("开启发送后，生成的文本或图片会交给微信发件箱；只观察或停用模式仍可能阻止发送。排队不代表已经送达。"));
    const submit = button(test.send ? "生成并排队发送到微信" : "仅在这里测试", (b) => action("dispatch:" + chat.id, b, async () => {
      const text = test.prompt.trim();
      if (!text) throw new Error("请输入测试消息。");
      if (test.send && !chat.whitelisted) throw new Error("该聊天未在白名单中，请先添加并核对参与方式。");
      const result = await post("/dispatch", { conversationId: chat.id, name: chat.name, text, send: test.send }, 190000);
      const reply = result.reply ?? result.text;
      test.history.push({ role: "user", text });
      if (reply) test.history.push({ role: "assistant", text: String(reply) });
      test.sessionId = result.sessionId ?? test.sessionId;
      test.prompt = "";
      test.loaded = true;
      if (state.tab === "chats" && state.selectedChat === chat.id) render();
      const queued = Boolean(result.queued || result.job || result.jobId);
      notify(test.send ? queued ? "回复已生成并排入微信发件箱。送达结果请查看记录页。" : "回复已生成，但未确认排入微信发件箱；请检查聊天模式和记录。" : "本地测试完成，未请求发送到微信。", test.send && !queued);
    }), { className: "button primary" });
    box.append(row(submit));
    return box;
  }

  function validateControls(container) {
    for (const control of container.querySelectorAll("input,select,textarea")) {
      if (!control.disabled && typeof control.checkValidity === "function" && !control.checkValidity()) {
        control.reportValidity?.();
        notify("请修正标出的输入后再保存。", true);
        return false;
      }
    }
    return true;
  }
  function renderPersona() {
    content.append(errorCard(["config"]));
    if (!requireConfig()) return;
    const draft = state.drafts.persona ?? (state.drafts.persona = { persona: clone(state.config.persona), master: clone(state.config.master) });
    const patch = (section, key, value) => { draft[section][key] = value; markDirty("persona"); updatePreview(); };
    const box = card("主助手");
    box.dataset.form = "persona";
    let preview;
    box.append(hint("所有群和私聊使用同一人格；群级设置只调整行为。自动记忆不会重写这里的人设。"), grid(
      field("名称", input(draft.persona.name, (v) => patch("persona", "name", v), { required: true, maxlength: 80 })),
      field("别名", input((draft.persona.aliases ?? []).join("，"), (v) => patch("persona", "aliases", splitList(v))), "逗号分隔；识别到别名后仍结合上下文判断。"),
      field("性格", input(draft.persona.personality, (v) => patch("persona", "personality", v))),
      field("表达方式", input(draft.persona.style, (v) => patch("persona", "style", v))),
      field("幽默程度", input(draft.persona.humor, (v) => patch("persona", "humor", v))),
      field("主人显示名", input(draft.master.name, (v) => patch("master", "name", v))),
      field("主人稳定账号 ID", input(draft.master.id, (v) => patch("master", "id", v)), "用账号 ID 绑定身份，昵称只用于显示。")
    ), field("身份", textarea(draft.persona.identity, (v) => patch("persona", "identity", v))),
    field("补充规则", textarea(draft.persona.extra, (v) => patch("persona", "extra", v), { rows: 6 })));
    preview = el("pre", { className: "preview" });
    function updatePreview() {
      if (!preview) return;
      const p = draft.persona;
      preview.textContent = [
        "名称：" + (p.name || "未设置"), "身份：" + (p.identity || "未设置"),
        "性格：" + (p.personality || "未设置"), "表达：" + (p.style || "未设置"),
        "幽默：" + (p.humor || "未设置"), "补充规则：" + (p.extra || "无"),
      ].join("\n");
    }
    updatePreview();
    box.append(el("details", { open: true }, el("summary", { text: "当前表单预览" }), hint("展示这里编辑的人设字段。最终上下文还包含宿主人设、聊天策略和允许使用的记忆；此处不冒充完整运行提示词。"), preview));
    box.append(row(button("保存助手设置", (b) => action("save-persona", b, async () => {
      if (!validateControls(box)) return;
      const result = await saveConfig({ persona: draft.persona, master: draft.master });
      state.dirty.delete("persona"); delete state.drafts.persona; render(); saveNotice(result);
    }), { className: "button primary" }), button("放弃未保存修改", () => {
      if (state.dirty.has("persona") && !window.confirm("放弃未保存的人设修改？")) return;
      state.dirty.delete("persona"); delete state.drafts.persona; render();
    })));
    content.append(box);
  }

  function scopeLabel(scope) {
    if (typeof scope === "string") return scope;
    if (scope?.type === "private") return "主人私有";
    if (scope?.type === "shared") return "明确共享";
    if (scope?.type === "conversation") return "指定聊天：" + (scope.conversationIds?.join("、") ?? scope.conversationId ?? "未设置");
    return "范围未知";
  }
  function chooseMemory(entry) {
    if (state.dirty.has("memory") && !window.confirm("放弃未保存的记忆修改？")) return;
    state.dirty.delete("memory");
    state.selectedMemory = entry?.id ?? "__new__";
    state.drafts.memory = entry ? clone(entry) : { subjectId: "", subjectName: "", kind: "fact", content: "", scope: { type: "private" }, status: "active", origin: "manual", pinned: false, sourceMessageIds: [] };
    render();
  }
  function renderMemory() {
    content.append(errorCard(["memories"]));
    const search = input(state.memoryQuery, (v) => { state.memoryQuery = v; renderMemoryList(listNode); }, { placeholder: "搜索人物或记忆正文", "aria-label": "搜索记忆" });
    const scopeFilter = select(state.memoryScope, [["", "所有范围"], ["private", "主人私有"], ["conversation", "指定聊天"], ["shared", "明确共享"], ["pending", "待确认"]], (v) => { state.memoryScope = v; renderMemoryList(listNode); });
    const listNode = el("div", { className: "memory-list" });
    content.append(card("", row(search, scopeFilter, button("新增记忆", () => chooseMemory(null), { className: "button primary" }), button("刷新记忆", (b) => action("memory-refresh", b, async () => {
      if (state.dirty.has("memory") && !window.confirm("刷新将放弃未保存的记忆修改，是否继续？")) return;
      const ok = await loadResource("memories", "/memories");
      if (!ok) throw new Error(state.errors.memories);
      state.dirty.delete("memory"); delete state.drafts.memory; state.selectedMemory = null; render(); notify("记忆已刷新。");
    })), button("立即整理新消息", (b) => action("profile", b, async () => {
      const result = await post("/profile/update", {}, 190000);
      const refreshed = await loadResource("memories", "/memories");
      render();
      if (!refreshed) notify("整理已完成，但记忆列表刷新失败；请手动刷新查看。", true);
      else notify(result.skipped || result.reason === "nothing" ? "没有需要整理的新消息。" : result.reason === "busy" ? "已有整理任务正在运行。" : result.merged === false ? "本次没有合并新的记忆，详见记录页。" : "整理已完成，记忆列表已刷新。" + (result.pending ? " 还有 " + result.pending + " 条消息等待后续整理。" : ""));
    }))), hint("自动提取有来源的信息；人工修改后保留你的版本。删除记忆与删除微信原始消息是不同操作。")));
    const layout = el("div", { className: "memory-layout" }, listNode);
    renderMemoryList(listNode);
    if (state.drafts.memory) layout.append(memoryEditor());
    else layout.append(card("选择一条记忆", hint("可查看来源、纠正内容与主体、调整可用范围，或固定、删除。")));
    content.append(layout);
  }
  function renderMemoryList(node) {
    node.replaceChildren();
    const q = state.memoryQuery.trim().toLowerCase();
    const rows = state.memories.filter((entry) => {
      if (entry.status === "deleted") return false;
      if (state.memoryScope === "pending" && entry.status !== "pending") return false;
      if (state.memoryScope && state.memoryScope !== "pending" && entry.scope?.type !== state.memoryScope) return false;
      return !q || [entry.subjectName, entry.subjectId, entry.content].some((text) => String(text ?? "").toLowerCase().includes(q));
    }).sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    if (!rows.length) node.append(card("", hint(state.errors.memories ? "记忆列表读取失败，请重试。" : "没有符合条件的记忆。")));
    for (const entry of rows) {
      const item = card("", row(el("strong", { text: entry.subjectName || entry.subjectId || "未标明主体" }), badge(statusNames[entry.status] ?? entry.status ?? "未标状态"), entry.pinned ? badge("固定") : null),
        el("p", { className: "memory-content", text: entry.content }),
        hint(scopeLabel(entry.scope)), hint((entry.origin === "manual" ? "人工" : "自动") + " · " + time(entry.updatedAt)),
        button("查看与编辑", () => chooseMemory(entry)));
      if (entry.id === state.selectedMemory) item.classList.add("selected");
      node.append(item);
    }
  }
  function memoryEditor() {
    const draft = state.drafts.memory;
    const box = card(draft.id ? "编辑记忆" : "新增记忆");
    box.dataset.form = "memory-editor";
    const patch = (key, value) => { draft[key] = value; markDirty("memory"); };
    const scopeIds = (draft.scope?.conversationIds ?? (draft.scope?.conversationId ? [draft.scope.conversationId] : [])).join("，");
    const scopeInput = input(scopeIds, (value) => {
      const ids = splitList(value);
      draft.scope = ids.length > 1 ? { type: "conversation", conversationIds: ids } : { type: "conversation", conversationId: ids[0] ?? "" };
      markDirty("memory");
    }, { placeholder: "聊天 ID；多个以逗号分隔", disabled: draft.scope?.type !== "conversation" });
    const scopeSelect = select(draft.scope?.type ?? "private", [["private", "主人私有"], ["conversation", "指定聊天"], ["shared", "明确共享"]], (value) => {
      draft.scope = value === "conversation" ? { type: value, conversationId: splitList(scopeInput.value)[0] ?? "" } : { type: value };
      scopeInput.disabled = value !== "conversation";
      markDirty("memory");
    });
    box.append(grid(
      field("主体 ID", input(draft.subjectId, (v) => patch("subjectId", v), { required: true })),
      field("显示名", input(draft.subjectName, (v) => patch("subjectName", v))),
      field("类型", select(draft.kind ?? "fact", [["fact", "事实"], ["profile", "人物档案"], ["preference", "偏好"], ["relationship", "关系"], ["event", "事件"], ["task", "事项"], ["style", "表达习惯"], ["alias", "称呼"], ["topic", "话题"]], (v) => patch("kind", v))),
      field("状态", select(draft.status ?? "active", [["active", "生效"], ["pending", "待确认"], ["superseded", "已被替代"]], (v) => patch("status", v)))
    ), field("记忆内容", textarea(draft.content, (v) => patch("content", v), { required: true, rows: 6 })),
    grid(field("使用范围", scopeSelect), field("可使用这条记忆的聊天", scopeInput)),
    checkbox(draft.pinned, (v) => patch("pinned", v), "固定这条记忆"),
    hint("人工纠正不会被后台提取静默改回。固定状态和使用范围会随条目保存。"));
    const sources = draft.sourceMessageIds ?? [];
    const evidence = el("details", { open: true }, el("summary", { text: "来源与版本" }),
      hint("条目版本：" + (draft.revision ?? "新条目") + " · 来源时间：" + time(draft.sourceAt)),
      sources.length ? el("ul", { className: "sources" }, ...sources.map((id) => el("li", { text: String(id) }))) : hint("没有原消息引用；手动录入的条目可以没有来源消息。"),
      hint("接口未提供原文时这里只展示消息 ID，不编造聊天内容。"),
      draft.updatedAt ? hint("最近修改：" + time(draft.updatedAt)) : null
    );
    box.append(evidence, row(button("保存记忆", (b) => action("save-memory", b, async () => {
      if (!validateControls(box)) return;
      if (!draft.subjectId?.trim() || !draft.content?.trim()) throw new Error("主体 ID 与记忆内容不能为空。");
      if (draft.scope?.type === "conversation" && !draft.scope.conversationId && !draft.scope.conversationIds?.length) throw new Error("指定聊天范围需要填写聊天 ID。");
      const entry = { ...clone(draft), subjectId: draft.subjectId.trim(), content: draft.content.trim(), origin: "manual" };
      const body = { entry, ...(draft.id ? { expectedRevision: draft.revision } : {}) };
      const result = await post("/memories", body);
      state.dirty.delete("memory");
      const ok = await loadResource("memories", "/memories");
      if (!ok) {
        delete state.drafts.memory; state.selectedMemory = null; render();
        notify("记忆已保存，但列表刷新失败；请手动刷新查看。", true);
        return;
      }
      const savedId = result.entry?.id ?? result.id ?? draft.id;
      const saved = state.memories.find((entry) => entry.id === savedId);
      state.drafts.memory = saved ? clone(saved) : null;
      state.selectedMemory = savedId ?? null;
      render(); notify("记忆已保存。");
    }), { className: "button primary" }),
    draft.id ? button("删除记忆", (b) => action("delete-memory", b, async () => {
      if (!window.confirm("删除这条记忆？后续检索将停止使用；微信原始聊天不会因此删除。")) return;
      await api("/memories", { method: "DELETE", body: JSON.stringify({ id: draft.id, expectedRevision: draft.revision }) });
      state.dirty.delete("memory"); delete state.drafts.memory; state.selectedMemory = null;
      await loadResource("memories", "/memories"); render(); notify("记忆已删除。");
    }), { className: "button danger" }) : null,
    button("关闭编辑", () => {
      if (state.dirty.has("memory") && !window.confirm("放弃未保存的记忆修改？")) return;
      state.dirty.delete("memory"); delete state.drafts.memory; state.selectedMemory = null; render();
    })));
    return box;
  }

  function renderAbilities() {
    content.append(errorCard(["config", "models"]));
    if (!requireConfig()) return;
    const draft = state.drafts.abilities ?? (state.drafts.abilities = { router: clone(state.config.router), tools: clone(state.config.tools), memory: clone(state.config.memory), media: clone(state.config.media) });
    const dirty = () => markDirty("abilities");
    const box = card("模型用途");
    box.dataset.form = "abilities";
    box.append(field("回答模型选择方式", select(draft.router.enabled === false ? "fixed" : "auto", [["auto", "按任务自动选择"], ["fixed", "固定使用普通回复模型"]], (v) => { draft.router.enabled = v === "auto"; dirty(); })), hint("关闭自动路由后，始终使用普通回复模型；留空使用宿主默认。"), hint("模型清单读取自 DSH。未出现在目录中的现有配置会保留并标出，不自动替你更换。"));
    const modelGrid = el("div", { className: "model-grid" });
    for (const [key, title, explain] of [
      ["light", "普通回复", "固定模式始终使用这里选定的模型；留空使用宿主默认。"],
      ["medium", "中等任务", "用于普通任务和需要一定推理的回答。"],
      ["heavy", "复杂任务", "用于复杂推理；超时与回退结果在记录页查看。"],
      ["decision", "参与判断", "只做参与决策，不调用工具或直接发消息。"],
      ["memory", "记忆整理", "提取结构化事实，与群聊回答分开。"],
    ]) {
      const selection = clone(draft.router[key]);
      draft.router[key] = selection;
      const providers = [["", "使用默认配置"], ...state.models.map((p) => [p.id, p.name ?? p.id])];
      const provider = select(selection.provider ?? "", providers, (v) => {
        selection.provider = v; selection.model = ""; selection.reasoningEffort = ""; dirty(); refillModels();
      }, { "aria-label": title + "提供商" });
      const model = el("select", { "aria-label": title + "模型" });
      const effort = el("select", { "aria-label": title + "推理强度" });
      const warning = hint("");
      function options(node, choices, current) {
        node.replaceChildren();
        for (const [value, label] of choices) node.append(el("option", { value, text: label }));
        if (current && !choices.some(([value]) => value === current)) node.append(el("option", { value: current, text: current + "（目录未列出）" }));
        node.value = current ?? "";
      }
      function models() { return state.models.find((p) => p.id === selection.provider)?.models ?? []; }
      function refillEfforts() {
        const chosen = models().find((m) => m.id === selection.model);
        const efforts = Array.isArray(chosen?.reasoning) ? chosen.reasoning : [];
        options(effort, [["", "跟随模型默认"], ...efforts.map((e) => [typeof e === "string" ? e : e.id, typeof e === "string" ? e : e.id])], selection.reasoningEffort);
        warning.textContent = selection.model && !chosen ? "该模型当前未在 DSH 目录中列出，保存前请核对提供商。" : "";
      }
      function refillModels() {
        options(model, [["", selection.provider ? "请选择模型" : "使用默认配置"], ...models().map((m) => [m.id, m.name ? m.name + " · " + m.id : m.id])], selection.model);
        refillEfforts();
      }
      model.addEventListener("change", () => { selection.model = model.value; selection.reasoningEffort = ""; dirty(); refillEfforts(); });
      effort.addEventListener("change", () => { selection.reasoningEffort = effort.value; dirty(); });
      refillModels();
      modelGrid.append(card(title, hint(explain), field("提供商", provider), field("模型", model), field("推理强度", effort), warning));
    }
    box.append(modelGrid);
    const tools = card("图片能力", checkbox(draft.tools.imageRead !== false, (v) => { draft.tools.imageRead = v; dirty(); }, "允许识图"),
      checkbox(draft.tools.imageGenerate !== false, (v) => { draft.tools.imageGenerate = v; dirty(); }, "允许生图"),
      grid(field("生图模型", textarea((draft.router.imageModels ?? []).join("\n"), (v) => { draft.router.imageModels = splitList(v); dirty(); }), "每行一个模型 ID，按顺序尝试。"),
      field("识图模型", textarea((draft.router.visionModels ?? []).join("\n"), (v) => { draft.router.visionModels = splitList(v); dirty(); }), "每行一个模型 ID，按顺序尝试。")),
      hint("图片生成成功与微信送达分别记录。此处只配置已经安装的工具，不会自动安装插件。"));
    box.append(tools);
    if (state.config.memory) box.append(el("details", {}, el("summary", { text: "记忆整理节奏" }), grid(
      field("积累多少条消息后整理", number(draft.memory.updateEvery, (v) => { draft.memory.updateEvery = v; dirty(); }, 1, 1000)),
      field("有新消息时的检查间隔（分钟）", number(draft.memory.intervalMinutes, (v) => { draft.memory.intervalMinutes = v; dirty(); }, 1, 120)),
      field("每批最多处理的消息数", number(draft.memory.batchSize, (v) => { draft.memory.batchSize = v; dirty(); }, 1, 100))
    ), hint("无新消息不调用整理模型。保存失败或模型未返回有效内容时，待处理消息应保留。")));
    if (state.config.media) box.append(el("details", {}, el("summary", { text: "媒体调用时间" }), field("一次媒体任务的总超时（毫秒）", number(draft.media.totalTimeoutMs, (v) => { draft.media.totalTimeoutMs = v; dirty(); }, 1000, 120000)), hint("这是多模型尝试共享的总预算；实际结果查看工具与投递记录。")));
    const thresholds = draft.router.thresholds ?? (draft.router.thresholds = {});
    box.append(el("details", {}, el("summary", { text: "高级路由参数" }), hint("长度和关键词是任务路由的辅助条件。"),
      grid(field("中档字符数门槛", number(thresholds.mediumChars ?? 80, (v) => { thresholds.mediumChars = v; dirty(); }, 0, 100000)),
      field("重档字符数门槛", number(thresholds.heavyChars ?? 240, (v) => { thresholds.heavyChars = v; dirty(); }, 0, 100000))),
      grid(field("中档关键词", textarea((draft.router.mediumKeywords ?? []).join("，"), (v) => { draft.router.mediumKeywords = splitList(v); dirty(); })),
      field("重档关键词", textarea((draft.router.heavyKeywords ?? []).join("，"), (v) => { draft.router.heavyKeywords = splitList(v); dirty(); })))
    ));
    box.append(row(button("保存能力设置", (b) => action("save-abilities", b, async () => {
      if (!validateControls(box)) return;
      if (Number(thresholds.heavyChars) < Number(thresholds.mediumChars)) throw new Error("重档字符数门槛不能小于中档。");
      for (const [key, value] of Object.entries(draft.router)) {
        if (["light", "medium", "heavy", "decision", "memory"].includes(key) && Boolean(value.provider) !== Boolean(value.model)) throw new Error("模型用途“" + key + "”的提供商和模型需要一起选择。");
      }
      const result = await saveConfig({ router: draft.router, tools: draft.tools, ...(state.config.memory ? { memory: draft.memory } : {}), ...(state.config.media ? { media: draft.media } : {}) });
      state.dirty.delete("abilities"); delete state.drafts.abilities; render(); saveNotice(result);
    }), { className: "button primary" }), button("放弃未保存修改", () => {
      if (state.dirty.has("abilities") && !window.confirm("放弃未保存的模型和工具设置？")) return;
      state.dirty.delete("abilities"); delete state.drafts.abilities; render();
    })));
    content.append(box);
  }

  function renderRecords() {
    content.append(errorCard(["records"]));
    const types = [...new Set(state.records.map((r) => String(r.type ?? r.event ?? "未分类")))];
    const filter = select(state.recordType, [["", "所有记录"], ...types.map((type) => [type, type])], (v) => { state.recordType = v; render(); });
    content.append(card("", row(filter, button("刷新记录", (b) => action("records", b, async () => {
      const ok = await loadResource("records", "/records"); render();
      if (!ok) throw new Error(state.errors.records);
      notify("记录已刷新。");
    }))), hint("显示参与决定、记忆变更、工具和投递状态。模型思维过程不会在这里展示。费用没有来源时不估造。")));
    const records = state.records.filter((r) => !state.recordType || String(r.type ?? r.event ?? "未分类") === state.recordType)
      .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    if (!records.length) content.append(card("", hint(state.errors.records ? "读取失败，请刷新重试。" : "暂无匹配记录。")));
    const reasonNames = {
      "direct": "明确请求", "continuation": "承接对话", "cooldown": "主动间隔未到",
      "already-answered": "已经有人回答", "not-addressed": "对话对象是别人",
      "quiet-hours": "免打扰期间", "observe": "只观察", "disabled": "聊天停用",
      "stale": "内容已过时", "budget": "判断预算已用完", "paused": "主动参与已暂停",
    };
    for (const record of records.slice(0, 300)) {
      const details = el("details", { className: "record card" }, el("summary", {},
        row(badge(record.type ?? record.event ?? "未分类"), el("time", { text: time(record.at) })),
        el("p", { text: reasonNames[record.reason] ?? record.reason ?? "查看详情" }),
        record.chatId ? hint("聊天：" + record.chatId) : null
      ));
      details.append(el("pre", { className: "preview", text: JSON.stringify(record.details ?? record, null, 2) }));
      content.append(details);
    }
    if (records.length > 300) content.append(hint("本页显示最近 300 条；详细历史以宿主保存记录为准。"));
  }

  nav = el("nav", { className: "nav", "aria-label": "全向助手设置导航" });
  for (const [id, name] of tabs) {
    nav.append(el("button", { type: "button", dataset: { tab: id }, onclick: () => changeTab(id) },
      el("span", { text: name }), el("span", { className: "nav-dot", text: "●", hidden: true, "aria-label": "未保存" })));
  }
  content = el("main", { className: "content", id: "main" });
  noticeBox = el("div", { className: "notice", role: "status", hidden: true });
  revisionLabel = el("span", { className: "revision", text: "正在连接" });
  dirtyLabel = el("span", { className: "dirty-label" });
  pauseButton = button("暂停主动参与", (b) => action("pause", b, async () => {
    const result = await saveConfig({ runtime: { paused: !state.config.runtime?.paused } });
    render();
    saveNotice(result, state.config.runtime?.paused ? "已暂停主动参与；直接对话仍按聊天策略处理。" : "已恢复主动参与。");
  }));
  const refreshButton = button("刷新", (b) => refreshAll(b), { className: "button subtle" });
  root.replaceChildren(el("header", { className: "topbar" },
    el("div", { className: "brand" }, el("strong", { text: "全向助手" }), el("span", { text: "一个助手，记得人和事" })),
    row(dirtyLabel, revisionLabel, pauseButton, refreshButton)), noticeBox,
    el("div", { className: "shell" }, nav, content));
  window.addEventListener("beforeunload", (event) => {
    if (state.dirty.size) { event.preventDefault(); event.returnValue = ""; }
  });
  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent) return;
    if (event.data?.type === "dsh-assist:session-error") notify(String(event.data.message ?? "无法打开会话"), true);
  });
  render();
  refreshAll(null, true);
  // Exposed only for local deterministic UI tests, never attached to window.
  return { state, api, refreshAll, render, changeTab, chooseMemory };
}

const PAGE = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<meta name="color-scheme" content="light dark"><title>全向助手 · 控制台</title>',
  '<style>',
  ':root{color-scheme:dark;--bg:#101318;--surface:#191e26;--surface2:#222a35;--text:#edf0f5;--muted:#a6afbe;--line:#343d4b;--brand:#91b8ff;--accent:#244d87;--danger:#ffaba9;--warn:#edc78b}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,"Microsoft YaHei",sans-serif}button,input,select,textarea{font:inherit}button{cursor:pointer}button:disabled{cursor:wait;opacity:.55}input,select,textarea{width:100%;max-width:100%;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);padding:9px 10px;min-height:38px}textarea{resize:vertical}input[type=checkbox]{width:17px;height:17px;min-height:0;flex:0 0 auto;accent-color:var(--brand)}input:disabled,select:disabled{opacity:.6}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:2px solid var(--brand);outline-offset:3px}h1,h2,p{margin-top:0}h1{font-size:22px;margin-bottom:3px}h2{font-size:15px;margin-bottom:12px}p{margin-bottom:10px}.topbar{position:sticky;top:0;z-index:4;display:flex;align-items:center;justify-content:space-between;gap:15px;padding:15px 22px;background:var(--bg);border-bottom:1px solid var(--line)}.brand{display:flex;flex-direction:column;white-space:nowrap}.brand strong{font-size:17px}.brand span,.revision{font-size:12px;color:var(--muted)}.shell{display:grid;grid-template-columns:140px minmax(0,1fr);max-width:1280px;margin:auto}.nav{position:sticky;top:85px;align-self:start;padding:24px 12px;display:flex;flex-direction:column;gap:5px}.nav button{padding:11px 13px;display:flex;justify-content:space-between;gap:7px;border:0;border-radius:8px;background:transparent;color:var(--muted);text-align:left}.nav button.active{background:var(--accent);color:var(--text)}.nav-dot{color:var(--warn);font-size:10px}.content{min-width:0;padding:24px;display:flex;flex-direction:column;gap:16px}.page-heading .hint{margin:0}.card{min-width:0;border:1px solid var(--line);border-radius:12px;background:var(--surface);padding:17px}.card .card{background:var(--bg)}.row{display:flex;flex-wrap:wrap;align-items:center;gap:9px}.row>.field{flex:1 1 230px;margin:0}.row>input{flex:1 1 200px;width:auto}.row>select{flex:1 1 150px;width:auto}.row .button{flex-shrink:0}.button{border:1px solid var(--line);border-radius:8px;background:var(--surface2);color:var(--text);padding:8px 12px;min-height:37px}.button.primary{background:var(--accent);border-color:var(--brand)}.button.danger{color:var(--danger)}.button.subtle{background:transparent}.plain{border:0;background:transparent;color:inherit;padding:4px}.hint{font-size:12px;color:var(--muted);margin:6px 0 10px;white-space:pre-wrap;overflow-wrap:anywhere}.field{display:flex;flex-direction:column;min-width:0;margin:0 0 15px;gap:6px}.field-label{font-size:13px;font-weight:600}.field .hint{margin:0}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 17px}.check{display:flex;align-items:center;gap:8px;margin:10px 0;font-size:13px}.metric-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.metric-grid .card{padding:15px}.metric{font-size:23px}.badge{display:inline-block;border:1px solid var(--line);border-radius:6px;padding:2px 7px;font-size:11px;color:var(--muted);overflow-wrap:anywhere}.badge.warn{color:var(--warn)}.notice{display:flex;justify-content:space-between;align-items:start;gap:12px;padding:12px 22px;background:#19352c;color:#c2edce;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.notice.error{background:#422327;color:#ffd5d5}.notice[hidden],[hidden]{display:none!important}.error-text{color:var(--danger);overflow-wrap:anywhere}.dirty-label{color:var(--warn);font-size:12px}.memory-layout{display:grid;grid-template-columns:minmax(220px,.8fr) minmax(260px,1.2fr);gap:16px;align-items:start}.memory-list{display:flex;flex-direction:column;gap:10px;max-height:76vh;overflow:auto}.memory-content{white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 0}.selected{border-color:var(--brand)}.model-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:12px 0 18px}.model-grid .field{margin-bottom:10px}.preview{font:12px/1.7 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:380px;overflow:auto;background:var(--bg);border-radius:8px;padding:12px;color:var(--text)}.sources{font-size:12px;color:var(--muted);overflow-wrap:anywhere;padding-left:22px}details{margin:10px 0}summary{cursor:pointer;font-weight:600;padding:5px 0}details[open]>summary{margin-bottom:12px}.record{margin:0}.record summary p{margin:8px 0 0}.record time{font-size:12px;color:var(--muted)}',
  '.chat-history{max-height:350px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:10px}.chat-bubble{padding:10px 12px;border-radius:8px;background:var(--surface2);margin:8px 0;overflow-wrap:anywhere}.chat-bubble.user{border-left:3px solid var(--brand)}.chat-bubble strong{font-size:11px;color:var(--muted)}.chat-bubble p{white-space:pre-wrap;margin:5px 0 0}',
  '@media(prefers-color-scheme:light){:root{color-scheme:light;--bg:#f6f7fa;--surface:#fff;--surface2:#f0f3f8;--text:#1c2636;--muted:#657186;--line:#dce2eb;--brand:#426fc0;--accent:#e8effc;--danger:#b53b37;--warn:#91601a}.notice{background:#edf8ef;color:#246a35}.notice.error{background:#fff0ef;color:#9f302b}}',
  '@media(max-width:840px){.topbar{padding:12px 15px;align-items:start;flex-wrap:wrap}.shell{grid-template-columns:1fr}.nav{position:sticky;top:0;z-index:3;flex-direction:row;overflow-x:auto;padding:8px 10px;background:var(--bg);border-bottom:1px solid var(--line)}.nav button{flex:0 0 auto;padding:9px 13px}.content{padding:18px 14px}.metric-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.memory-layout{grid-template-columns:1fr}.memory-list{max-height:42vh}.revision{display:none}.topbar{position:static}}',
  '@media(max-width:500px){.form-grid,.model-grid{grid-template-columns:1fr}.card{padding:14px}.topbar .row{width:100%}.topbar .row .button{flex:1}.topbar .dirty-label{flex-basis:100%}.metric{font-size:20px}.brand span{white-space:normal}.notice{padding:12px 14px}.row .button{white-space:normal}.nav{gap:2px}.nav button{padding:9px 11px}}',
  '</style></head><body><div id="app"><p>正在连接全向助手…</p></div><!--APP--></body></html>',
].join("\n");

export const SETTINGS_HTML = PAGE.replace("<!--APP-->", "<script>(" + mountAssistUI.toString() + ")(document,window);</script>");

