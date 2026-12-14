// Site client: SSE stream of A2UI v1.0 messages, prompt bar, tabs.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  // /api/match returns this many roles at most.
  const MATCH_LIMIT = 10;
  /**
   * The "since your last visit" text. `fresh` (new, current and still listed), `gone` (how many
   * more were posted but no longer are) and `status` come from the page's stream; `match` is the
   * /api/match answer for the saved profile (null = none). `match.openIds` names the roles that
   * read ranked over: any other role is "not ranked", never "does not fit".
   */
  function visitText({ day, fresh, gone, status, match }) {
    const stale = status !== "ok";
    if (!fresh.length) {
      if (stale) return `The latest feed refresh failed, so it is not known whether anything is new since your last visit on ${day}.`;
      return gone
        ? `Nothing posted since your last visit on ${day} is still current: it is closed, past its deadline or older than 30 days.`
        : `Nothing new since your last visit on ${day}.`;
    }
    const parts = [`Since your last visit on ${day}: ${fresh.length} new ${fresh.length === 1 ? "vacancy" : "vacancies"}, marked in the list.`];
    if (stale) parts.push("The latest feed refresh failed, so there may be more.");
    if (!match) return parts.join(" ");
    const ids = new Set(fresh.map((v) => v.id));
    const good = match.matches.filter((m) => ids.has(m.id) && m.score >= 70);
    const open = new Set(match.openIds || []);
    // A post with no stack is never ranked, nor is a role that read did not have as open.
    const noStack = fresh.filter((v) => !(v.stack && v.stack.length)).length;
    const unranked = fresh.filter((v) => !(v.stack && v.stack.length && open.has(v.id))).length;
    const last = match.matches[match.matches.length - 1];
    if (good.length) parts.push(`${good.length} of them fit your saved profile (score 70+): ${good.map((m) => m.title).join(", ")}.`);
    else if (noStack === fresh.length) parts.push("None states a stack, so they were not ranked against your saved profile.");
    else if (unranked === fresh.length) parts.push("Whether any of them fits your saved profile is not known: the ranking did not cover them.");
    else if (match.matches.length >= MATCH_LIMIT && last.score >= 70) parts.push(`None of them is among the top ${MATCH_LIMIT} matches for your saved profile.`);
    else if (unranked) parts.push(`None of the ranked ones fits your saved profile at 70+; ${unranked}${unranked === noStack ? " state no stack and" : ""} were not ranked.`);
    else parts.push("None of them fits your saved profile at 70+.");
    return parts.join(" ");
  }
  window.GmApp = { _test: { visitText } };
  function focusDirectoryTrigger() {
    var buttons = document.querySelectorAll('[popovertarget="mx-apps"]');
    Array.from(buttons).find(function (button) { return button.getClientRects().length; })?.focus();
  }
  // A disappearing control can blur before the breakpoint event or
  // still have focus when it arrives. Include nested mobile links.
  function restoreDirectoryFocus(target) {
    var menu = document.getElementById('mx-apps');
    var inside = menu?.hidePopover && menu.matches(':popover-open') && menu.contains(target);
    var trigger = target?.matches('.mx-head [popovertarget="mx-apps"]');
    var hiddenLink = target?.matches('.mx-links > a') && !target.getClientRects().length;
    if (inside || trigger || hiddenLink) focusDirectoryTrigger();
  }
  document.addEventListener('focusout', function (event) {
    var target = event.target;
    if (!event.relatedTarget && target instanceof HTMLElement && !target.getClientRects().length) {
      restoreDirectoryFocus(target);
    }
  });
  window.matchMedia?.('(max-width: 960px)')?.addEventListener?.('change', function () {
    var menu = document.getElementById('mx-apps');
    restoreDirectoryFocus(document.activeElement);
    if (menu?.hidePopover && menu.matches(':popover-open')) menu.hidePopover();
  });
  // Native popovers light-dismiss on pointer clicks and Escape, but not Tab.
  document.addEventListener('focusin', function (event) {
    var menu = document.getElementById('mx-apps');
    if (!menu || !menu.hidePopover || menu.contains(event.target)) return;
    if (event.target.popoverTargetElement === menu) return;
    if (menu.matches(':popover-open')) menu.hidePopover();
  });
  const root = document.documentElement;
  root.classList.add("js");

  // Declared up front: the preview and the session fill them in later.
  let me = null;
  let shim = null;
  let shimReady = null;
  let mirroredOnHello = false;
  // /s/<id>: a shared layout, read-only. shareState is what the server said about it:
  // {kind: "loading" | "ok" | "absent" | "error", share?}.
  const shareMatch = /^\/s\/([^/]+)$/.exec(location.pathname);
  const shareId = shareMatch ? shareMatch[1] : null;
  let shareState = null;
  let es = null;
  // The first data model the stream delivers, for the hero walkthrough: one
  // stream per page.
  let firstData;
  window.GmFirstData = new Promise((resolve) => { firstData = resolve; });
  const renderer = GmA2UI.create($("surface"), {
    onError: (e) => console.warn("[a2ui]", e.code, e.message),
    onState: writeUrlState,
    // "Clear" on the saved-filter strip, shown only on the signed-in user's own layout:
    // not on a /s/<id> share, not on the published layout an anonymous visitor sees.
    canCommand: () => !!(me && me.user) && !shareId,
    onCommand: async (cmd) => {
      if (!(me && me.user) || shareId) return;
      try {
        const { res, body } = await postEdit({ input: cmd });
        note(res.ok ? body.message || "OK" : body.error || "HTTP " + res.status, !res.ok);
      } catch (_) { note("Network error: the result is unknown, reload to check.", true); }
    },
  });

  // ---- personal layer: this device only ---------------------------------------------
  // Marks, the previous visit and (if asked) the profile live in localStorage; nothing
  // of it is sent anywhere except the profile, to /api/match, when ranking.
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem("gm-" + k)); } catch (_) { return null; } },
    set(k, v) { try { if (v === null || v === undefined) localStorage.removeItem("gm-" + k); else localStorage.setItem("gm-" + k, JSON.stringify(v)); } catch (_) { /* private mode */ } },
  };
  let markMap = store.get("marks");
  if (!markMap || typeof markMap !== "object" || Array.isArray(markMap)) markMap = {};
  const marks = {
    get: (k) => (Object.prototype.hasOwnProperty.call(markMap, k) ? markMap[k] : null),
    set(k, m) {
      if (m) markMap[k] = m; else delete markMap[k];
      store.set("marks", markMap);
      updateForget();
    },
  };
  // The previous visit: kept for this tab session, so a reload does not reset "new since".
  let prevVisit = null;
  try {
    const held = sessionStorage.getItem("gm-prev-visit");
    if (held !== null) prevVisit = Number(held) || null;
    else {
      const last = Number(store.get("last-visit")) || null;
      prevVisit = last;
      sessionStorage.setItem("gm-prev-visit", String(last || ""));
    }
  } catch (_) { prevVisit = Number(store.get("last-visit")) || null; }
  store.set("last-visit", Date.now());
  renderer.setPersonal({ marks, since: prevVisit });

  // ---- view state in the URL ----------------------------------------------------------
  // Filters, sort, scheme, density and list layout: enough to share "my view" as a link.
  // The full A2UI layout is too large for a URL; shared layouts use /s/<id>.
  const VIEW_KEYS = { sort: "sort", theme: "scheme", density: "density", layout: "layout" };
  const FILTER_KEYS = ["stack", "location", "format", "company", "currency"];
  let viewState = { filters: {}, view: {} };
  function readUrlState() {
    const q = new URLSearchParams(location.search);
    const view = {};
    for (const [param, key] of Object.entries(VIEW_KEYS)) if (q.get(param)) view[key] = q.get(param);
    const filters = {};
    for (const k of FILTER_KEYS) if (q.get(k)) filters[k] = k === "stack" ? q.get(k).split(",").filter(Boolean) : q.get(k);
    return { view, filters };
  }
  function writeUrlState(st) {
    viewState = st;
    const q = new URLSearchParams(location.search);
    for (const k of [...Object.keys(VIEW_KEYS), ...FILTER_KEYS]) q.delete(k);
    for (const [param, key] of Object.entries(VIEW_KEYS)) if (st.view[key]) q.set(param, st.view[key]);
    for (const k of FILTER_KEYS) {
      const v = st.filters[k];
      if (Array.isArray(v) ? v.length : v) q.set(k, Array.isArray(v) ? v.join(",") : v);
    }
    const qs = q.toString();
    try { history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash); } catch (_) { /* ignore */ }
  }
  { const st = readUrlState(); if (Object.keys(st.view).length || Object.keys(st.filters).length) renderer.setView(st.view, st.filters); }
  // ---- tabs ----------------------------------------------------------------------
  const tabs = ["dash", "how"];
  function openTab(name) {
    for (const t of tabs) {
      const on = t === name;
      $("tab-" + t).setAttribute("aria-selected", String(on));
      $("panel-" + t).hidden = !on;
    }
    try { history.replaceState(null, "", location.pathname + location.search + (name === "dash" ? "" : "#" + name)); } catch (_) { /* ignore */ }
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
      ? "In a chat this text would go to the host model. Here, use the prompt bar on the Dashboard tab."
      : text;
    n.style.color = err ? "var(--danger-ink)" : "";
  }
  function mountShim() {
    if (shim) return shimReady;
    shimReady = new Promise((resolve) => {
      shim = GmHostShim.mount({
        container: $("shim"),
        log: $("shim-log"),
        theme: pageTheme,
        onNote: shimNote,
        // Start the view from the signed-in user's own layout, so the preview shows
        // the same dashboard as the Dashboard tab.
        onReady: async (id) => {
          if (me && me.user && id && !shareId) await postEdit({ mirror: true, dashboard_id: id }).catch(() => {});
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
    (me && me.user && id && !shareId ? postEdit({ mirror: true, dashboard_id: id }) : Promise.resolve()).then(() => shim.refresh()).catch(() => {});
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
  // The hero sits above both tabs, its targets inside the dashboard: switch to it first,
  // then scroll (openTab rewrites the hash, so the anchor alone would not move).
  const heroTo = (id, before) => (e) => {
    e.preventDefault();
    openTab("dash");
    if (before) before();
    $(id).scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  };
  $("hero-connect").addEventListener("click", heroTo("connect"));
  $("hero-match").addEventListener("click", heroTo("match", () => { $("match").open = true; }));
  // One click to an explained result: the sample profile, ranked, no sign-in.
  $("hero-try").addEventListener("click", heroTo("match", () => { $("match").open = true; $("match-sample").click(); }));

  // theme.js (registered first) keeps data-theme on the system setting; the chat-host preview is told after it.
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (shim) shim.contextChanged(); });
  function pageTheme() { return root.dataset.theme || "light"; }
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
    // A shared layout is read-only: no prompt, no owner controls, no share bar.
    $("editbar").hidden = !!shareId;
    $("share-bar").hidden = !signedIn || !!shareId;
    if (m && m.share && shareState && shareState.kind === "ok") shareState.share = m.share;
    if (shareState) renderShare();
    renderSharePersist();
    setPlaceholder();
    renderAdmin(m);
    renderer.render(); // the saved-filter strip's Clear button depends on who is signed in
    // A deep link to the preview mounts the view before the session is known; mirror
    // now, once: applyMe runs again on every SSE reconnect and must not overwrite
    // edits made to the view since.
    if (signedIn && shim && !mirroredOnHello && !shareId) {
      mirroredOnHello = true;
      shimReady.then(() => {
        const id = shim.dashboardId();
        if (id) postEdit({ mirror: true, dashboard_id: id }).then(() => shim.refresh()).catch(() => {});
      });
    }
  }
  // ---- owner controls: /share and /unshare as buttons ---------------------------------
  function renderAdmin(m) {
    const admin = !!(m && m.user && m.user.admin);
    $("admin-bar").hidden = !admin;
    if (!admin) return;
    const sh = m.shared || {};
    let text;
    // A layout published since the start is what visitors see, even if the saved
    // copy was unreadable; "unreadable" matters only while nothing replaced it.
    if (sh.publishedAt) {
      const when = new Date(sh.publishedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
      text = "Now visitors see your layout published " + when + ".";
    } else if (sh.unreadable) {
      text = "The published layout could not be read at startup, so visitors see the default layout. Publish again to replace it.";
    } else text = "Now visitors see the default layout.";
    if (!sh.persistent) text += " " + "(Kept in memory only: a restart resets it.)";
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
      note("Network error: the result is unknown, reload to check.", true);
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

  // ---- shareable layouts ---------------------------------------------------------------
  // Everything from the server is set as text; a share never brings markup.
  function fmtWhen(iso) {
    const t = Date.parse(iso);
    return Number.isNaN(t) ? "" : new Date(t).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  }
  function shareNote(text, err) { const n = $("share-note"); n.textContent = text || ""; n.classList.toggle("err", !!err); }
  function signInHref(next) {
    const f = (me && me.features) || {};
    return (f.google || !f.devLogin ? "/auth/login" : "/auth/dev-login") + "?next=" + encodeURIComponent(next);
  }
  function renderShare() {
    const st = shareState;
    $("share-view").hidden = !st;
    if (!st) return;
    for (const k of ["loading", "ok", "absent", "error"]) $("share-" + k).hidden = st.kind !== k;
    if (st.kind !== "ok") return;
    const sh = st.share || {};
    let meta = "Shared " + fmtWhen(sh.createdAt) + ".";
    if (sh.mine) meta += " " + "You made this link.";
    if (sh.persistent === false) meta += " " + "(Kept in memory only: a server restart removes this link.)";
    $("share-meta").textContent = meta;
    const signedIn = !!(me && me.user);
    const f = (me && me.features) || {};
    $("share-copy").hidden = !signedIn;
    $("share-signin").hidden = signedIn || !(f.google || f.devLogin);
    $("share-signin").href = signInHref(location.pathname);
    $("share-delete").hidden = !sh.mine;
  }
  function setShare(kind, share) {
    shareState = { kind, share: share || null };
    if (kind !== "ok") {
      if (es) { es.close(); es = null; }
      renderer.reset();
      $("surface").replaceChildren();
    }
    renderShare();
  }
  async function loadShare() {
    if (!shareState || shareState.kind !== "ok") setShare("loading");
    let res;
    try { res = await fetch("/api/shares/" + encodeURIComponent(shareId)); } catch (_) { res = null; }
    if (res && res.status === 404) return setShare("absent");
    const body = res && res.ok ? await res.json().catch(() => null) : null;
    // Anything but a clear 200 or 404 is "could not tell", never "removed".
    if (!body || typeof body.id !== "string") return setShare("error");
    setShare("ok", body);
    connect();
  }
  if (shareId) {
    $("share-retry").addEventListener("click", () => { shareNote(""); loadShare(); });
    $("share-copy").addEventListener("click", async () => {
      $("share-copy").disabled = true;
      shareNote("…");
      try {
        const res = await fetch("/api/shares/" + encodeURIComponent(shareId) + "/copy", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        const body = await res.json().catch(() => ({}));
        if (res.ok) { location.href = "/"; return; }
        shareNote(res.status === 404 ? "This shared layout does not exist or was removed." : body.error || "HTTP " + res.status, true);
      } catch (_) {
        shareNote("Network error: your dashboard may or may not have changed, open it to check.", true);
      }
      $("share-copy").disabled = false;
    });
    $("share-delete").addEventListener("click", async () => {
      if (!confirm("Remove this link? Anyone who opens it will see that it was removed.")) return;
      $("share-delete").disabled = true;
      shareNote("…");
      try {
        const res = await fetch("/api/shares/" + encodeURIComponent(shareId), { method: "DELETE" });
        const body = await res.json().catch(() => ({}));
        if (res.ok || res.status === 404) { shareNote(""); setShare("absent"); return; }
        shareNote(body.error || "HTTP " + res.status, true);
      } catch (_) {
        shareNote("Network error: the link may still work, reload to check.", true);
      }
      $("share-delete").disabled = false;
    });
  }

  // The share bar on the dashboard: create a link, list and remove your own.
  function renderSharePersist() {
    const f = (me && me.features) || {};
    const persistent = !!(f.shares && f.shares.persistent);
    $("share-persist").textContent = persistent ? "" : "Links are kept in memory only on this server: a restart removes them.";
  }
  function shareMineNote(text, err) { const n = $("share-mine-note"); n.textContent = text || ""; n.classList.toggle("err", !!err); }
  async function loadMine() {
    const list = $("share-list");
    shareMineNote("…");
    let res;
    try { res = await fetch("/api/shares"); } catch (_) { res = null; }
    const body = res && res.ok ? await res.json().catch(() => null) : null;
    list.replaceChildren();
    if (!body || !Array.isArray(body.shares)) {
      // Not "you have no links": we could not find out.
      shareMineNote("Your links could not be loaded right now.", true);
      return;
    }
    shareMineNote(body.shares.length ? "" : "You have not shared any layout yet.");
    for (const x of body.shares) {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = "/s/" + encodeURIComponent(x.id);
      const code = document.createElement("code");
      code.textContent = x.url;
      a.appendChild(code);
      const when = document.createElement("span");
      when.textContent = fmtWhen(x.createdAt);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn";
      del.textContent = "Remove";
      del.addEventListener("click", async () => {
        del.disabled = true;
        try {
          const r = await fetch("/api/shares/" + encodeURIComponent(x.id), { method: "DELETE" });
          const b = await r.json().catch(() => ({}));
          if (r.ok || r.status === 404) li.remove();
          else { shareMineNote(b.error || "HTTP " + r.status, true); del.disabled = false; }
        } catch (_) {
          shareMineNote("Network error: the link may still work, reload to check.", true);
          del.disabled = false;
        }
      });
      li.append(a, " ", when, " ", del);
      list.appendChild(li);
    }
  }
  $("share-mine").addEventListener("toggle", () => { if ($("share-mine").open) loadMine(); });
  $("share-create").addEventListener("click", async () => {
    $("share-create").disabled = true;
    note("…");
    try {
      const res = await fetch("/api/shares", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = await res.json().catch(() => ({}));
      if (res.ok && typeof body.url === "string") {
        note("");
        $("share-link").textContent = body.url;
        $("share-result").hidden = false;
        if ($("share-mine").open) loadMine();
      } else note(body.error || "HTTP " + res.status, true);
    } catch (_) {
      note("Network error: a link may or may not have been created; check “Your shared links”.", true);
    }
    $("share-create").disabled = false;
  });
  copyFrom($("share-link-copy"), () => $("share-link").textContent);

  function setPlaceholder() {
    const llm = !(me && me.features && me.features.llm === false);
    $("prompt-input").placeholder = llm
      ? "Describe a change, e.g. make the salary chart bigger, or /filter stack:Go"
      : "/filter stack:Go · /sort salary · /help";
  }
  $("signout").addEventListener("click", async () => {
    try { await fetch("/auth/logout", { method: "POST" }); } catch (_) { /* ignore */ }
    location.reload();
  });
  if (new URLSearchParams(location.search).get("login") === "failed") {
    note("Sign-in did not complete. Try again.", true);
    try { const q = new URLSearchParams(location.search); q.delete("login"); const qs = q.toString(); history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash); } catch (_) { /* ignore */ }
  }

  async function postEdit(payload) {
    const res = await fetch("/api/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const body = await res.json().catch(() => ({}));
    return { res, body };
  }

  // A free-text edit runs over AG-UI (/agui), so the page can say what the
  // model is doing. Resolves to true when the run finished, false when it was
  // refused or failed; throws when the outcome is unknown.
  async function runPrompt(text, onEvent) {
    const id = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const res = await fetch("/agui", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ threadId: "web", runId: id(), messages: [{ id: id(), role: "user", content: text }], tools: [], context: [], state: {}, forwardedProps: {} }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      onEvent({ type: "RUN_ERROR", message: body.error || "HTTP " + res.status });
      return false;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop();
      for (const block of blocks) {
        if (!block.startsWith("data:")) continue; // keep-alive comments
        const event = JSON.parse(block.slice(5));
        onEvent(event);
        if (event.type === "RUN_ERROR" || event.type === "RUN_FINISHED") return event.type === "RUN_FINISHED";
      }
    }
    throw new Error("the run ended without a result");
  }

  function note(text, err) { const n = $("prompt-note"); n.textContent = text || ""; n.classList.toggle("err", !!err); }

  const runLog = GmRunLog.mount($("run-log"));
  let busy = false;
  $("prompt").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("prompt-input").value.trim();
    if (!input || busy) return;
    busy = true;
    $("prompt-send").disabled = true;
    const command = input.startsWith("/");
    note(command ? "…" : "");
    let run = null;
    try {
      // Edits go to the user's own layout; the preview mirrors it when opened.
      if (command) {
        const { res, body } = await postEdit({ input });
        if (res.ok) {
          note(body.message || "OK");
          $("prompt-input").value = "";
        } else note((body.error || "HTTP " + res.status) + (Array.isArray(body.problems) ? "\n" + body.problems.join("\n") : ""), true);
      } else {
        $("run-status").textContent = "";
        run = GmRunLog.start(input, performance.now());
        runLog.add(run);
        await runPrompt(input, (event) => { GmRunLog.apply(run, event, performance.now()); runLog.render(); });
        // Screen readers get the outcome once, not the whole log on every step.
        $("run-status").textContent = run.reply;
        // The prompt stays, selected: easy to adjust, and typing replaces it.
        $("prompt-input").select();
      }
    } catch (_) {
      // The server applies an edit whether or not the answer reaches the page.
      if (run) {
        GmRunLog.lose(run, performance.now());
        runLog.render();
        $("run-status").textContent = "The connection dropped: the edit may or may not have been applied.";
      }
      else note("Network error: the command may or may not have been applied; check the dashboard.", true);
    } finally {
      busy = false;
      $("prompt-send").disabled = !(me && me.user);
    }
  });
  // Without a sign-in the deterministic commands still work, on this viewer's view only.
  const localHistory = []; // signed-out /undo steps back one command at a time
  function tryLocally(text) {
    const v = Object.assign({}, viewState.view);
    const f = Object.assign({}, viewState.filters);
    if (text === "/undo") {
      const prev = localHistory.pop();
      if (!prev) return "empty";
      renderer.setView(prev.view, prev.filters);
      return true;
    }
    let m;
    if ((m = /^\/filter stack:(\S+)$/.exec(text))) f.stack = m[1].split(",");
    else if ((m = /^\/sort (date|salary)$/.exec(text))) v.sort = m[1];
    else if ((m = /^\/theme (light|dark|auto)$/.exec(text))) v.scheme = m[1];
    else if ((m = /^\/layout (cards|table|compact)$/.exec(text))) v.layout = m[1];
    else return false;
    localHistory.push({ view: Object.assign({}, viewState.view), filters: Object.assign({}, viewState.filters) });
    if (localHistory.length > 20) localHistory.shift();
    renderer.setView(v, f);
    return true;
  }
  for (const b of $("examples").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      if (!(me && me.user)) {
        const done = tryLocally(b.dataset.text);
        if (done === "empty") { note("Nothing to undo."); return; }
        if (done) {
          note("Applied to your view only. Undo with /undo; the link in the address bar keeps this view.");
          return;
        }
        note("A free-text change goes to a model: sign in to use it.", true);
        return;
      }
      $("prompt-input").value = b.dataset.text;
      $("prompt-input").focus();
    });
  }

  // ---- resume matching -------------------------------------------------------------
  // The server ranks with fixed rules and returns reasons; they are shown as
  // text, never markup. The page shows the English text.
  const SAMPLE = "Senior Python developer, 6 years. FastAPI, Django, PostgreSQL, Kafka, Redis, Docker, Kubernetes, CI/CD. Looking for relocation, from 5000 EUR a month. English B2.";
  function matchNote(text, err) { const n = $("match-note"); n.textContent = text || ""; n.classList.toggle("err", !!err); }
  /** Scroll to a ranked role's card in the dashboard and mark it for a moment. */
  function showRole(id) {
    const card = renderer.reveal(id);
    if (!card) {
      // Only a role the dashboard has loaded can be said to be hidden by it.
      matchNote(feedNow().vacancies.some((v) => v.id === id)
        ? "This role is not in the list above right now: a filter or the layout hides it. Clear the filters, or open it in the bot."
        : "The list above has not loaded this role. Reload the page, or open it in the bot.");
      return;
    }
    card.classList.add("gm-reveal");
    card.setAttribute("tabindex", "-1");
    card.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
    card.focus({ preventScroll: true });
    setTimeout(() => card.classList.remove("gm-reveal"), 2400);
  }
  function renderMatches(r) {
    const list = $("match-list");
    list.replaceChildren();
    const p = r.profile || {};
    const bits = [];
    bits.push((p.skills && p.skills.length) ? p.skills.join(", ") : "no known skills");
    if (p.grade) bits.push(p.grade);
    if (p.salaryEur) bits.push("~€" + p.salaryEur + "/mo");
    if (p.remote) bits.push("remote");
    if (p.relocation) bits.push("relocation");
    if (p.english) bits.push("English " + p.english);
    matchNote("Profile read as: " + bits.join(" · ") + ". " +
      (r.matches.length ? `Top ${r.matches.length} of ${r.open} vacancies posted in the last 12 months.`
        : r.considered && !r.open ? `The feed has ${r.considered} vacancies, but none was posted in the last 12 months and is still open.`
        : `No vacancy posted in the last 12 months (${r.open}) shares a skill with this profile.`) +
      (r.feed && r.feed.status !== "ok" ? " " + "The feed is not up to date: these come from an older snapshot." : ""));
    // Roles whose posts confirm every condition the profile states (salary, remote,
    // relocation, English) come first; the rest are close options, labelled with what
    // they miss or what their post does not say.
    const { stated, meets, close } = GmA2UI.matchGroups(r.matches, p);
    const UNMET = { salary: "salary", format: "format", relocation: "relocation", english: "English" };
    // A heading row, not a list entry: screen readers do not count it as an item.
    const head = (text) => { const h = document.createElement("li"); h.className = "match-group"; h.setAttribute("role", "presentation"); h.textContent = text; list.appendChild(h); };
    const groups = stated ? [[meets, `Meet your conditions (${meets.length})`], [close, `Close options (${close.length}): miss a condition you set, or the post does not say`]] : [[r.matches, ""]];
    for (const [group, label] of groups) {
    if (!group.length) continue;
    if (label) head(label);
    for (const m of group) {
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
      // The title opens the role's card in the dashboard below (salary, stack, the link to its page).
      const title = document.createElement("button");
      title.type = "button";
      title.className = "match-title";
      title.textContent = `${m.title} @ ${m.company}`;
      title.addEventListener("click", () => showRole(m.id));
      const when = document.createElement("div");
      when.className = "match-when";
      const posted = Date.parse(m.date);
      if (!Number.isNaN(posted)) {
        const days = Math.floor((Date.now() - posted) / 86400000);
        const day = new Date(posted).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
        if (days <= 7) { const b = document.createElement("span"); b.className = "gm-meta gm-flag gm-flag-new"; b.textContent = "New"; when.append(b, " "); }
        when.append("Posted " + day);
        if (m.deadline) {
          const end = new Date(Date.parse(m.deadline)).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
          when.append(" · " + "apply by " + end);
        }
      }
      const reasons = document.createElement("div");
      reasons.className = "match-reasons";
      if (m.weak) { const w = document.createElement("span"); w.className = "weak"; w.textContent = "weak match"; reasons.appendChild(w); }
      if (m.unmet && m.unmet.length) { const u = document.createElement("span"); u.className = "no"; u.textContent = "misses: " + m.unmet.map((k) => UNMET[k] || k).join(", "); reasons.appendChild(u); }
      if (stated && m.unstated && m.unstated.length) { const u = document.createElement("span"); u.className = "no"; u.textContent = "post does not state: " + m.unstated.map((k) => UNMET[k] || k).join(", "); reasons.appendChild(u); }
      for (const x of m.reasons || []) {
        const s = document.createElement("span");
        s.className = x.ok ? "ok" : x.unsure ? "unsure" : "no";
        s.textContent = x.text;
        reasons.appendChild(s);
      }
      const links = document.createElement("div");
      links.className = "match-links";
      const show = document.createElement("button");
      show.type = "button";
      show.className = "linkbtn match-show";
      show.textContent = "Show in the list ↑";
      show.addEventListener("click", () => showRole(m.id));
      // The role's own getmatch.ru page when its post linked one (same allowlist as the
      // cards), and no link otherwise: the bot chat has no public per-post links.
      const page = GmA2UI.vacancyHref(m.url);
      links.append(show);
      if (page) {
        const out = document.createElement("a");
        out.className = "gm-cta";
        out.href = page; out.target = "_blank"; out.rel = "noopener noreferrer";
        out.textContent = "Open on getmatch.ru ↗";
        links.append(out);
      }
      body.append(title, when, reasons, links);
      li.append(score, body);
      list.appendChild(li);
    }
    }
  }
  // ---- salary benchmark ---------------------------------------------------------------
  // Counts against the ranges employers posted in the last 12 months, never a percentile:
  // there are a few dozen such roles a year. The sample size is always on screen.
  function feedNow() {
    const s = renderer.state().values().next().value;
    const d = (s && s.data) || {};
    const status = d.feed && d.feed.status;
    return { vacancies: Array.isArray(d.vacancies) ? d.vacancies : [], fx: d.fx || {}, status, fetchedAt: d.feed && d.feed.fetchedAt, known: status === "ok" || status === "stale" };
  }
  let lastProfile = null;
  // Bumped by "Forget me": an answer asked for before it brings nothing back.
  let forgotten = 0;
  function renderBench() {
    const box = $("bench");
    const p = lastProfile;
    if (!p || !p.salaryEur) { box.hidden = true; renderer.setPersonal({ expectEUR: null }); return; }
    renderer.setPersonal({ expectEUR: p.salaryEur });
    const f = feedNow();
    if (!f.known) { box.hidden = true; return; }
    const now = Date.now();
    const b = GmA2UI.benchmark(f.vacancies.filter((v) => GmA2UI.inMarket(v, now)), p.salaryEur, p.skills || [], f.fx, 10);
    box.replaceChildren();
    const older = f.status === "stale" ? " From an older feed snapshot: the latest refresh failed." : "";
    if (!b.n) { box.textContent = "No vacancy in the last 12 months states a salary, so there is nothing to compare with." + older; box.hidden = false; return; }
    const eur = "€" + Math.round(p.salaryEur).toLocaleString("en-GB");
    const scope = b.scope === "skills"
      ? `${b.n} vacancies with your skills`
      : `all ${b.n} vacancies with a salary (only ${b.skillMatches} share your skills, too few on their own)`;
    const head = document.createElement("b");
    head.textContent = `Your ${eur}/month against ${scope}, last 12 months:`;
    const line = document.createElement("div");
    line.textContent = `above the range in ${b.above}, within it in ${b.within}, below it in ${b.below}.`;
    const sub = document.createElement("div");
    sub.className = "bench-sub";
    const cur = b.currencies.filter((c) => c.n >= 3).map((c) => `${c.currency}: ${c.wouldPay} of ${c.n} would pay it`);
    sub.textContent = (cur.length ? cur.join(" · ") + ". " : "") +
      "Posted ranges, not what people earn; currencies converted at fixed demo rates. The dashed line on the salary chart marks you." + older;
    box.append(head, line, sub);
    box.hidden = false;
  }

  let matching = false;
  async function runMatch(profile) {
    const res = await fetch("/api/match", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile }) });
    const body = await res.json().catch(() => ({}));
    return { res, body };
  }
  $("match-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const profile = $("match-input").value.trim();
    if (profile.length < 2 || matching) return;
    matching = true;
    matchNote("…");
    store.set("profile", $("match-remember").checked ? profile : null);
    updateForget();
    const asked = forgotten;
    try {
      const { res, body } = await runMatch(profile);
      if (asked !== forgotten) return;
      if (res.ok && Array.isArray(body.matches)) { renderMatches(body); lastProfile = body.profile || null; renderBench(); }
      else { $("match-list").replaceChildren(); matchNote(body.error || "HTTP " + res.status, true); }
    } catch (_) {
      matchNote("Network error.", true);
    } finally { matching = false; }
  });
  $("match-remember").addEventListener("change", () => {
    if (!$("match-remember").checked) store.set("profile", null);
    else if ($("match-input").value.trim().length >= 2) store.set("profile", $("match-input").value.trim());
    updateForget();
  });
  const remembered = store.get("profile");
  if (typeof remembered === "string" && remembered.length >= 2) { $("match-input").value = remembered; $("match-remember").checked = true; }
  function updateForget() {
    $("forget-me").hidden = !(store.get("profile") || Object.keys(markMap).length);
  }
  updateForget();
  $("forget-me").addEventListener("click", () => {
    for (const k of ["profile", "marks", "last-visit"]) store.set(k, null);
    try { sessionStorage.removeItem("gm-prev-visit"); } catch (_) { /* ignore */ }
    markMap = {};
    $("match-remember").checked = false;
    $("match-input").value = "";
    lastProfile = null;
    forgotten++;
    prevVisit = null; // the feed may not be in yet: no banner for a forgotten visit
    renderer.setPersonal({ since: null, expectEUR: null });
    renderBench();
    visit = null;
    $("visit-banner").hidden = true;
    updateForget();
    matchNote("Forgotten: nothing about you is kept on this device now.");
  });

  // ---- "since your last visit" --------------------------------------------------------
  // Shown once per tab session, when the feed is in and there was an earlier visit. While it
  // is up it follows the stream, so it never says more than the latest feed state does.
  let visitShown = false;
  let visit = null; // {match}: the ranking read for the banner; null = no banner
  function paintVisit() {
    if (!visit) return;
    const f = feedNow();
    $("visit-banner").hidden = !f.known;
    if (!f.known) return;
    const now = Date.now();
    const posted = f.vacancies.filter((v) => Date.parse(v.date) > prevVisit);
    // A role archived on getmatch.ru is left out of the list and of the ranking.
    const fresh = posted.filter((v) => v.listing !== "closed" && GmA2UI.freshness(v, now) !== "archive");
    const day = new Date(prevVisit).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    const text = visitText({ day, fresh, gone: posted.length - fresh.length, status: f.status, match: visit.match });
    if ($("visit-text").textContent !== text) $("visit-text").textContent = text;
  }
  async function showSinceVisit() {
    if (visitShown || !prevVisit) return;
    const f = feedNow();
    if (!f.known) return;
    visitShown = true;
    const profile = store.get("profile");
    let match = null;
    const asked = forgotten;
    if (f.vacancies.some((v) => Date.parse(v.date) > prevVisit) && typeof profile === "string" && profile.length >= 2) {
      try {
        const { res, body } = await runMatch(profile);
        if (asked === forgotten && res.ok && Array.isArray(body.matches)) {
          match = body;
          lastProfile = body.profile || null;
          renderBench();
        }
      } catch (_) { /* the count stands on its own */ }
    }
    if (asked !== forgotten) return;
    visit = { match };
    paintVisit();
  }
  $("visit-close").addEventListener("click", () => { visit = null; $("visit-banner").hidden = true; });
  $("match-sample").addEventListener("click", () => {
    $("match-input").value = SAMPLE;
    $("match-form").requestSubmit();
  });

  // ---- stream ------------------------------------------------------------------------
  /** The hero walkthrough loads after this script: it reads GmLatestFeed and GmFailedFeed, then is called. */
  let feedRead = false;
  function tellWalkthrough() {
    const f = feedNow();
    if (!f.status) return;
    window.GmLatestFeed = { status: f.status, fetchedAt: f.fetchedAt };
    // The last failure is kept too: a later state must not hide it from a script not loaded yet.
    if (f.status === "stale" || (f.status === "unavailable" && feedRead)) window.GmFailedFeed = window.GmLatestFeed;
    if (f.known) feedRead = true;
    window.GmWalk?.feed?.(window.GmLatestFeed);
  }
  function connect() {
    if (es) es.close();
    const stream = new EventSource(shareId ? "/api/stream?share=" + encodeURIComponent(shareId) : "/api/stream");
    es = stream;
    stream.addEventListener("share-removed", () => setShare("absent"));
    stream.addEventListener("hello", (ev) => {
      renderer.reset({ keepView: true }); // a (re)connect replays the surface; keep the viewer's own view
      try { applyMe(JSON.parse(ev.data)); } catch (_) { /* ignore */ }
    });
    stream.addEventListener("a2ui", (ev) => {
      let msgs;
      try { msgs = JSON.parse(ev.data); } catch (_) { return; }
      if (!Array.isArray(msgs)) return;
      renderer.process(msgs);
      if (msgs[0] && msgs[0].createSurface) firstData(msgs[0].createSurface.dataModel);
      inspect(msgs);
      showSinceVisit();
      paintVisit();
      tellWalkthrough();
      if (lastProfile) renderBench();
    });
    stream.onerror = () => {
      if (stream.readyState !== EventSource.CLOSED || es !== stream) return;
      // A shared view asks again whether the link exists before reconnecting.
      setTimeout(shareId ? loadShare : connect, 5000);
    };
  }
  if (shareId) {
    $("editbar").hidden = true;
    // Header sign-in buttons come back to this link.
    $("signin").href = "/auth/login?next=" + encodeURIComponent(location.pathname);
    $("devlogin").href = "/auth/dev-login?next=" + encodeURIComponent(location.pathname);
    loadShare();
  } else connect();
})();
