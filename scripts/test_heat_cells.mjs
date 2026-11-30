// 尺度格（2026-11-30 專案主）：尺度框拿掉，姿勢的四個尺度格（活動 < 誘惑 < 走光 < 性愛）決定方向。
// - 每張先定補哪幾個姿勢格：選格模式＝挑到的格；自由補（姿勢 ≥ 5）＝從亮著的尺度格平均挑一個；姿勢 0＝沒有。
// - 方向＝挑到的尺度格和池中姿勢牌的最高一級；沒有＝不帶方向（不補任何尺度姿勢）。
// - 分級擋掉的尺度格不當候選；引擎補的姿勢不能比方向高；誘惑格沒群組時只抽曖昧情境。
// - 成品實際尺度（shownHeat）跟方向幾乎一致。舊存檔的 heats 換算成尺度格。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as eng from "../web/engine.js";

const data = JSON.parse(readFileSync(new URL("../web/lexicon.json", import.meta.url), "utf8"));
const lex = eng.indexLexicon(data);
const base = eng.defaultSettings(data);
const offExcept = (cells) => eng.HEAT_CELLS.filter((c) => !cells.includes(c)).map((c) => `pose:${c}`);
const S = (o = {}) => eng.sanitizeSettings({ ...base, rating: "explicit", heatCellsV: 1, ...o }, data);
const draw = (s, seed, pins = []) => eng.drawOne(lex, s, new Set(pins), new Set(), eng.mulberry32(seed), seed);
const rank = (h) => eng.SHOWN_HEAT_ORDER.indexOf(h);
const N = 60;

test("defaults and migration of the old heat box", () => {
  assert.deepEqual(eng.heatCellsLit(eng.sanitizeSettings(null, data)), ["tease", "flash", "sex"]);
  assert.deepEqual(eng.heatCellsLit(eng.sanitizeSettings({ heats: ["sex"] }, data)), ["sex"]);
  assert.deepEqual(eng.heatCellsLit(eng.sanitizeSettings({ heats: ["activity", "sex"] }, data)), ["activity", "sex"]);
  // 已經是新格式：不再拿 heats 換算
  assert.deepEqual(eng.heatCellsLit(eng.sanitizeSettings({ heats: ["sex"], heatCellsV: 1, offGroups: [] }, data)), eng.HEAT_CELLS);
  assert.equal(eng.sanitizeSettings({ heats: ["sex"] }, data).heatCellsV, 1);
  const general = S({ rating: "general" });
  assert.deepEqual(eng.HEAT_CELLS.filter((c) => eng.heatCellBlocked(general, c)), ["flash", "sex"]);
  assert.deepEqual(eng.HEAT_CELLS.filter((c) => eng.heatCellBlocked({ ...general, ratingFree: true }, c)), []);
  assert.deepEqual(eng.toggleHeatCell(S({ offGroups: [] }), "sex").offGroups, ["pose:sex"]);
});

test("free mode: one lit heat cell per draw sets the direction, and the print matches it", () => {
  const s = S({ counts: { ...base.counts, pose: 6 } });
  const dirs = new Set();
  let same = 0;
  for (let seed = 1; seed <= N; seed++) {
    const d = draw(s, seed);
    dirs.add(d.heat);
    assert.ok(["tease", "flash", "sex"].includes(d.heat), `seed ${seed}: ${d.heat}`);
    if (d.shownHeat === d.heat) same++;
    assert.ok(d.shownHeat === null || rank(d.shownHeat) <= rank(d.heat), `seed ${seed}: shown ${d.shownHeat} above ${d.heat}`);
  }
  assert.deepEqual([...dirs].sort(), ["flash", "sex", "tease"]);
  assert.ok(same >= N * 0.9, `${same}/${N}`);
});

test("only tease lit: every draw is tease, the tease pose is a situational one, nothing higher is added", () => {
  const s = S({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["tease"]) });
  let situ = 0;
  for (let seed = 1; seed <= N; seed++) {
    const d = draw(s, seed);
    assert.equal(d.heat, "tease");
    const poses = d.positive.split(", ").map((t) => lex.byTag.get(t)).filter((it) => it?.section === "pose");
    assert.ok(!poses.some((it) => rank(eng.shownHeatOfItem(it)) > rank("tease")), `seed ${seed}: ${d.positive}`);
    if (poses.some((it) => it.group === "tease" && it.sub === "pose_situ")) situ++;
  }
  assert.ok(situ >= N * 0.9, `${situ}/${N}`);
});

test("pick mode: the picked cells decide, random candidates activity + sex split between the two", () => {
  const s = S({ counts: { ...base.counts, pose: 1 }, skelRandom: ["pose"], offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:tease", "pose:flash"] });
  const seen = {};
  for (let seed = 1; seed <= N; seed++) {
    const d = draw(s, seed);
    seen[d.heat] = (seen[d.heat] || 0) + 1;
    assert.equal(d.shownHeat, d.heat, `seed ${seed}: ${d.positive}`);
  }
  assert.ok(seen.activity > 0 && seen.sex > 0, JSON.stringify(seen));
});

test("no heat cell picked: no heat poses at all", () => {
  const fixed = S({ counts: { ...base.counts, pose: 4 } });
  const none = S({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept([]) });
  for (let seed = 1; seed <= N; seed++) {
    assert.equal(draw(fixed, seed).shownHeat, null, `fixed seed ${seed}`);
    assert.equal(draw(none, seed).shownHeat, null, `none seed ${seed}`);
  }
});

test("rating blocks flash and sex cells; no-limit brings them back", () => {
  const general = S({ rating: "general", counts: { ...base.counts, pose: 6 } });
  for (let seed = 1; seed <= N; seed++) assert.equal(draw(general, seed).heat, "tease");
  const free = S({ rating: "general", ratingFree: true, counts: { ...base.counts, pose: 6 } });
  const dirs = new Set();
  for (let seed = 1; seed <= N; seed++) dirs.add(draw(free, seed).heat);
  assert.ok(dirs.has("sex") || dirs.has("flash"), [...dirs].join(","));
});

test("pool cards raise the direction; pose 0 takes the direction from the pool only", () => {
  const teaseOnly = S({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["tease"]) });
  for (let seed = 1; seed <= 20; seed++) assert.equal(draw(teaseOnly, seed, ["1girl", "1boy", "missionary"]).heat, "sex");
  const zero = S({ counts: { ...base.counts, pose: 0 } });
  for (let seed = 1; seed <= 20; seed++) {
    assert.equal(draw(zero, seed, ["1girl", "areola measuring"]).heat, "sex");
    assert.equal(draw(zero, seed).shownHeat, null);
  }
});
