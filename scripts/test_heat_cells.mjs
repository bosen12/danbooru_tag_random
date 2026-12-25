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

test("tease count fixed: the engine does not add sleeping by itself (it would block every tease pose)", () => {
  // 2026-12-02 GPT Sol 引擎審查 B：只開誘惑、固定三張，500 張有 10 張是零張，全是自己補了睡覺
  // （100017 由 sleeping upright 帶進來、100118 直接抽到）。釘了睡覺照留。
  const s = S({ offGroups: offExcept(["tease"]), poseHeatCount: { tease: [3, 3] } });
  for (const seed of [100017, 100118, 100121, 100148]) {
    const tags = draw(s, seed).positive.split(",").map((t) => t.trim());
    assert.ok(!tags.includes("sleeping"), `seed ${seed}: ${tags.join(", ")}`);
    assert.ok(eng.heatCellCount(lex, tags, "tease", eng.heatSubsOf(s, "tease")) >= 3, `seed ${seed} count: ${tags.join(", ")}`);
    assert.ok(draw(s, seed, ["sleeping"]).positive.split(",").map((t) => t.trim()).includes("sleeping"), `pinned seed ${seed}`);
  }
});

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

// 2026-12-24：活動沒亮＝沒指定（照舊會補）；自己關過才是不要，自由補時不再補活動，張數照樣補滿。
test("free mode: activity switched off by hand is not added, merely unlit still is, and the count stays full", () => {
  const cardsOf = (d, sec) => d.positive.split(", ").map((t) => lex.byTag.get(t)).filter((it) => it?.section === sec);
  const acts = (d) => cardsOf(d, "pose").filter((it) => it.mutex === "activity");
  for (const rating of ["general", "explicit"]) {
    const unset = S({ rating, counts: { ...base.counts, pose: 6 } });
    const lit = S({ ...unset, ...eng.toggleHeatCell(unset, "activity") });
    const shut = S({ ...lit, ...eng.toggleHeatCell(lit, "activity") });
    assert.deepEqual([shut.aiActivityOff, shut.offGroups], [true, unset.offGroups]);
    const { aiActivityOff: _gone, ...old } = unset; // 其他版面、舊設定沒有這個欄位
    let before = 0, after = 0, full = 0, fullShut = 0;
    for (let seed = 1; seed <= 36; seed++) {
      const d = draw(unset, seed);
      const x = draw(shut, seed);
      if (acts(d).length) before++;
      if (acts(x).length) after++;
      if (cardsOf(d, "pose").length >= 6) full++;
      if (cardsOf(x, "pose").length >= 6) fullShut++;
      if (seed <= 8) assert.equal(draw(old, seed).positive, d.positive, `${rating} old settings seed ${seed}`);
    }
    assert.ok(before >= 20, `${rating}: unset still adds activities ${before}/36`);
    // 附帶帶進來的偶爾還是有：全年齡 1500 張 50 張（3.3%），2026-12-25 分級補漏後 64 張（4.3%），差在誤差內；36 張只看得出「很少」。
    assert.ok(after <= 4, `${rating}: switched off ${after}/36`);
    assert.ok(fullShut >= full, `${rating}: full hands ${fullShut} vs ${full}`);
    // 自己放的活動、睡覺照樣在；選格（姿勢 1～4）照選到的格子，不看這個。
    assert.ok(acts(draw(shut, 3, ["1girl", "reading"])).some((it) => it.tag === "reading"));
    assert.ok(cardsOf(draw(shut, 3, ["1girl", "sleeping"]), "pose").some((it) => it.tag === "sleeping"));
    for (let seed = 1; seed <= 4; seed++) {
      const two = { counts: { ...base.counts, pose: 2 } };
      assert.equal(draw(S({ ...shut, ...two }), seed).positive, draw(S({ ...unset, ...two }), seed).positive, `${rating} picked slots seed ${seed}`);
    }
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
    // 只看主牌：主牌帶上來的上層字（「反向授乳指交」帶「指交」）不歸小分類管。
    const sex = eng.heatCellCards(lex, d.positive.split(", "), "sex").filter((it) => it.group === "sex");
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

// 2026-11-30 GPT Sol 審查找到、修掉的：群組牌的附帶字、上層字佔名額、擲出的張數、多抽擠掉一般姿勢、群組誘惑牌、括號牌。
test("Sol review regressions: dependencies, generic pins, rolled targets, quota, group tease cards, parenthesised tags", () => {
  const poseOnly = (cells) => ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(cells)];
  const G = (o, groupPools) => ({ ...S({ girl: true, boy: true, ...o }), ...(groupPools ? { groupPools } : {}) });
  const poseTags = (d) => d.positive.split(", ").filter((t) => lex.byTag.get(t)?.section === "pose");
  // 只勾「多人」：群組的「3P」（多人）帶上來的「性交」不屬於多人，也不能連 3P 一起擋掉
  const three = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["sex"]), poseHeatSubs: { sex: ["sex_group"] } }, { pose: ["threesome"] });
  for (let seed = 1; seed <= 5; seed++) assert.ok(draw(three, seed, ["2girls", "1boy"]).positive.split(", ").includes("threesome"), `seed ${seed}`);
  // 1～1：3P 帶上來的「性交」是同一格的上層字，只算一張
  const threeOne = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["sex"]), poseHeatSubs: { sex: ["sex_group"] }, poseHeatCount: { sex: [1, 1] } }, { pose: ["threesome"] });
  const t1 = draw(threeOne, 1, ["2girls", "1boy"]).positive.split(", ");
  assert.ok(t1.includes("threesome") && t1.includes("sex"), t1.join(", "));
  assert.equal(eng.heatCellCount(lex, t1, "sex"), 1);
  // 釘了上層字「性交」、範圍 1～1：上層字不佔名額，照樣補一張具體的
  const generic = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["sex"]), poseHeatCount: { sex: [1, 1] } });
  let specific = 0;
  for (let seed = 1; seed <= 10; seed++) if (poseTags(draw(generic, seed, ["1girl", "1boy", "sex"])).some((t) => t !== "sex" && eng.shownHeatOfItem(lex.byTag.get(t)) === "sex")) specific++;
  assert.ok(specific >= 8, `${specific}/10`);
  // 自由補 1～3：成品張數就是這張擲出的目標（以前擲 1 會出來 2 張）
  const rolled = G({ counts: { subject: 2, feature: 0, clothing: 0, env: 0, pose: 6 }, offGroups: offExcept(["sex"]), poseHeatCount: { sex: [1, 3] } });
  for (let seed = 1; seed <= 20; seed++) {
    const target = 1 + Math.floor(eng.mulberry32(((seed >>> 0) ^ 0x2c9b17e3) >>> 0)() * 3);
    const got = eng.heatCellCount(lex, draw(rolled, seed).positive.split(", "), "sex");
    assert.equal(got, target, `seed ${seed}: target ${target}, got ${got}`);
  }
  // 多抽的另外加：一般姿勢不被擠掉（姿勢 10、只亮誘惑、3～3）
  const quota = (extra) => G({ counts: { ...base.counts, pose: 10 }, offGroups: offExcept(["tease"]), ...extra });
  for (let seed = 1; seed <= 10; seed++) {
    const other = (d) => poseTags(d).filter((t) => eng.shownHeatOfItem(lex.byTag.get(t)) !== "tease").length;
    const auto = other(draw(quota({}), seed));
    const three = other(draw(quota({ poseHeatCount: { tease: [3, 3] } }), seed));
    assert.ok(three >= auto - 1, `seed ${seed}: other poses ${auto} → ${three}`);
  }
  // 走光 1～1：第一張是它本來的那一張，姿勢張數跟自動一樣（以前被當成另外加，多補一個姿勢）
  // 第一張還是照衣服挑的那套（補足放在走光保底之後），所以提示詞跟自動逐字一樣（第三輪審查：以前 20 張只有 1 張一樣）
  let same = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const fl = (extra) => draw(G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["flash"]), ...extra }), seed, ["1girl", "1boy"]).positive;
    if (fl({}) === fl({ poseHeatCount: { flash: [1, 1] } })) same++;
  }
  assert.ok(same >= 18, `${same}/20`);
  // 尺度格全熄時，群組裡的手持物照舊是一般動作，抽得到（以前一律算誘惑，被尺度上限擋光）
  let bookOff = 0;
  for (let seed = 1; seed <= 8; seed++) if (draw(G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept([]) }, { pose: ["holding book"] }), seed, ["1girl", "1boy"]).positive.split(", ").includes("holding book")) bookOff++;
  assert.ok(bookOff >= 5, `${bookOff}/8`);
  // 範圍是上限：別格的附帶字（女上位帶跨坐＝走光）也不能讓走光超過 1～1
  const cross = G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["flash", "sex"]), poseHeatCount: { flash: [1, 1], sex: [1, 1] } }, { pose: ["cowgirl position"] });
  for (let seed = 1; seed <= 12; seed++) {
    const tags = draw(cross, seed, ["1girl", "1boy", "shirt pull"]).positive.split(", ");
    assert.ok(eng.heatCellCount(lex, tags, "flash") <= 1, `seed ${seed}: ${tags.filter((t) => eng.shownHeatOfItem(lex.byTag.get(t)) === "flash")}`);
  }
  // 勾了群組的誘惑牌（拿書，手持物）佔住誘惑格：成品算誘惑
  const book = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["tease"]), poseHeatCount: { tease: [1, 1] } }, { pose: ["holding book"] });
  const d = draw(book, 1);
  assert.ok(d.positive.split(", ").includes("holding book"), d.positive);
  assert.equal(d.shownHeat, "tease");
  // 提示詞重算：名字帶括號的牌（跳脫、份量、原樣）都認得
  assert.equal(eng.shownHeatOfPrompt(lex, "1girl, drawing \\(action\\)"), "activity");
  assert.equal(eng.shownHeatOfPrompt(lex, "1girl, (drawing \\(action\\):1.2)"), "activity");
  assert.equal(eng.shownHeatOfPrompt(lex, "1girl, drawing (action)"), "activity");
  assert.equal(eng.shownHeatOfPrompt(lex, "((missionary)), (smile:1.2)"), "sex");
  assert.equal(eng.shownHeatOfPrompt(lex, "((missionary:1.2))"), "sex");
  assert.equal(eng.shownHeatOfPrompt(lex, "(drawing (action))"), "activity");
  assert.equal(eng.maxShownHeat("tease", null), "tease");
  assert.equal(eng.maxShownHeat(null, null), null);
});

test("heat cell switch: pick mode lights a cell by taking a slot, effective cells follow the pose count", () => {
  const pick = S({ counts: { ...base.counts, pose: 1 }, skelRandom: [] });
  assert.deepEqual(eng.heatCellsEffective(S({ counts: { ...base.counts, pose: 0 } })), []);
  const on = S({ ...pick, ...eng.heatCellSwitch(pick, "activity", true) });
  assert.deepEqual(eng.heatCellsEffective(on), ["activity"]);
  // 驗成品（shownHeat），不只方向：沒有方向時 heat 也會是 activity，舊行為抓不到（第三輪審查）
  for (let seed = 1; seed <= 6; seed++) assert.equal(draw(on, seed).shownHeat, "activity", `seed ${seed}`);
  // 一格一格調 1 → 6 → 1：選著的活動每一步都留著（以前 4 → 3 被截掉）
  let st = on;
  for (const n of [2, 3, 4, 5, 6, 5, 4, 3, 2, 1]) {
    st = S({ ...st, ...eng.stepSkeletonKeepHeat(st, "pose", n) });
    assert.ok(eng.heatCellsEffective(st).includes("activity"), `pose ${n}: ${eng.heatCellsEffective(st)}`);
  }
  assert.equal(draw(st, 1).shownHeat, "activity");
  // 第一次打開 0 → 1 → 6：選格把尺度格熄了，回到自由補時回到預設（誘惑、走光、性愛）
  let f = S({ counts: { ...base.counts, pose: 0 } });
  for (const n of [1, 6]) f = S({ ...f, ...eng.stepSkeletonKeepHeat(f, "pose", n) });
  assert.deepEqual(eng.heatCellsLit(f), ["tease", "flash", "sex"]);
  const off = S({ ...on, ...eng.heatCellSwitch(on, "activity", false) });
  assert.deepEqual(eng.heatCellsEffective(off), []);
  assert.equal(eng.heatCellSwitch(S({ counts: { ...base.counts, pose: 0 } }), "sex", true), null);
});

// 2026-12-01 GPT Sol 第四輪審查：自由補的尺度格亮暗跨選格記住、釘的具體牌算張數、別格附帶字照那格的小分類、服裝修復後補回張數。
test("Sol round 4: free-mode heat memory, pinned specific cards count, cross-cell dependency subs, top-up after repair", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  // 自己全熄的，5 → 4 → 5 還是全熄；只亮走光的，往返還是只亮走光
  assert.deepEqual(eng.heatCellsLit(step(G({ counts: { ...base.counts, pose: 5 }, offGroups: offExcept([]) }), [4, 5])), []);
  assert.deepEqual(eng.heatCellsLit(step(G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["flash"]) }), [4, 6])), ["flash"]);
  // 第一次打開 0 → 1 → 6 回到預設；0 → 1 選了活動 → 6：預設加上活動
  assert.deepEqual(eng.heatCellsLit(step(G({ counts: { ...base.counts, pose: 0 } }), [1, 6])), ["tease", "flash", "sex"]);
  let a = step(G({ counts: { ...base.counts, pose: 0 } }), [1]);
  a = G({ ...a, ...eng.heatCellSwitch(a, "activity", true) });
  assert.deepEqual(eng.heatCellsLit(step(a, [6])), ["activity", "tease", "flash", "sex"]);
  // 釘的具體牌（沒互斥）算張數：1～1 不會再多一張；泛稱（性交）照舊不算
  const poseOnly = (cells) => ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(cells)];
  for (const [cell, pin] of [["flash", "pants pull"], ["tease", "flirting"], ["sex", "nipple tweak"]]) {
    const s = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly([cell]), poseHeatCount: { [cell]: [1, 1] }, ...(cell === "tease" ? { poseHeatSubs: { tease: [] } } : {}) });
    for (let seed = 1; seed <= 4; seed++) {
      const tags = draw(s, seed, ["1girl", "1boy", pin]).positive.split(", ");
      assert.equal(eng.heatCellCount(lex, tags, cell, null), 1, `${pin} seed ${seed}: ${tags.filter((t) => eng.shownHeatOfItem(lex.byTag.get(t), null) === cell)}`);
    }
  }
  // 別格的附帶字（女上位帶跨坐＝走光姿勢）照走光的小分類：走光只勾露出時，走光的牌都是露出
  const expose = G({ counts: { ...base.counts, pose: 2 }, offGroups: poseOnly(["flash", "sex"]), poseHeatSubs: { flash: ["flash_expose"] }, poseHeatCount: { flash: [1, 1], sex: [1, 1] } });
  // 剛好一張、而且是露出（只驗 every 的話，一張都沒有也會過，第五輪審查）；群組放女上位的原案例也一樣
  const exposeGroup = { ...expose, groupPools: { pose: ["cowgirl position"] } };
  for (const s of [expose, exposeGroup]) {
    for (let seed = 1; seed <= 14; seed++) {
      const flash = eng.heatCellCards(lex, draw(s, seed, ["1girl", "1boy"]).positive.split(", "), "flash");
      assert.equal(flash.length, 1, `seed ${seed}: ${flash.map((it) => it.tag)}`);
      assert.equal(flash[0].sub, "flash_expose", `seed ${seed}: ${flash[0].tag}/${flash[0].sub}`);
    }
  }
  // 服裝修復拿掉已算的走光牌後補回：3～3 每張都是 3
  const three = G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["flash"]), poseHeatCount: { flash: [3, 3] } });
  let hit = 0;
  for (let seed = 1; seed <= 22; seed++) if (eng.heatCellCount(lex, draw(three, seed, ["1girl", "1boy"]).positive.split(", "), "flash") === 3) hit++;
  assert.ok(hit >= 21, `${hit}/22`);
});

// 2026-12-01 GPT Sol 第五輪審查：泛稱改明列（跨坐照算）、選格選著的尺度格往返留著、最後整理掉的牌補回。
test("Sol round 5: explicit umbrella tags, pick selection survives free mode, top-up after final reconcile", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const poseOnly = (cells) => ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(cells)];
  const flashN = (d) => eng.heatCellCount(lex, d.positive.split(", "), "flash");
  // 跨坐可以自己釘：算一張，走光 1～1 不再多一張；女上位帶上來的跨坐也算走光那一張
  const strad = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["flash"]), poseHeatCount: { flash: [1, 1] } });
  const cow = G({ counts: { ...base.counts, pose: 2 }, offGroups: poseOnly(["flash", "sex"]), poseHeatCount: { flash: [1, 1], sex: [1, 1] } });
  for (let seed = 1; seed <= 6; seed++) {
    assert.equal(flashN(draw(strad, seed, ["1girl", "1boy", "straddling"])), 1, `straddling seed ${seed}`);
    assert.equal(flashN(draw(cow, seed, ["1girl", "1boy", "cowgirl position"])), 1, `cowgirl seed ${seed}`);
  }
  // 泛稱照舊不算：釘性交、性愛 1～1 還是補一張具體的
  const sexPin = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["sex"]), poseHeatCount: { sex: [1, 1] } });
  assert.ok(draw(sexPin, 1, ["1girl", "1boy", "sex"]).positive.split(", ").some((t) => t !== "sex" && eng.shownHeatOfItem(lex.byTag.get(t)) === "sex"));
  // 選格選了走光（或性愛），1 → 6 → 1 回來還是它
  for (const cell of ["flash", "sex"]) {
    let s = G({ counts: { ...base.counts, pose: 0 } });
    s = G({ ...s, ...eng.stepSkeletonKeepHeat(s, "pose", 1) });
    s = G({ ...s, ...eng.heatCellSwitch(s, cell, true) });
    for (const n of [6, 1]) s = G({ ...s, ...eng.stepSkeletonKeepHeat(s, "pose", n) });
    assert.deepEqual(eng.heatCellsEffective(s), [cell]);
    assert.equal(draw(s, 1).shownHeat, cell);
  }
  // 最後整理拿掉已算的牌（泡泡浴拿掉裸足穿鞋）：補回，3～3 每張都是 3
  const three = G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["flash"]), poseHeatCount: { flash: [3, 3] } });
  // 38、53、63 是舊版真的少一張的（Grok 第六輪審查：原本 40～46 在舊版也是 3，抓不到退步）
  for (const seed of [38, 40, 43, 46, 53, 63]) assert.equal(flashN(draw(three, seed, ["1girl", "1boy"])), 3, `seed ${seed}`);
});

// 2026-12-01 Grok 4.7 第六輪審查：記下的選格只還原還亮著的；開了隨機的候選不被收成剛好等於張數。
test("Grok round 6: stale pick memory does not relight cells, random candidates survive free mode", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  // 選了活動 → 6，自由補裡只留走光 → 回 1：是走光，不是活動；再回 6：活動照樣熄著
  let s = step(G({ counts: { ...base.counts, pose: 0 } }), [1]);
  s = G({ ...s, ...eng.heatCellSwitch(s, "activity", true) });
  s = step(s, [6]);
  for (const c of ["activity", "tease", "sex"]) if (eng.heatCellsLit(s).includes(c)) s = G({ ...s, ...eng.toggleHeatCell(s, c) });
  assert.deepEqual(eng.heatCellsLit(s), ["flash"]);
  for (const n of [1, 4]) {
    const back = step(s, [n]);
    assert.deepEqual(eng.heatCellsEffective(back), ["flash"], `pose ${n}`);
    assert.equal(draw(back, 1).shownHeat, "flash", `pose ${n}`);
    assert.deepEqual(eng.heatCellsLit(step(back, [6])), ["flash"], `pose ${n} → 6`);
  }
  // 開了隨機：亮著身體、表情、鏡頭、走光、性愛，3 → 6 → 3 候選照樣五個
  const rnd = G({ counts: { ...base.counts, pose: 3 }, skelRandom: ["pose"], offGroups: ["pose:gaze", "pose:activity", "pose:tease"] });
  const before = eng.skeletonLit(rnd, "pose");
  assert.ok(before.length >= 5, before.join());
  assert.deepEqual(eng.skeletonLit(step(rnd, [6, 3]), "pose"), before);
});

// 2026-12-01 Grok 4.7 第七輪審查：選格記住整組格子（基本格也記）；從 0 跳回選格用還亮著的尺度格。
test("Grok round 7: the whole pick selection (basic cells too) survives free mode and pose 0", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  const lit = (s) => eng.skeletonLit(s, "pose");
  // 姿勢 4：身體、表情、視線、走光（鏡頭被換成視線）→ 5 → 4：視線照留，不被優先序換回鏡頭
  let a = step(G({ counts: { ...base.counts, pose: 6 } }), [4]);
  a = G({ ...a, ...eng.heatCellSwitch(a, "flash", true) });
  a = G({ ...a, ...eng.swapSkeleton(a, "pose", "pose:gaze", "pose:camera") });
  const four = lit(a);
  assert.ok(four.includes("pose:gaze") && four.includes("pose:flash") && !four.includes("pose:camera"), four.join());
  assert.deepEqual(lit(step(a, [5, 4])), four);
  assert.equal(draw(step(a, [5, 4]), 1).positive, draw(a, 1).positive);
  // 姿勢 2：換上的基本格加走光，2 → 6 → 2 還是這兩格
  let c = step(G({ counts: { ...base.counts, pose: 6 } }), [2]);
  c = G({ ...c, ...eng.swapSkeleton(c, "pose", "pose:camera", lit(c)[0]) });
  c = G({ ...c, ...eng.heatCellSwitch(c, "flash", true) });
  const two = lit(c);
  assert.deepEqual(lit(step(c, [6, 2])), two);
  // 選了活動 → 6，自由補只留走光 → 一次跳 6 → 0 → 1：是走光（記下的活動熄了，用還亮著的走光補），不是身體
  let f = step(G({ counts: { ...base.counts, pose: 0 } }), [1]);
  f = G({ ...f, ...eng.heatCellSwitch(f, "activity", true) });
  f = step(f, [6]);
  for (const x of ["activity", "tease", "sex"]) if (eng.heatCellsLit(f).includes(x)) f = G({ ...f, ...eng.toggleHeatCell(f, x) });
  for (const path of [[0, 1], [1]]) {
    const back = step(f, path);
    assert.deepEqual(eng.heatCellsEffective(back), ["flash"], path.join("→"));
    assert.equal(draw(back, 1).shownHeat, "flash", path.join("→"));
  }
  // 從來沒選過格的首次 0 → 1：只亮身體
  assert.deepEqual(lit(step(G({ counts: { ...base.counts, pose: 0 } }), [1])), ["pose:body"]);
});

// 2026-12-01 Grok 4.7 第八輪審查：開了隨機的候選也照記下的那組還原；手機沒有先後紀錄時點第二個尺度格先換基本格。
test("Grok round 8: random candidates restored from memory, second heat cell swaps a basic cell", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  const lit = (s) => eng.skeletonLit(s, "pose");
  // 預設 6 → 3、開隨機（身體、表情、鏡頭）：經自由補或姿勢 0 回來候選還是這三格，成品照樣沒有尺度
  let r = step(G({ counts: { ...base.counts, pose: 6 } }), [3]);
  r = G({ ...r, ...eng.setSkelRandom(r, "pose", true) });
  const three = lit(r);
  for (const path of [[6, 3], [5, 3], [0, 3], [2, 1, 0, 1]]) assert.deepEqual(lit(step(r, path)), three, path.join("→"));
  assert.equal(draw(step(r, [6, 3]), 1).shownHeat, null);
  // 候選裡有走光、性愛的：3 → 0 → 3 照樣有（成品照樣帶尺度）
  const r5 = G({ counts: { ...base.counts, pose: 3 }, skelRandom: ["pose"], offGroups: ["pose:gaze", "pose:activity", "pose:tease"] });
  assert.deepEqual(lit(step(r5, [0, 3])), lit(r5));
  assert.equal(draw(step(r5, [0, 3]), 1).shownHeat, draw(r5, 1).shownHeat);
  // 姿勢 2：點活動、再點誘惑（沒給先後紀錄）→ 活動、誘惑都在，換掉的是基本格
  let s = step(G({ counts: { ...base.counts, pose: 6 } }), [4, 3, 2]);
  s = G({ ...s, ...eng.heatCellSwitch(s, "activity", true) });
  s = G({ ...s, ...eng.heatCellSwitch(s, "tease", true) });
  assert.deepEqual(eng.heatCellsEffective(s), ["activity", "tease"]);
});

// 2026-12-01 Grok 4.7 第九輪審查：舊存檔（沒有記憶）回自由補用預設亮格；被分級擋掉的選格照留。
test("Grok round 9: legacy pick settings return to default heat cells, rating-blocked picks are kept", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  // 舊版用 stepSkeleton 從 6 走到 3 存下來的設定（沒有 poseHeatFreeOff）→ 調回 6：誘惑、走光、性愛亮
  const legacy = [5, 4, 3].reduce((acc, n) => G({ ...acc, ...eng.stepSkeleton(acc, "pose", n) }), G({ counts: { ...base.counts, pose: 6 } }));
  assert.equal(legacy.poseHeatFreeOff, undefined);
  assert.deepEqual(eng.heatCellsLit(step(legacy, [6])), ["tease", "flash", "sex"]);
  assert.equal(draw(step(legacy, [6]), 1).shownHeat !== null, true);
  // 色情選了性愛，改全年齡，3 → 6 → 3：性愛照留（全年齡抽不到），不被換成誘惑；改回色情又是性愛
  let r = step(G({ counts: { ...base.counts, pose: 6 } }), [3]);
  r = G({ ...r, ...eng.heatCellSwitch(r, "sex", true) });
  const before = eng.skeletonLit(r, "pose");
  r = G({ ...r, rating: "general" });
  const back = step(r, [6, 3]);
  assert.deepEqual(eng.skeletonLit(back, "pose"), before);
  assert.equal(draw(back, 1).shownHeat, null);
  assert.deepEqual(eng.heatCellsEffective(G({ ...back, rating: "explicit" })), ["sex"]);
});

// 2026-12-01 Grok 4.7 第十輪審查：自由補裡自己關掉的走光／性愛，改全年齡後回選格不會被加回來。
test("Grok round 10: a scale turned off in free mode stays off even if the rating now blocks it", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  for (const cell of ["sex", "flash"]) {
    let r = step(G({ counts: { ...base.counts, pose: 6 } }), [3]);
    r = G({ ...r, ...eng.heatCellSwitch(r, cell, true) });
    let f = step(r, [6]);
    f = G({ ...f, ...eng.toggleHeatCell(f, cell) });
    const back = step(G({ ...f, rating: "general" }), [3]);
    assert.ok(!eng.skeletonLit(back, "pose").includes(`pose:${cell}`), `${cell}: ${eng.skeletonLit(back, "pose")}`);
    assert.ok(!eng.heatCellsEffective(G({ ...back, rating: "explicit" })).includes(cell), cell);
  }
});

// 2026-12-01 Grok 4.7 第十一輪審查：被分級擋掉但還亮著的尺度格也可以補位（全年齡回來跟沒改分級一樣）。
test("Grok round 11: lit but rating-blocked scales can fill a freed slot", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  const lit = (s) => eng.skeletonLit(s, "pose");
  // 誘惑＋性愛 → 6 → 關性愛 → (全年齡) → 3：兩種分級回來的格子一樣（走光補上性愛的位子）
  let a = step(G({ counts: { ...base.counts, pose: 6 } }), [3]);
  for (const c of ["tease", "sex"]) a = G({ ...a, ...eng.heatCellSwitch(a, c, true) });
  let fa = step(a, [6]);
  fa = G({ ...fa, ...eng.toggleHeatCell(fa, "sex") });
  const plain = lit(step(fa, [3]));
  const viaGeneral = lit(step(G({ ...fa, rating: "general" }), [3]));
  assert.deepEqual(viaGeneral, plain);
  assert.ok(plain.includes("pose:flash") && !plain.includes("pose:sex"), plain.join());
  // 只點誘惑 → 6 → 關誘惑（剩走光、性愛）→ (全年齡) → 3：跟沒改分級一樣，改回色情成品有尺度
  let b = step(G({ counts: { ...base.counts, pose: 6 } }), [3]);
  b = G({ ...b, ...eng.heatCellSwitch(b, "tease", true) });
  let fb = step(b, [6]);
  fb = G({ ...fb, ...eng.toggleHeatCell(fb, "tease") });
  const plainB = lit(step(fb, [3]));
  const generalB = step(G({ ...fb, rating: "general" }), [3]);
  assert.deepEqual(lit(generalB), plainB);
  assert.notEqual(draw(G({ ...generalB, rating: "explicit" }), 1).shownHeat, null);
});

// 2026-12-01 GPT Sol 第十三輪審查：隨機候選比張數少也不補基本格；另外加的牌帶進來的道具照各段原本的算。
test("Sol round 13: random restore keeps a short candidate list, extras only leave the pose quota", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  // 姿勢 3、開隨機、只留走光：3 → 6 → 3、3 → 0 → 3 回來還是只有走光，提示詞不變
  const onlyFlash = G({ counts: { ...base.counts, pose: 3 }, skelRandom: ["pose"], offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:activity", "pose:tease", "pose:sex"] });
  assert.deepEqual(eng.skeletonLit(onlyFlash, "pose"), ["pose:flash"]);
  for (const path of [[6, 3], [0, 3]]) {
    const back = step(onlyFlash, path);
    assert.deepEqual(eng.skeletonLit(back, "pose"), ["pose:flash"], path.join("→"));
    assert.equal(draw(back, 1, ["1girl", "1boy"]).positive, draw(onlyFlash, 1, ["1girl", "1boy"]).positive, path.join("→"));
  }
  // 誘惑只勾手持物 3～3：拿吉他帶進來的吉他算場景的一張，場景不多補（種子 2）
  const hold = G({ counts: { ...base.counts, pose: 6, env: 6 }, offGroups: offExcept(["tease"]), poseHeatSubs: { tease: ["pose_hold"] }, poseHeatCount: { tease: [3, 3] } });
  // 以前是 8 個（吉他沒算進場景，多補了粉紅天空和它帶的天空）。
  // 2026-12-02 補牌改成抽到才檢查，同 seed 的牌換了：seed 2 不再抽到吉他，改用 seed 3（拿鐵鎚帶進鐵鎚）。
  // 注意這條只守「先帶進來的道具有算進場景」：尺度格補足在場景補完之後才加拿東西的姿勢，那時帶進來的道具
  // 會讓場景超過 6 張（舊引擎 60 個 seed 有 34 個超過、新的 25 個），那是另一件事。
  // 2026-12-22 詞庫更新後 seed 3 不再抽到鐵鎚，改用 seed 10（超過 6 張的仍是 60 個裡 25 個，行為沒變）。
  // 2026-12-25 igote、iei 換分組後候選池位移，改用 seed 8（拿刀帶進刀；60 個 seed 裡 28 個超過 6 張，跟之前的 25 個差不多，行為沒變）。
  const d2 = draw(hold, 8, ["1girl", "1boy"]);
  assert.ok(d2.sections.env.includes("knife") && d2.sections.pose.includes("holding knife"), d2.sections.env.join());
  assert.equal(d2.sections.env.length, 6, d2.sections.env.join());
  assert.equal(eng.heatCellCount(lex, d2.positive.split(", "), "tease", eng.heatSubsOf(hold, "tease")), 3);
});

// 2026-12-01 GPT Sol 第十四輪審查：隨機選格在 1～4 之間調張數候選不變；最後整理逐格補。
test("Sol round 14: random candidates survive count steps inside pick mode, reconcile refill is per cell", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const step = (s, ns) => ns.reduce((acc, n) => G({ ...acc, ...eng.stepSkeletonKeepHeat(acc, "pose", n) }), s);
  const onlyFlash = G({ counts: { ...base.counts, pose: 3 }, skelRandom: ["pose"], offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:activity", "pose:tease", "pose:sex"] });
  for (const path of [[2], [2, 3], [4, 3]]) {
    const s = step(onlyFlash, path);
    assert.deepEqual(eng.skeletonLit(s, "pose"), ["pose:flash"], path.join("→"));
  }
  assert.equal(draw(step(onlyFlash, [2, 3]), 1, ["1girl", "1boy"]).positive, draw(onlyFlash, 1, ["1girl", "1boy"]).positive);
  // 走光 3～3、性愛 4～4 只勾多人（一個人抽不到）：性愛不足不影響走光被整理掉的那張補回
  const two = G({ counts: { ...base.counts, pose: 2 }, offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:activity", "pose:tease"], poseHeatCount: { flash: [3, 3], sex: [4, 4] }, poseHeatSubs: { sex: ["sex_group"] } });
  for (const seed of [53, 132]) assert.equal(eng.heatCellCount(lex, draw(two, seed, ["1girl", "solo", "bubble bath"]).positive.split(", "), "flash"), 3, `seed ${seed}`);
});

// 2026-12-01 GPT Sol 第十五輪審查：最後補牌不會把剛被整理掉的同一張抽回來。
test("Sol round 15: the final refill never picks back a card the reconcile just removed", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const poseOnly = (cells) => ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(cells)];
  const one = G({ counts: { ...base.counts, pose: 1 }, offGroups: poseOnly(["flash"]), poseHeatCount: { flash: [3, 3] } });
  for (const seed of [22, 62]) assert.equal(eng.heatCellCount(lex, draw(one, seed, ["1girl", "solo", "bubble bath"]).positive.split(", "), "flash"), 3, `seed ${seed}`);
  const four = G({ counts: { ...base.counts, pose: 6 }, offGroups: offExcept(["flash"]), poseHeatCount: { flash: [4, 4] } });
  assert.equal(eng.heatCellCount(lex, draw(four, 89, ["1girl", "solo", "bubble bath"]).positive.split(", "), "flash"), 4);
});

// 2026-12-01 GPT Sol 第十六輪審查：收尾的情境清理拿掉的牌也會補；提示詞裡底線、大小寫寫法的姿勢詞算得到尺度。
test("Sol round 16: finishing-stage removals are refilled, underscore spellings count for the shown heat", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const tease4 = G({ counts: { ...base.counts, pose: 1 }, offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(["tease"])], poseHeatSubs: { tease: [] }, poseHeatCount: { tease: [4, 4] } });
  for (const seed of [59, 100]) {
    const tags = draw(tease4, seed, ["1girl", "solo", "bubble bath"]).positive.split(", ");
    assert.equal(eng.heatCellCount(lex, tags, "tease", null), 4, `seed ${seed}`);
    assert.ok(!tags.includes("adjusting eyewear"), `seed ${seed}`);
  }
  assert.equal(eng.shownHeatOfPrompt(lex, "1girl, drawing_(action)"), "activity");
  assert.equal(eng.shownHeatOfPrompt(lex, "1girl, (holding_guitar:1.2)", new Set(["pose_hold"])), "tease");
  assert.equal(eng.shownHeatOfPrompt(lex, "1girl, Holding_Guitar", new Set(["pose_hold"])), "tease");
});

// 2026-12-01 GPT Sol 第十七輪審查：收尾補進的牌又被後面的清理拿掉，再補一趟。
test("Sol round 17: the finishing refill loops until the card survives every cleanup", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const tease1 = { ...G({ counts: { ...base.counts, pose: 1 }, offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(["tease"])], poseHeatSubs: { tease: [] }, poseHeatCount: { tease: [1, 1] } }), groupPools: { pose: ["necktie between breasts", "adjusting eyewear"] } };
  for (const seed of [1, 2]) {
    const d = draw(tease1, seed, ["1girl", "solo", "bubble bath"]);
    assert.equal(eng.heatCellCount(lex, d.positive.split(", "), "tease", null), 1, `seed ${seed}: ${d.positive}`);
    assert.equal(d.shownHeat, "tease", `seed ${seed}`);
  }
});

// 2026-12-01 Grok 第十八輪審查：收尾補牌不限三趟，群組裡好幾張都會被清掉也補得到。
test("Grok round 18: the finishing refill keeps going while new cards can still be drawn", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const ties = ["necktie between breasts", "necktie grab", "adjusting necktie", "holding necktie"];
  const tease1 = (g) => ({ ...G({ counts: { ...base.counts, pose: 1 }, offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(["tease"])], poseHeatSubs: { tease: [] }, poseHeatCount: { tease: [1, 1] } }), groupPools: { pose: g } });
  const cases = [[ties, [1, 2, 3, 4, 5, 6]], [ties.slice(0, 3), [3]]];
  for (const [g, seeds] of cases) {
    for (const seed of seeds) {
      const d = draw(tease1(g), seed, ["1girl", "solo", "bubble bath"]);
      assert.equal(eng.heatCellCount(lex, d.positive.split(", "), "tease", null), 1, `${g.length} cards seed ${seed}: ${d.positive}`);
      assert.equal(d.shownHeat, "tease", `${g.length} cards seed ${seed}`);
    }
  }
});

// 2026-12-01 GPT Sol 第二十輪審查：群組在這一格只有一張、被情境清掉，這一格放回詞庫補（不再鎖著群組）；拿掉的牌不會回來。
test("Sol round 20: a slot whose group cards were all cleaned up is refilled from the lexicon", () => {
  const G = (o) => S({ girl: true, boy: true, ...o });
  const one = (cell, sub, g) => ({ ...G({ counts: { ...base.counts, pose: 1 }, offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept([cell])], poseHeatSubs: { [cell]: [sub] }, poseHeatCount: { [cell]: [1, 1] } }), groupPools: { pose: [g] } });
  for (const [cell, sub, g] of [["tease", "pose_act", "adjusting eyewear"], ["flash", "flash_expose", "naked shoes"]]) {
    for (const seed of [1, 2, 3]) {
      const d = draw(one(cell, sub, g), seed, ["1girl", "solo", "bubble bath"]);
      const tags = d.positive.split(", ");
      assert.equal(eng.heatCellCount(lex, tags, cell, cell === "tease" ? new Set([sub]) : null), 1, `${g} seed ${seed}: ${d.positive}`);
      assert.equal(d.shownHeat, cell, `${g} seed ${seed}`);
      assert.ok(!tags.includes(g), `${g} seed ${seed} came back`);
    }
  }
});

// 2026-12-01 專案主：勾了姿勢群組時，群組有牌的尺度格＝群組的小分類 ∪ 詞庫的小分類，預設只勾群組的類。
test("group cells: group sub-categories by default, extra lexicon ones can be added, group ones can be turned off", () => {
  const gA = data.tags.filter((t) => t.section === "pose" && (t.sub === "sex_pos" || t.sub === "sex_cum") && (t.gate === "any" || !t.gate)).map((t) => t.tag);
  const onlySex = { counts: { ...base.counts, pose: 1 }, offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(["sex"])] };
  const G = (o) => ({ ...S({ girl: true, boy: true, ...onlySex, ...o }), groupPools: { pose: gA } });
  const sexSubs = (s) => {
    const c = {};
    for (let seed = 1; seed <= 40; seed++) {
      const d = draw(s, seed, ["1girl", "1boy"]);
      const tags = d.positive.split(", ");
      // 只算主牌：別張牌帶出來的附帶字（cum on self 帶 cum）不歸小分類管。
      const implied = new Set(tags.flatMap((t) => lex.byTag.get(t)?.implies || []));
      for (const t of tags) {
        const it = lex.byTag.get(t);
        if (it?.section === "pose" && it.group === "sex" && !implied.has(t)) c[it.sub] = (c[it.sub] || 0) + 1;
      }
    }
    return c;
  };
  // 預設：只有群組的兩類
  const def = sexSubs(G({}));
  assert.deepEqual(Object.keys(def).filter((k) => !["sex_pos", "sex_cum"].includes(k)), [], JSON.stringify(def));
  // 多勾詞庫的口交：口交真的會出現
  const oral = sexSubs(G({ poseHeatGroupSubs: { sex: { extra: ["sex_oral"] } } }));
  assert.ok((oral.sex_oral || 0) >= 6, JSON.stringify(oral));
  // 取消群組的射精：射精不出現
  const noCum = sexSubs(G({ poseHeatGroupSubs: { sex: { off: ["sex_cum"] } } }));
  assert.equal(noCum.sex_cum || 0, 0, JSON.stringify(noCum));
  // 沒勾群組：這個設定不影響抽牌
  const plain = S({ girl: true, boy: true, ...onlySex });
  const withMemo = S({ girl: true, boy: true, ...onlySex, poseHeatGroupSubs: { sex: { extra: ["sex_oral"], off: ["sex_cum"] } } });
  for (let seed = 1; seed <= 8; seed++) assert.equal(draw(withMemo, seed, ["1girl", "1boy"]).positive, draw(plain, seed, ["1girl", "1boy"]).positive, `seed ${seed}`);
  // 勾選的規則：最後一個不能取消；只記差異；改回照群組拿掉
  const gc = (s) => eng.heatGroupCellsOf(lex, gA, s).sex;
  let s = G({});
  assert.deepEqual([...gc(s).eff].sort(), ["sex_cum", "sex_pos"]);
  s = { ...s, ...eng.toggleHeatGroupSub(s, "sex", "sex_cum", gc(s)) };
  assert.deepEqual(s.poseHeatGroupSubs, { sex: { off: ["sex_cum"] } });
  assert.equal(eng.toggleHeatGroupSub(s, "sex", "sex_pos", gc(s)), null, "the last ticked one stays");
  s = { ...s, ...eng.toggleHeatGroupSub(s, "sex", "sex_oral", gc(s)) };
  assert.deepEqual([...gc(s).eff].sort(), ["sex_oral", "sex_pos"]);
  assert.deepEqual(eng.clearHeatGroupSubs(s, "sex").poseHeatGroupSubs, {});
  // 存檔清理：壞的小分類拿掉，空的不放
  assert.deepEqual(S({ poseHeatGroupSubs: { sex: { extra: ["sex_oral", "nope"], off: [] }, tease: { off: [] } } }).poseHeatGroupSubs, { sex: { extra: ["sex_oral"] } });
  assert.equal("poseHeatGroupSubs" in S({ poseHeatGroupSubs: { sex: {} } }), false);
});

// 2026-12-01 GPT Sol 審查群組格聯集：釘的誘惑牌照原本的勾選算、補不滿時用詞庫同類、整組一起照面板、單人／兩人、補足先挑類、舊差異不復活。
test("group cells review: pinned tease counts, top-up uses lexicon of the same sub, whole mode follows the panel, cast rules", () => {
  const offs = (lit) => ["pose:body", "pose:face", "pose:camera", "pose:gaze", ...offExcept(lit)];
  const G = (o, extra) => ({ ...S({ girl: true, ...o }), ...extra });
  const T = (d) => d.positive.split(", ");
  // 整組一起：這張挑到閱讀那組，面板取消了日常 → 不抽閱讀
  for (let seed = 1; seed <= 6; seed++) {
    const s = G({ counts: { ...base.counts, pose: 1 }, offGroups: offs(["activity"]), poseHeatGroupSubs: { activity: { off: ["act_daily"] } } }, { groupPools: { pose: ["reading"] }, groupPoolsAll: { pose: ["reading", "singing"] } });
    assert.ok(!T(draw(s, seed, ["1girl", "solo"])).includes("reading"), `whole mode seed ${seed}`);
  }
  // 釘「強調胸部」＋群組只有「拿書」、誘惑 1～1：釘的算誘惑，不多補拿書、成品是誘惑
  for (let seed = 1; seed <= 3; seed++) {
    const d = draw(G({ counts: { ...base.counts, pose: 1 }, offGroups: offs(["tease"]), poseHeatCount: { tease: [1, 1] } }, { groupPools: { pose: ["holding book"] } }), seed, ["1girl", "solo", "breast focus"]);
    assert.ok(!T(d).includes("holding book"), `pinned seed ${seed}: ${d.positive}`);
    assert.equal(d.shownHeat, "tease");
  }
  // 誘惑固定 2 張、群組一張：補滿
  for (let seed = 1; seed <= 3; seed++) {
    const d = draw(G({ counts: { ...base.counts, pose: 1 }, offGroups: offs(["tease"]), poseHeatCount: { tease: [2, 2] } }, { groupPools: { pose: ["holding book"] } }), seed, ["1girl", "solo"]);
    assert.ok(eng.heatCellCount(lex, T(d), "tease", null) >= 2 && T(d).includes("holding book"), `top-up seed ${seed}: ${d.positive}`);
  }
  // 兩人、多勾自慰愛撫：不出現單人動作；單人、多勾體液事後：出現得了
  const SOLO = ["masturbation", "female masturbation", "male masturbation", "fingering", "masturbation through clothes"];
  let after = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const two = G({ boy: true, counts: { ...base.counts, pose: 6 }, offGroups: ["pose:activity", "pose:tease", "pose:flash"], poseHeatCount: { sex: [1, 1] }, poseHeatGroupSubs: { sex: { extra: ["sex_touch"] } } }, { groupPools: { pose: ["missionary"] } });
    // 只看主牌：兩人的「fingering from behind」帶出來的「fingering」是附帶字，不是單人動作。
    const tt = T(draw(two, seed, ["1girl", "1boy"]));
    const implied = new Set(tt.flatMap((t) => lex.byTag.get(t)?.implies || []));
    assert.ok(!tt.some((t) => SOLO.includes(t) && !implied.has(t)), `two people seed ${seed}: ${tt.join(", ")}`);
    const one = G({ counts: { ...base.counts, pose: 6 }, offGroups: ["pose:activity", "pose:tease", "pose:flash"], poseHeatCount: { sex: [1, 1] }, poseHeatGroupSubs: { sex: { extra: ["sex_after"] } } }, { groupPools: { pose: ["masturbation"] } });
    if (T(draw(one, seed, ["1girl", "solo"])).some((t) => lex.byTag.get(t)?.sub === "sex_after")) after++;
  }
  assert.ok(after >= 3, `solo extra sub ${after}/12`);
  // 換群組後加勾一類：畫面上勾著的不會被舊的取消蓋掉
  const s0 = { ...S({}), poseHeatGroupSubs: { activity: { off: ["act_daily"] } } };
  const gc = eng.heatGroupCellsOf(lex, ["reading"], s0).activity;
  const s1 = { ...s0, ...eng.toggleHeatGroupSub(s0, "activity", "act_fun", gc) };
  assert.deepEqual([...eng.heatGroupCellsOf(lex, ["reading"], s1).activity.eff].sort(), ["act_daily", "act_fun"]);
});
