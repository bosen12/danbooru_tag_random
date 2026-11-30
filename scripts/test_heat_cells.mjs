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

test("heat-cell sub-categories: engine-filled poses only come from the ticked subs", () => {
  const posesOf = (d) => d.positive.split(", ").map((t) => lex.byTag.get(t)).filter((it) => it?.section === "pose");
  // 性愛只勾口交：補的性愛姿勢全是口交小分類（卡司要有男生，單人女生沒幾張口交牌）
  const oral = S({ girl: true, boy: true, counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["sex"]), poseHeatSubs: { sex: ["sex_oral"] } });
  let hit = 0;
  for (let seed = 1; seed <= N; seed++) {
    const d = draw(oral, seed);
    const sex = posesOf(d).filter((it) => it.group === "sex");
    assert.ok(sex.every((it) => it.sub === "sex_oral"), `seed ${seed}: ${sex.map((it) => it.tag + "/" + it.sub)}`);
    if (sex.length) hit++;
  }
  assert.ok(hit >= N * 0.75, `${hit}/${N}`);
  // 誘惑只勾手持物：保證那張是手持物，曖昧情境不補，成品算誘惑
  const hold = S({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["tease"]), poseHeatSubs: { tease: ["pose_hold"] } });
  let holds = 0;
  for (let seed = 1; seed <= N; seed++) {
    const d = draw(hold, seed);
    const poses = posesOf(d);
    assert.ok(!poses.some((it) => it.sub === "pose_situ"), `seed ${seed}: ${d.positive}`);
    if (poses.some((it) => it.group === "tease" && it.sub === "pose_hold")) holds++;
    assert.ok(d.shownHeat === null || rank(d.shownHeat) <= rank("tease"), `seed ${seed}: ${d.shownHeat}`);
    if (poses.some((it) => it.sub === "pose_hold")) assert.equal(d.shownHeat, "tease");
  }
  assert.ok(holds >= N * 0.9, `${holds}/${N}`);
  // 誘惑全不勾＝整組：手的位置也算誘惑
  const whole = S({ poseHeatSubs: { tease: [] } });
  assert.equal(eng.heatSubsOf(whole, "tease"), null);
  assert.equal(eng.shownHeatOf(lex, ["hand on own hip"], eng.heatSubsOf(whole, "tease")), lex.byTag.get("hand on own hip")?.group === "tease" ? "tease" : null);
  assert.equal(eng.heatSubsOf(S(), "tease").has("pose_situ"), true);
  assert.deepEqual(eng.toggleHeatSub(S(), "tease", "pose_situ").poseHeatSubs.tease, []);
  assert.deepEqual(eng.toggleHeatSub(S(), "sex", "sex_oral").poseHeatSubs.sex, ["sex_oral"]);
});

test("heat-cell card count range: auto keeps the old draw, a set range is both floor and ceiling", () => {
  const sexCards = (d) => eng.heatCellCards(lex, d.positive.split(", "), "sex");
  const mk = (extra) => S({ girl: true, boy: true, counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["sex"]), ...extra });
  assert.equal(eng.heatCountOf(S(), "sex"), null);
  assert.deepEqual(eng.setHeatCount(S(), "sex", "min", 3).poseHeatCount.sex, [3, 3]);
  assert.deepEqual(eng.setHeatCount(S({ poseHeatCount: { sex: [2, 3] } }), "sex", "max", 1).poseHeatCount.sex, [1, 1]);
  assert.deepEqual(eng.clearHeatCount(S({ poseHeatCount: { sex: [2, 3] } }), "sex").poseHeatCount, {});
  assert.deepEqual(S({ poseHeatCount: { sex: [3, 1], flash: [9, 9], activity: [2, 2], bogus: [2, 2] } }).poseHeatCount, { sex: [3, 3], flash: [4, 4] });
  // 自動＝原本的抽法：跟沒有這個設定的同一顆種子逐字一樣
  const auto = mk({});
  const noKey = { ...auto };
  delete noKey.poseHeatCount;
  for (let seed = 1; seed <= 10; seed++) assert.equal(draw(auto, seed).positive, draw(noKey, seed).positive);
  const capped = mk({ poseHeatCount: { sex: [1, 1] } });
  const two = mk({ poseHeatCount: { sex: [2, 2] } });
  const pool = mk({ poseHeatCount: { sex: [1, 3] }, poseHeatSpread: "pool" });
  const seen = new Set();
  for (let seed = 1; seed <= N; seed++) {
    assert.equal(sexCards(draw(capped, seed)).length, 1, `capped seed ${seed}`);
    const d2 = sexCards(draw(two, seed));
    assert.equal(d2.length, 2, `two seed ${seed}: ${d2.map((i) => i.tag)}`);
    assert.equal(new Set(d2.map((i) => i.sub)).size, 2, `spread seed ${seed}: ${d2.map((i) => i.tag + "/" + i.sub)}`);
    const n = sexCards(draw(pool, seed)).length;
    assert.ok(n >= 1 && n <= 3, `pool seed ${seed}: ${n}`);
    seen.add(n);
  }
  assert.deepEqual([...seen].sort(), [1, 2, 3]);
  // 「乳交（折疊）」帶上來的「乳交」不另外算一張
  assert.equal(eng.heatCellCount(lex, ["folding paizuri", "paizuri"], "sex"), 1);
});
