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

// 2026-11-30 專案主：成品標的尺度＝實際送出的姿勢牌最高級（engine.js shownHeatOf）。
// 只看姿勢四組＋性行為格（性愛）、衣服動作格（走光）；一張都沒有就是 null（不標）。
test("shownHeat follows the pose cards actually sent", () => {
  const cases = [
    ["1girl, solo, cowboy shot, cutting hair, plantar flexion, looking at hand, pout", "activity"],
    ["1girl, solo, armpits, black bustier, cowboy shot, fallen down, spread armpit", "flash"],
    ["1girl, solo, cross pasties, facing up, areola measuring", "sex"],
    ["1girl, 1boy, sweater, cowboy shot, sweater pull, outdoors", "flash"],
    ["1girl, (cowboy shot:1.2), (missionary:1.3)", "sex"],
    ["1girl, solo, cowboy shot, smile", null],
  ];
  for (const [prompt, want] of cases) assert.equal(eng.shownHeatOfPrompt(lex, prompt), want, prompt);
  // 引擎回傳：跟自己的提示詞算出來一樣；無人物模式也有這個欄位。
  const settings = eng.sanitizeSettings({ rating: "explicit", heats: ["tease", "flash", "sex"] }, data);
  for (let seed = 1; seed <= 20; seed++) {
    const d = eng.drawOne(lex, settings, new Set(), new Set(), eng.mulberry32(seed), seed);
    assert.equal(d.shownHeat, eng.shownHeatOf(lex, d.positive.split(", ")), `seed ${seed}`);
  }
  const nh = eng.drawOne(lex, settings, new Set(["no humans"]), new Set(), eng.mulberry32(3), 3);
  assert.ok("shownHeat" in nh);
  assert.equal(nh.shownHeat, eng.shownHeatOf(lex, nh.positive.split(", ")));
});
