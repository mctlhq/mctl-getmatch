// Site client: SSE stream of A2UI v1.0 messages, prompt bar, tabs, language toggle.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  root.classList.add("js");

  // ---- language ---------------------------------------------------------------
  let lang = "en";
  try { if (localStorage.getItem("gm-lang") === "ru") lang = "ru"; } catch (_) { /* private mode */ }
  const renderer = GmA2UI.create($("surface"), { lang, onError: (e) => console.warn("[a2ui]", e.code, e.message) });
  function setLang(l) {
    lang = l === "ru" ? "ru" : "en";
    root.dataset.lang = lang;
    root.lang = lang;
    $("lang-toggle").textContent = lang === "ru" ? "EN" : "RU";
    renderer.setLang(lang);
    try { localStorage.setItem("gm-lang", lang); } catch (_) { /* ignore */ }
  }
  setLang(lang);
  $("lang-toggle").addEventListener("click", () => setLang(lang === "ru" ? "en" : "ru"));
  const tr = (en, ru) => (lang === "ru" ? ru : en);

  // ---- tabs ----------------------------------------------------------------------
  const tabs = ["dash", "mcp", "how"];
  let shim = null;
  function openTab(name) {
    for (const t of tabs) {
      const on = t === name;
      $("tab-" + t).setAttribute("aria-selected", String(on));
      $("panel-" + t).hidden = !on;
    }
    if (name === "mcp" && !shim) {
      shim = GmHostShim.mount({
        container: $("shim"),
        log: $("shim-log"),
        theme: () => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
        onNote: (text, err) => { const n = $("prompt-note"); $("shim-note").textContent = text; $("shim-note").style.color = err ? "var(--danger-ink)" : ""; void n; },
      });
    }
    try { history.replaceState(null, "", name === "dash" ? location.pathname : "#" + name); } catch (_) { /* ignore */ }
  }
  for (const t of tabs) $("tab-" + t).addEventListener("click", () => openTab(t));
  $("panel-dash").parentElement.addEventListener("keydown", (e) => {
    if (e.target.getAttribute("role") !== "tab" || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
    const i = tabs.indexOf(e.target.id.slice(4));
    const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    openTab(next);
    $("tab-" + next).focus();
  });
  if (location.hash === "#mcp" || location.hash === "#how") openTab(location.hash.slice(1));
  else openTab("dash");

  $("mcp-url").textContent = location.origin + "/mcp";
  $("copy-mcp").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("mcp-url").textContent); $("copy-mcp").blur(); } catch (_) { /* clipboard blocked */ }
  });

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
  let me = null;
  function applyMe(m) {
    me = m;
    const signedIn = !!(m && m.user);
    $("who").textContent = signedIn ? m.user.name + (m.user.admin ? " · admin" : "") : "";
    $("signin").hidden = signedIn || !(m && m.features.google);
    $("devlogin").hidden = signedIn || !(m && m.features.devLogin);
    $("signout").hidden = !signedIn;
    $("auth").removeAttribute("data-pending");
    $("signin-box").hidden = signedIn;
    $("prompt-input").disabled = !signedIn;
    $("prompt-send").disabled = !signedIn;
    if (signedIn && m.features && !m.features.llm) $("prompt-input").placeholder = "/filter stack:Go · /sort salary · /help";
  }
  $("signout").addEventListener("click", async () => {
    try { await fetch("/auth/logout", { method: "POST" }); } catch (_) { /* ignore */ }
    location.reload();
  });
  if (new URLSearchParams(location.search).get("login") === "failed") {
    note(tr("Sign-in did not complete. Try again.", "Вход не завершился. Попробуйте ещё раз."), true);
    try { history.replaceState(null, "", location.pathname + location.hash); } catch (_) { /* ignore */ }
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
      const res = await fetch("/api/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }) });
      const body = await res.json().catch(() => ({}));
      if (res.ok) { note(body.message || "OK"); $("prompt-input").value = ""; }
      else note((body.error || "HTTP " + res.status) + (Array.isArray(body.problems) ? "\n" + body.problems.join("\n") : ""), true);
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
      $("prompt-input").value = b.dataset.text;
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
