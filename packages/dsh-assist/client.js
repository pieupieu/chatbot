window.__ModuleLoader__.load({
  id: "dsh-assist",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;

    const C = {
      text: "var(--dsw-alias-label-primary)",
      dim: "var(--dsw-alias-label-secondary)",
      border: "var(--dsw-alias-border-l1)",
      borderStrong: "var(--dsw-alias-border-l2)",
      card: "var(--dsw-alias-bg-layer-1)",
      card2: "var(--dsw-alias-bg-layer-2)",
      brand: "var(--dsw-alias-brand-primary)",
      ok: "var(--dsw-alias-state-success-primary)",
      warn: "var(--dsw-alias-state-warn-primary)",
      err: "var(--dsw-alias-state-error-primary)",
    };

    async function api(path, init) {
      const res = await fetch(`/dsh-assist${path}`, { cache: "no-store", ...(init ?? {}) });
      return res.json();
    }

    const box = { border: `1px solid ${C.border}`, borderRadius: 10, padding: 12, background: C.card };
    const labelStyle = { fontSize: 12, color: C.dim, marginBottom: 4, display: "block" };
    const inputStyle = {
      width: "100%",
      boxSizing: "border-box",
      background: C.card2,
      color: C.text,
      border: `1px solid ${C.border}`,
      borderRadius: 8,
      padding: "6px 8px",
      fontSize: 13,
      outline: "none",
    };
    const selectStyle = { ...inputStyle, width: "auto", minWidth: 220 };
    const btnStyle = (primary) => ({
      border: `1px solid ${primary ? C.brand : C.borderStrong}`,
      background: primary ? C.brand : "transparent",
      color: primary ? "var(--dsw-alias-bg-base)" : C.text,
      borderRadius: 8,
      padding: "5px 12px",
      fontSize: 12,
      cursor: "pointer",
    });
    const tagStyle = (tone) => ({
      fontSize: 11,
      padding: "1px 6px",
      borderRadius: 999,
      border: `1px solid ${tone === "warn" ? C.warn : tone === "err" ? C.err : C.border}`,
      color: tone === "warn" ? C.warn : tone === "err" ? C.err : C.dim,
      whiteSpace: "nowrap",
    });

    function Field(props) {
      return h("div", { style: { marginBottom: 10 } }, h("span", { style: labelStyle }, props.label), props.children);
    }

    function Select(props) {
      return h("select", { style: inputStyle, value: props.value, onChange: props.onChange }, props.options);
    }

    function ModelPicker(props) {
      const catalog = props.catalog;
      const value = props.value?.model ? `${props.value.provider}::${props.value.model}::${props.value.reasoningEffort ?? ""}` : "";
      const options = [];
      for (const provider of catalog ?? []) {
        for (const model of provider.models ?? []) {
          const efforts = model.reasoning?.length ? model.reasoning : [null];
          for (const effort of efforts) {
            options.push(
              h("option", { key: `${provider.id}::${model.id}::${effort ?? ""}`, value: `${provider.id}::${model.id}::${effort ?? ""}` }, `${model.name}${effort ? ` · ${effort}` : ""}`),
            );
          }
        }
      }
      return Select({
        value,
        options,
        onChange: (event) => {
          const [provider, model, reasoningEffort] = event.target.value.split("::");
          props.onChange({ provider, model, reasoningEffort: reasoningEffort || undefined });
        },
      });
    }

    function RoomsTab(props) {
      const [rooms, setRooms] = useState([]);
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState("");
      const refresh = useCallback(async () => {
        const data = await api("/rooms");
        if (data?.ok) setRooms(data.rooms ?? []);
        else setMsg(data?.error ?? "读取失败");
      }, []);
      useEffect(() => {
        refresh();
      }, [refresh]);
      const sync = async () => {
        setBusy(true);
        try {
          const data = await api("/rooms/sync", { method: "POST" });
          setMsg(data?.ok ? `已补建 ${data.created?.length ?? 0} 个聊天框` : data?.error ?? "同步失败");
          await refresh();
        } finally {
          setBusy(false);
        }
      };
      return h(
        "div",
        null,
        h(
          "div",
          { style: { display: "flex", gap: 8, alignItems: "center", marginBottom: 10 } },
          h("button", { style: btnStyle(false), onClick: sync, disabled: busy }, busy ? "同步中…" : "补建白名单聊天框"),
          h("span", { style: { fontSize: 12, color: C.dim } }, msg),
        ),
        rooms.length === 0
          ? h("div", { style: { ...box, color: C.dim, fontSize: 13 } }, "还没有聊天框。白名单里的群/人收到第一条消息时自动创建；也可以点上面的按钮立即补建。")
          : h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 8 } },
              rooms.map((room) =>
                h(
                  "div",
                  { key: room.chatId, style: { ...box, display: "flex", gap: 10, alignItems: "center" } },
                  h(
                    "div",
                    { style: { flex: 1, minWidth: 0 } },
                    h("div", { style: { fontSize: 13, color: C.text, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, room.title),
                    h("div", { style: { fontSize: 11, color: C.dim, marginTop: 2 } }, room.chatId),
                  ),
                  room.kind === "group" ? h("span", { style: tagStyle() }, "群") : h("span", { style: tagStyle() }, "私聊"),
                  room.mode ? h("span", { style: tagStyle(room.mode === "observe" ? "warn" : null) }, room.mode === "observe" ? "只看" : "可回") : null,
                  room.trigger === "smart" ? h("span", { style: tagStyle() }, "智能插话") : null,
                  room.whitelisted ? null : h("span", { style: tagStyle("err") }, "未在白名单"),
                  h(
                    "button",
                    {
                      style: btnStyle(true),
                      onClick: () => {
                        try {
                          props.openSession?.({ kind: "session", sessionId: room.sessionId });
                        } catch (err) {
                          setMsg(String(err?.message ?? err));
                        }
                      },
                    },
                    "打开",
                  ),
                ),
              ),
            ),
        h("div", { style: { fontSize: 11, color: C.dim, marginTop: 10 } }, "聊天框是 DSH 会话：每个群/人一个，回复会记在里面，侧栏也能直接点开。"),
      );
    }

    function MemoryTab() {
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState("");
      const load = useCallback(async () => {
        const res = await api("/whitelist");
        if (res?.ok) setData(res);
        else setMsg(res?.error ?? "读取失败");
      }, []);
      useEffect(() => {
        load();
      }, [load]);
      if (!data) return h("div", { style: { color: C.dim, fontSize: 13 } }, "读取配置中…");
      const settings = data.settings ?? {};
      const master = settings.master ?? {};
      const interject = settings.interject ?? {};
      const memory = settings.memory ?? {};
      const patchSettings = (patch) => setData((prev) => ({ ...prev, settings: { ...(prev.settings ?? {}), ...patch } }));
      const patchMaster = (patch) => patchSettings({ master: { ...master, ...patch } });
      const patchInterject = (patch) => patchSettings({ interject: { ...interject, ...patch } });
      const patchMemory = (patch) => patchSettings({ memory: { ...memory, ...patch } });
      const groups = (data.chats ?? []).filter((chat) => String(chat.id ?? "").endsWith("@chatroom"));
      const save = async () => {
        setBusy(true);
        try {
          const res = await api("/whitelist", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "settings", settings: { master: data.settings?.master, interject: data.settings?.interject, memory: data.settings?.memory } }),
          });
          setMsg(res?.ok ? "已保存，下一次判断生效" : res?.error ?? "保存失败");
          if (res?.ok) await load();
        } finally {
          setBusy(false);
        }
      };
      const triggerSave = async (chat, trigger) => {
        setBusy(true);
        try {
          const res = await api("/whitelist", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "update", chat: { id: chat.id, mode: chat.mode ?? "reply", trigger } }),
          });
          setMsg(res?.ok ? `已保存：${chat.name ?? chat.id} → ${trigger}` : res?.error ?? "保存失败");
          if (res?.ok) await load();
        } finally {
          setBusy(false);
        }
      };
      const triggerText = (value) => (value === "smart" ? "智能插话（@ 必答，关键词按频率）" : value === "mention" ? "仅被 @ 才回" : "每条都回");
      return h(
        "div",
        null,
        h(
          "div",
          { style: { ...box } },
          h("div", { style: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 8 } }, "主人"),
          h(Field, { label: "主人称呼（在群里认人用）" }, h("input", {
            type: "text",
            style: inputStyle,
            value: master.name ?? "蒲璟泽",
            onChange: (event) => patchMaster({ name: event.target.value }),
          })),
          h(Field, { label: "主人微信 id" }, h("input", {
            type: "text",
            style: inputStyle,
            value: master.id ?? "wxid_n2our3f9flkq22",
            onChange: (event) => patchMaster({ id: event.target.value }),
          })),
        ),
        h(
          "div",
          { style: { ...box, marginTop: 10 } },
          h(
            "div",
            { style: { display: "flex", gap: 10, alignItems: "center" } },
            h("input", {
              type: "checkbox",
              checked: interject.enabled !== false,
              onChange: (event) => patchInterject({ enabled: event.target.checked }),
            }),
            h("span", { style: { fontSize: 13, color: C.text } }, "允许智能插话（群里没 @ 也主动接话）"),
          ),
          h("div", { style: { display: "flex", gap: 10, marginTop: 8 } },
            h("div", { style: { flex: 1 } }, h(Field, { label: "每小时最多插话几次" }, h("input", {
              type: "number",
              style: inputStyle,
              value: interject.maxPerHour ?? 6,
              onChange: (event) => patchInterject({ maxPerHour: Number(event.target.value) }),
            }))),
            h("div", { style: { flex: 1 } }, h(Field, { label: "两次插话最少间隔（秒）" }, h("input", {
              type: "number",
              style: inputStyle,
              value: interject.minGapSeconds ?? 300,
              onChange: (event) => patchInterject({ minGapSeconds: Number(event.target.value) }),
            }))),
          ),
          h("div", { style: { fontSize: 11, color: C.dim, marginTop: 8 } }, "提醒：群里被 @ 一定回，不受这里的频率限制；插话频率只管关键词/点名触发的那种。"),
        ),
        h(
          "div",
          { style: { ...box, marginTop: 10 } },
          h("div", { style: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 8 } }, "记忆与档案"),
          h(Field, { label: "每积累多少条新消息整理一次档案（1~50）" }, h("input", {
            type: "number",
            style: inputStyle,
            value: memory.updateEvery ?? 6,
            onChange: (event) => patchMemory({ updateEvery: Number(event.target.value) }),
          })),
          h("div", { style: { fontSize: 11, color: C.dim, marginTop: 8 } }, "档案整理每 10 分钟检查一次；也可以随时在「群聊天框」页点「补建」旁边的强制整理按钮（对话页里有）。"),
        ),
        groups.length === 0
          ? null
          : h(
              "div",
              { style: { ...box, marginTop: 10 } },
              h("div", { style: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 8 } }, "群聊触发方式"),
              groups.map((chat) =>
                h(
                  "div",
                  { key: chat.id, style: { display: "flex", gap: 10, alignItems: "center", marginBottom: 8 } },
                  h("div", { style: { flex: 1, fontSize: 12, color: C.text } }, chat.name ?? chat.id),
                  h("select", {
                    style: selectStyle,
                    value: chat.trigger ?? "all",
                    onChange: (event) => triggerSave(chat, event.target.value),
                    disabled: busy,
                  },
                    h("option", { value: "all" }, triggerText("all")),
                    h("option", { value: "mention" }, triggerText("mention")),
                    h("option", { value: "smart" }, triggerText("smart")),
                  ),
                ),
              ),
            ),
        h(
          "div",
          { style: { display: "flex", gap: 10, alignItems: "center", marginTop: 12 } },
          h("button", { style: btnStyle(true), onClick: save, disabled: busy }, busy ? "保存中…" : "保存主人与插话设置"),
          h("span", { style: { fontSize: 12, color: C.dim } }, msg),
        ),
        h("div", { style: { fontSize: 11, color: C.dim, marginTop: 10 } }, "人物档案在每次消息后自动更新（画像/需求/关系），也可以直接在聊到的人身上补充。"),
      );
    }

    function RouterTab() {
      const [router, setRouter] = useState(null);
      const [catalog, setCatalog] = useState([]);
      const [msg, setMsg] = useState("");
      const [busy, setBusy] = useState(false);
      useEffect(() => {
        (async () => {
          const [data, models] = await Promise.all([api("/settings/data"), api("/models")]);
          if (data?.ok) setRouter(data.router);
          if (models?.ok) setCatalog(models.providers ?? []);
        })();
      }, []);
      if (!router) return h("div", { style: { color: C.dim, fontSize: 13 } }, "读取配置中…");
      const patch = (part) => setRouter((prev) => ({ ...prev, ...part }));
      const patchTier = (tier, value) => setRouter((prev) => ({ ...prev, [tier]: { ...(prev[tier] ?? {}), ...value } }));
      const save = async () => {
        setBusy(true);
        try {
          const data = await api("/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ router }),
          });
          setMsg(data?.ok ? "已保存，下一条消息生效" : data?.error ?? "保存失败");
          if (data?.ok) setRouter(data.router);
        } finally {
          setBusy(false);
        }
      };
      const keywordValue = (list) => (Array.isArray(list) ? list.join("，") : "");
      const keywordSend = (event) => event.target.value.split(/[，,]/).map((s) => s.trim()).filter(Boolean);
      const tierBlock = (tier, title) =>
        h(
          "div",
          { style: { ...box, marginTop: 10 } },
          h("div", { style: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 8 } }, title),
          ModelPicker({ catalog, value: router[tier], onChange: (value) => patchTier(tier, value) }),
        );
      return h(
        "div",
        null,
        h(
          "div",
          { style: { ...box, display: "flex", gap: 10, alignItems: "center" } },
          h("input", {
            type: "checkbox",
            checked: router.enabled !== false,
            onChange: (event) => patch({ enabled: event.target.checked }),
          }),
          h("span", { style: { fontSize: 13, color: C.text } }, "启用模型路由（关掉就固定用轻档）"),
        ),
        h(
          "div",
          { style: { display: "flex", gap: 10, marginTop: 10 } },
          h("div", { style: { ...box, flex: 1 } }, h(Field, { label: "中档门槛（字数）" }, h("input", {
            type: "number",
            style: inputStyle,
            value: router.thresholds?.mediumChars ?? 80,
            onChange: (event) => patch({ thresholds: { ...router.thresholds, mediumChars: Number(event.target.value) } }),
          }))),
          h("div", { style: { ...box, flex: 1 } }, h(Field, { label: "重档门槛（字数，≥中档）" }, h("input", {
            type: "number",
            style: inputStyle,
            value: router.thresholds?.heavyChars ?? 240,
            onChange: (event) => patch({ thresholds: { ...router.thresholds, heavyChars: Number(event.target.value) } }),
          }))),
        ),
        tierBlock("light", "轻档（日常闲聊/短消息）"),
        tierBlock("medium", "中档（正经问题/中等长度）"),
        tierBlock("heavy", "重档（长文分析/关键词）"),
        h(
          "div",
          { style: { ...box, marginTop: 10 } },
          h(Field, { label: "中档关键词（逗号分隔）" }, h("input", {
            type: "text",
            style: inputStyle,
            value: keywordValue(router.mediumKeywords),
            onChange: (event) => patch({ mediumKeywords: keywordSend(event) }),
          })),
          h(Field, { label: "重档关键词（逗号分隔）" }, h("input", {
            type: "text",
            style: inputStyle,
            value: keywordValue(router.heavyKeywords),
            onChange: (event) => patch({ heavyKeywords: keywordSend(event) }),
          })),
        ),
        h(
          "div",
          { style: { ...box, marginTop: 10 } },
          h(Field, { label: "生图模型（逗号分隔，按顺序尝试）" }, h("input", {
            type: "text",
            style: inputStyle,
            value: keywordValue(router.imageModels),
            onChange: (event) => patch({ imageModels: keywordSend(event) }),
          })),
          h(Field, { label: "识图模型（逗号分隔）" }, h("input", {
            type: "text",
            style: inputStyle,
            value: keywordValue(router.visionModels),
            onChange: (event) => patch({ visionModels: keywordSend(event) }),
          })),
        ),
        h(
          "div",
          { style: { display: "flex", gap: 10, alignItems: "center", marginTop: 12 } },
          h("button", { style: btnStyle(true), onClick: save, disabled: busy }, busy ? "保存中…" : "保存设置"),
          h("span", { style: { fontSize: 12, color: C.dim } }, msg),
        ),
      );
    }

    function AssistSettings(props) {
      const [tab, setTab] = useState("rooms");
      const tabBtn = (id, text) =>
        h(
          "button",
          {
            key: id,
            style: {
              ...btnStyle(false),
              borderBottom: tab === id ? `2px solid ${C.brand}` : "2px solid transparent",
              borderRadius: 0,
              background: "transparent",
            },
            onClick: () => setTab(id),
          },
          text,
        );
      return h(
        "div",
        { style: { padding: "4px 2px 16px" } },
        h("div", { style: { display: "flex", gap: 6, marginBottom: 12, borderBottom: `1px solid ${C.border}` } }, tabBtn("rooms", "群聊天框"), tabBtn("memory", "记忆与插话"), tabBtn("router", "模型路由")),
        tab === "rooms" ? h(RoomsTab, { openSession: props.openSession }) : tab === "memory" ? h(MemoryTab) : h(RouterTab),
        h("div", { style: { fontSize: 11, color: C.dim, marginTop: 16 } },
          "插件位置：F:\\dsh\\机器人\\assist\\plugin · 数据：F:\\dsh\\机器人\\assist\\data · 对话页：/dsh-assist/ui"),
      );
    }

    return {
      inject: ["slots", "uiWorkspace"],
      apply(ctx) {
        const openSession = (target) => ctx.uiWorkspace?.openSession?.(target);
        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            { name: "settings.section", id: "dsh-assist", order: 30, label: "全向助手" },
            () => h(AssistSettings, { openSession }),
          ),
        );
      },
    };
  },
});
