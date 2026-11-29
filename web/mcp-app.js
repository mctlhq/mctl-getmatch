// MCP Apps view bridge (spec 2026-01-26): JSON-RPC over postMessage to the host.
// The view renders A2UI v1.0 from the tool result, polls for edits the host model
// made in chat, and sends slash commands through tools/call.
(function () {
  "use strict";
  const PROTOCOL = "2026-01-26";
  const TOOL_SHOW = "jobfeed_feed_dashboard";
  const TOOL_EDIT = "jobfeed_edit_dashboard";
  const $ = (id) => document.getElementById(id);
  const note = $("note");
  const renderer = GmA2UI.create($("surface"), {
    lang: navigator.language && navigator.language.startsWith("ru") ? "ru" : "en",
    onCommand: (cmd) => submit(cmd),
  });
  let lang = navigator.language && navigator.language.startsWith("ru") ? "ru" : "en";
  let nextId = 1;
  const pending = new Map();
  let canCall = false;
  let dashboardId = null;
  let version = null;
  let pollTimer = null;
  let polling = false;

  // The page's CSS picks the .l.en / .l.ru spans by the root's data-lang.
  function markLang() {
    document.documentElement.dataset.lang = lang;
    document.documentElement.lang = lang;
    $("lang").textContent = lang === "ru" ? "EN" : "RU";
  }
  markLang();

  function setNote(text, err) { note.textContent = text || ""; note.classList.toggle("err", !!err); }
  function post(msg) { window.parent.postMessage(Object.assign({ jsonrpc: "2.0" }, msg), "*"); }
  function request(method, params, timeoutMs) {
    const id = nextId++;
    post({ id, method, params });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error(method + " timed out")); }, timeoutMs || 30000);
      pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    });
  }
  function notify(method, params) { post({ method, params }); }

  function show(result) {
    const sc = result && result.structuredContent;
    if (!sc || sc.unchanged) return false;
    if (typeof sc.dashboardId === "string") dashboardId = sc.dashboardId;
    if (typeof sc.version === "string") version = sc.version;
    if (Array.isArray(sc.suggestions)) { suggestions = sc.suggestions; drawSuggestions(); }
    if (Array.isArray(sc.a2ui)) {
      renderer.reset();
      renderer.process(sc.a2ui);
      sizeChanged();
      return true;
    }
    return false;
  }
  // Follow-ups the server built from the data ("Only roles in Кипр (17)"). A command
  // runs here at once; a question (command null) goes to the chat for the host model.
  let suggestions = [];
  function drawSuggestions() {
    const box = $("suggest");
    box.replaceChildren();
    for (const x of suggestions.slice(0, 4)) {
      if (!x || typeof x !== "object") continue;
      const label = String((lang === "ru" ? x.ru : x.en) || "").slice(0, 80);
      const cmd = typeof x.command === "string" && x.command.startsWith("/") ? x.command : null;
      if (!label) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", async () => {
        if (cmd && canCall) { submit(cmd); return; }
        try {
          await request("ui/message", { role: "user", content: { type: "text", text: cmd ? `${label}: run ${cmd} on the job feed dashboard ${dashboardId || ""}` : label.replace(/\s*\(\d+\)$/, "") } });
          setNote(lang === "ru" ? "Отправлено в чат." : "Sent to the chat.");
        } catch (e) { setNote("The host did not accept the message: " + (e.message || e), true); }
      });
      box.appendChild(b);
    }
    box.hidden = !box.childElementCount;
  }
  function textOf(result) {
    const c = result && Array.isArray(result.content) ? result.content : [];
    return c.filter((x) => x && x.type === "text").map((x) => x.text).join("\n");
  }

  async function poll() {
    if (!canCall || !dashboardId || polling || document.hidden) return;
    polling = true;
    try {
      show(await request("tools/call", { name: TOOL_SHOW, arguments: { dashboard_id: dashboardId, since_version: version || undefined } }));
    } catch (_) { /* next tick retries; the last render stays */ }
    polling = false;
  }

  async function submit(input) {
    input = input.trim();
    if (!input) return;
    if (input.startsWith("/")) {
      if (!canCall || !dashboardId) { setNote("This host does not let the view call tools; ask in the chat instead.", true); return; }
      setNote("…");
      try {
        const r = await request("tools/call", { name: TOOL_EDIT, arguments: { dashboard_id: dashboardId, command: input } });
        if (r && r.isError) setNote(textOf(r) || "The command failed.", true);
        else { show(r); setNote(textOf(r).split("\n")[0]); }
      } catch (e) { setNote(String(e.message || e), true); }
      return;
    }
    // Free text goes to the host model, which edits the dashboard with jobfeed_edit_dashboard.
    try {
      await request("ui/message", { role: "user", content: { type: "text", text: `Change the job feed dashboard ${dashboardId || ""}: ${input}` } });
      setNote("Sent to the chat.");
    } catch (e) { setNote("The host did not accept the message: " + (e.message || e), true); }
  }

  let lastH = 0;
  // The content's own height, not documentElement.scrollHeight: that never drops
  // below the iframe's current height, so a view the host once grew (e.g. while
  // it rendered in a narrow column) could never shrink back and left a blank tail.
  function contentHeight() {
    const b = document.body;
    const cs = getComputedStyle(b);
    return Math.ceil(b.getBoundingClientRect().height + parseFloat(cs.marginTop || "0") + parseFloat(cs.marginBottom || "0"));
  }
  function sizeChanged() {
    const h = contentHeight();
    if (Math.abs(h - lastH) < 2) return;
    lastH = h;
    notify("ui/notifications/size-changed", { width: Math.ceil(document.documentElement.scrollWidth), height: h });
  }

  function applyContext(ctx) {
    if (!ctx) return;
    if (ctx.theme === "dark" || ctx.theme === "light") document.documentElement.dataset.hostTheme = ctx.theme;
    if (typeof ctx.locale === "string") {
      // The host chose the language; a second toggle inside the view would only disagree with it.
      lang = ctx.locale.startsWith("ru") ? "ru" : "en";
      markLang();
      renderer.setLang(lang);
      drawSuggestions();
      $("lang").hidden = true;
      sizeChanged();
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) if (/^--[a-z0-9-]+$/.test(k) && typeof v === "string" && v.length < 200) document.documentElement.style.setProperty(k, v);
    }
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window.parent) return;
    const m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && pending.has(m.id) && !m.method) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || "error")); else p.resolve(m.result);
      return;
    }
    switch (m.method) {
      case "ui/notifications/tool-result": show(m.params); break;
      case "ui/notifications/tool-input": setNote(""); break;
      case "ui/notifications/tool-cancelled": setNote("Cancelled."); break;
      case "ui/notifications/host-context-changed": applyContext(m.params); break;
      case "ui/resource-teardown":
        clearInterval(pollTimer);
        if (m.id !== undefined) post({ id: m.id, result: {} });
        break;
      default:
        if (m.id !== undefined && m.method) post({ id: m.id, error: { code: -32601, message: "Method not found" } });
    }
  });

  $("bar").addEventListener("submit", (e) => { e.preventDefault(); const i = $("cmd"); submit(i.value); i.value = ""; });
  $("lang").addEventListener("click", () => { lang = lang === "ru" ? "en" : "ru"; markLang(); renderer.setLang(lang); drawSuggestions(); sizeChanged(); });
  new ResizeObserver(sizeChanged).observe(document.body);

  (async function init() {
    try {
      const r = await request("ui/initialize", {
        appInfo: { name: "mctl-jobfeed dashboard", version: "0.1.0" },
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
        protocolVersion: PROTOCOL,
      }, 10000);
      canCall = !!(r && r.hostCapabilities && r.hostCapabilities.serverTools);
      applyContext(r && r.hostContext);
      notify("ui/notifications/initialized", {});
      pollTimer = setInterval(poll, 10000);
    } catch (e) {
      setNote("Waiting for the host…");
    }
  })();
})();
