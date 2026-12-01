// Hero walkthrough, a loop of two scenes. First an edit by prompt: the steps of
// an AG-UI run replayed (no model call) while the vacancy list moves to the top
// and narrows to relocation, over the vacancies in the feed now. Then the sample
// profile, ranked against the live feed, played as a chat. Every value from the server is set with textContent; links are
// https only. With reduced motion the final frame is shown and nothing moves.
(function () {
  "use strict";
  /** What the header may claim. A kept snapshot after a failed refresh is not "live". */
  function headState(data) {
    const feed = data && data.feed;
    if (!feed || feed.status === "ok") return { live: true };
    const at = feed.fetchedAt ? String(feed.fetchedAt).slice(0, 10) : null;
    return {
      live: false,
      en: at ? "Feed as of " + at + " · the latest refresh failed" : "Feed snapshot · the latest refresh failed",
      ru: at ? "Лента на " + at + " · последнее обновление не удалось" : "Снимок ленты · последнее обновление не удалось",
    };
  }
  /** Why there is nothing to play: an unread feed is not an empty one. */
  function emptyText(data) {
    if (data && data.considered > 0 && data.open === 0) {
      return { en: "The feed was read, but no role in it is open right now.", ru: "Ленту прочитали, но открытых вакансий в ней сейчас нет." };
    }
    if (data && data.considered > 0) {
      return { en: "The feed was read; no open role shares a skill with the sample profile.", ru: "Ленту прочитали; ни одна открытая вакансия не совпадает с примером профиля по навыкам." };
    }
    return { en: "The live feed could not be read just now. Try the sample profile below.", ru: "Живую ленту сейчас прочитать не удалось. Попробуйте пример профиля ниже." };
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
    if (!view.total) return { en: "The feed was read; no role posted in the last 30 days is open.", ru: "Ленту прочитали; открытых вакансий за последние 30 дней нет." };
    if (!view.kept) return { en: "None of " + view.total + " open recent roles offers relocation.", ru: "Релокацию не предлагает ни одна из " + view.total + " свежих открытых вакансий." };
    return { en: view.kept + " of " + view.total + " open recent roles offer relocation.", ru: "Релокацию предлагают " + view.kept + " из " + view.total + " свежих открытых вакансий." };
  }
  window.GmWalk = { _test: { headState, emptyText, editView, keptText } };
  const box = document.getElementById("walk");
  if (!box) return;
  const PROFILE = {
    en: "Senior Python developer, 6 years. FastAPI, Django, PostgreSQL, Kafka, Redis, Docker, Kubernetes, CI/CD. Looking for relocation, from 5000 EUR a month. English B2.",
    ru: "Senior Python-разработчик, 6 лет. FastAPI, Django, PostgreSQL, Kafka, Redis, Docker, Kubernetes, CI/CD. Ищу релокацию, от 5000 EUR в месяц. Английский B2.",
  };
  const ASK = { en: " Where can I apply?", ru: " Куда откликнуться?" };
  const still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function el(tag, cls, kids) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k of kids || []) n.appendChild(typeof k === "string" ? document.createTextNode(k) : k);
    return n;
  }
  /** One node per language; the page's CSS shows the current one, so a toggle needs no re-render. */
  function bi(en, ru, tag) {
    const f = document.createDocumentFragment();
    f.appendChild(el(tag || "span", "l en", [en]));
    f.appendChild(el(tag || "span", "l ru", [ru == null ? en : ru]));
    return f;
  }
  function reason(r, sign) {
    const p = el("p", "walk-reason " + sign);
    p.appendChild(bi(r.text, r.textRu));
    return p;
  }

  const stage = el("div", "walk-stage");
  box.appendChild(stage);

  function frames(data) {
    const me = el("div", "walk-msg me");
    me.appendChild(bi(PROFILE.en + ASK.en, PROFILE.ru + ASK.ru));
    const tool = el("div", "walk-tool");
    tool.appendChild(bi("→ jobfeed_match_vacancies · " + data.considered + " roles in the feed, " + data.open + " open",
      "→ jobfeed_match_vacancies · " + data.considered + " вакансий в ленте, " + data.open + " открыты"));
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
        a.appendChild(bi("Open on getmatch.ru ↗", "Открыть на getmatch.ru ↗"));
        c.appendChild(a);
      }
      return c;
    });
    return [me, tool].concat(cards);
  }

  const EDIT = {
    en: "Put the vacancy list first and show only jobs with relocation",
    ru: "Поставь список вакансий первым и покажи только вакансии с релокацией",
  };
  const REPLY = { en: "Moved the list to the top and kept relocation only.", ru: "Список перенесён наверх, оставлена только релокация." };

  function line(cls, en, ru) {
    const n = el("div", cls);
    n.appendChild(bi(en, ru));
    return n;
  }
  /** The edit scene's nodes and the moments that change them. */
  function editScene(view) {
    const ask = el("div", "walk-msg me");
    ask.appendChild(bi(EDIT.en, EDIT.ru));
    const names = ["RUN_STARTED", "generate", "validate", "RUN_FINISHED"];
    const chips = names.map((n) => el("li", null, [n]));
    const run = el("div", "walk-run", [el("span", "walk-tool", ["AG-UI"]), el("ol", "walk-steps", chips)]);
    const block = (cls, en, ru, kids) => el("div", "walk-block " + cls, [line("walk-block-title", en, ru)].concat(kids || []));
    const bars = (n) => el("div", "walk-bars", Array.from({ length: n }, () => el("i")));
    const rows = view.rows.map((v) => {
      const li = el("li", v.relocation ? "stays" : "goes", [el("span", null, [String(v.title || "")]), el("small", null, [String(v.company || "")])]);
      if (v.relocation) li.appendChild(el("em", null, ["relocation"]));
      return li;
    });
    const t = keptText(view);
    const count = line("walk-count", t.en, t.ru);
    const filter = el("em", "walk-filter", ["relocation: yes"]);
    const list = block("walk-list", "Vacancies", "Вакансии", [filter, el("ul", null, rows), count]);
    const board = el("div", "walk-board", [
      block("walk-kpis", "Figures", "Показатели", [bars(4)]),
      block("walk-charts", "Charts", "Графики", [bars(3)]),
      list,
    ]);
    const reply = line("walk-reply", REPLY.en, REPLY.ru);
    const on = (n) => () => n.classList.add("on");
    const step = (i) => () => {
      if (i) chips[i - 1].classList.replace("now", "past");
      chips[i].classList.add(i === chips.length - 1 ? "past" : "now");
    };
    /** Moves the list to the top, sliding each block from where it was. */
    function rearrange() {
      const blocks = Array.from(board.children);
      const before = new Map(blocks.map((b) => [b, b.offsetTop]));
      board.prepend(list);
      list.classList.add("filtered");
      if (still) return;
      for (const b of blocks) {
        const dy = before.get(b) - b.offsetTop;
        if (dy && b.animate) b.animate([{ transform: "translateY(" + dy + "px)" }, { transform: "none" }], { duration: 700, easing: "ease" });
      }
    }
    return {
      name: "edit",
      nodes: [ask, run, board, reply],
      // [pause before it, what happens]
      beats: [[300, on(ask)], [700, on(board)], [900, () => { on(run)(); step(0)(); }], [500, step(1)], [1800, step(2)], [600, () => { step(3)(); rearrange(); }], [900, on(reply)]],
      hold: 4500,
      reset() {
        for (const n of this.nodes) n.classList.remove("on");
        for (const c of chips) c.classList.remove("now", "past");
        list.classList.remove("filtered");
        board.appendChild(list);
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
  let matchLabel = label ? Array.from(label.childNodes) : [];
  const editLabel = el("span", null, [bi("Replay · edit by prompt, vacancies from the feed", "Повтор · правка промптом, вакансии из ленты")]);
  let staleLabel = null;
  const host = box.querySelector(".walk-host");
  const hosts = host ? host.textContent : "";
  /** All scenes share one grid cell, so the box keeps the tallest one's height. */
  function show(i) {
    current = i; beat = 0;
    scenes.forEach((s, j) => { s.el.classList.toggle("shown", j === i); s.reset(); });
    box.classList.remove("done");
    // Edits by prompt over AG-UI are the site's own; chat hosts use MCP Apps.
    if (host) host.textContent = scenes[i].name === "edit" ? "web · AG-UI" : hosts;
    // A stale feed stays labelled stale over both scenes.
    if (label) label.replaceChildren(...(staleLabel || (scenes[i].name === "edit" ? [editLabel] : matchLabel)));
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
    p.appendChild(bi(t.en, t.ru));
    return p;
  }
  function setHead(data) {
    const h = headState(data);
    if (h.live) return;
    staleLabel = [el("span", null, [bi(h.en, h.ru)])];
    box.setAttribute("aria-label", "Walkthrough over a feed snapshot; the latest refresh failed");
    box.classList.add("stale");
  }
  /** The vacancies in the feed now, from the first message of the page's own stream; null = not read. */
  function readVacancies() {
    return new Promise((resolve) => {
      if (!window.EventSource || !window.GmA2UI) return resolve(null);
      const source = new EventSource("/api/stream");
      const done = (v) => { clearTimeout(limit); source.close(); resolve(v); };
      const limit = setTimeout(() => done(null), 8000);
      source.addEventListener("a2ui", (e) => {
        try {
          const model = JSON.parse(e.data)[0].createSurface.dataModel;
          const read = model.feed.status === "ok" || model.feed.status === "stale";
          done(read && Array.isArray(model.vacancies) ? model.vacancies : null);
        } catch (_) { done(null); }
      });
      source.onerror = () => done(null);
    });
  }
  function readMatch() {
    return fetch("/api/match", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile: PROFILE.en }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .catch(() => null);
  }

  Promise.all([readMatch(), readVacancies()]).then(([data, vacancies]) => {
    if (data) setHead(data);
    if (vacancies) scenes.push(editScene(editView(vacancies, (v) => GmA2UI.freshness(v, Date.now()))));
    const matched = data && Array.isArray(data.matches) && data.matches.length;
    if (matched) scenes.push(matchScene(data));
    if (!scenes.length) return stage.replaceChildren(note(emptyText(data)));
    // The match scene is never dropped silently: say why there is nothing to play.
    if (!matched) scenes.push({ name: "match", nodes: [note(emptyText(data))], beats: [[300, () => {}]], hold: 5000, reset() {} });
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
