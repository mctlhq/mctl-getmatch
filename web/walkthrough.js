// Hero walkthrough: the sample profile, ranked against the live feed, played as a
// chat in a loop. Every value from the server is set with textContent; links are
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
  window.GmWalk = { _test: { headState, emptyText } };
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

  let timer = null, visible = true, items = [], step = 0;
  function render() {
    stage.replaceChildren();
    for (const n of items) { n.classList.remove("on"); stage.appendChild(n); }
  }
  function tick() {
    timer = null;
    if (!visible || document.hidden) return;
    if (step < items.length) {
      items[step].classList.add("on");
      step += 1;
      timer = setTimeout(tick, step === 1 ? 1800 : 1100);
    } else {
      const last = items[items.length - 1];
      box.classList.add("done");
      timer = setTimeout(() => { box.classList.remove("done"); step = 0; render(); timer = setTimeout(tick, 500); }, last ? 5000 : 0);
    }
  }
  function resume() { if (!timer && visible && !document.hidden && items.length && !still) tick(); }

  function fail(data) {
    const t = emptyText(data);
    const p = el("p", "walk-note");
    p.appendChild(bi(t.en, t.ru));
    stage.replaceChildren(p);
  }
  function setHead(data) {
    const h = headState(data);
    if (h.live) return;
    const label = box.querySelector(".walk-label");
    if (label) label.replaceChildren(bi(h.en, h.ru));
    box.setAttribute("aria-label", "Walkthrough: a sample profile ranked against a feed snapshot; the latest refresh failed");
    box.classList.add("stale");
  }

  fetch("/api/match", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profile: PROFILE.en }) })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
    .then((data) => {
      setHead(data);
      if (!data || !Array.isArray(data.matches) || !data.matches.length) return fail(data);
      items = frames(data);
      render();
      if (still) { items.forEach((n) => n.classList.add("on")); box.classList.add("done"); return; }
      if ("IntersectionObserver" in window) {
        new IntersectionObserver((es) => { visible = es[0].isIntersecting; resume(); }).observe(box);
      }
      document.addEventListener("visibilitychange", resume);
      resume();
    })
    .catch(() => fail(null));
})();
