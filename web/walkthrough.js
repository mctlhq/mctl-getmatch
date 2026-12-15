// Hero walkthrough, a loop of two scenes. First an edit by prompt: a real model
// run recorded by the server (steps, durations, reply and the layout the model
// produced) while the vacancy list moves up and narrows to relocation, over
// vacancies from the feed; without a usable recording, a scripted replay
// labelled as such. Then the sample profile, ranked against the feed. Every value from the server is set with textContent; links are
// https only. With reduced motion the final frame is shown and nothing moves.
(function () {
  "use strict";
  /** What the edit scene shows: the open recent roles, and which of them offer relocation. */
  function editView(vacancies, fresh) {
    const current = vacancies.filter((v) => v.listing !== "closed" && fresh(v) !== "archive");
    // A short sample in feed order with both kinds in it, so the filter visibly removes rows.
    const kept = current.filter((v) => v.relocation);
    const other = current.filter((v) => !v.relocation);
    const stay = Math.min(kept.length, Math.max(2, 5 - other.length));
    const shown = new Set(kept.slice(0, stay).concat(other.slice(0, 5 - stay)));
    return { rows: current.filter((v) => shown.has(v)), kept: kept.length, total: current.length };
  }
  /** The count under the filtered list. Zero is an answer from a read feed, and is said as one. */
  function keptText(view) {
    if (!view.total) return "No recent roles to show.";
    if (!view.kept) return "None of " + view.total + " open recent roles offers relocation.";
    return view.kept + " of " + view.total + " open recent roles offer relocation.";
  }
  const EDIT = "Put the vacancy list first and show only jobs with relocation";
  const REPLY = "Moved the list to the top and kept relocation only.";

  const SCRIPT = {
    before: [{ id: "title", component: "Text" }, { id: "kpis", component: "Row" }, { id: "charts", component: "Row" }, { id: "jobs", component: "Column", hasList: true }],
    after: [{ id: "jobs", component: "Column", hasList: true }, { id: "title", component: "Text" }, { id: "kpis", component: "Row" }, { id: "charts", component: "Row" }],
  };
  /** What the edit scene plays: the server's recorded real run when it can be drawn, else the script. */
  function editPlan(record) {
    const ok = record && record.usable === true && Array.isArray(record.steps) && record.steps.length > 0 && record.steps.every((s) => s && typeof s.name === "string") &&
      Array.isArray(record.before) && Array.isArray(record.after) &&
      typeof record.prompt === "string" && record.prompt && typeof record.reply === "string" && record.reply && typeof record.model === "string" && recordedAt(record.at) !== "";
    if (!ok) return { real: false, prompt: EDIT, steps: [{ name: "generate" }, { name: "validate" }], reply: REPLY, before: SCRIPT.before, after: SCRIPT.after };
    return { real: true, prompt: String(record.prompt), steps: record.steps, reply: String(record.reply), before: record.before, after: record.after, at: record.at, model: record.model };
  }
  /** "recorded 19:30 UTC": the time the model run finished. */
  function recordedAt(at) {
    const d = new Date(at);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 16) + " UTC";
  }
  const UNREAD = "The sample is not available right now, so an empty list here is not an answer. Try it below.";
  const STALE = "The feed is out of date right now, so the sample is not ranked against it. Try it below.";
  const EMPTY = "Nothing to show for the sample right now. Try it below.";
  window.GmWalk = { _test: { editView, keptText, editPlan, recordedAt, matchShaped } };
  const box = document.getElementById("walk");
  if (!box) return;
  const PROFILE = "Senior Python developer, 6 years. FastAPI, Django, PostgreSQL, Kafka, Redis, Docker, Kubernetes, CI/CD. Looking for relocation, from 5000 EUR a month. English B2.";
  const ASK = " Where can I apply?";
  const still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function el(tag, cls, kids) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k of kids || []) n.appendChild(typeof k === "string" ? document.createTextNode(k) : k);
    return n;
  }
  const span = (text) => el("span", null, [text]);
  function reason(r, sign) {
    const p = el("p", "walk-reason " + sign);
    p.appendChild(span(r.text));
    return p;
  }

  const stage = el("div", "walk-stage");
  box.appendChild(stage);

  function frames(data) {
    const me = el("div", "walk-msg me");
    me.appendChild(span(PROFILE + ASK));
    const tool = el("div", "walk-tool");
    tool.appendChild(span("→ jobfeed_match_vacancies · " + data.considered + " roles in the feed, " + data.open + " open"));
    const cards = data.matches.slice(0, 3).map((m, i) => {
      const c = el("article", "walk-card" + (i === 0 ? " pick" : ""));
      c.appendChild(el("h3", null, [m.title, el("span", null, [" · " + m.company]), el("b", "walk-score", [m.score + "/100"])]));
      const fit = (m.reasons || []).filter((r) => r.ok).slice(0, 2);
      const miss = (m.reasons || []).find((r) => !r.ok);
      for (const r of fit) c.appendChild(reason(r, "ok"));
      if (miss) c.appendChild(reason(miss, miss.unsure ? "unsure" : "no"));
      if (i === 0 && typeof m.url === "string" && /^https:\/\//.test(m.url)) {
        const a = el("a", "walk-go");
        a.href = m.url; a.target = "_blank"; a.rel = "noopener";
        a.appendChild(span("Open on getmatch.ru ↗"));
        c.appendChild(a);
      }
      return c;
    });
    return [me, tool].concat(cards);
  }

  function line(cls, text) {
    return el("div", cls, [span(text)]);
  }
  const BLOCK = { title: "Heading", kpis: "Figures", filters: "Filters", charts: "Charts", jobs: "Vacancies" };
  const msText = (ms) => (ms < 100 ? "<0.1" : (ms / 1000).toFixed(1)) + " s";
  /** The edit scene's nodes and the moments that change them. */
  function editScene(view, plan) {
    const kind = el("div", "walk-tool walk-kind", [plan.real
      ? "Real model run · recorded " + recordedAt(plan.at) + " · " + plan.model
      : "Replay · edit by prompt, vacancies from the feed"]);
    const ask = el("div", "walk-msg me");
    ask.appendChild(span(plan.prompt));
    const chipTexts = ["RUN_STARTED"].concat(plan.steps.map((st) => st.name + (typeof st.ms === "number" ? " · " + msText(st.ms) : "")), ["RUN_FINISHED"]);
    const chips = chipTexts.map((t) => el("li", null, [t]));
    const run = el("div", "walk-run", [el("span", "walk-tool", ["AG-UI"]), el("ol", "walk-steps", chips)]);
    const bars = (n) => el("div", "walk-bars", Array.from({ length: n }, () => el("i")));
    const rows = view.rows.map((v) => {
      const li = el("li", v.relocation ? "stays" : "goes", [el("span", null, [String(v.title || "")]), el("small", null, [String(v.company || "")])]);
      if (v.relocation) li.appendChild(el("em", null, ["relocation"]));
      return li;
    });
    const filter = el("em", "walk-filter", ["relocation: yes"]);
    const nodes = new Map();
    let list = null;
    for (const b of plan.before.concat(plan.after)) {
      if (nodes.has(b.id)) continue;
      const title = line("walk-block-title", BLOCK[b.id] || b.component);
      let node;
      if (b.hasList) {
        node = el("div", "walk-block walk-list", [title, filter, el("ul", null, rows), line("walk-count", keptText(view))]);
        list = node;
      } else node = el("div", "walk-block", [title].concat(b.component === "Text" ? [] : [bars(b.component === "Row" && b.id === "kpis" ? 4 : 3)]));
      nodes.set(b.id, node);
    }
    const board = el("div", "walk-board");
    const place = (order) => { for (const b of order) board.appendChild(nodes.get(b.id)); };
    place(plan.before);
    const reply = line("walk-reply", plan.reply);
    const on = (n) => () => n.classList.add("on");
    const activate = (i) => () => {
      if (i) chips[i - 1].classList.replace("now", "past");
      chips[i].classList.add(i === chips.length - 1 ? "past" : "now");
    };
    /** Moves the blocks into the model's order, each sliding from where it was, and applies the filter. */
    function rearrange() {
      const all = Array.from(board.children);
      const before = new Map(all.map((b) => [b, b.offsetTop]));
      place(plan.after);
      if (list) list.classList.add("filtered");
      if (still) return;
      for (const b of all) {
        const dy = before.get(b) - b.offsetTop;
        if (dy && b.animate) b.animate([{ transform: "translateY(" + dy + "px)" }, { transform: "none" }], { duration: 700, easing: "ease" });
      }
    }
    // A recorded step is shown for as long as it took, within reason; a script, for a fixed time.
    const dwell = (st) => (typeof st.ms === "number" ? Math.min(1800, Math.max(350, st.ms)) : 800);
    const beats = [[300, on(ask)], [700, on(board)], [900, () => { on(run)(); activate(0)(); }]];
    plan.steps.forEach((st, i) => beats.push([i === 0 ? 500 : dwell(plan.steps[i - 1]), activate(i + 1)]));
    beats.push([dwell(plan.steps[plan.steps.length - 1]), () => { activate(chips.length - 1)(); rearrange(); }], [900, on(reply)]);
    return {
      name: "edit",
      real: plan.real,
      nodes: [kind, ask, run, board, reply],
      beats,
      hold: 4500,
      reset() {
        for (const n of this.nodes) n.classList.remove("on");
        for (const c of chips) c.classList.remove("now", "past");
        if (list) list.classList.remove("filtered");
        place(plan.before);
      },
    };
  }
  function matchScene(data) {
    const nodes = frames(data);
    return {
      name: "match",
      nodes,
      beats: nodes.map((n, i) => [i === 0 ? 300 : i === 1 ? 1800 : 1100, () => n.classList.add("on")]),
      hold: 5000,
      reset() { for (const n of nodes) n.classList.remove("on"); },
    };
  }

  let scenes = [], current = 0, beat = 0, timer = null, visible = true;
  const host = box.querySelector(".walk-host");
  const hosts = host ? host.textContent : "";
  /** All scenes share one grid cell, so the box keeps the tallest one's height. */
  function show(i) {
    current = i; beat = 0;
    scenes.forEach((s, j) => { s.el.classList.toggle("shown", j === i); s.reset(); });
    box.classList.remove("done");
    // Edits by prompt over AG-UI are the site's own; chat hosts use MCP Apps.
    if (host) host.textContent = scenes[i].name === "edit" ? "web · AG-UI" : hosts;
  }
  function tick() {
    timer = null;
    if (!visible || document.hidden) return;
    const s = scenes[current];
    if (beat < s.beats.length) {
      s.beats[beat][1]();
      beat += 1;
      if (beat < s.beats.length) timer = setTimeout(tick, s.beats[beat][0]);
      else { box.classList.add("done"); timer = setTimeout(tick, s.hold); }
    } else {
      show((current + 1) % scenes.length);
      timer = setTimeout(tick, 500);
    }
  }
  function resume() { if (!timer && visible && !document.hidden && scenes.length && !still) tick(); }

  function note(t) {
    const p = el("p", "walk-note on");
    p.appendChild(span(t));
    return p;
  }
  /** The vacancies in the feed now, from the page's own stream (app.js); null = not read. */
  function readVacancies() {
    if (!window.GmFirstData || !window.GmA2UI) return Promise.resolve(null);
    const limit = new Promise((resolve) => setTimeout(() => resolve(null), 8000));
    return Promise.race([window.GmFirstData, limit]).then((model) => {
      // A retained snapshot is not the feed now: zero or "none of" built from it would be a claim about today.
      const read = model && model.feed && model.feed.status === "ok";
      return read && Array.isArray(model.vacancies) ? model.vacancies : null;
    });
  }
  /** The server's recorded real model run; null = none, which is not "the model did nothing". */
  function readDemo() {
    return fetch("/api/demo-run")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && d.status === "ok" ? d.record : null))
      .catch(() => null);
  }
  /** The answer shape the page relies on; considered 0 means the feed was not read, not "no matches". */
  function matchShaped(d) {
    return !!d && Array.isArray(d.matches) && !!d.feed && typeof d.feed.status === "string" && Number.isFinite(d.considered) && Number.isFinite(d.open) && d.considered > 0;
  }
  function readMatch() {
    return fetch("/api/match", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile: PROFILE }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      // A 2xx without the expected shape is a failed read, not an empty answer.
      .then((d) => (matchShaped(d) ? d : { failed: true }))
      .catch(() => ({ failed: true }));
  }

  Promise.all([readMatch(), readVacancies(), readDemo()]).then(([data, vacancies, record]) => {
    // A stale match answer means a refresh failed after the first snapshot: that snapshot is no longer "the feed now".
    const feedStale = !!data && !data.failed && !!data.feed && data.feed.status !== "ok";
    if (vacancies && !feedStale) {
      const plan = editPlan(record);
      scenes.push(editScene(editView(vacancies, (v) => GmA2UI.freshness(v, Date.now())), plan));
    }
    const failed = !data || data.failed;
    // A retained snapshot is not the feed now: its counts are not shown as roles in the feed.
    const stale = !failed && data.feed && data.feed.status !== "ok";
    const matched = !failed && !stale && Array.isArray(data.matches) && data.matches.length;
    if (matched) scenes.push(matchScene(data));
    const why = failed ? UNREAD : stale ? STALE : EMPTY;
    if (!scenes.length) return stage.replaceChildren(note(why));
    // The match scene is never dropped silently: say why there is nothing to play.
    if (!matched) scenes.push({ name: "match", nodes: [note(why)], beats: [[300, () => {}]], hold: 5000, reset() {} });
    for (const s of scenes) {
      s.el = el("div", "walk-scene " + s.name, s.nodes);
      stage.appendChild(s.el);
    }
    if (still) {
      stage.classList.add("still");
      for (const s of scenes) { s.reset(); for (const b of s.beats) b[1](); }
      box.classList.add("done");
      return;
    }
    show(0);
    if ("IntersectionObserver" in window) {
      new IntersectionObserver((es) => { visible = es[0].isIntersecting; resume(); }).observe(box);
    }
    document.addEventListener("visibilitychange", resume);
    resume();
  });
})();
