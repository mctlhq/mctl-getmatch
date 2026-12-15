// A2UI v1.0 renderer for the job feed dashboard catalog.
// Shared by the site and the MCP App view. No dependencies, no network access.
// Every value from the data model is set with textContent; nothing becomes markup.
(function () {
  "use strict";

  // Opaque id, must equal src/a2ui/catalog.ts CATALOG_ID (kept on gm.mctl.ai on purpose).
  const CATALOG_ID = "https://gm.mctl.ai/a2ui/v1/catalog.json";
  const SERIES = 3; // categorical slots that validate all-pairs in both schemes
  // Freshness, by the newest post of a role. The list shows "current" roles and
  // keeps the rest one click away; metrics and charts describe the last year.
  const NEW_DAYS = 7;
  const CURRENT_DAYS = 30;
  const MARKET_DAYS = 365;
  const DAY = 86400000;
  /** Only a getmatch.ru vacancy page is ever linked from a card, whatever the data says. */
  function vacancyHref(url) {
    return typeof url === "string" && /^https:\/\/getmatch\.ru\/vacancies\/\d+(?:-[a-z0-9-]{1,200})?\/?$/.test(url) ? url : null;
  }

  const I18N = {
    en: {
      loading: "Loading the feed…",
      unavailable: "The feed could not be read yet. No data is shown; this is not the same as zero vacancies.",
      stale: "The last refresh failed. Showing data from",
      updated: "Updated", sample: "A sample: the roles posted in one Telegram feed, not the whole market.",
      all: "all", clear: "Clear filters", none: "No vacancies match these filters.",
      savedFilter: "Dashboard filter:", clearSaved: "Clear", search: "search", fromEUR: "from €",
      other: "Other", unknown: "n/a", relocation: "relocation", reposts: "posted",
      fields: { salary: "Salary", location: "Location", format: "Format", stack: "Stack", english: "English", tasks: "Tasks",
        about: "About", date: "Posted", relocation: "Relocation", company: "Company", currency: "Currency" },
      formats: { office: "office", hybrid: "hybrid", remote: "remote", unknown: "n/a" },
      from: "from", upTo: "up to", perMonth: "/mo", vacancies: "vacancies", yes: "yes", no: "no",
      ago: { m: "min ago", h: "h ago", d: "d ago" }, salaryAxis: "€/month, approx.",
      prev: "Previous", next: "Next", of: "of", page: "Vacancies page", posted: "Posted",
      isNew: "New", closed: "Closed", campaign: "Hiring campaign", applyBy: "Apply by", left: "d left",
      since: "since", older: "older", showOlder: "Show older vacancies", hideOlder: "Hide older vacancies",
      noCurrent: "Nothing posted in the last 30 days.", openSite: "Open on getmatch.ru",
      showArchived: "Show archived on getmatch.ru", hideArchived: "Hide archived", archivedFlag: "Archived on getmatch.ru",
      currentNote: "posted in the last 30 days",
      save: "Save", saved: "Saved", hide: "Hide", unhide: "Show again", applied: "Applied", markApplied: "I applied",
      sinceVisit: "New since your last visit", showHidden: "Show hidden", hideHidden: "Hide hidden", savedOnly: "Saved only",
      you: "You",
    },
    ru: {
      loading: "Загружаю ленту…",
      unavailable: "Ленту пока не удалось прочитать. Данных нет; это не то же самое, что ноль вакансий.",
      stale: "Последнее обновление не удалось. Данные на",
      updated: "Обновлено", sample: "Это выборка: вакансии из одной Telegram-ленты, а не весь рынок.",
      all: "все", clear: "Сбросить фильтры", none: "Нет вакансий под эти фильтры.",
      savedFilter: "Фильтр дашборда:", clearSaved: "Сбросить", search: "поиск", fromEUR: "от €",
      other: "Другое", unknown: "н/д", relocation: "релокация", reposts: "публиковалась",
      fields: { salary: "Зарплата", location: "Локация", format: "Формат", stack: "Стек", english: "Английский", tasks: "Задачи",
        about: "О компании", date: "Опубликовано", relocation: "Релокация", company: "Компания", currency: "Валюта" },
      formats: { office: "офис", hybrid: "гибрид", remote: "удалёнка", unknown: "н/д" },
      from: "от", upTo: "до", perMonth: "/мес", vacancies: "вакансий", yes: "да", no: "нет",
      ago: { m: "мин назад", h: "ч назад", d: "дн назад" }, salaryAxis: "€/мес, примерно",
      prev: "Назад", next: "Дальше", of: "из", page: "Страница вакансий", posted: "Опубликовано",
      isNew: "Новая", closed: "Закрыта", campaign: "Кампания найма", applyBy: "Отклик до", left: "дн осталось",
      since: "с", older: "старше", showOlder: "Показать более старые", hideOlder: "Скрыть более старые",
      noCurrent: "За последние 30 дней новых вакансий нет.", openSite: "Открыть на getmatch.ru",
      showArchived: "Показать архивные на getmatch.ru", hideArchived: "Убрать архивные", archivedFlag: "В архиве на getmatch.ru",
      currentNote: "опубликованы за последние 30 дней",
      save: "Сохранить", saved: "Сохранено", hide: "Скрыть", unhide: "Вернуть", applied: "Отклик отправлен", markApplied: "Я откликнулся",
      sinceVisit: "Новая с прошлого визита", showHidden: "Показать скрытые", hideHidden: "Убрать скрытые", savedOnly: "Только сохранённые",
      you: "Вы",
    },
  };
  const SYM = { RUB: "₽", EUR: "€", USD: "$" };

  // ---- small DOM helpers -----------------------------------------------------
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  const str = (v) => (typeof v === "string" ? v : "");
  const arr = (v) => (Array.isArray(v) ? v : []);

  // ---- JSON pointer ----------------------------------------------------------
  function ptrParts(path) {
    if (path === "" || path === "/") return [];
    return path.replace(/^\//, "").split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  function ptrGet(obj, path) {
    let cur = obj;
    for (const p of ptrParts(path)) {
      if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
      cur = cur[p];
    }
    return cur;
  }
  function ptrSet(obj, path, value) {
    const parts = ptrParts(path);
    if (!parts.length) return value && typeof value === "object" ? value : {};
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i];
      if (p === "__proto__" || p === "constructor" || p === "prototype") return obj;
      if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
      cur = cur[p];
    }
    const last = parts[parts.length - 1];
    if (last === "__proto__" || last === "constructor" || last === "prototype") return obj;
    if (value === undefined) delete cur[last];
    else cur[last] = value;
    return obj;
  }

  // ---- feed analytics ----------------------------------------------------------
  function salaryNative(v) {
    const lo = typeof v.salaryMin === "number" ? v.salaryMin : null;
    const hi = typeof v.salaryMax === "number" ? v.salaryMax : null;
    if (lo === null && hi === null) return null;
    return ((lo ?? hi) + (hi ?? lo)) / 2;
  }
  function salaryEUR(v, fx) {
    const n = salaryNative(v);
    const rate = fx && typeof fx[v.currency] === "number" ? fx[v.currency] : null;
    return n === null || rate === null ? null : n * rate;
  }
  function seniority(title) {
    const t = str(title).toLowerCase();
    if (/\b(head|lead|principal|staff|architect|cto|director|vp)\b|руководител|лид/.test(t)) return "Lead+";
    if (/\b(senior|sr\.?)\b|старш|сеньор/.test(t)) return "Senior";
    if (/\b(middle|mid)\b|мидл/.test(t)) return "Middle";
    if (/\b(junior|jr\.?|intern)\b|джун|стаж/.test(t)) return "Junior";
    return null;
  }
  function median(xs) {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  const ci = (a, b) => str(a).toLowerCase().includes(str(b).toLowerCase());

  function ageDays(v, now) {
    const ms = Date.parse(str(v.date));
    return Number.isNaN(ms) ? Infinity : (now - ms) / DAY;
  }
  function isClosed(v, now) {
    const d = Date.parse(str(v.deadline));
    return !Number.isNaN(d) && d < now;
  }
  /** "new" (a week), "current" (a month), or "archive" (older, or past its deadline). */
  function freshness(v, now) {
    if (isClosed(v, now)) return "archive";
    const a = ageDays(v, now);
    return a <= NEW_DAYS ? "new" : a <= CURRENT_DAYS ? "current" : "archive";
  }
  /**
   * getmatch.ru said the role is archived. Only that answer counts: "unknown" (never
   * asked, or the read failed) is shown like an open role, never hidden.
   */
  function delisted(v) {
    return v.listing === "closed";
  }
  /**
   * The roles a list shows for this viewer's toggles: "saved only" narrows to bookmarks,
   * hidden roles and roles archived on getmatch.ru stay out unless asked for.
   * delistedCount is how many archived ones the toggle would bring back.
   */
  function listRows(vac, markOf, o) {
    const marked = vac.filter((v) => {
      const m = markOf(v);
      if (o.savedOnly) return m === "saved" || m === "applied";
      return o.showHidden || m !== "hidden";
    });
    const delistedCount = marked.filter(delisted).length;
    return { visible: o.showArchived ? marked : marked.filter((v) => !delisted(v)), delistedCount };
  }
  /**
   * The list's toggles after a click on "show archived". Its count covers every archived
   * role, and most are older than the list's window, so showing them also expands the
   * older roles: otherwise the click could change nothing on screen. Hiding them leaves
   * "show older" as it was.
   */
  function toggleArchived(st) {
    return st.showArchived ? { showArchived: false, showOlder: st.showOlder } : { showArchived: true, showOlder: true };
  }
  /** The roles market figures describe: posted within a year, still open, not archived on getmatch.ru. */
  function inMarket(v, now) {
    return ageDays(v, now) <= MARKET_DAYS && !isClosed(v, now) && !delisted(v);
  }

  /** Stable id of a role across reposts (the post id changes, title and company do not). */
  function roleKey(v) {
    return [str(v.title), str(v.company)].map((x) => x.toLowerCase().replace(/\s+/g, " ").trim()).join("|");
  }

  /** The salary range of a role in EUR per month, or null. One-sided ranges are a point. */
  function rangeEUR(v, fx) {
    const rate = (fx || {})[v.currency];
    if (typeof rate !== "number") return null;
    const lo = typeof v.salaryMin === "number" ? v.salaryMin : typeof v.salaryMax === "number" ? v.salaryMax : null;
    const hi = typeof v.salaryMax === "number" ? v.salaryMax : lo;
    return lo === null ? null : [lo * rate, hi * rate];
  }

  // Splits ranked matches for the page. A role "meets your conditions" only when the
  // profile states at least one condition and the post confirms every one of them: a
  // condition the post leaves out (no salary, no format) is not a pass. Without stated
  // conditions there is nothing to meet, so the list stays one group.
  function matchGroups(matches, profile) {
    const p = profile || {};
    const stated = !!(p.salaryEur || p.remote || p.relocation || p.english);
    const list = Array.isArray(matches) ? matches : [];
    if (!stated) return { stated, meets: list, close: [] };
    const open = (m) => (Array.isArray(m.unmet) && m.unmet.length) || (Array.isArray(m.unstated) && m.unstated.length);
    return { stated, meets: list.filter((m) => !open(m)), close: list.filter(open) };
  }

  /**
   * Where an expected salary sits against the ranges employers posted. Counts, not a
   * percentile: the feed holds a few dozen roles a year, too few for one. Roles that
   * share a skill with the profile are used when there are at least minN of them;
   * otherwise all roles, and the scope says so. Currencies are kept apart, since a
   * rouble role in Moscow and a euro role with relocation are different markets.
   */
  function benchmark(vacancies, expectEUR, skills, fx, minN) {
    const need = minN || 10;
    const have = new Set(arr(skills).map((x) => str(x).toLowerCase()));
    const priced = vacancies.map((v) => ({ v, r: rangeEUR(v, fx) })).filter((x) => x.r);
    const bySkill = have.size ? priced.filter((x) => arr(x.v.stack).some((s) => have.has(str(s).toLowerCase()))) : [];
    const scope = bySkill.length >= need ? "skills" : "all";
    const pool = scope === "skills" ? bySkill : priced;
    const count = (xs) => {
      const out = { n: xs.length, above: 0, within: 0, below: 0 };
      for (const { r } of xs) {
        if (expectEUR > r[1]) out.above += 1;
        else if (expectEUR < r[0]) out.below += 1;
        else out.within += 1;
      }
      // "above" = the expectation is above the range: those employers would not pay it.
      out.wouldPay = out.within + out.below;
      return out;
    };
    const byCurrency = {};
    for (const x of pool) (byCurrency[x.v.currency] = byCurrency[x.v.currency] || []).push(x);
    const currencies = Object.keys(byCurrency).sort((a, b) => byCurrency[b].length - byCurrency[a].length)
      .map((c) => Object.assign({ currency: c }, count(byCurrency[c])));
    return Object.assign({ scope, skillMatches: bySkill.length }, count(pool), { currencies });
  }

  function applyFilters(vacancies, f, fx, aliases) {
    return vacancies.filter((v) => {
      if (f.stack && f.stack.length) {
        const have = arr(v.stack).map((s) => str(s).toLowerCase());
        if (!f.stack.every((s) => have.includes(str(s).toLowerCase()))) return false;
      }
      if (f.location) {
        // Places are canonical in the data; a filter that never passed the server
        // (a hand-typed ?location=Cyprus link) is mapped with the server's own table.
        const raw = str(f.location).trim();
        const a = aliases && typeof aliases === "object" ? aliases[raw.toLowerCase()] : undefined;
        const want = typeof a === "string" ? a : raw;
        if (!ci(v.location, want) && !arr(v.places).some((p) => ci(p, want)) && !arr(v.countries).some((p) => ci(p, want))) return false;
      }
      if (f.company && !ci(v.company, f.company)) return false;
      if (f.format && v.format !== f.format) return false;
      if (f.currency && v.currency !== f.currency) return false;
      if (f.relocation === true && !v.relocation) return false;
      if (f.relocation === false && v.relocation) return false;
      if (typeof f.minSalaryEUR === "number") {
        const e = salaryEUR(v, fx);
        if (e === null || e < f.minSalaryEUR) return false;
      }
      if (f.query && !ci(v.title, f.query)) return false;
      return true;
    });
  }

  function groupCounts(vacancies, dataset, lang) {
    const t = I18N[lang];
    const m = new Map();
    const add = (k) => m.set(k, (m.get(k) || 0) + 1);
    for (const v of vacancies) {
      switch (dataset) {
        case "byStack": for (const s of arr(v.stack)) add(str(s)); break;
        case "byLocation": {
          // By country: "Кипр" and "Лимассол (Кипр)" are one market.
          const countries = arr(v.countries).map(str).filter(Boolean);
          const places = countries.length ? countries : arr(v.places).map(str).filter(Boolean);
          if (places.length) for (const p of places) add(p);
          else add(str(v.location).split(/[,;]/)[0].trim() || t.unknown);
          break;
        }
        case "byCity": {
          const places = arr(v.places).map(str).filter(Boolean);
          if (places.length) for (const p of places) add(p);
          else add(str(v.location).split(/[,;]/)[0].trim() || t.unknown);
          break;
        }
        case "byCompany": add(str(v.company) || t.unknown); break;
        case "byFormat": add(t.formats[v.format] || t.unknown); break;
        case "byCurrency": add(v.currency || t.unknown); break;
        case "byMonth": add(str(v.date).slice(0, 7) || t.unknown); break;
        case "byEnglish": add(str(v.english) || t.unknown); break;
        case "bySeniority": add(seniority(v.title) || t.unknown); break;
      }
    }
    const rows = [...m.entries()];
    if (dataset === "byMonth") rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    else rows.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return rows;
  }

  function metric(name, vac, data, lang) {
    const t = I18N[lang];
    const fx = data.fx || {};
    const fmtN = (n) => new Intl.NumberFormat(lang === "ru" ? "ru-RU" : "en-GB", { maximumFractionDigits: 0 }).format(n);
    const pct = (k) => (vac.length ? Math.round((100 * k) / vac.length) + "%" : "—");
    switch (name) {
      case "count": return fmtN(vac.length);
      case "newThisWeek": { const now = Date.now(); return fmtN(vac.filter((v) => freshness(v, now) === "new").length); }
      case "openNow": { const now = Date.now(); return fmtN(vac.filter((v) => freshness(v, now) !== "archive").length); }
      case "companies": return fmtN(new Set(vac.map((v) => v.company)).size);
      case "medianSalaryEUR": { const m = median(vac.map((v) => salaryEUR(v, fx)).filter((x) => x !== null)); return m === null ? "—" : "€" + fmtN(m); }
      case "medianSalaryRUB": { const m = median(vac.filter((v) => v.currency === "RUB").map(salaryNative).filter((x) => x !== null)); return m === null ? "—" : fmtN(m) + " ₽"; }
      case "maxSalaryEUR": { const xs = vac.map((v) => salaryEUR(v, fx)).filter((x) => x !== null); return xs.length ? "€" + fmtN(Math.max(...xs)) : "—"; }
      case "relocationShare": return pct(vac.filter((v) => v.relocation).length);
      case "remoteShare": return pct(vac.filter((v) => v.format === "remote").length);
      case "topStack": { const r = groupCounts(vac, "byStack", lang)[0]; return r ? r[0] : "—"; }
      case "topLocation": { const r = groupCounts(vac, "byLocation", lang)[0]; return r ? r[0] : "—"; }
      case "otherPosts": { const o = (data.feed && data.feed.otherPosts) || {}; return fmtN(Object.values(o).reduce((a, b) => a + (Number(b) || 0), 0)); }
      case "lastPostAge": {
        const d = vac.map((v) => Date.parse(v.date)).filter((x) => !Number.isNaN(x));
        if (!d.length) return "—";
        const min = Math.max(0, (Date.now() - Math.max(...d)) / 60000);
        return min < 60 ? Math.round(min) + " " + t.ago.m : min < 2880 ? Math.round(min / 60) + " " + t.ago.h : Math.round(min / 1440) + " " + t.ago.d;
      }
    }
    return "—";
  }

  // "5 h ago" for the last two days, then a calendar date: how fresh a post is.
  function postedText(date, lang, now) {
    const ms = Date.parse(date);
    if (Number.isNaN(ms)) return "";
    const t = I18N[lang];
    const min = Math.max(0, ((now || Date.now()) - ms) / 60000);
    if (min < 60) return Math.max(1, Math.round(min)) + " " + t.ago.m;
    if (min < 2880) return Math.round(min / 60) + " " + t.ago.h;
    return dayText(date, lang, now);
  }

  /** "20 Nov", or "20 Nov 2024" outside the current year; UTC, like the tooltips. */
  function dayText(date, lang, now) {
    const ms = Date.parse(date);
    if (Number.isNaN(ms)) return "";
    const d = new Date(ms);
    const sameYear = d.getUTCFullYear() === new Date(now || Date.now()).getUTCFullYear();
    return d.toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB", sameYear ? { day: "numeric", month: "short", timeZone: "UTC" } : { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }

  /** Clamp a page number and slice one page of rows. */
  function pageOf(rows, size, page) {
    const pages = Math.max(1, Math.ceil(rows.length / size));
    const p = Math.min(Math.max(0, page | 0), pages - 1);
    return { rows: rows.slice(p * size, p * size + size), page: p, pages, from: rows.length ? p * size + 1 : 0, to: Math.min(rows.length, p * size + size) };
  }

  function salaryText(v, lang) {
    const t = I18N[lang];
    const f = (n) => new Intl.NumberFormat(lang === "ru" ? "ru-RU" : "en-GB", { maximumFractionDigits: 0 }).format(n);
    const sym = SYM[v.currency] || "";
    const lo = typeof v.salaryMin === "number" ? v.salaryMin : null;
    const hi = typeof v.salaryMax === "number" ? v.salaryMax : null;
    if (lo !== null && hi !== null && lo !== hi) return `${f(lo)}–${f(hi)} ${sym}`;
    if (lo !== null) return `${t.from} ${f(lo)} ${sym}`;
    if (hi !== null) return `${t.upTo} ${f(hi)} ${sym}`;
    return t.unknown;
  }

  /**
   * The saved (server-side) filters in words: "search “AI Infrastructure” · Stack Go".
   * They narrow every chart and list, so a viewer must be able to see them; the
   * FilterBar chips show only this viewer's own clicks.
   */
  function savedFilterText(f, lang) {
    const t = I18N[lang];
    if (!f || typeof f !== "object") return "";
    const parts = [];
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined || v === null || v === "") continue;
      if (k === "query") parts.push(`${t.search} “${str(v)}”`);
      else if (k === "minSalaryEUR") parts.push(t.fromEUR + (typeof v === "number" ? String(v) : str(v)));
      else if (k === "relocation") parts.push(`${t.fields.relocation}: ${v ? t.yes : t.no}`);
      else if (k === "format") parts.push(`${t.fields.format}: ${t.formats[v] || str(v)}`);
      else if (Array.isArray(v)) { if (v.length) parts.push(`${t.fields[k] || k}: ${v.map(str).join(", ")}`); }
      else parts.push(`${t.fields[k] || k}: ${str(v)}`);
    }
    return parts.join(" · ");
  }

  /** Roles the saved filters alone let through; null when the feed was not read (unknown, not zero). */
  function savedCount(known, market, filters, fx, aliases) {
    return known ? applyFilters(market, filters || {}, fx, aliases).length : null;
  }

  // ---- renderer ------------------------------------------------------------------
  function create(host, opts) {
    const options = opts || {};
    const surfaces = new Map(); // surfaceId -> {components: Map, data: {}}
    let lang = options.lang === "ru" ? "ru" : "en";
    let local = {}; // viewer-local filters from FilterBar chips (not saved)
    let pages = {}; // viewer-local page per VacancyList id (not saved); filters reset it
    let older = {}; // viewer-local: VacancyList ids showing roles older than CURRENT_DAYS
    // Viewer-local view overrides (sort, scheme, density, layout): anyone may try them,
    // no sign-in, nothing saved on the server. The page may mirror them into the URL.
    let view = {};
    // Personal layer supplied by the page from this device's storage: marks per role,
    // the previous visit, the expected salary. The renderer itself stores nothing.
    let personal = { marks: null, since: null, expectEUR: null };
    // Per list (by component id): one list's modes never flip another's.
    let showHiddenBy = {};
    let archivedBy = {}; // viewer-local: VacancyList ids showing roles archived on getmatch.ru
    let savedOnlyBy = {};
    // A role the page asked to show (reveal): the first list holding it turns to its page.
    let revealId = null;
    let revealed = null;
    let tip = null;
    function changed() { if (options.onState) options.onState({ filters: Object.assign({}, local), view: Object.assign({}, view) }); }

    function error(code, message, surfaceId) {
      if (options.onError) options.onError({ code, message, surfaceId });
      else console.warn("[a2ui]", code, message);
    }

    function process(messages) {
      for (const m of arr(messages)) {
        if (!m || m.version !== "1.0") { error("VALIDATION_FAILED", "unsupported A2UI version"); continue; }
        if (m.createSurface) {
          const c = m.createSurface;
          if (surfaces.has(c.surfaceId)) { error("INTEGRITY_ERROR", "surface exists", c.surfaceId); continue; }
          if (c.catalogId !== CATALOG_ID) { error("CATALOG_ERROR", "unknown catalog " + c.catalogId, c.surfaceId); continue; }
          const s = { components: new Map(), data: c.dataModel && typeof c.dataModel === "object" ? c.dataModel : {} };
          for (const comp of arr(c.components)) if (comp && typeof comp.id === "string") s.components.set(comp.id, comp);
          surfaces.set(c.surfaceId, s);
        } else if (m.updateComponents) {
          const s = surfaces.get(m.updateComponents.surfaceId);
          if (!s) { error("INTEGRITY_ERROR", "no such surface", m.updateComponents.surfaceId); continue; }
          for (const comp of arr(m.updateComponents.components)) if (comp && typeof comp.id === "string") s.components.set(comp.id, comp);
        } else if (m.updateDataModel) {
          const u = m.updateDataModel;
          const s = surfaces.get(u.surfaceId);
          if (!s) { error("INTEGRITY_ERROR", "no such surface", u.surfaceId); continue; }
          s.data = ptrSet(s.data, typeof u.path === "string" ? u.path : "/", u.value);
        } else if (m.deleteSurface) {
          surfaces.delete(m.deleteSurface.surfaceId);
        }
      }
      render();
    }

    // A new surface starts clean; only the page's SSE reconnect (a replay of the same
    // surface) keeps the viewer's own filters and view.
    function reset(opts) {
      surfaces.clear();
      pages = {};
      if (!(opts && opts.keepView)) { local = {}; older = {}; }
      render();
    }
    function setView(v, filters) {
      const ok = {
        sort: ["date", "salary"], scheme: ["light", "dark", "auto"], density: ["comfortable", "compact"], layout: ["cards", "table", "compact"],
      };
      const next = {};
      for (const k of Object.keys(ok)) if (v && ok[k].includes(v[k])) next[k] = v[k];
      view = next;
      if (filters && typeof filters === "object") {
        const f = {};
        for (const k of ["location", "format", "company", "currency"]) if (typeof filters[k] === "string" && filters[k].length <= 60) f[k] = filters[k];
        if (Array.isArray(filters.stack)) f.stack = filters.stack.filter((x) => typeof x === "string" && x.length <= 40).slice(0, 5);
        if (f.stack && !f.stack.length) delete f.stack;
        local = f;
      }
      pages = {};
      render();
      changed();
    }
    function setPersonal(p) { personal = Object.assign({}, personal, p || {}); render(); }
    function setLang(l) { lang = l === "ru" ? "ru" : "en"; render(); }

    function text(v, data) {
      if (typeof v === "string") return v;
      if (v && typeof v === "object") {
        if (typeof v["@path"] === "string") { const x = ptrGet(data, v["@path"]); return x === null || x === undefined ? "" : String(x); }
        if (v["@call"] === "localize" && v.args) return str(v.args[lang]) || str(v.args.en);
      }
      return "";
    }

    function attachTip(node, label) {
      node.setAttribute("aria-label", label);
      node.addEventListener("pointerenter", (e) => showTip(label, e));
      node.addEventListener("pointermove", (e) => moveTip(e));
      node.addEventListener("pointerleave", hideTip);
    }
    function showTip(label, e) {
      if (!tip) { tip = el("div", "gm-tip"); tip.setAttribute("role", "tooltip"); document.body.appendChild(tip); }
      tip.textContent = label; tip.hidden = false; moveTip(e);
    }
    function moveTip(e) {
      if (!tip) return;
      const x = Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8);
      tip.style.left = Math.max(8, x) + "px"; tip.style.top = e.clientY + 14 + "px";
    }
    function hideTip() { if (tip) tip.hidden = true; }

    function render() {
      hideTip();
      host.replaceChildren();
      const s = surfaces.values().next().value;
      if (!s) return;
      const data = s.data || {};
      const ui = data.ui || {};
      const style = ui.style || {};
      const scheme = view.scheme || style.scheme;
      host.dataset.scheme = ["light", "dark"].includes(scheme) ? scheme : "auto";
      host.dataset.accent = str(style.accent) || "indigo";
      host.dataset.density = (view.density || style.density) === "compact" ? "compact" : "comfortable";
      const t = I18N[lang];
      const feed = data.feed || {};
      const status = str(feed.status) || "loading";
      if (status !== "ok") {
        const msg = status === "stale" ? `${t.stale} ${new Date(feed.fetchedAt).toLocaleString(lang === "ru" ? "ru-RU" : "en-GB")}.` : status === "unavailable" ? t.unavailable : t.loading;
        const b = el("div", "gm-status gm-status-" + status, msg);
        b.setAttribute("role", "status");
        host.appendChild(b);
      } else if (str(feed.fetchedAt) && !Number.isNaN(Date.parse(feed.fetchedAt))) {
        // "Live" says nothing without a time: the last successful read, in the viewer's own
        // zone with the zone named, and what the numbers are a sample of.
        const at = new Date(feed.fetchedAt).toLocaleString(lang === "ru" ? "ru-RU" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
        const f = el("div", "gm-fresh", `${t.updated} ${at}. ${t.sample}`);
        host.appendChild(f);
      }
      const known = status === "ok" || status === "stale";
      const filters = Object.assign({}, ui.filters || {}, local);
      const all = arr(data.vacancies).filter((v) => v && typeof v === "object");
      const vac = applyFilters(all, filters, data.fx || {}, data.placeAliases);
      if ((view.sort || ui.sort) === "salary") vac.sort((a, b) => (salaryEUR(b, data.fx) ?? -1) - (salaryEUR(a, data.fx) ?? -1));
      else vac.sort((a, b) => (str(a.date) < str(b.date) ? 1 : -1));
      const now = Date.now();
      // Metrics, charts and filter chips describe the last year; the list decides its own window.
      const market = vac.filter((v) => inMarket(v, now));
      const allMarket = all.filter((v) => inMarket(v, now));
      const ctx = { s, data, vac, market, all: allMarket, known, now, seen: new Set() };
      const saved = savedFilterText(ui.filters, lang);
      if (saved) {
        const b = el("div", "gm-saved");
        b.setAttribute("role", "status");
        b.appendChild(el("span", "gm-saved-label", t.savedFilter + " "));
        b.appendChild(el("span", "gm-saved-text", saved));
        // A count only when the feed was read: "0 vacancies" while loading would claim an empty market.
        // Counted with the saved filters alone, which is what the label names.
        const n = savedCount(known, allMarket, ui.filters, data.fx || {}, data.placeAliases);
        if (n !== null) b.appendChild(el("span", "gm-saved-count", ` · ${n} ${t.vacancies}`));
        // Only where the surface on screen is one the viewer can change (canCommand says so).
        if (typeof options.onCommand === "function" && (typeof options.canCommand !== "function" || options.canCommand())) {
          const x = el("button", "gm-fclear", t.clearSaved);
          x.type = "button";
          x.addEventListener("click", () => options.onCommand("/filter clear"));
          b.appendChild(x);
        }
        host.appendChild(b);
      }
      const root = s.components.get("root");
      if (root) host.appendChild(node(root, ctx));
    }

    function node(c, ctx) {
      if (ctx.seen.has(c.id)) return el("div"); // guard against cycles
      ctx.seen.add(c.id);
      const n = build(c, ctx);
      if (typeof c.weight === "number") n.style.flexGrow = String(Math.max(1, Math.min(4, c.weight)));
      n.dataset.a2uiId = c.id;
      return n;
    }
    function child(id, ctx) {
      const c = ctx.s.components.get(id);
      return c ? node(c, ctx) : el("div", "gm-placeholder");
    }

    function build(c, ctx) {
      const t = I18N[lang];
      const { data, known } = ctx;
      const vac = ctx.market;
      switch (c.component) {
        case "Column":
        case "Row": {
          const n = el("div", (c.component === "Row" ? "gm-row" : "gm-col") + " gap-" + (c.gap || "m"));
          for (const id of arr(c.children)) n.appendChild(child(id, ctx));
          return n;
        }
        case "Card": {
          const n = el("section", "gm-card");
          const title = text(c.title, data);
          if (title) n.appendChild(el("h3", "gm-card-title", title));
          n.appendChild(child(c.child, ctx));
          return n;
        }
        case "Text": {
          const v = ["h1", "h2", "h3"].includes(c.variant) ? c.variant : c.variant === "caption" ? "small" : "p";
          return el(v, "gm-text gm-" + (c.variant || "body"), text(c.text, data));
        }
        case "Divider": return el("hr", "gm-divider");
        case "Callout": return el("div", "gm-callout tone-" + (c.tone || "info"), text(c.text, data));
        case "KpiTile": {
          const n = el("div", "gm-kpi");
          n.appendChild(el("div", "gm-kpi-value", known ? metric(c.metric, vac, data, lang) : "—"));
          n.appendChild(el("div", "gm-kpi-label", text(c.label, data) || c.metric));
          return n;
        }
        case "BarChart": return bars(c, ctx);
        case "Histogram": return histogram(c, ctx);
        case "TagCloud": {
          const n = el("div", "gm-tags");
          const rows = groupCounts(vac, c.dataset, lang).slice(0, c.limit || 20);
          const max = rows.length ? rows[0][1] : 1;
          const title = text(c.title, data);
          if (title) n.appendChild(el("h4", "gm-chart-title", title));
          for (const [k, v] of rows) {
            const tag = el("span", "gm-tag", k);
            tag.style.fontSize = (0.8 + (v / max) * 0.9).toFixed(2) + "em";
            attachTip(tag, `${k}: ${v}`);
            n.appendChild(tag);
          }
          return n;
        }
        case "VacancyList": return list(c, ctx);
        case "FilterBar": return filterBar(c, ctx);
      }
      return el("div", "gm-placeholder");
    }

    function bars(c, ctx) {
      const { data, known } = ctx;
      const vac = ctx.market;
      const vertical = c.orientation === "vertical";
      const n = el("figure", "gm-bars " + (vertical ? "vertical" : "horizontal") + " size-" + (c.size || "m"));
      const title = text(c.title, data);
      if (title) n.appendChild(el("figcaption", "gm-chart-title", title));
      if (!known) { n.appendChild(el("div", "gm-empty", "—")); return n; }
      // A role whose post does not state the value is left out, like on the cards.
      const rows = groupCounts(vac, c.dataset, lang).filter(([k]) => k !== I18N[lang].unknown).slice(0, c.limit || 10);
      const max = rows.reduce((m, r) => Math.max(m, r[1]), 0) || 1;
      const plot = el("div", "gm-bars-plot");
      for (const [k, v] of rows) {
        const row = el("div", "gm-bar-row");
        const label = el("span", "gm-bar-label", k);
        const track = el("span", "gm-bar-track");
        const bar = el("span", "gm-bar");
        bar.style[vertical ? "height" : "width"] = Math.max(2, (100 * v) / max) + "%";
        track.appendChild(bar);
        row.append(label, track, el("span", "gm-bar-value", v));
        attachTip(row, `${k}: ${v}`);
        plot.appendChild(row);
      }
      if (!rows.length) plot.appendChild(el("div", "gm-empty", I18N[lang].none));
      n.appendChild(plot);
      return n;
    }

    function histogram(c, ctx) {
      const t = I18N[lang];
      const { data, known } = ctx;
      const vac = ctx.market;
      const n = el("figure", "gm-hist size-" + (c.size || "m"));
      const title = text(c.title, data);
      if (title) n.appendChild(el("figcaption", "gm-chart-title", title));
      if (!known) { n.appendChild(el("div", "gm-empty", "—")); return n; }
      const fx = data.fx || {};
      const pts = vac.map((v) => ({ v, e: salaryEUR(v, fx) })).filter((p) => p.e !== null && p.e > 0);
      if (!pts.length) { n.appendChild(el("div", "gm-empty", t.none)); return n; }
      const by = c.groupBy === "currency" ? (v) => v.currency || "other" : c.groupBy === "format" ? (v) => v.format || "unknown" : () => "all";
      const counts = new Map();
      for (const p of pts) counts.set(by(p.v), (counts.get(by(p.v)) || 0) + 1);
      // Fixed slot order by size, then everything past slot 3 folds into "other".
      const order = [...counts.keys()].filter((k) => k !== "other" && k !== "unknown").sort((a, b) => counts.get(b) - counts.get(a) || (a < b ? -1 : 1));
      const groups = order.slice(0, SERIES);
      const slot = (k) => { const i = groups.indexOf(k); return i >= 0 ? i + 1 : 0; };
      const sorted = pts.map((p) => p.e).sort((a, b) => a - b);
      const top = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      // Round steps (€0.5k, 1k, 2k, 2.5k, 5k…) so every bin edge is a readable label.
      const want = c.bins || 8;
      const step = [500, 1000, 2000, 2500, 5000, 10000, 20000].find((x) => top / x <= want - 1) || 50000;
      const firstBin = Math.floor(sorted[0] / step);
      const bins = Math.max(2, Math.min(want, Math.floor(top / step) + 2 - firstBin));
      const cells = Array.from({ length: bins }, () => new Map());
      for (const p of pts) {
        const i = Math.max(0, Math.min(bins - 1, Math.floor(p.e / step) - firstBin));
        const g = slot(by(p.v));
        cells[i].set(g, (cells[i].get(g) || 0) + 1);
      }
      const max = Math.max(1, ...cells.map((m) => [...m.values()].reduce((a, b) => a + b, 0)));
      if (c.groupBy && c.groupBy !== "none") {
        const legend = el("div", "gm-legend");
        const labelOf = (k) => (c.groupBy === "format" ? t.formats[k] || k : k);
        groups.forEach((k, i) => { const it = el("span", "gm-legend-item"); it.appendChild(el("i", "sw s" + (i + 1))); it.appendChild(document.createTextNode(labelOf(k))); legend.appendChild(it); });
        if (order.length > SERIES || counts.has("other") || counts.has("unknown")) { const it = el("span", "gm-legend-item"); it.appendChild(el("i", "sw s0")); it.appendChild(document.createTextNode(t.other)); legend.appendChild(it); }
        n.appendChild(legend);
      }
      const plot = el("div", "gm-hist-plot");
      cells.forEach((m, i) => {
        const col = el("div", "gm-hist-col");
        const stack = el("div", "gm-hist-stack");
        const total = [...m.values()].reduce((a, b) => a + b, 0);
        stack.style.height = (100 * total) / max + "%";
        for (const g of [0, 3, 2, 1]) {
          const k = m.get(g);
          if (!k) continue;
          const seg = el("div", "gm-seg s" + (c.groupBy && c.groupBy !== "none" ? g : 1));
          seg.style.flexGrow = String(k);
          stack.appendChild(seg);
        }
        const lo = (i + firstBin) * step, hi = lo + step;
        const k = (x) => (x / 1000).toLocaleString("en-GB", { maximumFractionDigits: 1 }) + "k";
        const range = i === bins - 1 ? `€${k(lo)}+` : `€${k(lo)}–${k(hi)}`;
        attachTip(col, `${range}: ${total} ${t.vacancies}`);
        col.append(el("span", "gm-hist-n", total || ""), stack, el("span", "gm-hist-x", i === bins - 1 ? k(lo) + "+" : `${(lo / 1000).toLocaleString("en-GB", { maximumFractionDigits: 1 })}–${k(hi)}`));
        plot.appendChild(col);
      });
      n.appendChild(plot);
      const you = personal.expectEUR;
      if (typeof you === "number" && you > 0) {
        // The viewer's expectation, placed on the same bins: whole bins, then the share of one.
        const pos = Math.max(0, Math.min(bins, you / step - firstBin));
        const mark = el("div", "gm-hist-you");
        mark.style.left = (100 * pos) / bins + "%";
        mark.appendChild(el("span", "gm-hist-you-label", `${t.you} €${Math.round(you).toLocaleString("en-GB")}`));
        plot.appendChild(mark);
      }
      n.appendChild(el("div", "gm-axis-note", t.salaryAxis));
      return n;
    }

    function field(v, f) {
      const t = I18N[lang];
      switch (f) {
        case "salary": return salaryText(v, lang);
        case "location": return str(v.location) || t.unknown;
        case "format": return t.formats[v.format] || t.unknown;
        case "stack": return arr(v.stack).join(", ") || t.unknown;
        case "english": return str(v.english) || t.unknown;
        case "tasks": return str(v.tasks);
        case "about": return str(v.about);
        case "date": return postedText(v.date, lang);
        case "relocation": return v.relocation ? t.yes : t.no;
        case "company": return str(v.company);
      }
      return "";
    }

    function list(c, ctx) {
      const t = I18N[lang];
      const { data, vac, known, now } = ctx;
      const wanted = view.layout || c.layout;
      const layout = ["cards", "table", "compact"].includes(wanted) ? wanted : "cards";
      const fields = arr(c.fields).length ? arr(c.fields) : ["company", "salary", "location", "stack"];
      const n = el("section", "gm-list layout-" + layout);
      n.dataset.gmList = str(c.id);
      // Roles this viewer hid stay out unless asked for; "saved only" narrows to the bookmarks.
      const marks = personal.marks;
      const markOf = (v) => (marks ? marks.get(roleKey(v)) : null);
      const hiddenCount = marks ? vac.filter((v) => markOf(v) === "hidden").length : 0;
      const savedCount = marks ? vac.filter((v) => markOf(v) === "saved" || markOf(v) === "applied").length : 0;
      if (revealId !== null && !revealed) {
        const target = vac.find((v) => v.id === revealId);
        if (target) {
          revealed = c.id;
          savedOnlyBy[c.id] = false;
          if (markOf(target) === "hidden") showHiddenBy[c.id] = true;
          if (delisted(target)) archivedBy[c.id] = true;
          if (freshness(target, now) === "archive") older[c.id] = true;
        }
      }
      const savedOnly = !!savedOnlyBy[c.id];
      const showHidden = !!showHiddenBy[c.id];
      // Roles archived on getmatch.ru stay out unless asked for, like hidden ones.
      const showArchived = !!archivedBy[c.id];
      // Current roles first; older ones (or past their deadline) only on request.
      // Saved roles are shown whatever their age: the viewer chose them.
      const showOlder = !!older[c.id];
      const { visible, delistedCount } = listRows(vac, markOf, { savedOnly, showHidden, showArchived });
      const current = visible.filter((v) => savedOnly || freshness(v, now) !== "archive");
      const archived = savedOnly ? [] : visible.filter((v) => freshness(v, now) === "archive");
      const rows = showOlder ? current.concat(archived) : current;
      const title = text(c.title, data);
      if (title) {
        const h = el("h3", "gm-card-title", title);
        if (known) {
          h.appendChild(el("span", "gm-count", ` ${current.length}`));
          h.appendChild(el("span", "gm-list-note", " " + t.currentNote));
        }
        n.appendChild(h);
      }
      if (!known) { n.appendChild(el("div", "gm-empty", "—")); return n; }
      // A mode that is on keeps its button, even with nothing left to show, so it can be left.
      if (delistedCount || showArchived || (marks && (hiddenCount || savedCount || savedOnly || showHidden))) {
        const bar = el("div", "gm-list-tools");
        const tool = (label, on, fn) => {
          const b = el("button", "gm-fchip" + (on ? " on" : ""), label);
          b.type = "button"; b.setAttribute("aria-pressed", String(on));
          b.addEventListener("click", () => { fn(); pages[c.id] = 0; render(); });
          bar.appendChild(b);
        };
        if (savedCount || savedOnly) tool(`${t.savedOnly} (${savedCount})`, savedOnly, () => { savedOnlyBy[c.id] = !savedOnly; });
        if (marks && (hiddenCount || showHidden) && !savedOnly) tool(showHidden ? t.hideHidden : `${t.showHidden} (${hiddenCount})`, showHidden, () => { showHiddenBy[c.id] = !showHidden; });
        if (delistedCount || showArchived) tool(showArchived ? t.hideArchived : `${t.showArchived} (${delistedCount})`, showArchived, () => {
          const next = toggleArchived({ showArchived, showOlder });
          archivedBy[c.id] = next.showArchived;
          older[c.id] = next.showOlder;
        });
        n.appendChild(bar);
      }
      if (revealed === c.id && revealId !== null) {
        const at = rows.findIndex((v) => v.id === revealId);
        if (at >= 0) pages[c.id] = Math.floor(at / (c.limit || 24));
      }
      const pg = pageOf(rows, c.limit || 24, pages[c.id]);
      const shown = pg.rows;
      pager(n, c, pg, rows.length, "top");
      if (!shown.length) n.appendChild(el("div", "gm-empty", vac.length ? t.noCurrent : t.none));
      // Every row shows when it was posted, whether or not "date" is a chosen field.
      const withDate = fields.includes("date") ? fields : fields.concat("date");
      if (shown.length && layout === "table") {
        const wrap = el("div", "gm-table-wrap");
        const table = el("table", "gm-table");
        const head = el("tr");
        head.appendChild(el("th", "", lang === "ru" ? "Вакансия" : "Role"));
        for (const f of withDate.filter((f) => f !== "tasks" && f !== "about")) head.appendChild(el("th", "", t.fields[f]));
        const thead = el("thead"); thead.appendChild(head); table.appendChild(thead);
        const tbody = el("tbody");
        for (const v of shown) {
          const fr = freshness(v, now);
          const tr = el("tr", fr === "archive" || delisted(v) ? "gm-archived" : "");
          const role = el("td", "gm-role", v.title);
          badges(v, fr, now).forEach((b) => role.appendChild(b));
          tr.appendChild(role);
          for (const f of withDate.filter((f) => f !== "tasks" && f !== "about")) {
            const td = el("td", f === "date" ? "gm-nowrap" : "", field(v, f));
            if (f === "date") td.title = str(v.date).slice(0, 16).replace("T", " ") + " UTC";
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody); wrap.appendChild(table); n.appendChild(wrap);
      } else if (shown.length) {
        const grid = el("div", "gm-vac-grid");
        for (const v of shown) grid.appendChild(card(v, fields, withDate, layout, now, markOf(v)));
        n.appendChild(grid);
      }
      pager(n, c, pg, rows.length, "bottom");
      if (archived.length) {
        const b = el("button", "gm-fchip gm-older", showOlder ? t.hideOlder : `${t.showOlder} (${archived.length})`);
        b.type = "button";
        b.setAttribute("aria-expanded", String(showOlder));
        b.addEventListener("click", () => { older[c.id] = !showOlder; pages[c.id] = 0; render(); });
        n.appendChild(b);
      }
      return n;
    }

    /** Status chips for one role: new, deadline or closed, hiring campaign. */
    function badges(v, fr, now) {
      const t = I18N[lang];
      const out = [];
      const closed = isClosed(v, now);
      if (delisted(v)) out.push(el("span", "gm-meta gm-flag gm-flag-closed", t.archivedFlag));
      if (closed) out.push(el("span", "gm-meta gm-flag gm-flag-closed", t.closed));
      else if (fr === "new") out.push(el("span", "gm-meta gm-flag gm-flag-new", t.isNew));
      if (!closed && str(v.deadline)) {
        const end = Date.parse(v.deadline);
        const left = Math.max(0, Math.ceil((end - now) / DAY));
        out.push(el("span", "gm-meta gm-flag gm-flag-deadline", `${t.applyBy} ${dayText(v.deadline, lang, now)} · ${left} ${t.left}`));
      }
      if (v.campaign) out.push(el("span", "gm-meta gm-flag", t.campaign));
      return out;
    }

    /** "posted 3× since 12 Mar": the bot kept reposting this role. */
    function repostNote(v) {
      if (!(v.reposts > 0)) return null;
      const t = I18N[lang];
      const first = Date.parse(str(v.firstPosted));
      const since = !Number.isNaN(first) && v.firstPosted !== v.date ? ` ${t.since} ${dayText(v.firstPosted, lang)}` : "";
      return el("span", "gm-meta gm-muted", `${t.reposts} ${v.reposts + 1}×${since}`);
    }

    function card(v, fields, withDate, layout, now, mark) {
      const t = I18N[lang];
      const fr = freshness(v, now);
      const node = el("article", "gm-vac" + (fr === "archive" || mark === "hidden" || delisted(v) ? " gm-archived" : "") + (mark === "saved" || mark === "applied" ? " gm-saved" : ""));
      node.dataset.vacId = String(v.id);
      node.appendChild(el("h4", "gm-vac-title", v.title));
      const meta = el("div", "gm-vac-meta");
      // "New since your last visit" says more than "New" for this viewer, so it replaces it.
      const since = personal.since;
      const sinceVisit = typeof since === "number" && Date.parse(str(v.date)) > since && fr !== "archive";
      badges(v, fr, now).forEach((b) => { if (!(sinceVisit && b.classList.contains("gm-flag-new"))) meta.appendChild(b); });
      if (sinceVisit) meta.appendChild(el("span", "gm-meta gm-flag gm-flag-since", t.sinceVisit));
      if (mark === "applied") meta.appendChild(el("span", "gm-meta gm-flag gm-flag-applied", t.applied));
      for (const f of withDate) {
        if (layout === "compact" && (f === "tasks" || f === "about")) continue;
        const val = field(v, f);
        // A fact the post does not state is left out, not shown as "n/a".
        if (!val || val === t.unknown || (f === "english" && !v.english)) continue;
        if (f === "tasks" || f === "about") { node.appendChild(el("p", "gm-vac-text", val)); continue; }
        if (f === "stack") {
          const chips = el("div", "gm-chips");
          const st = arr(v.stack);
          for (const x of st.slice(0, 6)) chips.appendChild(el("span", "gm-chip", x));
          if (st.length > 6) { const more = el("span", "gm-chip gm-muted", `+${st.length - 6}`); more.title = st.slice(6).join(", "); chips.appendChild(more); }
          node.appendChild(chips);
          continue;
        }
        const item = el("span", "gm-meta gm-meta-" + f, val);
        item.title = f === "date" ? t.posted + ": " + str(v.date).slice(0, 16).replace("T", " ") + " UTC" : t.fields[f];
        meta.appendChild(item);
      }
      if (v.relocation && !fields.includes("relocation")) meta.appendChild(el("span", "gm-meta gm-badge", t.relocation));
      const rn = repostNote(v);
      if (rn) meta.appendChild(rn);
      node.insertBefore(meta, node.children[1] || null);
      const foot = el("div", "gm-vac-foot");
      // The role's own page when the post linked one, and nothing otherwise: a bot chat
      // has no public per-post links, so a link to the bot would not lead to this role.
      const page = vacancyHref(v.url);
      if (page) {
        const links = el("span", "gm-ctas");
        const p = el("a", "gm-cta", t.openSite + " ↗");
        p.href = page; p.target = "_blank"; p.rel = "noopener noreferrer";
        links.appendChild(p);
        foot.appendChild(links);
      }
      if (personal.marks) {
        const key = roleKey(v);
        const act = (label, next, on) => {
          const b = el("button", "gm-mark" + (on ? " on" : ""), label);
          b.type = "button"; b.setAttribute("aria-pressed", String(!!on));
          b.addEventListener("click", () => { personal.marks.set(key, next); render(); });
          return b;
        };
        const tools = el("span", "gm-marks");
        tools.appendChild(act(mark === "saved" || mark === "applied" ? t.saved : t.save, mark === "saved" || mark === "applied" ? null : "saved", mark === "saved" || mark === "applied"));
        tools.appendChild(act(t.markApplied, mark === "applied" ? "saved" : "applied", mark === "applied"));
        tools.appendChild(act(mark === "hidden" ? t.unhide : t.hide, mark === "hidden" ? null : "hidden", false));
        foot.appendChild(tools);
      }
      node.appendChild(foot);
      return node;
    }

    function pager(n, c, pg, total, pos) {
      if (pg.pages < 2) return;
      const t = I18N[lang];
      const nav = el("nav", "gm-pager gm-pager-" + pos);
      nav.setAttribute("aria-label", t.page);
      const sel = '[data-gm-list="' + c.id + '"] .gm-pager-' + pos;
      const go = (p) => {
        const before = nav.getBoundingClientRect().top;
        pages[c.id] = p;
        render();
        const list = host.querySelector('[data-gm-list="' + c.id + '"]');
        if (pos === "top") {
          // Keep the top pager under the pointer, so Previous/Next can be clicked again in place.
          const again = host.querySelector(sel);
          if (again) window.scrollBy(0, again.getBoundingClientRect().top - before);
        } else if (list && list.getBoundingClientRect().top < 0) {
          // From the bottom pager, start reading the new page at its head.
          list.scrollIntoView({ block: "start" });
        }
      };
      const btn = (label, p, disabled) => {
        const b = el("button", "gm-fchip", label);
        b.type = "button";
        b.disabled = disabled;
        b.addEventListener("click", () => go(p));
        return b;
      };
      nav.appendChild(btn("‹ " + t.prev, pg.page - 1, pg.page === 0));
      nav.appendChild(el("span", "gm-pager-pos", `${pg.from}–${pg.to} ${t.of} ${total}`));
      nav.appendChild(btn(t.next + " ›", pg.page + 1, pg.page >= pg.pages - 1));
      n.appendChild(nav);
    }

    function filterBar(c, ctx) {
      const t = I18N[lang];
      const n = el("div", "gm-filterbar");
      n.setAttribute("role", "group");
      const fields = arr(c.fields).length ? arr(c.fields) : ["stack", "location", "format"];
      const ds = { stack: "byStack", location: "byLocation", format: "byFormat", company: "byCompany", currency: "byCurrency" };
      for (const f of fields) {
        const row = el("div", "gm-filter-row");
        row.appendChild(el("span", "gm-filter-label", t.fields[f]));
        const current = f === "stack" ? (local.stack || [])[0] : local[f];
        const chip = (label, value) => {
          const b = el("button", "gm-fchip" + (current === value || (value === undefined && current === undefined) ? " on" : ""), label);
          b.type = "button";
          b.setAttribute("aria-pressed", String(current === value));
          b.addEventListener("click", () => {
            const next = Object.assign({}, local);
            if (value === undefined || current === value) delete next[f];
            else next[f] = f === "stack" ? [value] : value;
            local = next;
            pages = {};
            render();
            changed();
          });
          return b;
        };
        row.appendChild(chip(t.all, undefined));
        for (const [k] of groupCounts(ctx.all, ds[f], lang).slice(0, 8)) {
          let value = k;
          if (f === "format") value = Object.keys(t.formats).find((x) => t.formats[x] === k) || k;
          if (value === t.unknown || value === "unknown") continue;
          row.appendChild(chip(k, value));
        }
        n.appendChild(row);
      }
      if (Object.keys(local).length) {
        const clear = el("button", "gm-fclear", t.clear);
        clear.type = "button";
        clear.addEventListener("click", () => { local = {}; pages = {}; render(); changed(); });
        n.appendChild(clear);
      }
      return n;
    }

    /** Show one role in the dashboard: its page of the list, older and hidden roles
     *  included. Returns the card, or null when no list holds it (a filter hides it, or
     *  the surface has no list). The role's own row in a table has no card: null too. */
    function reveal(id) {
      revealId = id; revealed = null;
      render();
      revealId = null; revealed = null;
      return host.querySelector(`.gm-vac[data-vac-id="${Number(id)}"]`);
    }

    return { process, reset, setLang, render, setView, setPersonal, reveal, state: () => surfaces };
  }

  globalThis.GmA2UI = { create, CATALOG_ID, benchmark, inMarket, freshness, vacancyHref, matchGroups, _test: { vacancyHref, matchGroups, listRows, delisted, toggleArchived, i18n: (lang) => I18N[lang], savedFilterText, savedCount, applyFilters, groupCounts, metric, salaryEUR, ptrSet, ptrGet, postedText, pageOf, freshness, inMarket, benchmark, roleKey } };
})();
