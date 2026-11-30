#!/usr/bin/env node
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { HARD_BANNED } from "../web/card-art.js";
import { ERAS, defaultSettings, drawOne, indexLexicon, mulberry32 } from "../web/engine.js";

// 分片（test_loop_shards.mjs）只拆「每個詞釘一次」那個迴圈。種子是 760000+詞的位置，跟走訪順序無關。
const DRAW_PART = process.env.DRAW_PART || "";
const DRAW_SHARD = Number(process.env.DRAW_SHARD || 0);
const DRAW_SHARDS = Math.max(1, Number(process.env.DRAW_SHARDS || 1));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(readFileSync(join(ROOT, "web", "lexicon.json"), "utf8"));
const lex = indexLexicon(data);
const NEVER = new Set(HARD_BANNED);

let failed = 0;
function ok(name, cond, detail = "") {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}${detail ? `\n  ${detail}` : ""}`);
  }
}

function tagsOf(drawn) {
  return new Set(drawn.positive.split(",").map((raw) => raw.trim().replace(/^\((.*):[\d.]+\)$/, "$1")));
}

function childMiss(mode) {
  const childSeed = 760000 + data.tags.length;
  const childDrawn = drawOne(lex, { ...defaultSettings(data), rating: "explicit", sceneMode: mode, girl: true, boy: true }, new Set(["children"]), new Set(), mulberry32(childSeed), childSeed);
  return tagsOf(childDrawn).has("children") ? [`${mode}/children 應該永遠不出現: ${childDrawn.positive}`] : [];
}

if (DRAW_PART === "assert") {
  const payload = JSON.parse(readFileSync(process.env.DRAW_RESULT, "utf8"));
  const misses = [...payload.misses];
  let draws = payload.draws;
  for (const mode of ["normal", "diverse", "weird"]) {
    misses.push(...childMiss(mode));
    draws += 1;
  }
  ok(`單 pin authority（${draws} 張）`, misses.length === 0, misses.slice(0, 10).join("\n  "));
  if (failed) {
    console.error(`\n${failed} failed`);
    process.exit(1);
  }
  process.exit(0);
}

if (DRAW_PART !== "heavy") {
// 左側面板所有會改 admissibility 的主要維度。每格用兩個固定 seed，不追求統計顯著，
// 而是守住「任何合法組合都抽得動、沒有 hard contradiction／support orphan」。
{
  const unique = Object.fromEntries(["subject", "feature", "pose", "clothing", "env"].map((s) => [s, new Set()]));
  const prompts = new Set();
  const bad = [];
  let draws = 0;
  // 2026-09-25 起 counts 全 0＝整段不補（見 討論區.md）：沒有釘選時每張都只剩人物和畫質，
  // 本來就會重複，所以「不重複退化」只量有在補的那兩種 profile，全 0 另外驗它真的什麼都不補。
  let variedDraws = 0;
  const zeroLeaks = [];
  let seed = 710000;
  for (const mode of ["normal", "diverse", "weird"]) {
    for (const era of ERAS) {
      for (const heats of [["activity"], ["tease"], ["flash"], ["sex"], ["tease", "flash", "sex"]]) {
        for (const cast of ["girl", "boy", "both"]) {
          for (const drawJob of [false, true]) {
            for (const countProfile of ["zero", "default", "max"]) {
              const settings = defaultSettings(data);
              settings.sceneMode = mode;
              settings.lockScene = mode !== "weird";
              settings.eras = [era];
              settings.heats = heats;
              settings.girl = cast !== "boy";
              settings.boy = cast !== "girl";
              settings.drawJob = drawJob;
              if (countProfile === "zero") settings.counts = { subject: 0, feature: 0, pose: 0, clothing: 0, env: 0 };
              if (countProfile === "max") settings.counts = { subject: 10, feature: 10, pose: 10, clothing: 10, env: 10 };
              for (let i = 0; i < 2; i += 1) {
                try {
                  const drawn = drawOne(lex, settings, new Set(), new Set(), mulberry32(seed), seed);
                  draws += 1;
                  seed += 1;
                  if (!drawn.positive.trim() || drawn.conflicts.length || drawn.shadowViolations.length) {
                    bad.push(`${mode}/${era}/${heats.join("+")}/${cast}/job=${drawJob}/${countProfile}: conflicts=${drawn.conflicts.length}, shadow=${drawn.shadowViolations.length}, POS=${drawn.positive}`);
                  }
                  if (countProfile === "zero") {
                    const leaked = ["feature", "pose", "clothing", "env"].flatMap((sec) => drawn.sections[sec] || []);
                    if (leaked.length) zeroLeaks.push(`${mode}/${era}/${heats.join("+")}/${cast}/job=${drawJob}: ${leaked.join("、")}`);
                  } else {
                    variedDraws += 1;
                    prompts.add(drawn.positive);
                  }
                  for (const section of Object.keys(unique)) {
                    for (const tag of drawn.sections[section] || []) unique[section].add(tag);
                  }
                } catch (error) {
                  bad.push(`${mode}/${era}/${heats.join("+")}/${cast}/job=${drawJob}/${countProfile}: ${error.stack || error}`);
                }
              }
            }
          }
        }
      }
    }
  }
  ok(`左側面板矩陣 ${draws} 張全部可抽且無 hard conflict`, bad.length === 0, bad.slice(0, 5).join("\n  "));
  ok("面板矩陣不重複退化（預設、最大兩種 profile）", prompts.size >= Math.floor(variedDraws * 0.99), `${prompts.size}/${variedDraws}`);
  ok("counts 全 0：每一種面板組合都只剩人物和畫質", zeroLeaks.length === 0, zeroLeaks.slice(0, 3).join("\n  "));
  const floors = { subject: 9, feature: 285, pose: 335, clothing: 305, env: 305 };
  for (const [section, floor] of Object.entries(floors)) {
    ok(`${section} 多樣性底線`, unique[section].size >= floor, `${unique[section].size} < ${floor}`);
  }
}
}

if (DRAW_PART !== "rest") {
// 每一個非 quality 詞都用自己的合法 heat/era/cast 單獨釘選，並跨三種 sceneMode。
// forcePin 或 reconcile 只要開始靜默吃 pin，這裡會直接列出詞與模式。
{
  const misses = [];
  // 2026-11-30 專案主：池子裡的牌一律進圖，場景規則只清引擎補的。以前放過的兩個字（淋浴時的只穿內衣、
  // 衣服底下的泳裝）現在也要寫出來。
  const SCENE_DROP = new Set();
  const BATH_SCENE = new Set(["showering", "bathing", "shared bathing", "bath", "bathtub", "bubble bath", "onsen", "ofuro", "bathhouse", "sauna", "shower (place)"]);
  let draws = 0;
  for (const mode of ["normal", "diverse", "weird"]) {
    // 分片時每個程序只走自己的詞。種子仍是 760000+index。
    for (let index = DRAW_SHARD; index < data.tags.length; index += DRAW_SHARDS) {
      const item = data.tags[index];
      if (item.section === "quality") continue;
      // HARD_BANNED 永遠不輸出（engine.js NEVER_DRAW），釘了也不給：反過來要確定沒出現。
      if (NEVER.has(item.tag)) {
        const seed = 760000 + index;
        const drawn = drawOne(lex, { ...defaultSettings(data), rating: "explicit", sceneMode: mode, girl: true, boy: true }, new Set([item.tag]), new Set(), mulberry32(seed), seed);
        draws += 1;
        const got = tagsOf(drawn);
        for (const tag of NEVER) if (got.has(tag)) misses.push(`${mode}/${item.tag} 應該永遠不出現，卻有 ${tag}: ${drawn.positive}`);
        continue;
      }
      const needs = new Set(item.needs || []);
      const settings = defaultSettings(data);
      settings.rating = "explicit";
      settings.sceneMode = mode;
      settings.lockScene = mode !== "weird";
      settings.heats = item.heat?.length ? [...item.heat] : ["tease", "flash", "sex"];
      const eras = (item.era || []).filter((era) => era !== "any");
      settings.eras = eras.length ? eras : ["modern"];
      settings.girl = item.gate === "female" || needs.has("female") || !needs.has("male");
      settings.boy = item.gate === "male" || needs.has("male");
      settings.drawJob = true;
      settings.counts = { subject: 10, feature: 10, pose: 10, clothing: 10, env: 10 };
      const seed = 760000 + index;
      const drawn = drawOne(lex, settings, new Set([item.tag]), new Set(), mulberry32(seed), seed, { trace: true });
      draws += 1;
      const got = tagsOf(drawn);
      // 場景說了算（engine.js reconcile 的註解）：洗澡、淋浴時沒有外衣，「衣服底下的泳裝」「只穿內衣」
      // 會被收尾拿掉，卡片上顯示「釘選未入」。只放過這兩個字、只在真的是浴場、而且 trace 寫著是收尾拿的。
      // 2026-10-26 測量、抱人、量陰莖進池後，diverse 的 swimsuit under clothes 抽到淋浴。
      const sceneDrop = SCENE_DROP.has(item.tag) && [...BATH_SCENE].some((t) => got.has(t))
        && drawn.trace.rejected.some((r) => r.tag === item.tag && r.reason === "reconcile");
      if (!got.has(item.tag) && !sceneDrop) misses.push(`${mode}/${item.tag}: ${drawn.positive}`);
    }
    if (DRAW_PART !== "heavy") {
      misses.push(...childMiss(mode));
      draws += 1;
    }
  }
  if (DRAW_PART === "heavy") {
    console.log("__SHARD__" + JSON.stringify({ misses, draws }));
    process.exit(0);
  }
  ok(`單 pin authority（${draws} 張）`, misses.length === 0, misses.slice(0, 10).join("\n  "));
}
}

if (DRAW_PART !== "heavy") {
// 代表性的跨 section 合法組合。這些不是反射 engine 內部表格，而是使用者會在左欄
// 實際做出的 pin 組合；兩個字都必須留下。
{
  const pairs = [
    ["beach", "beach umbrella"],
    ["pool", "innertube"],
    ["nurse", "hospital"],
    ["cooking", "kitchen"],
    ["bikini", "beach"],
    // production 的消防員場地契約是 street/city/cityscape；詞庫沒有 fire station。
    ["firefighter", "street"],
    ["tennis", "tennis court"],
    ["bathing", "onsen"],
    ["detective", "office"],
    ["head out of frame", "skirt"],
  ];
  const misses = [];
  for (const mode of ["normal", "diverse", "weird"]) {
    for (let i = 0; i < pairs.length; i += 1) {
      const [a, b] = pairs[i];
      const settings = defaultSettings(data);
      settings.rating = "explicit";
      settings.sceneMode = mode;
      settings.lockScene = mode !== "weird";
      settings.eras = ["modern", "edo"];
      settings.heats = ["activity", "tease", "flash", "sex"];
      settings.girl = true;
      settings.boy = true;
      const seed = 810000 + i;
      const drawn = drawOne(lex, settings, new Set([a, b]), new Set(), mulberry32(seed), seed);
      const tags = tagsOf(drawn);
      if (!tags.has(a) || !tags.has(b)) misses.push(`${mode}/${a}+${b}: ${drawn.positive}`);
    }
  }
  ok(`合法 pairwise pins（${pairs.length * 3} 張）`, misses.length === 0, misses.join("\n  "));
}

// pin 的構圖要求高於 mustDraw。要求無臉構圖又要求臉部 group 時，不能為了湊數塞入
// 矛盾 tag；mustReport 必須誠實回報 shortfall。
{
  const settings = defaultSettings(data);
  settings.heats = ["tease"];
  settings.mustDraw = { "feature:face": 1 };
  const drawn = drawOne(lex, settings, new Set(["head out of frame"]), new Set(), mulberry32(830001), 830001);
  const report = drawn.mustReport.find((row) => row.key === "feature:face");
  ok("pin×mustDraw 衝突不硬湊", tagsOf(drawn).has("head out of frame") && report?.got === 0 && report.want === 1,
    `report=${JSON.stringify(report)} POS=${drawn.positive}`);
}
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nok");
