#!/usr/bin/env node
/**
 * 附帶照 Danbooru 共現審過（2026-11-29，scripts/implies_review.json）：
 * - wrong（意思錯，或室內室外都行的場地）、drop（不相關）：附帶拿掉，被帶的字變成普通的牌，要就自己釘。
 * - keep：照舊，包括很少一起標、但 A 本身就是 B 的（騎乘位 → 坐著、車內 → 室內）。
 * 室內室外都行的場地照 Danbooru 的比例擲（詞庫 outShare 欄）。幾秒。Failures print and exit 1.
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { applyPin, autoBannedFromPins, contradictions, defaultSettings, drawOne, indexLexicon, mulberry32, ratingBlocked } from "../web/engine.js";
import { HARD_BAN } from "../web/rules/hardban.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(readFileSync(join(ROOT, "web/lexicon.json"), "utf8"));
const review = JSON.parse(readFileSync(join(ROOT, "scripts/implies_review.json"), "utf8"));
const lex = indexLexicon(data);
const byTag = new Map(data.tags.map((t) => [t.tag, t]));

let failed = 0;
function ok(name, cond, detail) {
  if (!cond) {
    failed += 1;
    console.error(`FAIL ${name}${detail ? "\n  " + detail : ""}`);
  } else console.log(`ok   ${name}`);
}

// ---------- 審查結果有套進詞庫
const labels = { wrong: 0, free: 0, drop: 0, keep: 0 };
for (const r of review) if (r.label in labels) labels[r.label] += 1;
ok("審查檔：每筆都是 wrong／free／drop／keep", review.every((r) => r.label in labels), JSON.stringify(labels));
const edge = (r) => (byTag.get(r.child)?.[r.kind || "implies"] || []).includes(r.parent);
const left = review.filter((r) => r.label !== "keep" && edge(r));
ok("wrong、free、drop 的附帶都拿掉了", left.length === 0, left.slice(0, 5).map((r) => `${r.child} -> ${r.parent}`).join("、"));
const lost = review.filter((r) => r.label === "keep" && byTag.has(r.child) && !edge(r));
ok("keep 的附帶都還在", lost.length === 0, lost.slice(0, 5).map((r) => `${r.child} -> ${r.parent}`).join("、"));
const instead = review.filter((r) => (r.instead || []).some((x) => !(byTag.get(r.child)?.implies || []).includes(x)));
ok("替代父項接上了（匕首 → 刀）", instead.length === 0, instead.slice(0, 5).map((r) => r.child).join("、"));
ok("詞庫沒有 quiet 欄（不出字那套拿掉了）", !data.tags.some((t) => "quiet" in t));
ok("審查檔沒有重複的邊", new Set(review.map((r) => `${r.child}\0${r.parent}`)).size === review.length);

// ---------- 合成池：不相關的不帶進來，自己釘就是普通的牌
const pinAll = (tags) => tags.reduce((p, t) => applyPin(lex, p, new Set(), t).pinned, new Set());
const s = defaultSettings(data);
s.girl = true;
s.boy = true;
s.heats = ["tease", "flash", "sex"];
const draw = (pins, seed, extra = {}) => drawOne(lex, { ...s, ...extra }, pins, new Set(), mulberry32(seed), seed);
const words = (d) => new Set(d.positive.split(", "));

ok("釘口交：池裡只有口交、口部愛撫", [...pinAll(["fellatio"])].join(",") === "fellatio,oral", [...pinAll(["fellatio"])].join(", "));
ok("釘側馬尾：不帶馬尾", !pinAll(["side ponytail"]).has("ponytail"));
for (const order of [["fellatio", "sex"], ["sex", "fellatio"], ["side ponytail", "ponytail"], ["basketball court", "outdoors"]]) {
  const pins = pinAll(order);
  const want = order[order[0] === "sex" || order[0] === "outdoors" ? 0 : 1];
  let n = 0;
  for (let i = 0; i < 20; i++) if (words(draw(pins, 5000 + i)).has(want)) n += 1;
  ok(`自己釘的就是普通的牌：${order.join(" → ")}，池裡有、20 張都寫 ${want}`, pins.has(want) && n === 20, `${n}/20`);
}
ok("真的相關的照常帶：車內 → 室內、背後位 → 趴跪", pinAll(["car interior"]).has("indoors") && pinAll(["doggystyle"]).has("all fours"));
// 騎乘位類照 Danbooru 定義是跨坐（100% 一起標），不是坐著；鎖頸體位帶折疊體位（89%）。
ok("騎乘位帶跨坐、不帶坐著", [...pinAll(["cowgirl position"])].sort().join(",") === "cowgirl position,sex,straddling", [...pinAll(["cowgirl position"])].join(", "));
ok("鎖頸體位帶折疊體位、不帶站著", [...pinAll(["full nelson"])].sort().join(",") === "folded,full nelson,sex", [...pinAll(["full nelson"])].join(", "));
// 保留格（blocks）：不是互斥。引擎不再隨機補那一格，使用者自己釘的照常並存。
ok("跨坐保留身體姿勢格，但不跟坐著互斥", (byTag.get("straddling")?.blocks || []).includes("body_pose") && !(byTag.get("straddling")?.mutexExtra || []).includes("body_pose"));
const occ = review.filter((r) => (r.occupy || []).some((g) => g !== byTag.get(r.child)?.mutex && !(byTag.get(r.child)?.blocks || []).includes(g)));
ok("拿掉附帶、改成保留格的牌都保留上了（珍珠丁褲保留下身內衣格）", occ.length === 0, occ.slice(0, 5).map((r) => r.child).join("、"));
ok("詞庫沒有把保留格放進互斥欄", !data.tags.some((t) => (t.blocks || []).some((g) => (t.mutexExtra || []).includes(g))));
ok("珍珠丁褲不帶丁字褲", [...pinAll(["pearl thong"])].join(",") === "pearl thong");
// 親戚（kin）：附帶拿掉的兩張照舊不互斥。拿掉的邊全部記成親戚，互斥跟改之前一樣。
// 親戚只給「不相關」（drop，同一個東西的籠統版和具體版）和標了 coexist 的（不同東西、但畫面上可以同時有）；
// 意思錯的（wrong）是兩個不同東西，同一格照一般互斥（手套和沒戴手套、及膝襪和過膝長襪）。
const kinOk = (r) => r.label === "drop" || r.coexist;
const kinMiss = review.filter((r) => kinOk(r) && byTag.has(r.child) && !(byTag.get(r.child).kin || []).includes(r.parent));
const kinExtra = review.filter((r) => !kinOk(r) && byTag.has(r.child) && (byTag.get(r.child).kin || []).includes(r.parent));
ok("意思錯、又不能並存的不記親戚（照一般互斥）", kinExtra.length === 0, kinExtra.slice(0, 5).map((r) => `${r.child} -> ${r.parent}`).join("、"));
for (const [a, b] of [["gloves", "no gloves"], ["kneehighs", "over-kneehighs"], ["sweater", "brown sweater vest"], ["simple background", "grid background"]]) {
  ok(`意思錯的同格牌照互斥：釘${a}再釘${b}，前面那張讓位`, !pinAll([a, b]).has(a) && pinAll([a, b]).has(b), [...pinAll([a, b])].join(", "));
}
ok("不相關、標了可並存的都記成親戚（照舊不互斥）", kinMiss.length === 0, kinMiss.slice(0, 5).map((r) => `${r.child} -> ${r.parent}`).join("、"));
// 使用者自己釘的同格牌：兩個順序都並存、都寫
// （保留格：鎖頸體位＋站著、騎乘位＋坐著、珍珠丁褲＋丁字褲；親戚：側馬尾＋馬尾、哥布林＋怪物男、分離領＋項圈）。
for (const pair of [["full nelson", "standing"], ["cowgirl position", "sitting"], ["pearl thong", "thong"], ["jack-o' challenge", "kneeling"],
  ["side ponytail", "ponytail"], ["goblin", "monster boy"], ["lace-trimmed collar", "collar"], ["light smile", "smile"], ["water slide", "pool"]]) {
  for (const order of [pair, [...pair].reverse()]) {
    const pins = pinAll(order);
    let n = 0;
    for (let i = 0; i < 20; i++) {
      const w = words(draw(pins, 5600 + i, { heats: ["sex"] }));
      if ([...pins].every((t) => w.has(t))) n += 1;
    }
    ok(`自己釘的同格牌並存：${order.join(" → ")}，池裡都在、20 張都寫`, order.every((t) => pins.has(t)) && n === 20, `${[...pins].join(", ")}；${n}/20`);
  }
}

// ---------- 不打架：真的相關的照常帶，體位不會配上別的身體姿勢
{
  const POST = ["standing", "lying", "kneeling", "on side", "on stomach", "all fours", "on back"];
  let bad = 0;
  for (const act of ["cowgirl position", "reverse cowgirl position", "girl on top", "upright straddle", "jack-o' challenge", "full nelson"]) {
    const pins = pinAll([act]);
    for (let i = 0; i < 50; i++) if (POST.some((t) => words(draw(pins, 6000 + i, { heats: ["sex"] })).has(t))) bad += 1;
  }
  ok("騎乘位類、傑克O挑戰、鎖頸體位 300 張沒有配上站著、躺著、跪著", bad === 0, `${bad}/300`);
}

// ---------- 室內室外都行的場地：照 Danbooru 比例擲，自己釘的照釘的
{
  const side = (tags, seed0) => {
    let inn = 0;
    let out = 0;
    for (let i = 0; i < 200; i++) {
      const w = words(draw(pinAll(tags), seed0 + i));
      if (w.has("indoors") || w.has("interior")) inn += 1;
      if (w.has("outdoors")) out += 1;
    }
    return { inn, out };
  };
  const onsen = side(["onsen"], 7000);
  ok("溫泉多半在室外（Danbooru 92%）", onsen.out >= 160, JSON.stringify(onsen));
  const castle = side(["castle"], 7200);
  ok("城堡多半在室外（Danbooru 95%）", castle.out >= 170, JSON.stringify(castle));
  const ryokan = side(["ryokan"], 7400);
  ok("旅館多半在室內（Danbooru 94%）", ryokan.inn >= 170, JSON.stringify(ryokan));
  const pinned = side(["onsen", "indoors"], 7600);
  ok("釘了溫泉＋室內就是室內", pinned.inn === 200 && pinned.out === 0, JSON.stringify(pinned));
  // 這 29 個場地各抽 40 張，沒有室內外、場地自相矛盾。
  const free = review.filter((r) => r.label === "free").map((r) => r.child);
  let clash = 0;
  for (const p of free) for (let i = 0; i < 40; i++) {
    const d = draw(pinAll([p]), 8000 + i, { boy: false });
    if (contradictions(lex, d.positive.split(", ")).length) clash += 1;
  }
  ok(`室內室外都行的場地（${free.length} 個 × 40 張）沒有自相矛盾`, free.length >= 20 && clash === 0, `${clash}`);
}

// ---------- 鎖場景做菜一定在廚房（旅館不綁室內之後，以前會被先抽到的室外擋掉）
{
  let miss = 0;
  for (const boy of [false, true]) {
    const sc = { ...defaultSettings(data), girl: true, boy, heats: ["sex"], eras: ["modern"], sceneMode: "normal", lockScene: true };
    for (let i = 0; i < 100; i++) {
      const w = words(drawOne(lex, sc, pinAll(["cooking"]), new Set(), mulberry32(430000 + i), 430000 + i));
      if (!w.has("cooking") || !w.has("kitchen")) miss += 1; // 做菜自己被刪掉也算失敗（GPT Sol 審查）
    }
  }
  ok("鎖場景＋做菜：200 張都在廚房", miss === 0, `${miss}/200`);
}

// ---------- GPT Sol 審查（2026-11-29）抓到的，修好後鎖住
{
  // 1) 拿掉附帶的每一對，兩種順序自己釘：池裡都在（附帶帶進來的第三張牌讓路，不擠掉使用者的牌）。
  const removed = review.filter((r) => kinOk(r) && byTag.has(r.child) && byTag.has(r.parent));
  const lostPool = [];
  for (const r of removed) for (const o of [[r.child, r.parent], [r.parent, r.child]]) {
    const p = pinAll(o);
    if (!p.has(o[0]) || !p.has(o[1])) lostPool.push(o.join(" → "));
  }
  ok(`親戚 ${removed.length} 對，兩種順序自己釘都不擠掉`, lostPool.length === 0, lostPool.slice(0, 5).join("、"));
  for (const o of [["ponytail", "drill ponytail"], ["bodysuit", "fishnet bodysuit"]]) {
    const p = pinAll(o);
    let n = 0;
    for (let i = 0; i < 10; i++) if (o.every((t) => words(draw(p, 9100 + i)).has(t))) n += 1;
    ok(`附帶讓路：${o.join(" → ")}，10 張都寫兩張`, n === 10, `${[...p].join(", ")}；${n}/10`);
  }
  // 2) 保留格看場上那張牌在不在（不記狀態）：跟順序無關、親戚不能繞過保留格。
  const both = (tags) => {
    const st = { relatedFill: { on: true, dots: 2, max: 3, tags }, heats: ["flash", "sex"] };
    let n = 0;
    for (let i = 0; i < 30; i++) {
      const w = words(draw(new Set(), 430000 + i, st));
      if (w.has("sitting") && w.has("straddling")) n += 1;
    }
    return n;
  };
  ok("保留格跟順序無關：補相關牌 坐著→跨坐、跨坐→坐著 結果一樣", both(["sitting", "straddling"]) === both(["straddling", "sitting"]));
  let uw = 0;
  let pt = 0;
  let fp = 0;
  for (let i = 0; i < 60; i++) {
    const w1 = words(draw(pinAll(["underwater"]), 9200 + i));
    if (w1.has("indoors") || w1.has("outdoors") || w1.has("interior")) uw += 1;
    const w2 = words(draw(pinAll(["pearl thong"]), 9200 + i));
    if ([...w2].some((t) => t !== "pearl thong" && byTag.get(t)?.mutex === "underwear_bottom")) pt += 1;
    const w3 = words(draw(pinAll(["face in pillow"]), 9200 + i));
    if (["standing", "sitting", "kneeling", "lying", "all fours", "on back", "on side"].some((t) => w3.has(t))) fp += 1;
  }
  ok("水下保留室內外格：60 張都不寫室內外（Danbooru 八成以上兩邊都沒標）", uw === 0, `${uw}/60`);
  ok("珍珠丁褲保留下身內衣格：60 張不另外補（親戚不能繞過保留格）", pt === 0, `${pt}/60`);
  ok("臉埋枕頭保留身體姿勢格：60 張不另外補", fp === 0, `${fp}/60`);
  // 3) 鎖場景做菜換廚房：不刪補相關牌、必抽要來的室內外。
  const sc = { ...defaultSettings(data), girl: true, boy: false, heats: ["sex"], eras: ["modern"], sceneMode: "normal", lockScene: true };
  const r1 = words(drawOne(lex, { ...sc, relatedFill: { on: true, dots: 2, max: 3, tags: ["interior"] } }, pinAll(["cooking"]), new Set(), mulberry32(430000), 430000));
  ok("做菜換廚房不刪補相關牌要的室內空間", r1.has("interior") && r1.has("cooking"), [...r1].filter((t) => ["interior", "kitchen", "cooking"].includes(t)).join(","));
  const r2 = drawOne(lex, { ...sc, mustDraw: { "env:inout": 1 } }, pinAll(["cooking"]), new Set(), mulberry32(2), 2);
  ok("做菜換廚房不刪必抽的室內外", (r2.mustReport || []).every((m) => m.got >= m.want), JSON.stringify(r2.mustReport));
  // 4) 溫泉＋下雨：照比例擲到室內被擋、回退也不會補「室內空間」。
  let wet = 0;
  for (let i = 0; i < 100; i++) {
    const w = words(draw(pinAll(["onsen", "rain"]), i));
    if ((w.has("interior") || w.has("indoors")) && w.has("rain")) wet += 1;
  }
  ok("溫泉＋下雨 100 張沒有室內＋下雨", wet === 0, `${wet}/100`);
  // 5) 矛盾檢查跟順序無關。
  const c1 = contradictions(lex, ["drill ponytail", "drill hair", "ponytail"]).length;
  const c2 = contradictions(lex, ["drill hair", "drill ponytail", "ponytail"]).length;
  ok("矛盾檢查跟牌的順序無關", c1 === c2 && c1 > 0, `${c1} vs ${c2}`);
  // 6) 意思錯的父項不會從別條附帶繞回來（不相關的可以經由照常帶的附帶到，例：太空船內部 → 太空船 → 太空）。
  const back = review.filter((r) => r.label === "wrong" && byTag.has(r.child) && pinAll([r.child]).has(r.parent));
  ok("意思錯的父項不會從別條附帶繞回來", back.length === 0, back.map((r) => `${r.child} -> ${r.parent}`).join("、"));
  // 7) 場地比例在詞庫資料（outShare），不是寫死在引擎。
  ok("室內室外都行的場地都有 outShare", review.filter((r) => r.label === "free").every((r) => typeof byTag.get(r.child)?.outShare === "number"));
}

// ---------- GPT Sol 第二輪審查（2026-11-29）抓到的，修好後鎖住
{
  const sc = { ...defaultSettings(data), girl: true, boy: false, heats: ["sex"], eras: ["modern"], sceneMode: "normal", lockScene: true };
  // 1) 做菜換廚房：保住使用者要的室內空間，廚房也要進得來（同一側的 indoors 不算衝突，也不換掉它）。
  for (const [name, extra, seed] of [["補相關牌", { relatedFill: { on: true, dots: 2, max: 3, tags: ["interior"] } }, 430000], ["必抽室內外", { mustDraw: { "env:inout": 1 } }, 2]]) {
    const w = words(drawOne(lex, { ...sc, ...extra }, pinAll(["cooking"]), new Set(), mulberry32(seed), seed));
    ok(`${name}＋鎖場景做菜：做菜、廚房、室內空間三張都在`, w.has("cooking") && w.has("kitchen") && w.has("interior"), [...w].filter((t) => ["cooking", "kitchen", "interior", "indoors", "ryokan"].includes(t)).join(","));
  }
  // 2) 保留格的反向檢查看整格，不看最後一張；補相關牌、必抽是使用者要的，不受保留格擋。
  const got = (order) => {
    const pins = order.reduce((p, t) => applyPin(lex, p, new Set(), t, { keepMutex: true }).pinned, new Set());
    return words(draw(pins, 42, { pinMutex: false, relatedFill: { on: true, dots: 2, max: 3, tags: ["face in pillow"] } })).has("face in pillow");
  };
  ok("互斥關、兩張都釘：補相關牌的結果跟釘的順序無關", got(["standing", "on stomach"]) === got(["on stomach", "standing"]));
  const uw = drawOne(lex, { ...s, mustDraw: { "env:inout": 1 } }, pinAll(["underwater"]), new Set(), mulberry32(42), 42);
  ok("必抽不受保留格擋：水下＋必抽室內外照樣抽到", (uw.mustReport || []).every((m) => m.got >= m.want), JSON.stringify(uw.mustReport));
  // 3) 互斥關掉時附帶不讓路（本來就不擠掉任何牌）。
  const keep = ["ponytail", "drill ponytail"].reduce((p, t) => applyPin(lex, p, new Set(), t, { keepMutex: true }).pinned, new Set());
  ok("互斥關：馬尾＋鑽捲馬尾，鑽頭捲照樣帶進來", keep.has("drill hair") && keep.has("ponytail"), [...keep].join(", "));
  // 4) 親戚不是父子：只影響使用者釘的牌，引擎驗附帶、收尾不看。
  ok("親戚不算父子（引擎層）", !(byTag.get("bowing")?.implies || []).includes("standing") && (byTag.get("bowing")?.kin || []).includes("standing") && !contradictions(lex, ["bowing", "standing"]).length);
  // 5) 衝突提示也認 interior。
  ok("衝突提示：室內空間＋落葉", contradictions(lex, ["interior", "falling leaves"]).length > 0);
  // 6) 太空船內部不帶太空船、也不繞回太空；泳池可以是室內（先釘室內不被換掉）。
  ok("太空船內部只有自己", [...pinAll(["spacecraft interior"])].join(",") === "spacecraft interior", [...pinAll(["spacecraft interior"])].join(", "));
  ok("先釘室內再釘泳池，室內留著（室內泳池）", pinAll(["interior", "pool"]).has("interior"));
  ok("泳池照比例：多半室外", typeof byTag.get("pool")?.outShare === "number" && byTag.get("pool").outShare > 0.5);
}

// ---------- 釘一張，那張自己一定在池裡（2026-11-29 專案主：釘合作口交只剩口交 —— 附帶鏈上的口部愛撫
// 跟根牌同一個性行為格，把根牌自己擠掉；e38a0ae 以前就這樣）
{
  const lost = data.tags.filter((t) => !pinAll([t.tag]).has(t.tag));
  ok("整本詞庫單釘任何一張，那張自己都在池裡", lost.length === 0, lost.slice(0, 5).map((t) => t.tag).join("、"));
  // 同一類：同一張牌帶出來的附帶彼此不擠掉（高跟靴帶的靴子和高跟鞋都成立；e38a0ae 有 21 張會掉一個）。
  const dropped = data.tags.filter((t) => {
    const p = pinAll([t.tag]);
    return [...(t.implies || []), ...(t.bind || [])].some((d) => byTag.has(d) && !p.has(d));
  });
  ok("整本詞庫單釘任何一張，它直接帶的附帶都在池裡", dropped.length === 0, dropped.slice(0, 5).map((t) => t.tag).join("、"));
  // 附帶開關關掉（2026-11-29 專案主：「附帶的開關怎麼沒效果」）：釘牌只放點的那一張，抽的時候也不帶。
  const offPool = applyPin(lex, new Set(), new Set(), "sundress", { companions: false }).pinned;
  ok("附帶關：釘夏日洋裝只放它自己", [...offPool].join(",") === "sundress", [...offPool].join(", "));
  let offDress = 0;
  for (let i = 0; i < 10; i++) if (words(draw(offPool, 9500 + i, { pinCompanions: false })).has("dress")) offDress += 1;
  ok("附帶關：抽 10 張都不帶洋裝", offDress === 0, `${offDress}/10`);
  ok("附帶開：照常帶洋裝", pinAll(["sundress"]).has("dress"));
  const hb = words(draw(pinAll(["high heel boots"]), 9400));
  ok("高跟靴：靴子、高跟鞋都寫", hb.has("boots") && hb.has("high heels"), [...hb].filter((x) => /boot|heel/.test(x)).join(","));
  // 2026-11-29：直接把根牌交給引擎時，收尾也要保留由它帶入的兩張鞋牌。
  const directBoots = words(draw(new Set(["high heel boots"]), 9400));
  ok("直接釘高跟靴：靴子、高跟鞋都寫", directBoots.has("boots") && directBoots.has("high heels"));
  ok("同一張牌帶出來的兩個附帶不算打架", contradictions(lex, ["high heel boots", "boots", "high heels"]).length === 0);
  const pins = pinAll(["cooperative fellatio"]);
  // 2026-11-29：口部愛撫是合作口交自己的附帶，不能在疊印台上被誤報互斥。
  ok("釘合作口交：根牌和自己的附帶不算打架", contradictions(lex, [...pins], { pins: true }).length === 0);
  // 2026-11-30 專案主＋GPT Sol：澀谷和城市兩張都在池子裡，就是使用者要的（城市不會被澀谷帶進池子），不再報衝突。
  ok("澀谷、東京、城市都在池子裡不報同格衝突", !contradictions(lex, ["shibuya (tokyo)", "tokyo", "city"], { pins: true }).some(([group]) => group === "place"));
  ok("澀谷配不在同一條鏈的城市（紐約）仍互斥", contradictions(lex, ["shibuya (tokyo)", "new york city"], { pins: true }).some(([group]) => group === "place"));
  let n = 0;
  for (let i = 0; i < 20; i++) if (words(draw(pins, 9300 + i, { heats: ["sex"] })).has("cooperative fellatio")) n += 1;
  ok("釘合作口交：池裡有它、20 張都寫", pins.has("cooperative fellatio") && n === 20, `${[...pins].join(", ")}；${n}/20`);
}

// ---------- 補 Danbooru 幾乎必同標、卻沒寫的附帶（2026-11-29 專案主＋GPT Sol：只補會抽壞的）
{
  const slotWords = (g) => new Set(lex.mutexOf.get(g) || []);
  // 掀裙子不帶裙子時，下身那格會另抽長褲、短褲（200 次裡 44 次）。
  const clashes = (tag, group, bad, seed, n = 30, extra = {}) => {
    const pins = pinAll([tag]);
    let hit = 0;
    for (let i = 0; i < n; i++) {
      const w = words(draw(pins, seed + i, extra));
      if (bad.some((b) => w.has(b))) hit += 1;
    }
    return hit;
  };
  ok("掀裙子：帶裙子，下身不再另抽長褲、短褲", pinAll(["skirt lift"]).has("skirt") && clashes("skirt lift", "bottom", ["pants", "shorts", "jeans", "buruma"], 9600) === 0);
  ok("撥開泳裝：不再另抽比基尼、緊身衣、洋裝", clashes("swimsuit aside", "onepiece", ["bikini", "leotard", "dress", "bodysuit"], 9650) === 0);
  ok("拉下褲襪：不再另抽過膝襪", clashes("pantyhose pull", "legs", ["thighhighs", "kneehighs"], 9700) === 0);
  ok("手伸進內褲：不再另抽別款內褲", clashes("hand in panties", "underwear_bottom", [...slotWords("underwear_bottom")].filter((t) => t !== "panties" && !(byTag.get(t)?.implies || []).includes("panties")), 9750) === 0);
  ok("低綁長辮：帶長髮，不再寫成中長髮、短髮", clashes("low-braided long hair", "hair_length", ["medium hair", "short hair", "very short hair"], 9800) === 0);
  // 不收「沒穿著」的：未穿戴的裙子不帶裙子，下身照樣可以穿別的。
  ok("未穿戴的裙子：不帶裙子", !pinAll(["unworn skirt"]).has("skirt"));
  // 保留格：無袖襯衫不帶「無袖」（兩成同時有長袖），只擋抽牌另抽袖長；自己釘的長袖照寫。
  ok("無袖襯衫：保留袖長格、不帶字", (byTag.get("sleeveless shirt").blocks || []).includes("sleeve_len") && !pinAll(["sleeveless shirt"]).has("sleeveless"));
  ok("無袖襯衫：抽牌不另抽袖長", clashes("sleeveless shirt", "sleeve_len", [...slotWords("sleeve_len")], 9850, 60) === 0);
  const sl = pinAll(["sleeveless shirt", "long sleeves"]);
  let slW = 0;
  for (let i = 0; i < 10; i++) if (words(draw(sl, 9900 + i)).has("long sleeves")) slW += 1;
  ok("無袖襯衫＋自己釘長袖：兩張都留、長袖照寫", sl.has("sleeveless shirt") && sl.has("long sleeves") && slW === 10, `${slW}/10`);
  // 兜帽戴上不收（帶兜帽會收窄成中世紀、保留格會擋掉兜帽本身）：照舊，年代不變、釘兜帽時抽得到。
  ok("兜帽戴上：照舊沒有附帶、沒有保留格、年代照舊", !(byTag.get("hood up").implies || []).length && !(byTag.get("hood up").blocks || []).length && (byTag.get("hood up").era || []).includes("any"));
  // 款式要能跟動作牌並存，兩種順序都是：貝雷帽是一種帽子（親戚）、毛球毛帽是帽子的孫子（隔代父子）。
  for (const [x, a] of [["beret", "hat ribbon"], ["pom pom beanie", "hat bow"], ["black bikini", "swimsuit aside"], ["playboy bunny", "leotard aside"], ["knee boots", "thighhighs under boots"], ["very long hair", "low-braided long hair"], ["panties around thighs", "hand in panties"]]) {
    for (const order of [[x, a], [a, x]]) {
      const p = pinAll(order);
      ok(`款式和動作牌並存：${order.join(" → ")}`, p.has(x) && p.has(a), [...p].join(", "));
    }
  }
  ok("掀裙子＋長褲：意思衝突，照互斥擠掉", !pinAll(["pants", "skirt lift"]).has("pants"));
}

// ---------- hardban：附帶不能帶出永遠不抽的字
{
  const banned = new Set(HARD_BAN);
  const reach = [];
  for (const t of data.tags) {
    if (banned.has(t.tag)) continue;
    const seen = new Set();
    const q = [t.tag];
    while (q.length) {
      const it = byTag.get(q.pop());
      for (const d of [...(it?.implies || []), ...(it?.bind || [])]) if (!seen.has(d)) { seen.add(d); q.push(d); }
    }
    for (const d of seen) if (banned.has(d)) reach.push(`${t.tag} -> ${d}`);
  }
  ok("詞庫：沒有一張牌的附帶鏈帶到 hardban 的字", reach.length === 0, reach.slice(0, 5).join("、"));
  // 就算以後詞庫多了這種附帶，引擎也不寫出來（GPT Sol：drawOne 開頭只清釘選本身）。
  const bad = HARD_BAN.find((t) => byTag.has(t));
  const tweaked = JSON.parse(readFileSync(join(ROOT, "web/lexicon.json"), "utf8")); // 重讀：data 上有引擎的暫存（_rel 是 Set），複製會壞
  const host = tweaked.tags.find((t) => t.tag === "sundress");
  host.implies = [...(host.implies || []), bad];
  const lexBad = indexLexicon(tweaked);
  const out = drawOne(lexBad, s, new Set(["sundress"]), new Set(), mulberry32(9990), 9990).positive.split(", ");
  ok(`引擎：附帶帶到 hardban 的字（${bad}）也不寫`, out.includes("sundress") && !out.includes(bad), out.join(", "));
}

// ---------- 隔代同格：同一條附帶鏈上的祖先和子孫（2026-11-30 專案主＋GPT Sol）
// 兩張都釘：兩種順序都留著、都寫出、池子和抽完都不報衝突。只釘子孫：同格的隔代祖先照舊不寫。
{
  const gen = [];
  for (const it of data.tags) {
    const depth = new Map([[it.tag, 0]]);
    const q = [it.tag];
    while (q.length) {
      const t = q.shift();
      const x = byTag.get(t);
      for (const d of [...(x?.implies || []), ...(x?.bind || [])]) if (!depth.has(d)) { depth.set(d, depth.get(t) + 1); q.push(d); }
    }
    for (const [anc, dep] of depth) {
      const a = byTag.get(anc);
      if (dep >= 2 && a && a.mutex && a.mutex === it.mutex && !HARD_BAN.includes(anc) && !HARD_BAN.includes(it.tag)) gen.push([it.tag, anc]);
    }
  }
  // 名單變了就是詞庫多了新的隔代同格：看過再更新這個數字（2026-11-30：25 對，合作口交那條走副格不在內）。
  ok("隔代同格的對數（變了要看一下新的是哪幾對）", gen.length === 25, `${gen.length}：${gen.map((p) => p.join(" → ")).join("、")}`);
  const bad = [];
  for (const [kid, anc] of gen) {
    for (const order of [[kid, anc], [anc, kid]]) {
      const pins = pinAll(order);
      const w = words(draw(pins, 9600));
      const clash = (list) => list.some(([, a, b]) => [a, b].includes(kid) && [a, b].includes(anc));
      if (!pins.has(kid) || !pins.has(anc)) bad.push(`${order.join(" → ")}：池子少一張`);
      else if (!w.has(kid) || !w.has(anc)) bad.push(`${order.join(" → ")}：提示詞少一張`);
      else if (clash(contradictions(lex, [...pins], { pins: true })) || clash(draw(pins, 9600).conflicts)) bad.push(`${order.join(" → ")}：報衝突`);
    }
    if (words(draw(pinAll([kid]), 9601)).has(anc)) bad.push(`只釘 ${kid} 卻寫了 ${anc}`);
  }
  ok("隔代同格兩種順序都留著、都寫出、不報衝突；只釘子孫不寫祖先", bad.length === 0, bad.slice(0, 6).join("、"));
  const nyc = pinAll(["shibuya (tokyo)", "city", "new york city"]);
  ok("第三張不在同一條鏈的照常擠：澀谷＋城市再釘紐約，澀谷下去", !nyc.has("shibuya (tokyo)") && nyc.has("city") && nyc.has("new york city"), [...nyc].join(", "));
  const hats = pinAll(["pom pom beanie", "hat", "beret"]);
  ok("絨球毛帽＋帽子再釘貝雷帽：絨球毛帽下去，帽子（貝雷帽的親戚）留著", !hats.has("pom pom beanie") && hats.has("hat") && hats.has("beret"), [...hats].join(", "));
  const tokyoFirst = pinAll(["tokyo", "shibuya (tokyo)"]);
  ok("先釘東京（帶城市）再釘澀谷：東京直接帶的城市留著", tokyoFirst.has("city") && tokyoFirst.has("shibuya (tokyo)"), [...tokyoFirst].join(", "));
  const auto = autoBannedFromPins(lex, pinAll(["shibuya (tokyo)"]));
  ok("只釘澀谷：隨機補牌照舊不補城市", auto.has("city"));
  const off = pinAll(["pom pom beanie"]);
  const offHat = applyPin(lex, off, new Set(), "hat", { companions: false }).pinned;
  ok("附帶關掉也一樣：絨球毛帽、帽子都留", offHat.has("pom pom beanie") && offHat.has("hat"), [...offHat].join(", "));
}

// ---------- 2026-11-30 Astra 審查 #1、#2
{
  // #1 分級擋掉的附帶不從附帶鏈寫回來（全年齡 38 條、敏感 32 條根牌合法、直接附帶被擋）。
  const leaks = [];
  for (const rating of ["general", "sensitive"]) {
    const rs = { ...s, rating };
    for (const it of data.tags) {
      if (ratingBlocked(it, rating)) continue;
      for (const d of [...(it.implies || []), ...(it.bind || [])]) {
        if (!byTag.has(d) || !ratingBlocked(byTag.get(d), rating)) continue;
        if (words(draw(new Set([it.tag]), 3, rs)).has(d)) leaks.push(`${rating}: ${it.tag} → ${d}`);
      }
    }
  }
  ok("分級擋掉的附帶不寫回（全年齡釘黑項圈不出項圈）", leaks.length === 0, leaks.slice(0, 5).join("、"));
  // #2 室內外讓路只管引擎要補的：池子裡的室內照寫（互斥關、附帶開關兩種、三種放牌順序）。
  const zero = { subject: 0, feature: 0, pose: 0, clothing: 0, env: 0 };
  const miss = [];
  for (const companions of [false, true]) {
    for (const order of [["cafe", "indoors", "outdoors"], ["cafe", "outdoors", "indoors"], ["outdoors", "cafe", "indoors"]]) {
      const pool = order.reduce((p, t) => applyPin(lex, p, new Set(), t, { keepMutex: true, companions }).pinned, new Set());
      const w = words(draw(pool, 1, { pinMutex: false, pinCompanions: companions, counts: zero }));
      for (const t of pool) if (!w.has(t)) miss.push(`附帶${companions ? "開" : "關"} ${order.join("→")}：少 ${t}`);
    }
  }
  ok("互斥關：咖啡廳＋室內＋室外，池子裡三張都寫", miss.length === 0, miss.join("、"));
  const outCafe = pinAll(["outdoors", "cafe"]);
  const onlyOut = words(draw(outCafe, 1, { counts: zero }));
  ok("先釘室外再釘咖啡廳：室內不進池子、也不寫（讓路照舊）", !outCafe.has("indoors") && !onlyOut.has("indoors"), [...outCafe].join(", "));
}

// ---------- 顏色／花紋 × 款式是同一件（2026-11-30 專案主：西裝上衣和夾克顏色、帽子和帽子顏色…）
// merge_lexicon.py 的 apply_attr_kin 寫成親戚：自己一起釘都留都寫；兩個顏色、不同種東西、沒穿的照舊互斥；
// 那一格照舊只佔一件，隨機補牌不多補。
{
  const same = [["suit jacket", "black jacket"], ["beret", "black headwear"], ["top hat", "black hat"], ["sundress", "white dress"],
    ["pleated skirt", "miniskirt"], ["black bikini", "string bikini"], ["knee boots", "brown footwear"], ["black jacket", "striped jacket"],
    ["fur coat", "black coat"], ["pencil skirt", "black skirt"]];
  const miss = [];
  for (const [a, b] of same) {
    for (const order of [[a, b], [b, a]]) {
      const pool = pinAll(order);
      const w = words(draw(pool, 11));
      if (!pool.has(a) || !pool.has(b) || !w.has(a) || !w.has(b)) miss.push(order.join(" → "));
    }
  }
  ok("顏色＋款式（西裝上衣＋黑夾克、貝雷帽＋黑色頭飾…）兩種順序都留、都寫", miss.length === 0, miss.join("、"));
  const still = [["black jacket", "white jacket"], ["black jacket", "fur coat"], ["black hat", "hair ornament"],
    ["torn shirt", "no shirt"], ["white dress", "school uniform"], ["brown suit", "one-piece swimsuit"]];
  const leaked = still.filter(([a, b]) => { const p = pinAll([a, b]); return p.has(a) && p.has(b); });
  ok("兩個顏色、不同種東西、沒穿的、swimsuit 不算 suit：照舊互斥", leaked.length === 0, leaked.map((x) => x.join(" + ")).join("、"));
  let extra = 0;
  for (let i = 0; i < 60; i++) {
    const w = [...words(draw(new Set(["suit jacket"]), 700 + i))];
    if (w.some((t) => /^(black|white|blue|red|grey|brown|green|pink|purple) jacket$/.test(t))) extra++;
  }
  ok("只釘西裝上衣：隨機補牌不在外套格多補一件顏色夾克（60 次）", extra === 0, `${extra}/60`);
  // 只看衣著：姿勢那邊本來就有「拿著法杖 ~ 拿著武器」這種親戚，跟這條無關。
  const notWorn = data.tags.filter((t) => t.section === "clothing" && (t.kin || []).some((k) => /^(no |holding |unworn )/.test(k)));
  ok("衣著的親戚裡沒有「沒穿／拿著」的牌", notWorn.length === 0, notWorn.slice(0, 5).map((t) => t.tag).join("、"));
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nok");
