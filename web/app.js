// Site client: SSE stream of A2UI v1.0 messages, prompt bar, tabs, language toggle.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  root.classList.add("js");

  // ---- language ---------------------------------------------------------------
  let lang = "en";
  // Declared up front: setLang runs before the sections that fill them.
  let me = null;
  let mode = "web";
  let shim = null;
  let shimReady = null;
  try { if (localStorage.getItem("gm-lang") === "ru") lang = "ru"; } catch (_) { /* private mode */ }
  const renderer = GmA2UI.create($("surface"), { lang, onError: (e) => console.warn("[a2ui]", e.code, e.message) });
  function setLang(l) {
    lang = l === "ru" ? "ru" : "en";
    root.dataset.lang = lang;
    root.lang = lang;
    $("lang-toggle").textContent = lang === "ru" ? "EN" : "RU";
    renderer.setLang(lang);
    try { localStorage.setItem("gm-lang", lang); } catch (_) { /* ignore */ }
    setPlaceholder();
    if (shim) shim.contextChanged();
  }
  setLang(lang);
  $("lang-toggle").addEventListener("click", () => setLang(lang === "ru" ? "en" : "ru"));
  function tr(en, ru) { return lang === "ru" ? ru : en; }

  // ---- tabs ----------------------------------------------------------------------
  const tabs = ["dash", "how"];
  function openTab(name) {
    for (const t of tabs) {
      const on = t === name;
      $("tab-" + t).setAttribute("aria-selected", String(on));
      $("panel-" + t).hidden = !on;
    }
    try { history.replaceState(null, "", name === "dash" ? location.pathname + (mode === "mcp" ? "#mcp" : "") : "#" + name); } catch (_) { /* ignore */ }
  }
  for (const t of tabs) $("tab-" + t).addEventListener("click", () => openTab(t));
  $("panel-dash").parentElement.addEventListener("keydown", (e) => {
    if (e.target.getAttribute("role") !== "tab" || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
    const next = tabs[(tabs.indexOf(e.target.id.slice(4)) + 1) % tabs.length];
    openTab(next);
    $("tab-" + next).focus();
  });

  // ---- render mode: web page or MCP App view -----------------------------------------
  // Both show the same A2UI layout. In "mcp" mode this page acts as an MCP Apps
  // host: the ui:// view runs in a sandboxed iframe and the prompt bar edits the
  // dashboard that view shows, the way a chat model would.
  function shimNote(text, err) {
    const n = $("shim-note");
    n.textContent = text === "ui/message"
      ? tr("In a chat this text would go to the host model. Here, use the prompt bar above.", "В чате этот текст ушёл бы модели хоста. Здесь пишите в строку промпта сверху.")
      : text;
    n.style.color = err ? "var(--danger-ink)" : "";
  }
  function mountShim() {
    if (shim) return shimReady;
    shimReady = new Promise((resolve) => {
      shim = GmHostShim.mount({
        container: $("shim"),
        log: $("shim-log"),
        theme: () => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
        onNote: shimNote,
        // Start the view from the signed-in user's own layout, so switching modes
        // changes how the layout is rendered, not which layout it is.
        onReady: async (id) => {
          if (me && me.user && id) await postEdit({ mirror: true, dashboard_id: id }).catch(() => {});
          resolve();
        },
        onError: (e) => { shimNote(String((e && e.message) || e), true); resolve(); },
      });
    });
    return shimReady;
  }
  function setMode(m) {
    mode = m === "mcp" ? "mcp" : "web";
    const mcp = mode === "mcp";
    $("mode-web").setAttribute("aria-checked", String(!mcp));
    $("mode-mcp").setAttribute("aria-checked", String(mcp));
    $("surface").hidden = mcp;
    $("mcp-mode").hidden = !mcp;
    $("mode-hint-web").hidden = mcp;
    $("mode-hint-mcp").hidden = !mcp;
    if (mcp) {
      if (shim) {
        // Re-sync after edits made in web mode.
        const id = shim.dashboardId();
        (me && me.user && id ? postEdit({ mirror: true, dashboard_id: id }) : Promise.resolve()).then(() => shim.refresh()).catch(() => {});
      } else mountShim();
    }
    try { history.replaceState(null, "", location.pathname + (mcp ? "#mcp" : "")); } catch (_) { /* ignore */ }
  }
  $("mode-web").addEventListener("click", () => setMode("web"));
  $("mode-mcp").addEventListener("click", () => setMode("mcp"));
  $("mode-web").parentElement.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { setMode(mode === "web" ? "mcp" : "web"); $("mode-" + mode).focus(); }
  });

  if (location.hash === "#how") openTab("how");
  else { openTab("dash"); if (location.hash === "#mcp") setMode("mcp"); }

  $("mcp-url").textContent = location.origin + "/mcp";
  const copyFrom = (btn, get) => btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(get());
      btn.dataset.done = "1";
      setTimeout(() => delete btn.dataset.done, 1200);
    } catch (_) { /* clipboard blocked */ }
    btn.blur();
  });
  copyFrom($("copy-mcp"), () => $("mcp-url").textContent);
  copyFrom($("copy-json"), () => $("inspector").textContent);

  // ---- inspector -------------------------------------------------------------------
  const recent = [];
  function inspect(messages) {
    for (const m of messages) recent.unshift(m);
    recent.length = Math.min(recent.length, 12);
    const view = recent.map((m) => {
      const copy = JSON.parse(JSON.stringify(m));
      const dm = copy.createSurface && copy.createSurface.dataModel;
      if (dm && Array.isArray(dm.vacancies)) dm.vacancies = `[${dm.vacancies.length} vacancies]`;
      if (copy.updateDataModel && Array.isArray(copy.updateDataModel.value)) copy.updateDataModel.value = `[${copy.updateDataModel.value.length} items]`;
      return copy;
    });
    $("inspector").textContent = JSON.stringify(view, null, 2);
  }

  // ---- session + prompt ------------------------------------------------------------
  function applyMe(m) {
    me = m;
    const signedIn = !!(m && m.user);
    const f = (m && m.features) || {};
    $("who").textContent = signedIn ? m.user.name + (m.user.admin ? " · admin" : "") : "";
    $("signin").hidden = signedIn || !f.google;
    $("devlogin").hidden = signedIn || !f.devLogin;
    $("signout").hidden = !signedIn;
    $("auth").removeAttribute("data-pending");
    root.classList.toggle("signed-in", signedIn);
    $("prompt").hidden = !signedIn;
    $("signin-cta").hidden = signedIn;
    $("cta-signin").hidden = !f.google;
    $("cta-devlogin").hidden = f.google || !f.devLogin;
    $("prompt-send").disabled = !signedIn;
    setPlaceholder();
    // A deep link to #mcp mounts the view before the session is known; mirror now.
    if (signedIn && mode === "mcp" && shim) {
      shimReady.then(() => {
        const id = shim.dashboardId();
        if (id) postEdit({ mirror: true, dashboard_id: id }).then(() => shim.refresh()).catch(() => {});
      });
    }
  }
  function setPlaceholder() {
    const llm = !(me && me.features && me.features.llm === false);
    $("prompt-input").placeholder = llm
      ? tr("Describe a change, e.g. make the salary chart bigger, or /filter stack:Go", "Опишите правку, например: сделай график зарплат крупнее, или /filter stack:Go")
      : "/filter stack:Go · /sort salary · /help";
  }
  $("signout").addEventListener("click", async () => {
    try { await fetch("/auth/logout", { method: "POST" }); } catch (_) { /* ignore */ }
    location.reload();
  });
  if (new URLSearchParams(location.search).get("login") === "failed") {
    note(tr("Sign-in did not complete. Try again.", "Вход не завершился. Попробуйте ещё раз."), true);
    try { history.replaceState(null, "", location.pathname + location.hash); } catch (_) { /* ignore */ }
  }

  async function postEdit(payload) {
    const res = await fetch("/api/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const body = await res.json().catch(() => ({}));
    return { res, body };
  }

  function note(text, err) { const n = $("prompt-note"); n.textContent = text || ""; n.classList.toggle("err", !!err); }

  let busy = false;
  $("prompt").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("prompt-input").value.trim();
    if (!input || busy) return;
    busy = true;
    $("prompt-send").disabled = true;
    note(input.startsWith("/") ? "…" : tr("The model is editing the layout…", "Модель правит раскладку…"));
    try {
      const target = mode === "mcp" && shim ? (await shimReady, shim.dashboardId()) : null;
      if (mode === "mcp" && !target) {
        note(tr("The MCP view did not start; switch to Web page or reload.", "MCP-view не запустился: переключитесь на веб-страницу или перезагрузите."), true);
        return;
      }
      const { res, body } = await postEdit(target ? { input, dashboard_id: target } : { input });
      if (res.ok) {
        note(body.message || "OK");
        $("prompt-input").value = "";
        if (target) await shim.refresh().catch(() => {});
      } else note((body.error || "HTTP " + res.status) + (Array.isArray(body.problems) ? "\n" + body.problems.join("\n") : ""), true);
    } catch (_) {
      note(tr("Network error; nothing changed.", "Ошибка сети, ничего не изменилось."), true);
    } finally {
      busy = false;
      $("prompt-send").disabled = !(me && me.user);
    }
  });
  for (const b of $("examples").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      if (!(me && me.user)) { note(tr("Sign in to edit the dashboard.", "Войдите, чтобы править дашборд."), true); return; }
      $("prompt-input").value = (lang === "ru" && b.dataset.textRu) || b.dataset.text;
      $("prompt-input").focus();
    });
  }

  // ---- stream ------------------------------------------------------------------------
  function connect() {
    const es = new EventSource("/api/stream");
    es.addEventListener("hello", (ev) => {
      renderer.reset(); // every (re)connect starts with a fresh createSurface
      try { applyMe(JSON.parse(ev.data)); } catch (_) { /* ignore */ }
    });
    es.addEventListener("a2ui", (ev) => {
      let msgs;
      try { msgs = JSON.parse(ev.data); } catch (_) { return; }
      if (!Array.isArray(msgs)) return;
      renderer.process(msgs);
      inspect(msgs);
    });
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 5000);
    };
  }
  connect();
})();
