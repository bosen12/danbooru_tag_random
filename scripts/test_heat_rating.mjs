// 2026-11-30 審查 #5：抽牌的尺度候選跟面板一樣，先拿掉被分級擋住的。
// 面板（app.js 約 2530、mobile-bridge rules）亮的是 effectiveHeats 裡沒被擋住的那幾顆。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { heatBlockedByRating } from "../web/scene-policy.js";
import { HEATS } from "../web/heats.js";
import { ratingOf } from "../web/rules/rating.js";
import { drawWithSeed, effectiveHeats, withEffectiveHeats } from "../web/draw-with-seed.js";

const eng = await import("../web/engine.js");
const data = JSON.parse(readFileSync(new URL("../web/lexicon.json", import.meta.url), "utf8"));
const lex = eng.indexLexicon(data);
const zero = { feature: 0, pose: 0, clothing: 0, env: 0 };

// 跟尺度鈕的 aria-pressed、rules() 的 on 同一條。
function panelOn(settings) {
  const on = effectiveHeats(settings);
  const rating = ratingOf(settings);
  return HEATS.filter((id) => on.includes(id) && !heatBlockedByRating(id, rating));
}

test("activity + sex, then general: panel lights activity and the draw uses it", () => {
  const settings = eng.sanitizeSettings({
    rating: "general",
    heats: ["activity", "sex"],
    sceneMode: "normal",
    counts: zero,
  }, data);
  assert.deepEqual(panelOn(settings), ["activity"]);
  assert.equal(heatBlockedByRating("sex", ratingOf(settings)), true);
  const wrapped = withEffectiveHeats(settings);
  assert.deepEqual(wrapped.heats, ["activity"]);
  assert.equal(wrapped.weights.activity, 1);
  assert.equal(wrapped.weights.sex, 0);
  for (const seed of [1, 2, 3, 8]) {
    assert.equal(eng.drawOne(lex, settings, new Set(), new Set(), eng.mulberry32(seed), seed).heat, "activity", `drawOne ${seed}`);
    assert.equal(drawWithSeed(lex, settings, new Set(), new Set(), seed).heat, "activity", `drawWithSeed ${seed}`);
    assert.equal(drawWithSeed(lex, wrapped, new Set(), new Set(), seed).heat, "activity", `wrapped ${seed}`);
  }
});

test("general keeps the unblocked heats when only some of the pick is blocked", () => {
  const settings = eng.sanitizeSettings({ rating: "general", heats: ["activity", "tease", "sex"], counts: zero }, data);
  assert.deepEqual(effectiveHeats(settings), ["activity", "tease"]);
  assert.deepEqual(panelOn(settings), ["activity", "tease"]);
  const seen = new Set();
  for (let seed = 1; seed <= 16; seed++) seen.add(drawWithSeed(lex, settings, new Set(), new Set(), seed).heat);
  assert.ok(!seen.has("sex") && !seen.has("flash"), [...seen].join(","));
  assert.ok(seen.has("activity") && seen.has("tease"), [...seen].join(","));
});

test("general with only blocked heats falls back to tease, and the panel lights it", () => {
  for (const heats of [["sex"], ["flash"], ["flash", "sex"]]) {
    const settings = eng.sanitizeSettings({ rating: "general", heats, counts: zero }, data);
    assert.deepEqual(effectiveHeats(settings), ["tease"], heats.join("+"));
    assert.deepEqual(panelOn(settings), ["tease"], heats.join("+"));
    assert.equal(drawWithSeed(lex, settings, new Set(), new Set(), 1).heat, "tease", heats.join("+"));
    assert.equal(eng.drawOne(lex, settings, new Set(), new Set(), eng.mulberry32(1), 1).heat, "tease", heats.join("+"));
  }
});

test("the untouched mixed preset and ratings that do not block heats stay as they were", () => {
  assert.deepEqual(effectiveHeats({ rating: "general", heats: ["tease", "flash", "sex"] }), ["activity"]);
  assert.deepEqual(effectiveHeats({ rating: "sensitive", heats: ["tease", "flash", "sex"] }), ["tease", "flash", "sex"]);
  assert.deepEqual(effectiveHeats({ rating: "general", heats: ["tease"] }), ["tease"]);
  const explicit = eng.sanitizeSettings({ rating: "explicit", heats: ["sex"] }, data);
  assert.equal(withEffectiveHeats(explicit), explicit);
  assert.equal(explicit.heats[0], "sex");
  const free = eng.sanitizeSettings({ rating: "general", heats: ["activity", "sex"], ratingFree: true, counts: zero }, data);
  assert.deepEqual(effectiveHeats(free), ["activity", "sex"]);
  assert.ok(panelOn(free).includes("sex"));
  const seen = new Set();
  for (let seed = 1; seed <= 12; seed++) seen.add(eng.drawOne(lex, free, new Set(), new Set(), eng.mulberry32(seed), seed).heat);
  assert.ok(seen.has("sex"), [...seen].join(","));
  const sensitive = eng.sanitizeSettings({ rating: "sensitive", heats: ["activity", "sex"], counts: zero }, data);
  assert.deepEqual(panelOn(sensitive), ["activity", "sex"]);
  const both = new Set();
  for (let seed = 1; seed <= 16; seed++) both.add(drawWithSeed(lex, sensitive, new Set(), new Set(), seed).heat);
  assert.ok(both.has("activity") && both.has("sex"), [...both].join(","));
});
