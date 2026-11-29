// A minimal MCP Apps host (spec 2026-01-26), so visitors can see the ui:// view
// without installing a client. It plays the part Claude or ChatGPT plays:
// sandboxed iframe, ui/initialize, tool-result, and tools/call proxied to /mcp.
(function () {
  "use strict";
  const PROTOCOL = "2026-01-26";

  async function rpc(state, method, params) {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (state.protocol) headers["mcp-protocol-version"] = state.protocol;
    if (state.session) headers["mcp-session-id"] = state.session;
    const id = ++state.seq;
    const res = await fetch("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) state.session = sid;
    const type = res.headers.get("content-type") || "";
    const body = await res.text();
    let msg = null;
    if (type.includes("text/event-stream")) {
      for (const block of body.split(/\n\n/)) {
        const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
        if (!data) continue;
        try { const m = JSON.parse(data); if (m.id === id) msg = m; } catch (_) { /* skip */ }
      }
    } else if (body) {
      msg = JSON.parse(body);
    }
    if (!msg) throw new Error(`MCP ${method}: HTTP ${res.status}, no response`);
    if (msg.error) throw new Error(msg.error.message || "MCP error");
    return msg.result;
  }

  function mount(opts) {
    const { container, log, onNote, theme } = opts;
    const state = { seq: 0, session: null, protocol: null, ready: false, lastResult: null, dashboardId: null };
    const frame = document.createElement("iframe");
    frame.className = "frame";
    frame.title = "MCP App view: getmatch dashboard";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.src = "/mcp-app.html";
    container.replaceChildren(frame);

    const trace = (dir, m) => {
      if (!log) return;
      const line = document.createElement("div");
      const brief = m.method || (m.error ? "error" : "result");
      line.textContent = `${dir} ${brief}${m.id !== undefined ? " #" + m.id : ""}`;
      log.appendChild(line);
      while (log.childElementCount > 80) log.firstChild.remove();
      log.scrollTop = log.scrollHeight;
    };
    const toView = (m) => { trace("host → view", m); frame.contentWindow.postMessage(Object.assign({ jsonrpc: "2.0" }, m), "*"); };
    const context = () => ({ theme: theme(), displayMode: "inline", locale: document.documentElement.lang || "en", platform: "web" });

    async function connect() {
      const init = await rpc(state, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "getmatch-host-shim", version: "0.1.0" } });
      state.protocol = init.protocolVersion;
      try { await fetch("/mcp", { method: "POST", headers: Object.assign({ "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": state.protocol }, state.session ? { "mcp-session-id": state.session } : {}), body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }); } catch (_) { /* optional */ }
      const r = await rpc(state, "tools/call", { name: "getmatch_feed_dashboard", arguments: {} });
      remember(r);
      if (opts.onReady) await opts.onReady(state.dashboardId);
      // onReady may have changed the dashboard (mirroring the user's layout).
      return state.dashboardId ? rpc(state, "tools/call", { name: "getmatch_feed_dashboard", arguments: { dashboard_id: state.dashboardId } }) : r;
    }
    function remember(r) {
      const sc = r && r.structuredContent;
      if (sc && typeof sc.dashboardId === "string") state.dashboardId = sc.dashboardId;
    }
    const first = connect();
    // Without this a failed connect leaves callers awaiting onReady forever.
    first.catch((e) => { if (opts.onError) opts.onError(e); });

    window.addEventListener("message", async (ev) => {
      if (ev.source !== frame.contentWindow) return;
      const m = ev.data;
      if (!m || m.jsonrpc !== "2.0") return;
      trace("view → host", m);
      switch (m.method) {
        case "ui/initialize":
          toView({ id: m.id, result: { protocolVersion: PROTOCOL, hostInfo: { name: "getmatch.mctl.ai host shim", version: "0.1.0" }, hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: context() } });
          return;
        case "ui/notifications/initialized":
          try {
            const r = await first;
            state.lastResult = r;
            state.ready = true;
            toView({ method: "ui/notifications/tool-input", params: { arguments: {} } });
            toView({ method: "ui/notifications/tool-result", params: r });
          } catch (e) { onNote && onNote(String(e.message || e), true); }
          return;
        case "ui/notifications/size-changed": {
          const h = Number(m.params && m.params.height);
          if (h > 0) frame.style.height = Math.min(4000, Math.max(320, h + 2)) + "px";
          return;
        }
        case "tools/call":
          try {
            const name = m.params && m.params.name;
            if (name !== "getmatch_feed_dashboard" && name !== "getmatch_edit_dashboard") throw new Error("unknown tool");
            const r = await rpc(state, "tools/call", m.params);
            remember(r);
            toView({ id: m.id, result: r });
          } catch (e) { toView({ id: m.id, error: { code: -32000, message: String(e.message || e) } }); }
          return;
        case "ui/message":
          onNote && onNote("ui/message");
          if (m.id !== undefined) toView({ id: m.id, result: {} });
          return;
        case "ui/open-link":
        case "ui/request-display-mode":
        case "ui/update-model-context":
          if (m.id !== undefined) toView({ id: m.id, result: {} });
          return;
        default:
          if (m.id !== undefined && m.method) toView({ id: m.id, error: { code: -32601, message: "Method not found" } });
      }
    });

    return {
      /** Tell the view the theme or locale changed. */
      contextChanged() { if (state.ready) toView({ method: "ui/notifications/host-context-changed", params: context() }); },
      dashboardId: () => state.dashboardId || null,
      /** Re-read the dashboard and push it to the view, as a host does after its model edits. */
      async refresh() {
        if (!state.ready || !state.dashboardId) return;
        const r = await rpc(state, "tools/call", { name: "getmatch_feed_dashboard", arguments: { dashboard_id: state.dashboardId } });
        state.lastResult = r;
        toView({ method: "ui/notifications/tool-result", params: r });
      },
      lastResult: () => state.lastResult,
    };
  }

  globalThis.GmHostShim = { mount };
})();
