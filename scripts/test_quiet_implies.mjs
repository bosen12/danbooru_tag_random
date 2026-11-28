#!/usr/bin/env node
/**
 * 附帶的相關度審查（2026-11-29）：scripts/implies_review.json 套進詞庫，以及引擎的「只管規則、不出字」（quiet）。
 * 幾秒。Failures print and exit 1.
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { applyPin, defaultSettings, drawOne, indexLexicon, mulberry32, quietTags } from "../web/engine.js";
import { formatTraceReason } from "../web/trace-copy.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const raw = readFileSync(join(ROOT, "web/lexicon.json"), "utf8");
const data = JSON.parse(raw);
const review = JSON.parse(readFileSync(join(ROOT, "scripts/implies_review.json"), "utf8"));
const byTag = new Map(data.tags.map((t) => [t.tag, t]));

let failed = 0;
function ok(name, cond, detail) {
  if (!cond) {
    failed += 1;
    console.error(`FAIL ${name}${detail ? "\n  " + detail : ""}`);
  } else console.log(`ok   ${name}`);
}

// ---------- 詞庫：審查結果有套進去
const labels = { wrong: 0, quiet: 0, keep: 0 };
for (const r of review) labels[r.label] += 1;
ok("審查檔：每筆都是 wrong／quiet／keep", review.every((r) => r.label in labels), JSON.stringify(labels));
const wrongLeft = review.filter((r) => r.label === "wrong" && (byTag.get(r.child)?.[r.kind || "implies"] || []).includes(r.parent));
ok("wrong 的附帶都拿掉了", wrongLeft.length === 0, wrongLeft.slice(0, 5).map((r) => `${r.child} -> ${r.parent}`).join("、"));
const quietMiss = review.filter((r) => r.label === "quiet" && !(byTag.get(r.child)?.quiet || []).includes(r.parent));
ok("quiet 的都寫進 quiet 欄", quietMiss.length === 0, quietMiss.slice(0, 5).map((r) => `${r.child} -> ${r.parent}`).join("、"));
const strayQuiet = data.tags.filter((t) => (t.quiet || []).some((b) => !(t.implies || []).includes(b) && !(t.bind || []).includes(b)));
ok("quiet 欄只放自己附帶的字（規則照留）", strayQuiet.length === 0, strayQuiet.slice(0, 5).map((t) => t.tag).join("、"));
const insteadMiss = review.filter((r) => r.label === "wrong" && (r.instead || []).some((x) => !(byTag.get(r.child)?.implies || []).includes(x)));
ok("wrong 的替代父項接上了", insteadMiss.length === 0, insteadMiss.slice(0, 5).map((r) => r.child).join("、"));
const reviewed = new Set(review.map((r) => `${r.child}\0${r.parent}`));
ok("審查檔沒有重複的邊", reviewed.size === review.length);

// ---------- 引擎：用一份改過的詞庫驗機制（不依賴審查結果）
function lexWith(patch) {
  const d = JSON.parse(raw);
  for (const t of d.tags) {
    delete t.quiet;
    if (patch[t.tag]) t.quiet = patch[t.tag];
  }
  return { d, lex: indexLexicon(d) };
}
const { d: fake, lex: fl } = lexWith({ fellatio: ["sex"], oral: ["sex"], "cowgirl position": ["sitting"], "side ponytail": ["ponytail"] });
const s = defaultSettings(fake);
s.girl = true;
s.boy = true;
s.heats = ["tease", "flash", "sex"];
const pinAll = (lex, tags) => tags.reduce((p, t) => applyPin(lex, p, new Set(), t).pinned, new Set());
const draw = (lex, pins, seed, opts) => drawOne(lex, s, pins, new Set(), mulberry32(seed), seed, opts);
const words = (d) => d.positive.split(", ");

{
  // 2026-11-29 專案主「性交可以不跟」：不出字的附帶不進合成池，抽的時候引擎照樣放進規則。
  const pins = pinAll(fl, ["fellatio"]);
  ok("合成池：釘口交，性交不跟進池子", !pins.has("sex") && pins.has("fellatio"), [...pins].join(", "));
  ok("合成池：自己先釘了性交再釘口交，性交留著", pinAll(fl, ["sex", "fellatio"]).has("sex"));
  ok("合成池：別張牌照常附帶性交（陰道插入）就照樣跟", pinAll(fl, ["vaginal"]).has("sex"));
  const st = pinAll(fl, ["standing", "cowgirl position"]);
  ok("合成池：騎乘位的坐著不跟進，但先釘的站著照樣讓位", !st.has("sitting") && !st.has("standing") && st.has("cowgirl position"), [...st].join(", "));
  const d = draw(fl, pins, 5, { trace: true });
  ok("機制：性交沒寫進提示詞", !words(d).includes("sex"), d.positive);
  ok("機制：回傳 quiet 列出性交", (d.quiet || []).includes("sex"), JSON.stringify(d.quiet));
  const ev = (d.trace?.rejected || []).find((e) => e.tag === "sex");
  ok("機制：trace 記成 quiet、標出是誰附帶的", ev?.reason === "quiet" && (ev.related || []).includes("fellatio"), JSON.stringify(ev));
  ok("機制：trace 的說明文字", /沒寫進提示詞/.test(formatTraceReason(ev || {}, {})));
  ok("機制：口交本身照寫", words(d).includes("fellatio"));
}
{
  const d = draw(fl, pinAll(fl, ["fellatio", "vaginal"]), 5);
  ok("機制：另一張牌照常附帶性交（陰道插入）就照寫", words(d).includes("sex"), d.positive);
}
{
  const d = draw(fl, pinAll(fl, ["sitting", "side ponytail"]), 7);
  ok("機制：自己釘的坐著照寫", words(d).includes("sitting"), d.positive);
  ok("機制：側馬尾的馬尾不出字", !words(d).includes("ponytail") && (d.quiet || []).includes("ponytail"), d.positive);
}
{
  // 坐著沒出字，但照樣佔住姿勢那一格：200 張都不會再抽站著、躺著、跪著。
  const pins = pinAll(fl, ["cowgirl position"]);
  let other = 0;
  for (let i = 0; i < 200; i++) {
    const w = words(draw(fl, pins, 2000 + i));
    if (w.some((t) => t === "standing" || t === "lying" || t === "kneeling" || t === "on side")) other += 1;
  }
  ok("機制：騎乘位的坐著不出字也照樣佔格（200 張沒有站著、躺著、跪著）", other === 0, `${other}/200`);
}
{
  const lex = fl;
  const t = quietTags(lex, new Set(["fellatio", "oral", "sex"]), new Set());
  ok("quietTags：只有安靜附帶者 → 拿掉", t.has("sex") && t.size === 1);
  ok("quietTags：沒有附帶者就不動", quietTags(lex, new Set(["sex"]), new Set()).size === 0);
  ok("quietTags：使用者自己釘的、沒被安靜帶進來的照留", quietTags(lex, new Set(["sex", "fellatio"]), new Set(["sex"])).size === 0);
  ok("quietTags：被釘的安靜附帶者帶進來的照拿掉", quietTags(lex, new Set(["sex", "fellatio"]), new Set(["sex", "fellatio"])).has("sex"));
}
{
  // 沒有 quiet 欄的詞庫：跟以前一模一樣（同種子同結果、沒有 quiet）。
  const { lex: plain } = lexWith({});
  let same = 0;
  for (let i = 0; i < 40; i++) {
    const a = draw(plain, pinAll(plain, ["fellatio"]), 3000 + i);
    if ((a.quiet || []).length === 0 && words(a).includes("sex")) same += 1;
  }
  ok("沒有 quiet 欄時照舊寫出附帶的字", same === 40, `${same}/40`);
}

// ---------- 真詞庫：審成 quiet 的邊，單釘子項時父項不出字（除非別張牌照常附帶它）
{
  const lex = indexLexicon(data);
  const quietRows = review.filter((r) => r.label === "quiet" && byTag.has(r.child));
  let bad = [];
  let tried = 0;
  for (const [i, r] of quietRows.entries()) {
    if (i % 7) continue; // 抽樣，約七分之一
    const pins = pinAll(lex, [r.child]);
    if (!pins.has(r.child)) continue;
    const d = draw(lex, pins, 4000 + i);
    tried += 1;
    const w = new Set(words(d));
    if (!w.has(r.parent)) continue;
    const loud = [...w].some((t) => {
      const it = lex.byTag.get(t);
      return t !== r.parent && it && !(it.quiet || []).includes(r.parent) && ((it.implies || []).includes(r.parent) || (it.bind || []).includes(r.parent));
    });
    if (!loud) bad.push(`${r.child} -> ${r.parent}`);
  }
  ok(`真詞庫：quiet 的父項不出字（抽 ${tried} 條）`, bad.length === 0 && tried > 10, bad.slice(0, 5).join("、"));
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nok");
