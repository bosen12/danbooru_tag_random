#!/usr/bin/env node
/**
 * 人數牌與單人收尾（2026-11-30 專案主）。
 *
 * 5boys 要跟 5girls 一樣算五個人。有精確人數時，multiple girls／multiple boys
 * 不再另加兩人；兩張牌都還在提示詞裡。廢字簍裡的 solo、solo focus 不能由引擎補回。
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { contradictions, defaultSettings, drawOne, indexLexicon, isCharacter, mulberry32, sanitizeSettings } from "../web/engine.js";
import { COUNT_NUM, FEMALE_COUNT, MALE_COUNT, OTHER_COUNT, genderCount, personCount } from "../web/rules/cast.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(readFileSync(join(ROOT, "web", "lexicon.json"), "utf8"));
const lex = indexLexicon(data);
const SEEDS = [1, 2, 7, 42, 100];

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}` + (detail ? `\n  ${detail}` : ""));
  }
}
const tagsOf = (d) => new Set(d.positive.split(",").map((s) => s.trim()).filter(Boolean));
const charsOf = (set) => [...set].filter((t) => isCharacter(lex.byTag.get(t)));

function settings(over) {
  return sanitizeSettings({
    ...defaultSettings(data),
    rating: "general",
    heats: ["activity"],
    counts: { subject: 0, feature: 0, pose: 0, clothing: 0, env: 0 },
    ...over,
  }, data);
}

const boy = settings({ girl: false, boy: true });
const girl = settings({ girl: true, boy: false });
const girlChars = settings({ girl: true, boy: false, drawCharacter: true });
const boyChars = settings({ girl: false, boy: true, drawCharacter: true });

// --- 每張人數表都要有詞庫裡的人數牌 -----------------------------------------
{
  const lexCounts = data.tags.map((t) => t.tag).filter((t) => /^(?:\d\+?(?:girl|girls|boy|boys|other|others)|multiple (?:girls|boys|others))$/.test(t));
  const missingNum = lexCounts.filter((t) => COUNT_NUM[t] == null);
  ok("詞庫裡的人數牌都在 COUNT_NUM", missingNum.length === 0, missingNum.join(", "));
  ok("5boys 在男性計數表、數值是 5", MALE_COUNT.has("5boys") && COUNT_NUM["5boys"] === 5);
  const female = ["1girl", "2girls", "3girls", "4girls", "5girls", "6+girls", "multiple girls"];
  const male = ["1boy", "2boys", "3boys", "4boys", "5boys", "6+boys", "multiple boys"];
  const other = ["1other", "2others", "3others", "4others", "6+others", "multiple others"];
  ok("女性人數表齊", female.every((t) => FEMALE_COUNT.has(t) && COUNT_NUM[t] > 0));
  ok("男性人數表齊", male.every((t) => MALE_COUNT.has(t) && COUNT_NUM[t] > 0));
  ok("其他角色人數表齊", other.every((t) => OTHER_COUNT.has(t) && COUNT_NUM[t] > 0));
  ok("概括標籤是至少兩人", COUNT_NUM["multiple girls"] === 2 && COUNT_NUM["multiple boys"] === 2 && COUNT_NUM["multiple others"] === 2);
}

// --- 精確人數跟概括標籤不能相加 ---------------------------------------------
{
  ok("2girls + multiple girls 是兩人", genderCount(["2girls", "multiple girls"], true) === 2 && personCount(["2girls", "multiple girls"]) === 2);
  ok("2boys + multiple boys 是兩人", genderCount(["2boys", "multiple boys"], false) === 2 && personCount(["2boys", "multiple boys"]) === 2);
  ok("只有概括標籤時當至少兩人", genderCount(["multiple girls"], true) === 2 && genderCount(["multiple boys"], false) === 2 && personCount(["multiple others"]) === 2);
  ok("1girl + multiple girls 以精確的一人為準", genderCount(["1girl", "multiple girls"], true) === 1);
  ok("6+girls + multiple girls 是六人", personCount(["6+girls", "multiple girls"]) === 6);
  ok("2girls + 1boy + multiple girls 是三人", personCount(["2girls", "1boy", "multiple girls"]) === 3);
  ok("2others + multiple others 是兩人", personCount(["2others", "multiple others"]) === 2);
  ok("5boys 是五個男性", genderCount(["5boys"], false) === 5 && personCount(["5boys"]) === 5 && genderCount(["5boys"], true) === 0);
}

// --- #3 釘 5boys -------------------------------------------------------------
{
  const bad = [];
  for (const seed of SEEDS) {
    const d = drawOne(lex, boy, new Set(["5boys"]), new Set(), mulberry32(seed), seed);
    const tags = tagsOf(d);
    if (d.people !== 5 || d.male !== true || d.female !== false) bad.push(`${seed} people=${d.people} male=${d.male} female=${d.female}`);
    if (!tags.has("5boys") || tags.has("solo") || tags.has("1boy")) bad.push(`${seed} ${[...tags].join(", ")}`);
  }
  ok("全年齡只開男性、釘 5boys：五人、男性、不補 solo", bad.length === 0, bad.slice(0, 4).join(" | "));

  const girls = drawOne(lex, girl, new Set(["5girls"]), new Set(), mulberry32(1), 1);
  const gTags = tagsOf(girls);
  ok("釘 5girls 仍是五人、不補 solo", girls.people === 5 && girls.female === true && gTags.has("5girls") && !gTags.has("solo"));
  const six = drawOne(lex, boy, new Set(["6+boys"]), new Set(), mulberry32(1), 1);
  const sixTags = tagsOf(six);
  ok("釘 6+boys 仍是六人、不補 solo", six.people === 6 && six.male === true && sixTags.has("6+boys") && !sixTags.has("solo"));
  const one = drawOne(lex, boy, new Set(["1boy"]), new Set(), mulberry32(1), 1);
  ok("釘 1boy 仍補 solo", one.people === 1 && tagsOf(one).has("solo") && tagsOf(one).has("1boy"));
}

// --- 其餘精確人數牌釘了就要照那個數，不要再擲一組人 ---------------------------
{
  const cases = [
    ["1girl", 1, girl, true],
    ["2girls", 2, girl, false],
    ["3girls", 3, girl, false],
    ["4girls", 4, girl, false],
    ["6+girls", 6, girl, false],
    ["1boy", 1, boy, true],
    ["2boys", 2, boy, false],
    ["3boys", 3, boy, false],
    ["4boys", 4, boy, false],
    ["5boys", 5, boy, false],
    ["6+boys", 6, boy, false],
    ["1other", 1, boy, true],
    ["2others", 2, boy, false],
    ["3others", 3, girl, false],
    ["4others", 4, girl, false],
    ["6+others", 6, boy, false],
  ];
  const bad = [];
  for (const [tag, n, s, wantSolo] of cases) {
    const d = drawOne(lex, s, new Set([tag]), new Set(), mulberry32(1), 1);
    const tags = tagsOf(d);
    // 正好兩人時引擎會另外寫上 multiple girls（同一批人）。概括標籤不算多擲的人數。
    const extra = [...tags].filter((t) => {
      if (t === tag || t === "solo" || t === "solo focus") return false;
      if (t === "multiple girls" || t === "multiple boys" || t === "multiple others") return false;
      return FEMALE_COUNT.has(t) || MALE_COUNT.has(t) || OTHER_COUNT.has(t);
    });
    if (d.people !== n || !tags.has(tag) || tags.has("solo") !== wantSolo || extra.length) {
      bad.push(`${tag} people=${d.people} solo=${tags.has("solo")} extra=${extra.join("+")} head=${[...tags].filter((t) => /girl|boy|other|solo|multiple/.test(t)).join(", ")}`);
    }
  }
  ok("每張精確人數牌釘了都照那個數，不再另擲一組人", bad.length === 0, bad.join(" | "));
}

// --- #4 精確人數＋概括標籤 ---------------------------------------------------
{
  const badBoth = [];
  const badOnly = [];
  for (const seed of SEEDS) {
    const both = drawOne(lex, girlChars, new Set(["2girls", "multiple girls"]), new Set(), mulberry32(seed), seed);
    const bt = tagsOf(both);
    if (both.people !== 2 || charsOf(bt).length !== 2 || !bt.has("2girls") || !bt.has("multiple girls")) {
      badBoth.push(`${seed} people=${both.people} chars=${charsOf(bt).length} ${[...bt].filter((t) => /girl|boy/.test(t)).join(", ")}`);
    }
    const only = drawOne(lex, girlChars, new Set(["2girls"]), new Set(), mulberry32(seed), seed);
    const ot = tagsOf(only);
    if (only.people !== 2 || charsOf(ot).length !== 2 || !ot.has("2girls")) {
      badOnly.push(`${seed} people=${only.people} chars=${charsOf(ot).length}`);
    }
  }
  ok("釘 2girls 和 multiple girls：人數與角色都是二，兩張牌都寫出", badBoth.length === 0, badBoth.join(" | "));
  ok("只釘 2girls：仍是兩個角色", badOnly.length === 0, badOnly.join(" | "));

  const boys = drawOne(lex, boyChars, new Set(["2boys", "multiple boys"]), new Set(), mulberry32(1), 1);
  const bTags = tagsOf(boys);
  const bChars = charsOf(bTags);
  ok("釘 2boys 和 multiple boys：兩人、兩個角色、兩張牌都在", boys.people === 2 && bChars.length === 2 && bChars.every((t) => lex.byTag.get(t)?.gate === "male") && bTags.has("2boys") && bTags.has("multiple boys"), `people=${boys.people} chars=${bChars.join(", ")}`);

  const mixed = drawOne(lex, girlChars, new Set(["2others", "multiple others"]), new Set(), mulberry32(1), 1);
  const mTags = tagsOf(mixed);
  ok("釘 2others 和 multiple others：兩人、兩張牌都在、不補 solo", mixed.people === 2 && mTags.has("2others") && mTags.has("multiple others") && !mTags.has("solo") && !mTags.has("1girl"));
}

// --- #6 廢字簍擋得住收尾補的 solo／solo focus --------------------------------
{
  const banSolo = [];
  const banFocus = [];
  const keepSolo = [];
  const keepFocus = [];
  for (const seed of SEEDS) {
    const d = drawOne(lex, girl, new Set(["1girl"]), new Set(["solo"]), mulberry32(seed), seed);
    const tags = tagsOf(d);
    if (tags.has("solo") || !tags.has("1girl") || d.people !== 1) banSolo.push(`${seed} ${[...tags].join(", ")}`);
    const c = drawOne(lex, girl, new Set(["1girl", "crowd"]), new Set(["solo focus"]), mulberry32(seed), seed);
    const ct = tagsOf(c);
    if (ct.has("solo focus") || !ct.has("1girl") || !ct.has("crowd")) banFocus.push(`${seed} ${[...ct].join(", ")}`);
    const plain = tagsOf(drawOne(lex, girl, new Set(["1girl"]), new Set(["hat"]), mulberry32(seed), seed));
    if (!plain.has("solo") || !plain.has("1girl")) keepSolo.push(String(seed));
    const crowd = tagsOf(drawOne(lex, girl, new Set(["1girl", "crowd"]), new Set(["hat"]), mulberry32(seed), seed));
    if (!crowd.has("solo focus") || crowd.has("solo") || !crowd.has("crowd")) keepFocus.push(`${seed} ${[...crowd].join(", ")}`);
  }
  ok("釘 1girl、禁 solo：成品沒有 solo", banSolo.length === 0, banSolo.join(" | "));
  ok("釘 1girl 和 crowd、禁 solo focus：成品沒有 solo focus", banFocus.length === 0, banFocus.join(" | "));
  ok("沒禁 solo 時單人仍補 solo", keepSolo.length === 0, keepSolo.join(", "));
  ok("沒禁 solo focus 時人群仍補 solo focus、拿掉 solo", keepFocus.length === 0, keepFocus.join(" | "));

  const pinnedSolo = tagsOf(drawOne(lex, girl, new Set(["1girl", "solo"]), new Set(["solo"]), mulberry32(1), 1));
  ok("solo 自己在池子裡就照寫", pinnedSolo.has("solo") && pinnedSolo.has("1girl"));

  const full = settings({ girl: true, boy: false, counts: defaultSettings(data).counts });
  const fullBad = [];
  for (const seed of [1, 42]) {
    const tags = tagsOf(drawOne(lex, full, new Set(["1girl"]), new Set(["solo"]), mulberry32(seed), seed));
    if (tags.has("solo")) fullBad.push(`${seed} ${[...tags].slice(0, 12).join(", ")}`);
    const focus = tagsOf(drawOne(lex, full, new Set(["1girl", "crowd"]), new Set(["solo focus"]), mulberry32(seed), seed));
    if (focus.has("solo focus")) fullBad.push(`focus ${seed}`);
  }
  ok("有補牌時，禁掉的 solo／solo focus 也不會補回", fullBad.length === 0, fullBad.join(" | "));
}

// --- 釘看不出性別的人數（2026-12-02 GPT Sol 引擎審查 B）-------------------------
// 男女都開、只開性愛：釘 1other 以前會被五人升級成 3girls＋2boys＋1other（seed 37）；
// 釘 1girl＋2others＋三人行會從人數表多抽一個男生，衝突檢查還只算男女、報三人行缺人。
{
  const sexBoth = sanitizeSettings({ ...defaultSettings(data), girl: true, boy: true, heatCellsV: 1, offGroups: ["pose:activity", "pose:tease", "pose:flash"] }, data);
  const one = drawOne(lex, sexBoth, new Set(["1other"]), new Set(), mulberry32(37), 37);
  ok("釘 1other：不升級成五人", one.people === 1 && ![...tagsOf(one)].some((t) => FEMALE_COUNT.has(t) || MALE_COUNT.has(t)), one.positive);
  const three = drawOne(lex, sexBoth, new Set(["1girl", "2others", "threesome"]), new Set(), mulberry32(37), 37);
  const tt = [...tagsOf(three)];
  ok("釘 1girl＋2others＋三人行：三個人、不多補男生", three.people === 3 && !tt.some((t) => MALE_COUNT.has(t)), three.positive);
  ok("衝突檢查把 other 算進人數", !contradictions(lex, ["1girl", "1boy", "2others", "threesome"]).some((c) => c[0] === "cast_need"));
  ok("衝突檢查：2girls＋multiple girls 不重複加", contradictions(lex, ["2girls", "multiple girls", "threesome"]).some((c) => c[0] === "cast_need" && c[1] === "threesome"));
}

// --- 不分性別的種族（2026-12-27）---------------------------------------------
// 精靈、鬼、吸血鬼以前寫成男性專用，放「1girl＋elf」25/25 手都多一個男生。
{
  const NEUTRAL = ["elf", "dark elf", "vampire", "oni", "ogre", "troll", "kobold", "centaur", "satyr", "demon",
    "werewolf", "lamia", "zombie", "skeleton", "alien", "tanuki"];
  const bad = [];
  for (const race of NEUTRAL) {
    for (const seed of SEEDS) {
      for (const [who, s, pins, girls, boys] of [
        ["1girl", girl, ["1girl", race], true, false], ["只設女", girl, [race], true, false],
        ["1boy", boy, ["1boy", race], false, true], ["只設男", boy, [race], false, true],
      ]) {
        const tags = tagsOf(drawOne(lex, s, new Set(pins), new Set(), mulberry32(seed), seed));
        if (!tags.has(race) || genderCount(tags, true) > 0 !== girls || genderCount(tags, false) > 0 !== boys) bad.push(`${who}＋${race} ${seed}`);
      }
    }
  }
  ok("放精靈、鬼、吸血鬼…：女生就是女的、男生就是男的，不多補人", bad.length === 0, bad.slice(0, 6).join(" | "));
  const dwarf = tagsOf(drawOne(lex, girl, new Set(["1girl", "dwarf"]), new Set(), mulberry32(1), 1));
  ok("以男生為主的種族（矮人…）照舊帶男生", genderCount(dwarf, false) > 0, [...dwarf].join(", "));

  // 引擎自己補的時候照舊只在有男生時出現；群組是使用者自己勾的，只有女生也放得進去。
  const raceOnly = { sceneMode: "diverse", counts: { subject: 0, feature: 1, pose: 0, clothing: 0, env: 0 },
    offGroups: ["feature:hair_len", "feature:hair_color", "feature:hair_style", "feature:eyes", "feature:body_f", "feature:skin", "feature:makeup", "feature:job"] };
  const drawn = (over, n, groupPools) => {
    const hit = new Set();
    for (let seed = 1; seed <= n; seed += 1) {
      const tags = tagsOf(drawOne(lex, { ...settings({ ...raceOnly, ...over }), groupPools }, new Set(), new Set(), mulberry32(seed), seed));
      for (const t of NEUTRAL) if (tags.has(t)) hit.add(t);
    }
    return hit;
  };
  const alone = drawn({ girl: true, boy: false }, 150);
  ok("只有女生、池子空著：這些種族不會自己跑出來", alone.size === 0, [...alone].join(", "));
  ok("只有男生、池子空著：照舊抽得到", drawn({ girl: false, boy: true }, 150).size > 0);
  ok("群組裡的精靈：只有女生也放得進去", drawn({ girl: true, boy: false }, 5, { feature: ["elf"] }).has("elf"));

  // 卡面：8 種重畫成女生（v15 卡面包，2026-12-28），其餘還是當初畫的男生，已經有圖的人不會被當成舊版重抓。
  const REDRAWN = ["elf", "dark elf", "oni", "vampire", "zombie", "tanuki", "lamia", "centaur"];
  const jobsFile = new Map(JSON.parse(readFileSync(join(ROOT, "scripts", "card_jobs.json"), "utf8")).map((j) => [j.tag, j.positive]));
  const wrong = NEUTRAL.filter((t) => !jobsFile.get(t)?.startsWith(REDRAWN.includes(t) ? `1girl, solo, adult, ${t}, ` : "1boy, solo, adult male, "));
  ok("種族的卡面提示詞：重畫的 8 種是女生，其餘照舊", wrong.length === 0, wrong.join(", "));
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall cast-count tests passed");
