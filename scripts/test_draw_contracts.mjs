#!/usr/bin/env node
/**
 * 兩件 test_engine 沒在守的契約：
 *
 * 1. **reconcile() 之後的孤兒。** allow() 裡有一整批「道具要有前提」的規則
 *    （麥克風要有人唱歌、聽診器要有護士、安全帽要有工人）。那些擋在候選階段，
 *    但最終 POS 是 reconcile() 之後才定案的 —— 前提若被事後刪掉，道具就變孤兒，
 *    候選 gate 完全不知情。
 *
 * 2. **每個時代都要有地方做那件事。**「活動 X 在時代 E 抽得到，卻連一個
 *    時代 E 的場地都排不進去」是結構性的洞：開了 lockScene 會把活動整個刪掉，
 *    沒開就畫出一張沒有場地的圖。這條不列舉「drinking 應該要有柱廊」那種答案
 *    （那才是從實作反射），只寫下不變式本身，兩邊的資料都從 production 讀。
 *
 * 3. **設定的邊界值。** drawOne() 拿到全零／NaN／負數／Infinity 的權重時不該爆，
 *    也不該吐出空的或含 NaN 的 POS。真正的護欄是 sanitizeSettings()，這裡守的是
 *    「它確實擋住了」。
 *
 * 前提清單是**人工維護**的，刻意不從 engine.js 反射 —— 從實作反射出來的規格只能
 * 驗實作自不自洽。寫這份清單時第一版就自己錯了三條（幫 pool ladder 和 beach towel
 * 發明了 production 從未宣告的契約、水源清單漏掉 lotus pond），那正是人工規格的用處。
 *
 * 第一版還犯了第二個錯：只跑隨機抽樣就宣告「沒有孤兒」，但 15 條規則裡有 3 條在
 * 樣本裡一次都沒出現。那不是通過，是沒看。現在每條規則都配一組保證觸發它的釘選，
 * 而且有覆蓋率斷言擋著 —— 規則沒被跑到就紅燈。
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import {
  ACT_PLACE,
  ERAS,
  defaultSettings,
  drawOne,
  escapeForComfy,
  indexLexicon,
  mulberry32,
  sanitizeSettings,
  skeletonLit,
  stepSkeleton,
  swapSkeleton,
  SKELETON,
  clothingKindKeys,
  weightsForHeats,
} from "../web/engine.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(readFileSync(join(ROOT, "web", "lexicon.json"), "utf8"));
const lex = indexLexicon(data);
const base = defaultSettings(data);

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}` + (detail ? `\n  ${detail}` : ""));
  }
}

// 分片（test_loop_shards.mjs）把孤兒檢查的每一張拆開抽。種子仍是 seed0+i。
// 父程序把 fired 加總之後才套「至少 5 次」。單獨跑這支時份數是 1。
const DRAW_PART = process.env.DRAW_PART || "";
const DRAW_SHARD = Number(process.env.DRAW_SHARD || 0);
const DRAW_SHARDS = Math.max(1, Number(process.env.DRAW_SHARDS || 1));

// --- 1. 孤兒檢查 -----------------------------------------------------------
// 每條：這個字出現在最終 POS 時，至少要有一個前提也在。
// 只列 engine.js 真的有宣告 gate 的（可引用的既有契約），不自己發明。
//
// 每條規則都附一組「保證能觸發它」的釘選。第一版只跑隨機抽樣就斷言「沒有孤兒」——
// 但 15 條規則裡有 3 條在樣本裡一次都沒出現、4 條只出現一次，等於在沒看的情況下
// 宣告通過。下面的覆蓋率斷言就是為了讓那種假綠當場紅燈。
const NEEDS = [
  ["microphone", ["singing", "karaoke", "idol", "concert", "stage", "bar (place)", "karaoke box"], ["singing"]],
  ["stethoscope", ["nurse", "doctor", "clinic", "hospital"], ["nurse"]],
  ["hard hat", ["construction worker", "construction site"], ["construction worker"]],
  ["lab coat", ["scientist", "laboratory", "doctor", "clinic", "hospital"], ["scientist"]],
  ["bunk bed", ["bedroom", "hotel room", "kids room"], ["bedroom"]],
  // holding frying pan 會帶出平底鍋。人可以拿著鍋、人不在廚房（2026-10-26 姿勢一批）。
  ["frying pan", ["cooking", "kitchen", "holding frying pan"], ["cooking"]],
  ["golf club", ["golf", "golf course"], ["golf course"]],
  // 網球服也提供 tennis 身分；沒有具體場地時，引擎允許持拍而未指定打球動作。
  ["tennis racket", ["tennis", "tennis uniform", "tennis court", "sports court", "school gym"], ["tennis court"]],
  ["bowling ball", ["bowling alley"], ["bowling alley"]],
  // 語料那批道具。它們原本一個前提都沒有，於是散落到任何地方 —— 實測 4200 張裡
  // desk lamp 有 93% 出現在沒有桌子書房臥室的場合、nightstand／poker table／
  // sink／steering wheel／whiteboard 更是 100%。補上 NEEDS_CONTEXT 之後收進這裡，
  // 讓「前提事後被 reconcile 刪掉」的那一類也一起被守著。
  ["desk lamp", ["desk", "on desk", "office", "bedroom", "classroom", "library", "hotel room", "studying", "writing", "reading"], ["office"]],
  ["nightstand", ["bedroom", "hotel room", "love hotel", "bed", "on bed"], ["bedroom"]],
  ["poker table", ["casino", "nightclub", "bar (place)"], ["casino"]],
  ["sink", ["bathroom", "kitchen", "clinic", "hospital"], ["bathroom"]],
  ["counter", ["kitchen", "cafe", "bar (place)", "restaurant", "convenience store", "supermarket", "izakaya"], ["kitchen"]],
  ["steering wheel", ["car", "car interior", "driving", "cockpit", "airplane interior", "racing suit"], ["car interior"]],
  ["shopping cart", ["supermarket", "convenience store", "shopping", "market"], ["supermarket"]],
  // holding microphone stand 會帶出麥克風架，跟唱歌場合是兩條路。
  ["microphone stand", ["singing", "karaoke", "karaoke box", "bar (place)", "livestream", "holding microphone stand"], ["karaoke box"]],
  ["whiteboard", ["classroom", "office", "teacher", "laboratory", "studying"], ["classroom"]],
  ["christmas tree", ["christmas", "winter", "living room"], ["living room"]],
];
// beach umbrella 與 innertube 刻意不在上面：場景鎖開著時，配件只有 mutex 落在
// jewelry/eyewear/neckwear/hands/headwear/feet 這幾類才過得了 fill("clothing")，
// 它們兩個過不了，就算把 beach／pool 釘起來也抽不到（實測 0/200）。
// 規則測不到就不要假裝在測 —— 那是可達性問題，不是 reconcile 的問題。
const WATER_ACTS = ["partially submerged", "splashing", "washing back"];
const WATER_SRC = [
  "onsen", "bath", "bathroom", "bathtub", "shower (place)", "sauna", "beach", "ocean",
  "poolside", "pool", "pool ladder", "underwater", "bubble bath", "waterfall",
  "beach towel", "river", "pond", "lake", "hot spring", "fountain", "puddle",
  "rain", "steam", "water", "shower head", "fishing", "fishing rod",
  "bathing", "showering", "swimming", "shared bathing", "diving", "wading", "partially submerged",
  "after bathing", "wet", "wet hair", "wet clothes", "steaming body",
];

function assertOrphans(orphans, fired, sample, drawn) {
  if (!orphans.size) {
    ok(`reconcile 之後沒有孤兒（${drawn} 張 × ${NEEDS.length + 1} 條前提）`, true);
  } else {
    for (const [k, n] of orphans) ok(`reconcile 孤兒：${k}`, false, `${n} 次\n  ${sample.get(k)}`);
  }
  const never = [...NEEDS.map(([p]) => p), "水上動作"].filter((k) => !(fired.get(k) > 0));
  ok(
    "孤兒檢查的每一條規則都真的被跑到",
    never.length === 0,
    never.length ? `這幾條一次都沒觸發，等於沒測：${never.join("、")}` : ""
  );
  const thin = [...NEEDS.map(([p]) => p), "水上動作"].filter((k) => (fired.get(k) || 0) < 5);
  ok(
    "孤兒檢查的每一條規則樣本都夠（≥5 次）",
    thin.length === 0,
    thin.length ? `樣本太少：${thin.map((k) => `${k}(${fired.get(k) || 0})`).join("、")}` : ""
  );
}

if (DRAW_PART === "assert") {
  const payload = JSON.parse(readFileSync(process.env.DRAW_RESULT, "utf8"));
  assertOrphans(
    new Map(Object.entries(payload.orphans || {})),
    new Map(Object.entries(payload.fired || {})),
    new Map(Object.entries(payload.sample || {})),
    Number(payload.drawn) || 0,
  );
  if (failed) {
    console.error(`\n${failed} failed`);
    process.exit(1);
  }
  process.exit(0);
}

if (DRAW_PART !== "rest") {
{
  const mk = (over) =>
    Object.assign(JSON.parse(JSON.stringify(base)), {
      girl: true, boy: true, drawJob: true,
      heats: ["activity", "tease", "flash", "sex"],
      counts: { subject: 10, feature: 10, pose: 10, clothing: 10, env: 10 },
    }, over);

  const orphans = new Map();
  const sample = new Map();
  const fired = new Map();
  let drawn = 0;

  const sweep = (settings, pins, n, seed0) => {
    const pinned = new Set(pins);
    // 分片時 i 走 1+shard, 1+shard+份數, …。seed0+i 跟整支單跑是同一批。
    for (let i = 1 + DRAW_SHARD; i <= n; i += DRAW_SHARDS) {
      const out = drawOne(lex, settings, pinned, new Set(), mulberry32(seed0 + i), seed0 + i);
      const names = new Set(
        out.positive.split(",").map((x) => x.trim().replace(/^\((.*):[\d.]+\)$/, "$1"))
      );
      drawn += 1;
      const flag = (key, why) => {
        orphans.set(key, (orphans.get(key) || 0) + 1);
        if (!sample.has(key)) sample.set(key, `seed=${seed0 + i} pins=[${pins}] — ${why}\n  POS：${out.positive}`);
      };
      for (const [prop, ctx] of NEEDS) {
        if (!names.has(prop)) continue;
        fired.set(prop, (fired.get(prop) || 0) + 1);
        // 釘選是使用者明講要的，不受這條約束
        if (!pinned.has(prop) && !ctx.some((c) => names.has(c))) flag(prop, `${prop} 沒有任何前提`);
      }
      const wa = WATER_ACTS.filter((t) => names.has(t));
      if (wa.length) {
        fired.set("水上動作", (fired.get("水上動作") || 0) + 1);
        if (!WATER_SRC.some((t) => names.has(t))) flag("水上動作", `${wa.join("+")} 但畫面沒有水`);
      }
    }
  };

  // 廣泛隨機掃：場景鎖開著的兩個模式 × 全部時代。奇葩模式刻意放生錯場，不驗。
  for (const era of ERAS) {
    for (const mode of ["normal", "diverse"]) {
      sweep(mk({ sceneMode: mode, eras: [era] }), [], 120, 0);
    }
  }
  // 定向掃：把每條規則的前提釘起來，保證那條規則真的被跑到。
  for (const [prop, , trigger] of NEEDS) {
    // 牌桌只在賭場、夜店、酒吧才合法，又跟兩百多個環境字搶剩下的名額。
    // 80 張現在只看得到三次，低於「至少看過 5 次」。規則還在，樣本不夠。
    // 第六輪（2026-10-06）環境池又多了幾個字，床頭櫃、購物車 80 張只剩 4、3 次，同樣放大。
    // 2026-10-12：648 個新字進池，保齡球 80 張只剩 4 次，一樣放大。
    // 2026-10-24 第四輪：468 個新字，方向盤（釘車內）80 張 0 次、聖誕樹（釘客廳）1 次；400 張各 5、14 次。
    // 2026-10-26：測量、抱人、量陰莖進池，水槽、櫃台、麥克風架、白板 80 張各剩 4 次，一樣放大。
    // 2026-10-26 衣服一批：保齡球不是球館帶出來的，跟環境字搶名額。釘球館 400 張、兩種模式合計只剩 3 次。再放大。
    // 2026-10-26 環境一批：環境池變大。購物車 400 張、兩種模式合計 4 次（約 0.5%）；聖誕樹合計 2 次（約 0.25%）。
    // 門檻仍是至少 5 次。購物車放到 2000（兩種模式合計預期約 20 次），聖誕樹放到 4000（預期約 20 次）。
    const BIG = ["poker table", "shopping cart", "bowling ball", "steering wheel", "christmas tree", "sink", "counter", "microphone stand", "whiteboard"];
    // 2026-10-26 品質一批：釘賭場、兩種模式各 400 張，牌桌合計只剩 3 次（約 0.4%）。門檻仍是至少 5 次。
    // 放到 2000，跟保齡球、購物車一樣（兩種模式合計預期約 15 次）。
    // 2026-11-01：環境池再大一輪。釘臥室、兩種模式各 400 張，床頭櫃合計只剩 4 次。規則還在（孤兒是 0）。放到 2000。
    // 2026-11-26：專案主的模型認得清單等 1704 個字進池。釘車內、兩種模式各 400 張，方向盤合計只剩 4 次。規則還在。放到 2000。
    // 2026-11-26 角色、推車體位一批：釘教室、兩種模式各 400 張，白板合計只剩 4 次。規則還在（孤兒是 0）。放到 2000。
    // 同一天再加 7 個字：水槽（釘廚房）兩種模式各 400 張合計只剩 4 次，一樣放到 2000。
    // 2026-11-27 tagcomplete 那批 1065 張：麥克風架（釘卡拉 OK 包廂）兩種模式各 400 張合計只剩 4 次。規則還在（孤兒是 0）。放到 2000。
    const BIGGER = ["bowling ball", "shopping cart", "poker table", "nightstand", "steering wheel", "whiteboard", "sink", "microphone stand"];
    const HUGE = ["christmas tree"];
    const n = HUGE.includes(prop) ? 4000 : BIGGER.includes(prop) ? 2000 : BIG.includes(prop) ? 400 : 80;
    for (const mode of ["normal", "diverse"]) sweep(mk({ sceneMode: mode }), trigger, n, 500000);
  }

  if (DRAW_PART === "heavy") {
    console.log("__SHARD__" + JSON.stringify({
      orphans: Object.fromEntries(orphans),
      fired: Object.fromEntries(fired),
      sample: Object.fromEntries(sample),
      drawn,
    }));
    process.exit(0);
  }

  // 覆蓋率：沒被觸發過的規則＝那句「沒有孤兒」對它而言是空話。加總後才套至少 5 次。
  assertOrphans(orphans, fired, sample, drawn);
}
}

// --- 2. 設定邊界 -----------------------------------------------------------
{
  const sane = (out) =>
    out && typeof out.positive === "string" && out.positive.trim() &&
    !/NaN|undefined|null/.test(out.positive) && out.positive.split(",").length >= 5 && !!out.era;
  const draw = (over) => {
    const s = Object.assign(JSON.parse(JSON.stringify(base)), over);
    return drawOne(lex, s, new Set(), new Set(), mulberry32(4242), 4242);
  };
  const survives = (label, over) => {
    let out;
    try {
      out = draw(over);
    } catch (e) {
      ok(`邊界：${label}`, false, `丟例外 ${e.message}`);
      return;
    }
    ok(`邊界：${label}`, sane(out), out ? `POS=${String(out.positive).slice(0, 90)}` : "沒有輸出");
  };

  survives("權重全零", { weights: { activity: 0, tease: 0, flash: 0, sex: 0 } });
  survives("權重全 NaN", { weights: { activity: NaN, tease: NaN, flash: NaN, sex: NaN } });
  survives("權重全負數", { weights: { activity: -1, tease: -5, flash: -2, sex: -9 } });
  survives("權重有 Infinity", { weights: { activity: Infinity, tease: 1, flash: 1, sex: 1 } });
  survives("權重是字串", { weights: { activity: "abc", tease: "1", flash: null } });
  survives("權重是 null", { weights: null });
  survives("權重缺鍵", { weights: {} });
  survives("heats 空陣列", { heats: [] });
  survives("heats 含未知值", { heats: ["nonsense", "tease"] });
  survives("counts 全零", { counts: { subject: 0, feature: 0, pose: 0, clothing: 0, env: 0 } });
  survives("counts 負數", { counts: { subject: -5, feature: -5, pose: -5, clothing: -5, env: -5 } });
  survives("counts NaN", { counts: { subject: NaN, feature: NaN, pose: NaN, clothing: NaN, env: NaN } });
  survives("counts 超大", { counts: { subject: 1e9, feature: 1e9, pose: 1e9, clothing: 1e9, env: 1e9 } });
  survives("eras 空", { eras: [] });
  survives("eras 含未知值", { eras: ["atlantis"] });
  survives("男女都關", { girl: false, boy: false });

  // sanitizeSettings 是真正的護欄：垃圾進去，可用的設定出來。
  for (const [label, raw] of [
    ["null", null], ["undefined", undefined], ["字串", "x"], ["陣列", [1, 2]],
    ["全垃圾物件", { counts: "x", heats: 7, weights: "y", eras: {}, sceneMode: 99 }],
    ["heats/counts 是 null", { heats: null, counts: null }],
  ]) {
    let good = false;
    try {
      const out = drawOne(lex, sanitizeSettings(raw, data), new Set(), new Set(), mulberry32(7), 7);
      good = sane(out);
    } catch (e) {
      ok(`sanitizeSettings(${label}) 之後抽得動`, false, `丟例外 ${e.message}`);
      continue;
    }
    ok(`sanitizeSettings(${label}) 之後抽得動`, good);
  }

  for (const [label, h, hw] of [
    ["空 heats", [], null],
    ["null heats", null, null],
    ["未知 heat", ["zzz"], null],
    ["mixed 帶 NaN", ["tease", "flash", "sex"], { mixed: { tease: NaN, flash: NaN, sex: NaN } }],
  ]) {
    let good = false;
    try {
      const w = weightsForHeats(h, hw);
      good = w && typeof w === "object";
    } catch (e) {
      ok(`weightsForHeats(${label})`, false, `丟例外 ${e.message}`);
      continue;
    }
    ok(`weightsForHeats(${label})`, good);
  }
}

// --- 3. 送出去的 POS 在 ComfyUI 語法下必須是字面文字 -------------------------
// Danbooru 的消歧義標籤自帶括號，而括號在 ComfyUI 是加權群組：
// `bow (weapon)` 會被拆成 `bow ` 加上加重 1.1 倍的 `weapon`，也就是送出去的不是
// 「武器的弓」而是「緞帶蝴蝶結」。escapeForComfy() 負責跳脫，這裡守住它。
//
// 刻意不在這裡重寫一份 ComfyUI 的 parser 來對答案 —— 照抄實作只會驗到自己自洽。
// 守的是可以獨立敘述的性質：跳脫後剩下的裸括號只能是我們自己的權重語法，
// 而且把反斜線拿掉要能還原成原字串。
//
// 反斜線一律用 String.fromCharCode(92) 組，不寫字面值 —— 這個檔案經手過 heredoc
// 與各種轉寫，字面反斜線被吃掉過太多次，被吃掉的時候正規表達式只會安靜地失效。
{
  const BS = String.fromCharCode(92);
  const bareParen = new RegExp("(^|[^" + BS + BS + "])[()]");
  const unescape = (s) => s.split(BS + "(").join("(").split(BS + ")").join(")");
  const e = (inner) => BS + "(" + inner + BS + ")";

  const CASES = [
    ["1girl, solo", "1girl, solo"],
    ["1990s (style)", "1990s " + e("style")],
    ["1girl, bow (weapon), solo", "1girl, bow " + e("weapon") + ", solo"],
    ["(large breasts:1.2)", "(large breasts:1.2)"],
    ["(1990s (style):1.2)", "(1990s " + e("style") + ":1.2)"],
    ["", ""],
  ];
  const wrong = CASES.filter(([input, want]) => escapeForComfy(input) !== want).map(
    ([input, want]) =>
      JSON.stringify(input) + " 應該是 " + JSON.stringify(want) + "，實際 " + JSON.stringify(escapeForComfy(input))
  );
  ok("escapeForComfy 逐例正確", wrong.length === 0, wrong.join("; "));

  // 冪等：出口只有兩個，但這個函式很容易被誤加在第三個地方，跳兩次不能壞掉。
  const twice = CASES.filter(([input]) => escapeForComfy(escapeForComfy(input)) !== escapeForComfy(input)).map(
    ([input]) => JSON.stringify(input) + " 跳脫兩次跟一次不一樣"
  );
  ok("escapeForComfy 是冪等的", twice.length === 0, twice.join("; "));

  const withParen = data.tags.map((t) => t.tag).filter((t) => /[()]/.test(t));
  ok(`詞庫裡確實有帶括號的字（找到 ${withParen.length} 個）`, withParen.length > 0);

  const bad = [];
  for (const tag of withParen) {
    const esc = escapeForComfy(tag);
    if (bareParen.test(esc)) bad.push(`${tag} -> ${esc} 還有裸括號`);
    if (unescape(esc) !== tag) bad.push(`${tag} -> ${esc} 還原不回去`);
  }
  ok(
    `帶括號的字跳脫後沒有裸括號、而且還原得回去（檢查了 ${withParen.length} 個）`,
    bad.length === 0,
    bad.join("; ")
  );

  // 真的抽出來的 POS 也要守住：拿掉我們自己的權重語法之後不該剩任何裸括號。
  const weightSyntax = new RegExp(
    "[(](?:[^()" + BS + BS + "]|" + BS + BS + "[()])+:[0-9]+(?:[.][0-9]+)?[)]",
    "g"
  );
  const leaks = [];
  let drew = 0;
  for (let i = 0; i < 400; i++) {
    const s = sanitizeSettings(
      { ...base, counts: { subject: 10, feature: 10, pose: 10, clothing: 10, env: 10 } },
      data
    );
    s.weights = weightsForHeats(s.heats, data.heatWeights);
    let d;
    try {
      d = drawOne(lex, s, new Set(), new Set(), mulberry32(4242 + i));
    } catch {
      continue;
    }
    drew += 1;
    const esc = escapeForComfy(d.positive);
    if (bareParen.test(esc.replace(weightSyntax, ""))) leaks.push(`第 ${i} 張：${esc}`);
  }
  ok(
    `實際抽出的 POS 跳脫後只剩權重語法的括號（抽了 ${drew} 張）`,
    leaks.length === 0,
    leaks.slice(0, 3).join("; ")
  );
}

// --- 4. 同一個字不能同時在正面和負面 -----------------------------------------
// 伺服器依分級選負面：全年齡會把 sfwNegative（nsfw、nipples、pussy、sex…）
// 加進負面。所以「那一級抽得出來的正面」跟「那一級的負面」必須不相交 ——
// 同一個字兩邊都寫，CFG 算的是「從負面指向正面」的方向，那個字等於自己減自己，
// 結果既不是全年齡也不是色情，而是該畫的地方糊掉。
//
// 這條守的是引擎那一側（抽出來的字）。前端「重抽」是拿舊字串重送，不經過引擎，
// 所以守不到 —— 那條路徑要靠 boot.js 把抽圖當下的分級記在卡片上，而 boot.js
// 目前沒有任何自動測試覆蓋。這裡至少讓「分級閘門本身破掉」會當場紅燈。
{
  const LISTS = {
    general: new Set(data.sfwNegative || []),
    sensitive: new Set(data.sensitiveNegative || []),
  };
  for (const [rating, banned] of Object.entries(LISTS)) {
    if (!banned.size) {
      ok(`${rating} 的負面清單不是空的`, false, "lexicon.json 少了這一份");
      continue;
    }
    const hits = new Map();
    let drew = 0;
    for (const heats of [["mixed"], ["activity"], ["tease"], ["flash"], ["sex"]]) {
      for (let i = 0; i < 60; i++) {
        const st = sanitizeSettings(
          {
            ...base,
            heats,
            rating,
            sceneMode: "normal",
            counts: { subject: 10, feature: 10, pose: 10, clothing: 10, env: 10 },
          },
          data
        );
        st.weights = weightsForHeats(st.heats, data.heatWeights);
        st.lockScene = true;
        let d;
        try {
          d = drawOne(lex, st, new Set(), new Set(), mulberry32(83000 + drew));
        } catch {
          continue;
        }
        drew += 1;
        for (const t of String(d.positive).split(", ")) {
          if (banned.has(t)) hits.set(t, (hits.get(t) || 0) + 1);
        }
      }
    }
    const rows = [...hits.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`);
    ok(
      `分級 ${rating} 抽出來的正面不含該級負面清單裡的字（抽了 ${drew} 張）`,
      rows.length === 0,
      rows.join("; ")
    );
  }
}

// --- 5. 分級尾巴就是滑桿選的那一級 -------------------------------------------
// 選了色情就要寫 nsfw, explicit。這裡曾經是「照抽到的內容推一級、滑桿只當上限」，
// 結果預設尺度在色情模式下 2000 張裡只有 22% 真的寫了 explicit、57% 寫成
// sfw, general —— 選了色情卻拿到全年齡的標註。專案主決定讓滑桿說了算。
{
  const WANT = {
    explicit: data.nsfwTail || [],
    sensitive: data.sensitiveTail || [],
    general: data.sfwTail || [],
  };
  const OTHERS = {
    explicit: [...(data.sensitiveTail || []), ...(data.sfwTail || [])],
    sensitive: [...(data.nsfwTail || []), ...(data.sfwTail || [])],
    general: [...(data.nsfwTail || []), ...(data.sensitiveTail || [])],
  };
  for (const rating of ["explicit", "sensitive", "general"]) {
    const want = WANT[rating];
    ok(`${rating} 的尾巴在詞庫裡不是空的`, want.length > 0, JSON.stringify(want));
    const bad = [];
    let drew = 0;
    for (const heats of [["mixed"], ["activity"], ["tease"], ["flash"], ["sex"]]) {
      for (let i = 0; i < 40; i++) {
        const st = sanitizeSettings({ ...base, heats, rating, sceneMode: "normal" }, data);
        st.weights = weightsForHeats(st.heats, data.heatWeights);
        st.lockScene = true;
        let d;
        try {
          d = drawOne(lex, st, new Set(), new Set(), mulberry32(96000 + drew));
        } catch {
          continue;
        }
        drew += 1;
        const tags = new Set(String(d.positive).split(", "));
        const missing = want.filter((t) => !tags.has(t));
        const leaked = OTHERS[rating].filter((t) => tags.has(t) && !want.includes(t));
        if (missing.length || leaked.length) {
          bad.push(`${heats.join("+")} #${i} 少了 [${missing}] 多了 [${leaked}]`);
        }
      }
    }
    ok(
      `分級 ${rating} 的每一張都帶著自己的尾巴、不帶別級的（抽了 ${drew} 張）`,
      bad.length === 0,
      bad.slice(0, 3).join("; ")
    );
  }
}

// —— 契約二：每個時代都要有地方做那件事 ——
{
  const placeEra = new Map();
  for (const t of data.tags) {
    if (t.section !== "env") continue;
    if (t.mutex !== "place" && t.group !== "place") continue;
    placeEra.set(t.tag, t.era || []);
  }
  const drawableIn = (eraList, era) => (eraList || []).some((x) => x === "any" || x === era);

  // 先擋打錯字：場地清單裡出現不是場地的字，那一格永遠排不進去，而且不會有人發現。
  const notPlaces = [];
  for (const [act, set] of Object.entries(ACT_PLACE)) {
    for (const p of set) if (!placeEra.has(p)) notPlaces.push(act + " -> " + p);
  }
  ok("ACT_PLACE 列的每個場地都真的是場地", notPlaces.length === 0, notPlaces.slice(0, 5).join("; "));

  const orphans = [];
  for (const [act, set] of Object.entries(ACT_PLACE)) {
    const item = lex.byTag.get(act);
    if (!item) continue; // 不在詞庫裡就抽不出來，沒有場地也畫不出問題
    for (const era of ERAS) {
      if (!drawableIn(item.era || ["any"], era)) continue;
      if (![...set].some((p) => drawableIn(placeEra.get(p), era))) orphans.push(era + "/" + act);
    }
  }
  ok("每個時代抽得到的活動都至少有一個那個時代的場地", orphans.length === 0, orphans.join("、"));

  // 覆蓋率：這條規則要真的掃到東西才算跑過，不然清空表格就會「通過」。
  ok(
    "上面那條確實掃到了活動×時代的組合",
    Object.keys(ACT_PLACE).length >= 40 && ERAS.length >= 5,
    "ACT_PLACE " + Object.keys(ACT_PLACE).length + " 條、ERAS " + ERAS.length + " 個"
  );
}

// --- 「不補」＝整段不補（2026-09-25 專案主決定，見 討論區.md） -------------------
// 以前 counts=0 只停掉通用補牌，骨架格（髮長、瞳色、鏡頭、場地、晝夜…）照補，
// 四段都設 0 每張仍有約 15 個引擎自己補的字。現在：設 0 的那段，引擎一個字都不自己補。
{
  const ZERO = { feature: 0, pose: 0, clothing: 0, env: 0 };
  const zs = sanitizeSettings({ ...base, rating: "explicit", counts: { ...base.counts, ...ZERO } }, data);
  const sectionOf = (t) => lex.byTag.get(t)?.section;
  const draw = (s, pins, i) => drawOne(lex, s, new Set(pins), new Set(), mulberry32(91000 + i), 91000 + i, { trace: true });
  const tagsOf = (d) => String(d.positive).split(",").map((t) => t.trim()).filter(Boolean);

  let extra = null;
  for (let i = 0; i < 200 && !extra; i++) {
    const d = draw(zs, [], i);
    const bad = tagsOf(d).filter((t) => ["feature", "pose", "clothing", "env"].includes(sectionOf(t)));
    if (bad.length) extra = `seed ${91000 + i}：${bad.join("、")}`;
  }
  ok("不補：四段都 0、沒有釘選 → 只剩人物和畫質字", !extra, extra || "");

  const pins = ["kimono", "cooking", "long hair"];
  let lost = null;
  let added = null;
  for (let i = 0; i < 200 && !lost && !added; i++) {
    const d = draw(zs, pins, i);
    const tags = new Set(tagsOf(d));
    const miss = pins.filter((t) => !tags.has(t));
    if (miss.length) lost = `seed ${91000 + i} 少了：${miss.join("、")}`;
    const self = (d.trace?.kept || []).filter(
      (k) => ["feature", "pose", "clothing", "env"].includes(sectionOf(k.tag)) && !["pin", "preset", "implies", "bind", "must_draw"].includes(k.source)
    );
    if (self.length) added = `seed ${91000 + i}：${self.map((k) => `${k.tag}（${k.source}）`).join("、")}`;
  }
  ok("不補：釘選一定留著", !lost, lost || "");
  ok("不補：除了釘選和它帶上來的，引擎不自己補（連做菜的廚房、和服的時代錨也不補）", !added, added || "");

  // （和服 bind 和服類，但引擎在一般抽牌裡本來就不寫出和服類這個上位字，所以用白襯衫、圖書館。）
  const withImply = draw(zs, ["white shirt", "library"], 0);
  ok("不補：釘選 implies 帶上來的字照樣帶（白襯衫 → 襯衫、圖書館 → 室內）", ["shirt", "indoors"].every((t) => tagsOf(withImply).includes(t)), withImply.positive);

  // 只有一段設 0：其他段照常補。
  const envOff = sanitizeSettings({ ...base, rating: "explicit", counts: { ...base.counts, env: 0 } }, data);
  let feat = 0;
  let envSelf = null;
  for (let i = 0; i < 100; i++) {
    const d = draw(envOff, [], i);
    feat += tagsOf(d).filter((t) => sectionOf(t) === "feature").length;
    const self = (d.trace?.kept || []).filter((k) => sectionOf(k.tag) === "env" && k.source !== "implies" && k.source !== "bind");
    if (self.length && !envSelf) envSelf = `seed ${91000 + i}：${self.map((k) => k.tag).join("、")}`;
  }
  ok("不補：只關場景時，場景引擎一個都不補", !envSelf, envSelf || "");
  ok("不補：只關場景時，長相照常補", feat / 100 > 3, `長相平均 ${(feat / 100).toFixed(1)}`);

  // 預設值每段都大於 0，閘門不會打開：一般抽牌逐字不受影響（金標另外守）。
  ok("不補：預設 counts 沒有任何一段是 0", ["feature", "pose", "clothing", "env"].every((k) => Number(base.counts[k]) > 0), JSON.stringify(base.counts));
}

// --- 骨架格跟著數字走（2026-09-29 專案主決定） -----------------------------------
// 骨架格以前不看數字：「姿勢 1」照樣補五格。現在數字比骨架少時只補選中的那幾格，
// 預設依優先序（姿勢：身體 → 表情 → 鏡頭 → 視線 → 活動），可以換成別格。
// 釘選、必抽照舊；性愛、走光動作不是骨架，由尺度管。
{
  const sectionGroup = (t) => {
    const it = lex.byTag.get(t);
    return it ? it.section + ":" + it.group : "";
  };
  const draw = (s, pins, i) => drawOne(lex, s, new Set(pins), new Set(), mulberry32(93000 + i), 93000 + i, { trace: true });
  const selfAdded = (d, keys) =>
    (d.trace?.kept || []).filter((k) => keys.includes(sectionGroup(k.tag)) && !["pin", "preset", "implies", "bind", "must_draw"].includes(k.source));
  const POSE = ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:activity"];
  // heatCellsV 1：新格式的設定（尺度格已經在 offGroups 裡），不要再拿舊 heats 換算（2026-11-30 尺度格）。
  const mk = (patch) => sanitizeSettings({ ...base, rating: "explicit", heats: ["tease"], heatCellsV: 1, ...patch }, data);

  ok("選格：sanitize 留有效種類，包含性愛", JSON.stringify(mk({ offGroups: ["pose:camera", "pose:sex", "bogus", 3] }).offGroups) === '["pose:camera","pose:sex"]', JSON.stringify(mk({ offGroups: ["pose:camera", "pose:sex"] }).offGroups));

  // 舊存檔：只有數字、沒有開關 —— 也要照數字走。
  const one = mk({ counts: { ...base.counts, pose: 1 } });
  ok("骨架：姿勢 1 沒開關時只亮身體姿勢", JSON.stringify(skeletonLit(one, "pose")) === '["pose:body"]', JSON.stringify(skeletonLit(one, "pose")));
  let leak = null;
  let body = 0;
  for (let i = 0; i < 150 && !leak; i++) {
    const d = draw(one, [], i);
    const bad = selfAdded(d, POSE.slice(1));
    if (bad.length) leak = `seed ${93000 + i}：${bad.map((k) => `${k.tag}（${k.source}）`).join("、")}`;
    if (String(d.positive).split(", ").some((t) => sectionGroup(t) === "pose:body")) body += 1;
  }
  ok("骨架：姿勢 1 → 引擎只自己補身體姿勢", !leak, leak || "");
  ok("骨架：選中的那一格照補", body / 150 > 0.9, `身體姿勢 ${body}/150`);

  // 換格：數字 1，換成鏡頭。
  const cam = mk({ ...one, ...swapSkeleton(one, "pose", "pose:camera") });
  ok("骨架：換格後只亮鏡頭", JSON.stringify(skeletonLit(cam, "pose")) === '["pose:camera"]', JSON.stringify(skeletonLit(cam, "pose")));
  let camLeak = null;
  for (let i = 0; i < 100 && !camLeak; i++) {
    const bad = selfAdded(draw(cam, [], i), POSE.filter((k) => k !== "pose:camera"));
    if (bad.length) camLeak = `seed ${93000 + i}：${bad.map((k) => k.tag).join("、")}`;
  }
  ok("骨架：換成鏡頭之後身體姿勢不再補", !camLeak, camLeak || "");

  // 步進：往上按依序亮回，按到骨架數就全亮、開關清掉；往下從最後面熄。
  const two = mk({ ...cam, ...stepSkeleton(cam, "pose", 2) });
  ok("骨架：1 → 2 保留鏡頭、再亮優先序第一格", JSON.stringify(skeletonLit(two, "pose")) === '["pose:body","pose:camera"]', JSON.stringify(skeletonLit(two, "pose")));
  const full = mk({ ...two, ...stepSkeleton(two, "pose", 5) });
  ok("選格：按到 5 回自由補抽、姿勢的開關清掉", skeletonLit(full, "pose").length === SKELETON.pose.length && !full.offGroups.some((k) => k.startsWith("pose:")), JSON.stringify(full.offGroups));
  const down = mk({ ...full, ...stepSkeleton(full, "pose", 3) });
  ok("骨架：5 → 3 從最後面熄（視線、活動）", JSON.stringify(skeletonLit(down, "pose")) === '["pose:body","pose:face","pose:camera"]', JSON.stringify(skeletonLit(down, "pose")));

  const pinned = draw(one, ["looking at viewer", "smile"], 0);
  ok("骨架：釘選照樣留著", ["looking at viewer", "smile"].every((t) => String(pinned.positive).split(", ").includes(t)), pinned.positive);
  // 釘選只佔同類格：姿勢 1 選身體姿勢，釘視線仍應補身體姿勢。
  const poseOf = (d) => String(d.positive).split(", ").filter((t) => POSE.includes(sectionGroup(t)));
  let over = null;
  for (let i = 0; i < 80 && !over; i++) {
    const got = poseOf(draw(one, ["looking at viewer"], i));
    if (!got.includes("looking at viewer") || !got.some((t) => sectionGroup(t) === "pose:body")) over = `seed ${93000 + i}：${got.join("、")}`;
  }
  ok("骨架：姿勢 1 釘了視線 → 仍補選中的身體姿勢", !over, over || "");
  const twoPin = mk({ counts: { ...base.counts, pose: 2 } });
  let bodyToo = 0;
  for (let i = 0; i < 80; i++) if (poseOf(draw(twoPin, ["looking at viewer"], i)).some((t) => sectionGroup(t) === "pose:body")) bodyToo += 1;
  ok("骨架：姿勢 2 釘了視線 → 再補身體姿勢", bodyToo / 80 > 0.9, `${bodyToo}/80`);
  const noCounts = { ...base, counts: { feature: 8, clothing: 5, env: 6 } };
  // 以前只看一顆種子。2026-10-14 詞庫多了 29 張同名卡，那一顆剛好抽到閉眼（不給視線）只剩 3 格 ——
  // 是那一張的合理結果，不是沒補。改看 20 顆：絕大多數要補滿 4 格以上。
  const full0 = Array.from({ length: 20 }, (_, i) => poseOf(draw(noCounts, [], i)).length);
  ok("骨架：設定沒給姿勢的數字 → 跟以前一樣全補", full0.filter((n) => n >= 4).length >= 17, full0.join(","));

  const must = mk({ ...one, mustDraw: { "pose:gaze": 1 } });
  let mustHit = 0;
  for (let i = 0; i < 50; i++) {
    if (String(draw(must, [], i).positive).split(", ").some((t) => sectionGroup(t) === "pose:gaze")) mustHit += 1;
  }
  ok("骨架：必抽照樣抽得到", mustHit === 50, `視線 ${mustHit}/50`);

  // 性愛尺度不再繞過選格：姿勢 1 預設身體姿勢，不自行補性愛動作。
  const sex = mk({ heats: ["sex"], counts: { ...base.counts, pose: 1 } });
  let sexHit = 0;
  for (let i = 0; i < 60; i++) {
    if (String(draw(sex, [], i).positive).split(", ").some((t) => sectionGroup(t) === "pose:sex")) sexHit += 1;
  }
  ok("選格：性愛尺度姿勢 1 不額外補性愛動作", sexHit === 0, `${sexHit}/60`);

  // 服裝：門檻 5（預設值）。設 1～4 只補亮著的種類、每種一件；5 以上照舊自由補。
  // 預設順序每一級都是完整的一套（連身 → 腿襪 → 飾品 → 鞋履），換成上衣就是不完整的穿法。
  const engineCloth = (d) =>
    (d.trace?.kept || []).filter(
      (k) =>
        String(d.positive).split(", ").includes(k.tag) &&
        ["random", "era_anchor", "repair"].includes(k.source) &&
        lex.byTag.get(k.tag)?.section === "clothing"
    );
  const KEEP_CLOTH = ["clothing:era", "clothing:nude"];
  const outside = (d, lit) =>
    engineCloth(d).filter((k) => {
      const keys = clothingKindKeys(lex.byTag.get(k.tag));
      return !keys.some((x) => lit.includes(x)) && !(keys.length === 1 && KEEP_CLOTH.includes(keys[0]));
    });
  const c1 = mk({ counts: { ...base.counts, clothing: 1 } });
  ok("服裝：設 1 預設亮連身", JSON.stringify(skeletonLit(c1, "clothing")) === '["clothing:onepiece"]', JSON.stringify(skeletonLit(c1, "clothing")));
  const cTop = mk({ ...c1, ...swapSkeleton(c1, "clothing", "clothing:top") });
  for (const [name, cs] of [["設 1（連身）", c1], ["設 1 換上衣", cTop]]) {
    const lit = skeletonLit(cs, "clothing");
    let bad = null;
    let picked = 0;
    for (let i = 0; i < 120 && !bad; i++) {
      const d = draw(cs, [], i);
      const out = outside(d, lit);
      if (out.length) bad = `seed ${93000 + i}：${out.map((k) => k.tag).join("、")}`;
      picked += engineCloth(d).length;
    }
    ok(`服裝：${name} → 引擎只補亮著的種類`, !bad, bad || "");
    ok(`服裝：${name} → 引擎自己補的大約一件`, picked / 120 <= 1.3, `平均 ${(picked / 120).toFixed(2)}`);
  }
  const edo1 = mk({ eras: ["edo"], counts: { ...base.counts, clothing: 1 } });
  let edoBad = null;
  for (let i = 0; i < 80 && !edoBad; i++) {
    const out = outside(draw(edo1, [], i), skeletonLit(edo1, "clothing"));
    if (out.length) edoBad = `seed ${93000 + i}：${out.map((k) => k.tag).join("、")}`;
  }
  ok("服裝：江戶設 1 → 佔別格的時代服裝（羽織、木屐）不補", !edoBad, edoBad || "");
  ok("服裝：設 5 以上照舊自由補（全亮）", skeletonLit(base, "clothing").length === SKELETON.clothing.length, JSON.stringify(base.counts));
  const c5to2 = stepSkeleton(base, "clothing", 2);
  ok("服裝：5 → 2 亮連身＋腿襪", JSON.stringify(skeletonLit(mk({ ...base, ...c5to2 }), "clothing")) === '["clothing:onepiece","clothing:legs"]', JSON.stringify(c5to2));
  ok("服裝：釘的裙子照樣留著", String(draw(c1, ["pleated skirt"], 0).positive).split(", ").includes("pleated skirt"));

  // 預設數字都不低於骨架：一般抽牌逐字不受影響（金標另外守）。
  ok("骨架：預設 counts 都不低於門檻（全亮）", ["feature", "clothing", "pose", "env"].every((k) => skeletonLit(base, k).length === SKELETON[k].length), JSON.stringify(base.counts));
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nok");
