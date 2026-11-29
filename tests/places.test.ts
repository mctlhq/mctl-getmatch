import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { canonicalPlace, normalizeCountries, normalizePlaces, PLACE_ALIASES } from "../src/feed/places.ts";
import { feedData } from "../src/feed/data.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { defaultSurface } from "../src/a2ui/catalog.ts";

const ctx: Record<string, any> = { Date, Math, Number, Object, Array, String, JSON, Intl };
runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
const { groupCounts, applyFilters } = ctx.GmA2UI._test;

test("English place names map to the Russian ones the feed mostly uses", () => {
  assert.deepEqual(normalizePlaces("Tbilisi (Georgia), Limassol (Cyprus)"), ["Тбилиси", "Лимассол"]);
  assert.deepEqual(normalizePlaces("Limassol (Cyprus)"), normalizePlaces("Лимасол (Кипр)"));
  assert.deepEqual(normalizePlaces("New York City (USA)"), ["Нью-Йорк"]);
  assert.deepEqual(normalizePlaces("Cyprus"), ["Кипр"]);
  assert.equal(canonicalPlace("cyprus"), "Кипр");
  assert.equal(canonicalPlace("Неизвестный город"), "Неизвестный город", "unknown names pass through");
});

test("a city and its country count as one country", () => {
  for (const loc of ["Кипр", "Лимассол (Кипр)", "Limassol (Cyprus)", "Nicosia (Cyprus)", "Никосия"]) {
    assert.deepEqual(normalizeCountries(loc), ["Кипр"], loc);
  }
  assert.deepEqual(
    normalizeCountries("Москва (м. Парк культуры), Санкт-Петербург, Алматы, Астана (Казахстан), Белград (Сербия)"),
    ["Россия", "Казахстан", "Сербия"],
  );
  assert.deepEqual(normalizeCountries("Москва (м. Белорусская, Маяковская)"), ["Россия"], "a metro station is not a country");
  assert.deepEqual(normalizeCountries("СНГ, Европа"), ["СНГ", "Европа"], "regions are kept, not dropped");
  assert.deepEqual(normalizeCountries(""), []);
  assert.deepEqual(normalizeCountries("Тула (гибрид)"), ["Тула"], "a work format in brackets is not a country");
  assert.deepEqual(normalizeCountries("Удалённо (любая страна)"), ["Удалённо"]);
  assert.deepEqual(normalizeCountries("Munich (Germany)"), ["Германия"], "a country name that contains a stop word is still a country");
  assert.deepEqual(normalizeCountries("Lyon (France), Kraków (Poland)"), ["Франция", "Польша"]);
});

test("a filter that never passed the server (?location=Cyprus) uses the alias table from the data model", () => {
  const v = (location: string) => ({ location, places: normalizePlaces(location), countries: normalizeCountries(location) });
  const vac = [v("Кипр"), v("Лимассол (Кипр)"), v("Москва")];
  const aliases = feedData({ source: "@x", status: "ok", fetchedAt: null, vacancies: [], otherPosts: { survey: 0, promo: 0, other: 0 } } as any).placeAliases;
  assert.equal(aliases, PLACE_ALIASES);
  assert.equal(applyFilters(vac, { location: "Cyprus" }, {}, aliases).length, 2);
  assert.equal(applyFilters(vac, { location: "Лимасол" }, {}, aliases).length, 1);
  assert.equal(applyFilters(vac, { location: "Cyprus" }, {}, undefined).length, 0, "without the table English matches only as written");
});

test("the location chart groups by country; byCity keeps cities", () => {
  const v = (location: string) => ({ location, places: normalizePlaces(location), countries: normalizeCountries(location) });
  const vac = [v("Кипр"), v("Лимассол (Кипр)"), v("Limassol (Cyprus)"), v("Москва (м. Парк культуры), Белград (Сербия)")];
  assert.deepEqual(JSON.parse(JSON.stringify(groupCounts(vac, "byLocation", "en"))), [["Кипр", 3], ["Россия", 1], ["Сербия", 1]]);
  assert.deepEqual(JSON.parse(JSON.stringify(groupCounts(vac, "byCity", "en"))), [["Лимассол", 2], ["Белград", 1], ["Кипр", 1], ["Москва", 1]]);
  // A country chip finds roles that name only a city in it.
  assert.equal(applyFilters(vac, { location: "Кипр" }, {}).length, 3);
  assert.equal(applyFilters(vac, { location: "Россия" }, {}).length, 1);
});

test("a location filter is stored in canonical form, whoever typed it", () => {
  const s = new SurfaceStore();
  const typed = (location: string) => {
    const surf = defaultSurface("main");
    surf.ui = { ...surf.ui, filters: { location } };
    return s.set("u:alice", surf).ui.filters?.location;
  };
  assert.equal(typed("Cyprus"), "Кипр");
  assert.equal(typed("Лимасол"), "Лимассол");
  assert.equal(typed("Лим"), "Лим", "a partial name stays a substring filter");
});
