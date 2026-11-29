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
  let shim = null;
  let shimReady = null;
  let mirroredOnHello = false;
  let adminState = null; // last session seen, so the owner status line can be re-read in the new language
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
    if (typeof setMatchPlaceholder === "function" && $("match-input")) setMatchPlaceholder();
    if (shim) shim.contextChanged();
    if (adminState) renderAdmin(adminState);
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
    try { history.replaceState(null, "", name === "dash" ? location.pathname : "#" + name); } catch (_) { /* ignore */ }
    if (name === "how" && $("preview-box").open) showPreview();
  }
  for (const t of tabs) $("tab-" + t).addEventListener("click", () => openTab(t));
  $("panel-dash").parentElement.addEventListener("keydown", (e) => {
    if (e.target.getAttribute("role") !== "tab" || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
    const next = tabs[(tabs.indexOf(e.target.id.slice(4)) + 1) % tabs.length];
    openTab(next);
    $("tab-" + next).focus();
  });

  // ---- MCP App preview -------------------------------------------------------------
  // "How it works" shows the ui:// view the way a chat client would: this page acts
  // as an MCP Apps host and the view runs in a sandboxed iframe. It is mounted on
  // first open and re-synced to the user's own layout on every open after that.
  function shimNote(text, err) {
    const n = $("shim-note");
    n.textContent = text === "ui/message"
      ? tr("In a chat this text would go to the host model. Here, use the prompt bar on the Dashboard tab.", "В чате этот текст ушёл бы модели хоста. Здесь пишите в строку промпта на вкладке «Дашборд».")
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
        // Start the view from the signed-in user's own layout, so the preview shows
        // the same dashboard as the Dashboard tab.
        onReady: async (id) => {
          if (me && me.user && id) await postEdit({ mirror: true, dashboard_id: id }).catch(() => {});
          resolve();
        },
        onError: (e) => { shimNote(String((e && e.message) || e), true); resolve(); },
      });
    });
    return shimReady;
  }
  function showPreview() {
    if (!shim) { mountShim(); return; }
    const id = shim.dashboardId();
    (me && me.user && id ? postEdit({ mirror: true, dashboard_id: id }) : Promise.resolve()).then(() => shim.refresh()).catch(() => {});
  }
  // The preview is a second copy of the dashboard: folded by default, mounted when opened.
  $("preview-box").addEventListener("toggle", () => { if ($("preview-box").open) showPreview(); });
  $("preview-link").addEventListener("click", (e) => {
    e.preventDefault();
    openTab("how");
    $("preview-box").open = true;
    $("preview").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  // #preview links to the preview; #mcp is the old link to the same place.
  if (location.hash === "#how" || location.hash === "#mcp" || location.hash === "#preview") {
    openTab("how");
    if (location.hash !== "#how") $("preview-box").open = true;
    if (location.hash !== "#how") setTimeout(() => $("preview").scrollIntoView({ block: "start" }), 0);
  } else openTab("dash");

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
    renderAdmin(m);
    // A deep link to the preview mounts the view before the session is known; mirror
    // now, once: applyMe runs again on every SSE reconnect and must not overwrite
    // edits made to the view since.
    if (signedIn && shim && !mirroredOnHello) {
      mirroredOnHello = true;
      shimReady.then(() => {
        const id = shim.dashboardId();
        if (id) postEdit({ mirror: true, dashboard_id: id }).then(() => shim.refresh()).catch(() => {});
      });
    }
  }
  // ---- owner controls: /share and /unshare as buttons ---------------------------------
  function renderAdmin(m) {
    adminState = m;
    const admin = !!(m && m.user && m.user.admin);
    $("admin-bar").hidden = !admin;
    if (!admin) return;
    const sh = m.shared || {};
    let text;
    // A layout published since the start is what visitors see, even if the saved
    // copy was unreadable; "unreadable" matters only while nothing replaced it.
    if (sh.publishedAt) {
      const when = new Date(sh.publishedAt).toLocaleString(lang === "ru" ? "ru-RU" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
      text = tr("Now visitors see your layout published " + when + ".", "Сейчас посетители видят вашу раскладку, опубликованную " + when + ".");
    } else if (sh.unreadable) {
      text = tr("The published layout could not be read at startup, so visitors see the default layout. Publish again to replace it.",
        "Опубликованную раскладку не удалось прочитать при запуске, поэтому посетители видят стандартную. Опубликуйте её заново.");
    } else text = tr("Now visitors see the default layout.", "Сейчас посетители видят стандартную раскладку.");
    if (!sh.persistent) text += " " + tr("(Kept in memory only: a restart resets it.)", "(Только в памяти: перезапуск её сбросит.)");
    $("admin-status").textContent = text;
  }
  async function adminCommand(cmd) {
    const buttons = [$("admin-share"), $("admin-unshare")];
    buttons.forEach((b) => (b.disabled = true));
    note("…");
    try {
      const { res, body } = await postEdit({ input: cmd });
      note(res.ok ? body.message || "OK" : body.error || "HTTP " + res.status, !res.ok);
    } catch (_) {
      note(tr("Network error: the result is unknown, reload to check.", "Ошибка сети: результат неизвестен, обновите страницу."), true);
    }
    // Refreshing the status is separate: its failure must not rewrite the command's result.
    try {
      const r = await fetch("/api/me");
      if (r.ok) applyMe(await r.json());
    } catch (_) { /* the status line stays as it was */ }
    buttons.forEach((b) => (b.disabled = false));
  }
  $("admin-share").addEventListener("click", () => adminCommand("/share"));
  $("admin-unshare").addEventListener("click", () => adminCommand("/unshare"));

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
      // Edits go to the user's own layout; the preview mirrors it when opened.
      const { res, body } = await postEdit({ input });
      if (res.ok) {
        note(body.message || "OK");
        $("prompt-input").value = "";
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

  // ---- resume matching -------------------------------------------------------------
  // The server ranks with fixed rules and returns reasons; they are shown as
  // text, never markup. Each reason comes in English and Russian.
  const SAMPLE = {
    en: "Senior Python developer, 6 years. FastAPI, Django, PostgreSQL, Kafka, Redis, Docker, Kubernetes, CI/CD. Looking for relocation, from 5000 EUR a month. English B2.",
    ru: "Senior Python-разработчик, 6 лет. FastAPI, Django, PostgreSQL, Kafka, Redis, Docker, Kubernetes, CI/CD. Ищу релокацию, от 5000 EUR в месяц. Английский B2.",
  };
  function setMatchPlaceholder() {
    $("match-input").placeholder = tr("Paste a resume, or just: Go, Kubernetes, Kafka, 7 years, relocation, from 6000 EUR, English B2", "Вставьте резюме или просто: Go, Kubernetes, Kafka, 7 лет, релокация, от 6000 EUR, английский B2");
  }
  setMatchPlaceholder();
  function matchNote(text, err) { const n = $("match-note"); n.textContent = text || ""; n.classList.toggle("err", !!err); }
  function renderMatches(r) {
    const list = $("match-list");
    list.replaceChildren();
    const p = r.profile || {};
    const bits = [];
    bits.push((p.skills && p.skills.length) ? p.skills.join(", ") : tr("no known skills", "известных навыков нет"));
    if (p.grade) bits.push(p.grade);
    if (p.salaryEur) bits.push("~€" + p.salaryEur + tr("/mo", "/мес"));
    if (p.remote) bits.push(tr("remote", "удалёнка"));
    if (p.relocation) bits.push(tr("relocation", "релокация"));
    if (p.english) bits.push("English " + p.english);
    matchNote(tr("Profile read as: ", "Профиль распознан как: ") + bits.join(" · ") + ". " +
      (r.matches.length ? tr(`Top ${r.matches.length} of ${r.open} vacancies posted in the last 12 months.`, `Лучшие ${r.matches.length} из ${r.open} вакансий за последние 12 месяцев.`)
        : r.considered && !r.open ? tr(`The feed has ${r.considered} vacancies, but none was posted in the last 12 months and is still open.`, `В ленте ${r.considered} вакансий, но ни одна не опубликована за последние 12 месяцев или не открыта.`)
        : tr(`No vacancy posted in the last 12 months (${r.open}) shares a skill with this profile.`, `Ни одна из ${r.open} вакансий за 12 месяцев не пересекается с профилем по навыкам.`)) +
      (r.feed && r.feed.status !== "ok" ? " " + tr("The feed is not up to date: these come from an older snapshot.", "Лента сейчас не обновляется: результаты по более старому снимку.") : ""));
    for (const m of r.matches) {
      const li = document.createElement("li");
      li.className = "match-item";
      const score = document.createElement("div");
      score.className = "match-score";
      score.textContent = String(m.score);
      const small = document.createElement("small");
      small.textContent = "/100";
      score.appendChild(small);
      const meter = document.createElement("div");
      meter.className = "match-meter";
      const bar = document.createElement("i");
      bar.style.width = Math.max(0, Math.min(100, Number(m.score) || 0)) + "%";
      meter.appendChild(bar);
      score.appendChild(meter);
      const body = document.createElement("div");
      const title = document.createElement("div");
      title.className = "match-title";
      title.textContent = `${m.title} @ ${m.company}`;
      const when = document.createElement("div");
      when.className = "match-when";
      const posted = Date.parse(m.date);
      if (!Number.isNaN(posted)) {
        const days = Math.floor((Date.now() - posted) / 86400000);
        const day = new Date(posted).toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
        if (days <= 7) { const b = document.createElement("span"); b.className = "gm-meta gm-flag gm-flag-new"; b.textContent = tr("New", "Новая"); when.append(b, " "); }
        when.append(tr("Posted ", "Опубликована ") + day);
        if (m.deadline) {
          const end = new Date(Date.parse(m.deadline)).toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
          when.append(" · " + tr("apply by ", "отклик до ") + end);
        }
      }
      const reasons = document.createElement("div");
      reasons.className = "match-reasons";
      for (const x of m.reasons || []) {
        const s = document.createElement("span");
        s.className = x.ok ? "ok" : "no";
        s.textContent = (lang === "ru" && x.textRu) || x.text;
        reasons.appendChild(s);
      }
      body.append(title, when, reasons);
      li.append(score, body);
      list.appendChild(li);
    }
  }
  let matching = false;
  $("match-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const profile = $("match-input").value.trim();
    if (profile.length < 2 || matching) return;
    matching = true;
    matchNote("…");
    try {
      const res = await fetch("/api/match", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile }) });
      const body = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(body.matches)) renderMatches(body);
      else { $("match-list").replaceChildren(); matchNote(body.error || "HTTP " + res.status, true); }
    } catch (_) {
      matchNote(tr("Network error.", "Ошибка сети."), true);
    } finally { matching = false; }
  });
  $("match-sample").addEventListener("click", () => {
    $("match-input").value = SAMPLE[lang] || SAMPLE.en;
    $("match-form").requestSubmit();
  });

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
