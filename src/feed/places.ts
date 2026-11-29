// One spelling per place, and the country each place is in.
//
// The feed writes the same place several ways: "Лимасол" and "Лимассол",
// "Limassol (Cyprus)" in English posts, a bare "Кипр" next to "Лимассол (Кипр)".
// Grouping by the raw text splits one market into several bars, so every name
// is mapped to one Russian form here, and charts group by country.
//
// This is the only table. The renderer receives already-canonical places and
// countries; stored location filters are canonicalised on the server
// (surfaces.ts), and PLACE_ALIASES goes to the renderer in the data model for
// filters that never pass the server (a hand-typed ?location=Cyprus link).

const SPELLING: Array<[RegExp, string]> = [
  [/Лимасол/gi, "Лимассол"],
  [/Объедин[её]нные Арабские Эмираты/gi, "ОАЭ"],
];

/** English (or variant) name, lowercased -> canonical Russian name. */
const ALIASES: Record<string, string> = {
  // countries
  cyprus: "Кипр", georgia: "Грузия", bulgaria: "Болгария", usa: "США", "united states": "США",
  "united kingdom": "Великобритания", uk: "Великобритания", portugal: "Португалия", spain: "Испания",
  serbia: "Сербия", montenegro: "Черногория", armenia: "Армения", kazakhstan: "Казахстан", uae: "ОАЭ",
  "united arab emirates": "ОАЭ", netherlands: "Нидерланды", germany: "Германия", france: "Франция",
  poland: "Польша", russia: "Россия", belarus: "Беларусь", uzbekistan: "Узбекистан", oman: "Оман",
  slovenia: "Словения", lithuania: "Литва", singapore: "Сингапур", turkey: "Турция", israel: "Израиль",
  // cities
  limassol: "Лимассол", nicosia: "Никосия", larnaca: "Ларнака", paphos: "Пафос", tbilisi: "Тбилиси",
  sofia: "София", "new york": "Нью-Йорк", "new york city": "Нью-Йорк", london: "Лондон", lisbon: "Лиссабон",
  barcelona: "Барселона", madrid: "Мадрид", malaga: "Малага", belgrade: "Белград", yerevan: "Ереван",
  almaty: "Алматы", astana: "Астана", dubai: "Дубай", amsterdam: "Амстердам", berlin: "Берлин",
  warsaw: "Варшава", moscow: "Москва", "saint petersburg": "Санкт-Петербург", "st petersburg": "Санкт-Петербург",
  minsk: "Минск", tashkent: "Ташкент", muscat: "Маскат", ljubljana: "Любляна", vilnius: "Вильнюс",
  podgorica: "Подгорица", budva: "Будва", istanbul: "Стамбул",
  // Russian variants
  "нью-йорк сити": "Нью-Йорк", "спб": "Санкт-Петербург", "питер": "Санкт-Петербург",
  "лимасол": "Лимассол", "объединенные арабские эмираты": "ОАЭ", "объединённые арабские эмираты": "ОАЭ",
};

/** Whole-name aliases (lowercased) -> canonical name, for the renderer's location filter. */
export const PLACE_ALIASES: Readonly<Record<string, string>> = Object.freeze({ ...ALIASES });

/** Bracketed words that describe the work, not a place: "Тула (гибрид)" names no country "Гибрид". */
// English words are whole-word only: "Germany" contains "any".
const NOT_A_PLACE = /гибрид|офис|удал[её]н|любая|\b(?:remote|hybrid|office|any(?:where)?|full[- ]?time|part[- ]?time)\b/i;

const RUSSIA = "Россия";
/** City -> country, for posts that name a city without "(Country)". */
const CITY_COUNTRY: Record<string, string> = {
  Москва: RUSSIA, "Санкт-Петербург": RUSSIA, Самара: RUSSIA, Казань: RUSSIA, Новосибирск: RUSSIA,
  Екатеринбург: RUSSIA, "Нижний Новгород": RUSSIA, "Ростов-на-Дону": RUSSIA, Сочи: RUSSIA, Уфа: RUSSIA,
  Краснодар: RUSSIA, Воронеж: RUSSIA, Омск: RUSSIA, Рязань: RUSSIA, Пермь: RUSSIA, Томск: RUSSIA,
  Калининград: RUSSIA, Иннополис: RUSSIA,
  Лимассол: "Кипр", Никосия: "Кипр", Ларнака: "Кипр", Пафос: "Кипр",
  Тбилиси: "Грузия", Батуми: "Грузия", Белград: "Сербия", "Нови-Сад": "Сербия",
  Подгорица: "Черногория", Будва: "Черногория", Ереван: "Армения", Алматы: "Казахстан", Астана: "Казахстан",
  Минск: "Беларусь", Ташкент: "Узбекистан", Дубай: "ОАЭ", "Абу-Даби": "ОАЭ", Маскат: "Оман",
  Лиссабон: "Португалия", Барселона: "Испания", Мадрид: "Испания", Малага: "Испания", Валенсия: "Испания",
  Лондон: "Великобритания", Амстердам: "Нидерланды", Берлин: "Германия", Варшава: "Польша",
  София: "Болгария", Любляна: "Словения", Вильнюс: "Литва", "Нью-Йорк": "США", Стамбул: "Турция",
  Сингапур: "Сингапур",
};

/** Names that are countries (or city-states) in themselves. */
const COUNTRIES = new Set<string>([
  ...Object.values(CITY_COUNTRY),
  "Нидерланды", "Франция", "Словения", "Испания", "Каймановы острова", "Литва", "Болгария", "Великобритания",
  "Португалия", "Германия", "Польша", "Израиль", "Турция", "Черногория", "США",
]);

export function fixSpelling(s: string): string {
  return SPELLING.reduce((acc, [re, to]) => acc.replace(re, to), s).replace(/\s+/g, " ").trim();
}

/** One name in canonical form: spelling fixed, English mapped to Russian, first letter upper. */
export function canonicalPlace(name: string): string {
  const fixed = fixSpelling(name);
  if (!fixed) return "";
  const alias = ALIASES[fixed.toLowerCase().replace(/\./g, "")];
  if (alias) return alias;
  return fixed.charAt(0).toUpperCase() + fixed.slice(1);
}

/** Splits on commas and semicolons that are not inside parentheses. */
function parts(location: string): Array<{ name: string; hint: string | null }> {
  const out: Array<{ name: string; hint: string | null }> = [];
  let depth = 0;
  let cur = "";
  const flush = () => {
    const hints: string[] = [];
    const name = cur.replace(/\(([^()]*)\)/g, (_, inner: string) => (hints.push(inner.trim()), " ")).replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
    // "(м. Парк культуры)" is a metro station, not a country.
    const hint = hints.find((h) => h && !/^м\.|^метро/i.test(h) && !NOT_A_PLACE.test(h)) ?? null;
    if (name) out.push({ name, hint });
    cur = "";
  };
  for (const ch of fixSpelling(location)) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if ((ch === "," || ch === ";") && depth === 0) flush();
    else cur += ch;
  }
  flush();
  return out;
}

function pushUnique(out: string[], v: string): void {
  if (v && !out.some((p) => p.toLowerCase() === v.toLowerCase())) out.push(v);
}

/**
 * "Москва (м. Парк культуры), Limassol (Cyprus), Сербия" -> ["Москва", "Лимассол", "Сербия"].
 * Metro stations and country suffixes are dropped so one city counts once.
 */
export function normalizePlaces(location: string): string[] {
  const out: string[] = [];
  for (const p of parts(location)) pushUnique(out, canonicalPlace(p.name));
  return out;
}

/**
 * The countries a location names: "(Country)" when given, else the city's
 * known country, else the name itself when it is a country. A name that is
 * neither (a region such as "Европа", an unknown city) is kept as written,
 * so it still shows up rather than silently disappearing.
 */
export function normalizeCountries(location: string): string[] {
  const out: string[] = [];
  for (const p of parts(location)) {
    const name = canonicalPlace(p.name);
    const hint = p.hint ? canonicalPlace(p.hint) : null;
    pushUnique(out, (hint && COUNTRIES.has(hint) ? hint : null) ?? CITY_COUNTRY[name] ?? hint ?? name);
  }
  return out;
}
