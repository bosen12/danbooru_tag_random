// 2026-11-30 審查 #5：抽牌的尺度候選跟面板一樣，先拿掉被分級擋住的。
// 面板（app.js 約 2530、mobile-bridge rules）亮的是 effectiveHeats 裡沒被擋住的那幾顆。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { heatBlockedByRating } from "../web/scene-policy.js";
import { ratingBlocked, ratingOf } from "../web/rules/rating.js";
import { effectiveHeats, withEffectiveHeats } from "../web/draw-with-seed.js";

const eng = await import("../web/engine.js");
const data = JSON.parse(readFileSync(new URL("../web/lexicon.json", import.meta.url), "utf8"));
const lex = eng.indexLexicon(data);

// 2026-11-30 專案主：尺度框拿掉了。「面板亮的尺度」＝亮著、沒被分級擋的尺度格（effectiveHeats），
// 方向怎麼定、分級怎麼擋見 test_heat_cells.mjs。這裡只留跟面板一致的那一條。
test("panel heats are the lit heat cells the rating does not block", () => {
  const general = eng.sanitizeSettings({ rating: "general", heats: ["activity", "sex"] }, data);
  assert.deepEqual(effectiveHeats(general), ["activity"]);
  const free = eng.sanitizeSettings({ rating: "general", heats: ["activity", "sex"], ratingFree: true }, data);
  assert.deepEqual(effectiveHeats(free), ["activity", "sex"]);
  assert.equal(withEffectiveHeats(free), free);
  assert.ok(!heatBlockedByRating("tease", ratingOf(general)) && heatBlockedByRating("sex", ratingOf(general)));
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

// 2026-12-25 分級名單補漏：同族（單數、另一款）已在名單上的，款式版也要擋；字面誤傷的要放回來。
test("rating lists cover the whole family and spare harmless look-alikes", () => {
  const find = (tag) => data.tags.find((t) => t.tag === tag);
  const blocked = (tag, rating) => {
    assert.ok(find(tag), `${tag} 不在詞庫`);
    return ratingBlocked(find(tag), rating);
  };
  for (const tag of ["black pasties", "cross pasties", "heart pasties", "star pasties", "ball gag", "gagged", "cloth gag", "clitoris piercing", "bikini bottom only"]) {
    assert.ok(blocked(tag, "general") && blocked(tag, "sensitive") && !blocked(tag, "explicit"), tag);
  }
  for (const tag of ["shorts around one leg", "sexual harassment", "convenient arm", "shibari", "armbinder", "saliva trail"]) {
    assert.ok(blocked(tag, "general") && !blocked(tag, "sensitive"), tag);
  }
  for (const tag of ["cumulonimbus cloud", "mixed-sex combat", "sleeve garter", "arm garter"]) {
    assert.ok(!blocked(tag, "general") && !blocked(tag, "sensitive"), tag);
  }
});
