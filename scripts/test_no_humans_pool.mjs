#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyPin, defaultSettings, drawOne, indexLexicon, mulberry32, sanitizeSettings } from "../web/engine.js";

const readWebJson = (file) => JSON.parse(readFileSync(new URL(`../web/${file}`, import.meta.url), "utf8"));
const data = readWebJson("lexicon.json");
const lex = indexLexicon(data);
const base = sanitizeSettings({
  ...defaultSettings(data),
  heats: ["activity"],
  eras: ["modern"],
  counts: { feature: 0, clothing: 0, pose: 0, env: 0 },
}, data);
const pool = (...tags) => tags.reduce((pins, tag) => applyPin(lex, pins, new Set(), tag).pinned, new Set());
const draw = (pins, overrides = {}, bans = [], seed = 1) =>
  drawOne(lex, { ...base, ...overrides }, pins, new Set(bans), mulberry32(seed), seed, { trace: true });
const tagsOf = (d) => d.positive.split(", ");

test("釘選 scenery 和素色背景都寫進提示詞", () => {
  const pins = pool("no humans", "scenery", "white background");
  assert.ok(pins.has("scenery"));
  const d = draw(pins);
  for (const tag of pins) assert.ok(tagsOf(d).includes(tag), tag);
  assert.deepEqual(d.trace.kept.filter((e) => e.tag === "scenery").map((e) => e.source), ["pin"]);
});

test("廢字簍的 scenery 不會由無人物模式補回", () => {
  const d = draw(pool("no humans", "park"), {}, ["scenery"]);
  assert.ok(tagsOf(d).includes("park"));
  assert.ok(!tagsOf(d).includes("scenery"), d.positive);
});

test("無人物模式保留合成池裡的附帶牌", () => {
  const pins = pool("no humans", "potara earrings");
  assert.ok(pins.has("earrings"));
  const d = draw(pins);
  for (const tag of pins) assert.ok(tagsOf(d).includes(tag), tag);
});

test("pillow 的相關牌跳過 on bed，把唯一名額留給 bed", () => {
  const pairs = readWebJson("related_tags.json").related.pillow;
  // 關聯檔依相關度排列，每兩格是一組牌名、分數。兩點的門檻是 200。
  const tags = pairs.filter((_, i) => i % 2 === 0 && pairs[i + 1] >= 200);
  assert.deepEqual(tags.slice(0, 2), ["on bed", "bed"]);
  const d = draw(pool("no humans", "pillow"), { relatedFill: { on: true, dots: 2, max: 1, tags } });
  assert.ok(tagsOf(d).includes("bed"), d.positive);
  assert.ok(!tagsOf(d).includes("on bed"), d.positive);
});

test("必抽報表依最終提示詞計算 got", () => {
  const d = draw(pool("no humans"), { mustDraw: { "env:furniture": 1 } });
  assert.equal(d.mustReport.find((m) => m.key === "env:furniture")?.got, 0, d.positive);
  assert.ok(!d.sections.env.some((tag) => lex.byTag.get(tag)?.sub === "furniture"));

  const scenery = draw(pool("no humans"), { mustDraw: { "env:obj_land": 1 } });
  assert.ok(tagsOf(scenery).includes("scenery"));
  const got = tagsOf(scenery).filter((tag) => lex.byTag.get(tag)?.sub === "obj_land").length;
  assert.equal(scenery.mustReport.find((m) => m.key === "env:obj_land")?.got, got, scenery.positive);
});

test("無人物模式沿用場景群組的 park", () => {
  const settings = { counts: { ...base.counts, env: 1 }, groupPools: { env: ["park"] } };
  for (const seed of [1, 2, 3]) {
    for (const pins of [new Set(), pool("no humans")]) {
      const d = draw(pins, settings, [], seed);
      assert.ok(d.sections.env.includes("park"), `seed ${seed}: ${d.positive}`);
    }
  }
});
