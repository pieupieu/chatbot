/**
 * DSH embeds the exact same-origin console served to standalone users.
 * All forms, validation and requests live in settings.js.
 */
window.__ModuleLoader__.load({
  id: "dsh-assist",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    function AssistConsole({ openSession }) {
      const frame = useRef(null);
      const [phase, setPhase] = useState("loading");
      const [message, setMessage] = useState("");
      useEffect(() => {
        const receive = async (event) => {
          if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow) return;
          if (event.data?.type !== "dsh-assist:open-session") return;
          const sessionId = event.data.sessionId;
          if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512) return;
          try {
            if (typeof openSession !== "function") throw new Error("当前宿主没有提供打开会话的入口。");
            await openSession({ kind: "session", sessionId });
          } catch (error) {
            const text = String(error?.message ?? error);
            setMessage(text);
            frame.current?.contentWindow?.postMessage({ type: "dsh-assist:session-error", message: text }, window.location.origin);
          }
        };
        window.addEventListener("message", receive);
        const timer = window.setTimeout(() => setPhase((value) => value === "loading" ? "slow" : value), 15000);
        return () => {
          window.removeEventListener("message", receive);
          window.clearTimeout(timer);
        };
      }, [openSession]);

      return h("div", { style: { width: "100%", minWidth: 0 } },
        h("div", {
          style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10, fontSize: 12, color: "var(--dsw-alias-label-secondary)" },
        },
          h("span", null, phase === "loading" ? "正在打开全向助手…" : phase === "slow" ? "页面加载较慢，可单独打开检查连接。" : phase === "error" ? "控制台加载失败，请检查插件是否已启用。" : "侧栏与独立页面共用同一份控制台。"),
          h("a", { href: "/dsh-assist/settings", target: "_blank", rel: "noopener noreferrer", style: { color: "var(--dsw-alias-brand-primary)" } }, "单独打开"),
        ),
        message ? h("p", { role: "alert", style: { color: "var(--dsw-alias-state-error-primary)", overflowWrap: "anywhere" } }, message) : null,
        h("iframe", {
          ref: frame,
          src: "/dsh-assist/settings?embed=1",
          title: "全向助手控制台",
          onLoad: () => {
            try {
              setPhase(frame.current?.contentDocument?.getElementById("app") ? "ready" : "error");
            } catch {
              setPhase("error");
            }
          },
          onError: () => setPhase("error"),
          style: {
            width: "100%",
            height: "calc(100vh - 190px)",
            minHeight: 460,
            display: "block",
            border: "1px solid var(--dsw-alias-border-l1)",
            borderRadius: 10,
            background: "var(--dsw-alias-bg-layer-1)",
          },
        }),
      );
    }

    return {
      inject: ["slots", "uiWorkspace"],
      apply(ctx) {
        const openSession = (target) => {
          if (typeof ctx.uiWorkspace?.openSession !== "function") throw new Error("当前宿主不支持直接打开会话。");
          return ctx.uiWorkspace.openSession(target);
        };
        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            { name: "settings.section", id: "dsh-assist", order: 30, label: "全向助手" },
            () => h(AssistConsole, { openSession }),
          ),
        );
      },
    };
  },
});

