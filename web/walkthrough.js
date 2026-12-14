// Hero walkthrough, a loop of two scenes. First an edit by prompt: a real model
// run recorded by the server (steps, durations, reply and the layout the model
// produced) while the vacancy list moves up and narrows to relocation, over the
// vacancies in the feed now; without a usable recording, a scripted replay
// labelled as such. Then the sample profile, ranked against the live feed. Every value from the server is set with textContent; links are
// https only. With reduced motion the final frame is shown and nothing moves.
(function () {
  "use strict";
  /**
   * What the header may claim: `match` is the /api/match answer behind the match scene,
   * `stream` the feed state behind the edit scene (null = not read), `later` a failed state
   * the stream delivered after that. Live only when none of them says otherwise (an unread
   * stream shows no edit scene). The date is the oldest read, which is what the scenes show.
   */
  function headState(match, stream, later) {
    const ranked = (match && match.feed) || null;
    const reads = [ranked, stream, later].filter(Boolean);
    let text = null;
    if (reads.some((f) => f.status !== "ok")) {
      const at = reads.map((f) => String(f.fetchedAt || "").slice(0, 10)).filter(Boolean).sort()[0];
      const why = later && later.status === "unavailable" ? "the feed cannot be read now" : "a refresh failed";
      text = (at ? "Feed as of " + at : "Feed snapshot") + " · " + why;
    }
    if (!ranked) {
      if (!stream && !later) return { live: false, text: "Feed status unknown · the latest read failed" };
      return { live: false, text: (text || "Feed read") + " · the sample match failed" };
    }
    if (text) return { live: false, text };
    return { live: true, text: "Live · sample profile, ranked against the feed now" };
  }
  /** Why there is no ranking to play: a failed match is neither an unread nor an empty feed. */
  function emptyText(data) {
    if (!data) return "The sample profile could not be ranked just now. Try the sample profile below.";
    const fresh = data.feed && data.feed.status === "ok";
    const read = fresh ? "The feed was read" : "In an older feed snapshot";
    if (!data.considered) return read + (fresh ? "; it holds no vacancies." : " there are no vacancies.");
    if (!data.open) return read + (fresh ? ", but no role in it is open right now." : " no role was open.");
    return read + (fresh ? "; no open role" : " no open role") + " shares a skill with the sample profile.";
  }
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
    if (!view.total) return "The feed was read; no role posted in the last 30 days is open.";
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
    const ok = record && record.usable === true && Array.isArray(record.steps) && record.steps.length > 0 && Array.isArray(record.before) && Array.isArray(record.after);
    if (!ok) return { real: false, prompt: EDIT, steps: [{ name: "generate" }, { name: "validate" }], reply: REPLY, before: SCRIPT.before, after: SCRIPT.after };
    return { real: true, prompt: String(record.prompt), steps: record.steps, reply: String(record.reply), before: record.before, after: record.after, at: record.at, model: record.model };
  }
  /** "recorded 19:30 UTC": the time the model run finished. */
  function recordedAt(at) {
    const d = new Date(at);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 16) + " UTC";
  }
  window.GmWalk = { _test: { headState, emptyText, editView, keptText, editPlan, recordedAt } };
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
      nodes: [ask, run, board, reply],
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
  const label = box.querySelector(".walk-label");
  let editLabel = "Replay · edit by prompt, vacancies from the feed";
  let head = null; // what headState said; null until the first reads are in
  const host = box.querySelector(".walk-host");
  const hosts = host ? host.textContent : "";
  /** All scenes share one grid cell, so the box keeps the tallest one's height. */
  function show(i) {
    current = i; beat = 0;
    scenes.forEach((s, j) => { s.el.classList.toggle("shown", j === i); s.reset(); });
    box.classList.remove("done");
    // Edits by prompt over AG-UI are the site's own; chat hosts use MCP Apps.
    if (host) host.textContent = scenes[i].name === "edit" ? "web · AG-UI" : hosts;
    paintHead();
  }
  /**
   * The header over what is on screen. The edit scene keeps its own label (replay or recorded
   * run), and anything short of live is said before it, never instead of it.
   */
  function paintHead() {
    if (!head) return;
    if (!scenes.length) return paint(head.text);
    // With reduced motion both scenes are on screen at once.
    if (still) return paint(scenes.some((s) => s.name === "edit") ? head.text + " · " + editLabel : head.text);
    if (scenes[current].name !== "edit") return paint(head.text);
    paint(head.live ? editLabel : head.text + " · " + editLabel);
  }
  /** The visible label and the accessible name always say the same thing. */
  function paint(text) {
    if (label) label.replaceChildren(el("span", null, [span(text)]));
    box.setAttribute("aria-label", text);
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
  /** The reads behind the header: the match answer, and later failures from the stream. */
  let matched = null, later = null, streamRead = false;
  function setHead() {
    head = headState(matched, streamFeed, later);
    // Nothing claims "live" until the reads behind the scenes have said so.
    if (head.live) box.classList.remove("pending");
    else box.classList.add("stale");
    // Shown at once: with nothing to play, no scene would ever replace the first label.
    paintHead();
  }
  /**
   * Every feed state the page's stream delivers (app.js). Downgrade only: a later good read
   * does not renew what the scenes show. "unavailable" counts once the feed had been read.
   */
  function onFeed(feed) {
    if (feed.status === "stale" || (feed.status === "unavailable" && streamRead)) {
      later = feed;
      if (head) setHead();
    }
    if (feed.status === "ok" || feed.status === "stale") streamRead = true;
  }
  window.GmWalk.feed = onFeed;
  if (window.GmLatestFeed) onFeed(window.GmLatestFeed);
  // A failure delivered before this script loaded, whatever the stream said after it.
  if (window.GmFailedFeed) later = window.GmFailedFeed;
  /** The feed state the stream delivered; null = the stream was not read. */
  let streamFeed = null;
  /** The vacancies in the feed now, from the page's own stream (app.js); null = not read. */
  function readVacancies() {
    if (!window.GmFirstData || !window.GmA2UI) return Promise.resolve(null);
    const limit = new Promise((resolve) => setTimeout(() => resolve(null), 8000));
    return Promise.race([window.GmFirstData, limit]).then((model) => {
      const read = model && model.feed && (model.feed.status === "ok" || model.feed.status === "stale");
      if (!read || !Array.isArray(model.vacancies)) return null;
      streamFeed = model.feed;
      return model.vacancies;
    });
  }
  /** The server's recorded real model run; null = none, which is not "the model did nothing". */
  function readDemo() {
    return fetch("/api/demo-run")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && d.status === "ok" ? d.record : null))
      .catch(() => null);
  }
  function readMatch() {
    return fetch("/api/match", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile: PROFILE }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((d) => (d && d.feed && Array.isArray(d.matches) ? d : null))
      .catch(() => null);
  }

  Promise.all([readMatch(), readVacancies(), readDemo()]).then(([data, vacancies, record]) => {
    matched = data;
    setHead();
    if (vacancies) {
      const plan = editPlan(record);
      if (plan.real) {
        const when = recordedAt(plan.at);
        editLabel = "Real model run · recorded " + when + " · " + plan.model;
      }
      scenes.push(editScene(editView(vacancies, (v) => GmA2UI.freshness(v, Date.now())), plan));
    }
    const playable = data && data.matches.length;
    if (playable) scenes.push(matchScene(data));
    if (!scenes.length) return stage.replaceChildren(note(emptyText(data)));
    // The match scene is never dropped silently: say why there is nothing to play.
    if (!playable) scenes.push({ name: "match", nodes: [note(emptyText(data))], beats: [[300, () => {}]], hold: 5000, reset() {} });
    for (const s of scenes) {
      s.el = el("div", "walk-scene " + s.name, s.nodes);
      stage.appendChild(s.el);
    }
    if (still) {
      stage.classList.add("still");
      for (const s of scenes) { s.reset(); for (const b of s.beats) b[1](); }
      box.classList.add("done");
      paintHead();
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
