#!/usr/bin/env node
/**
 * 前端這一側的契約。web/boot.js 有 3065 行、web/lora.js 有 1364 行，
 * 在這支之前**一條自動測試都沒有** —— 而最近找到的四個 bug 四個都在那裡：
 * 括號沒跳脫、token 數把權重算錯、改權重洗掉 LoRA 觸發詞、重抽拿新分級配舊正面。
 * engine.js 有 2600 條斷言、同期一個新 bug 都沒有。那不是巧合。
 *
 * 這支不引進 jsdom —— 這個專案沒有 package.json 也沒有 node_modules，
 * 為了測試把它變成有依賴的專案，是對專案形狀的決定，不該由測試順手做掉。
 * 作法是兩條：
 *   1. 把「哪個欄位屬於卡片、哪個屬於即時設定」抽成 engine.js 的純函式來測。
 *   2. 讀 boot.js 的原始碼，守住那個物件字面值的形狀 —— 這條才抓得到
 *      「有人加了新欄位卻忘了表態」，也就是 rating 當初出事的那個樣子。
 * lora.js 在載入時會碰 matchMedia / location / IntersectionObserver /
 * localStorage，所以下面補了四個最小的替身。那不是為了繞過什麼，
 * 是把「這個模組載入時到底碰了哪些瀏覽器介面」寫下來。
 */
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { registerHooks } from "module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// web6 的 card-art.js 是伺服器從 web/ 送過去的共用檔，web6 資料夾裡沒有實體檔。
// motion.js → card-images.js → ./card-art.js 在 node 裡要指回 web/（2026-10-12：飛行副本改用 cloneCard 之後才有這條鏈）。
registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ? fileURLToPath(context.parentURL) : "";
    if (specifier === "./card-art.js" && dirname(parent) === join(ROOT, "web6")) {
      return next(pathToFileURL(join(ROOT, "web/card-art.js")).href, context);
    }
    return next(specifier, context);
  },
});
// 反斜線在這個專案的編輯路徑上被吃掉過太多次，換行一律用碼點組，不寫字面值。
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.location = { href: "http://127.0.0.1:8787/", origin: "http://127.0.0.1:8787", search: "", hash: "", pathname: "/" };
globalThis.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
{
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}

// scroll-lock 只碰 document.documentElement.style.overflow，一個最小替身就夠。
globalThis.document = {
  documentElement: { style: { overflow: "" } },
  // body 也要給，而且要真的能寫 —— 少了它，「鎖錯元素」會變成當場拋例外，
  // 那是崩潰不是紅燈，斷言等於沒在守。有了它才量得出「body 有沒有被動過」。
  // children 也要給：彈窗開著時背景要進 inert，那條規則掃的就是 body 的直系子節點。
  body: { style: { overflow: "" }, children: [] },
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
};

const { JOB_CARD_FIELDS, jobFields, addPinPreset } = await import("../web/engine.js");
const { lockScroll, unlockScroll, scrollLockCount } = await import("../web/scroll-lock.js");
const { albumRows, albumChipOptions, captionMeta, recipeThumbUrl, missingLines, canReproduce } =
  await import("../web/album.js");
const {
  joinTriggerParts,
  slotTriggerText,
  loraPollDelay,
  loraFailDelay,
  loraStrengthFromSpec,
  applyRecipeModels,
  currentLorasPayload,
  currentTriggerText,
  invalidateModelLists,
} = await import("../web/lora.js");

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}` + (detail ? NL + "  " + detail : ""));
  }
}

// --- 1. 重抽要用卡片抽的時候那組條件 ----------------------------------------
// 每一個欄位都要「卡片的值贏過即時設定」。少顧一個就是重抽會混用兩組條件，
// rating 就是這樣漏了四十幾個 commit 沒人發現。
{
  const CARD = {
    positive: "1girl, solo, nsfw, explicit",
    loras: [{ folder: "a", file: "b.safetensors", strength: 0.8 }],
    ckpt: "drawn.safetensors",
    rating: "explicit",
    workflowId: "my-wai",
  };
  const LIVE = {
    loras: [{ folder: "z", file: "later.safetensors", strength: 0.2 }],
    ckpt: "now.safetensors",
    rating: "general",
    workflowId: "other",
  };

  const wrong = [];
  for (const key of JOB_CARD_FIELDS) {
    const got = jobFields(CARD, LIVE)[key];
    const want = CARD[key];
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      wrong.push(`${key}: 卡片是 ${JSON.stringify(want)} 但送出 ${JSON.stringify(got)}`);
    }
  }
  ok(`卡片有值時每個欄位都用卡片的（${JOB_CARD_FIELDS.length} 個）`, wrong.length === 0, wrong.join("; "));

  // 卡片沒有的欄位才退回即時設定。
  const fellBack = jobFields({ positive: "x" }, LIVE);
  ok(
    "卡片沒存的欄位退回即時設定",
    JSON.stringify(fellBack.loras) === JSON.stringify(LIVE.loras) &&
      fellBack.ckpt === LIVE.ckpt &&
      fellBack.rating === LIVE.rating &&
      fellBack.workflowId === LIVE.workflowId,
    JSON.stringify(fellBack)
  );

  // 空陣列是有意義的：那張卡就是沒掛 LoRA，不可以被現在掛著的蓋過去。
  const noLora = jobFields({ positive: "x", loras: [] }, LIVE);
  ok("卡片的 loras 是空陣列時不被即時設定蓋過去", noLora.loras.length === 0, JSON.stringify(noLora.loras));
  const builtinCard = jobFields({ positive: "x", workflowId: "" }, LIVE);
  ok("卡片的 workflowId 空字串是內建，不被即時設定蓋過去", builtinCard.workflowId === "", JSON.stringify(builtinCard));

  // 兩邊都沒有時要有安全的預設，不能吐出 undefined 讓伺服器自己猜。
  const bare = jobFields(null, null);
  ok(
    "兩邊都沒有時 rating 預設 explicit、loras 是陣列、positive 是字串",
    bare.rating === "explicit" && Array.isArray(bare.loras) && typeof bare.positive === "string",
    JSON.stringify(bare)
  );
}

// --- 2. 送出去的那個物件，每個欄位都要表過態 --------------------------------
// 這條讀的是 boot.js 的原始碼。用意不是檢查寫法漂不漂亮，而是讓「加了新欄位
// 卻直接寫 settings.xxx」這件事當場紅燈 —— rating 當初就是這樣混進去的，
// 因為那個判斷散在兩個函式裡，沒有任何一個地方需要把清單寫完整。
{
  // 這三個本來就該用送出當下的值：畫布尺寸跟 seed 不屬於「那張卡抽的時候」。
  const LIVE_OK = new Set(["width", "height", "seed"]);
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const at = src.indexOf("await streamGen(");
  const open = src.indexOf("{", at);
  const close = src.indexOf(NL + "      },", open);
  ok("在 boot.js 裡找得到送出 payload 的那個物件", at >= 0 && open > at && close > open);

  if (at >= 0 && close > open) {
    const lines = src.slice(open + 1, close).split(NL);
    const keys = [];
    const bad = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("//")) continue;
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim();
      let val = line.slice(colon + 1).trim();
      if (val.endsWith(",")) val = val.slice(0, -1).trim();
      keys.push(key);
      if (LIVE_OK.has(key)) continue;
      if (val !== `job.${key}`) {
        bad.push(`${key} 的值是 ${val}，應該是 job.${key}（或加進 LIVE_OK 並說明為什麼）`);
      }
    }
    ok(`payload 的欄位數合理（找到 ${keys.length} 個：${keys.join(", ")}）`, keys.length >= 5, keys.join(", "));
    ok("payload 裡除了畫布與 seed 之外都經過 jobFields", bad.length === 0, bad.join("; "));

    const missing = JOB_CARD_FIELDS.filter((k) => !keys.includes(k));
    ok("JOB_CARD_FIELDS 宣告的欄位都真的被送出去", missing.length === 0, missing.join(", "));
  }
}

// --- 3. LoRA 觸發詞的組裝 ---------------------------------------------------
// 觸發詞漏了或組錯，掛上去的 LoRA 等於沒生效，而圖看起來只是「風格沒出來」，
// 很難聯想到是這裡。1364 行的 lora.js 在這之前沒有任何斷言。
{
  const cases = [
    [["a", "b"], "a, b", "兩段用逗號接起來"],
    [["a", ""], "a", "空字串不佔位置"],
    [[" a ", " b "], "a, b", "前後空白要去掉"],
    [["a,", "b"], "a, b", "已經有逗號結尾就不再加一個"],
    [[], "", "全空回空字串"],
    [[null, undefined, "c"], "c", "null / undefined 跳過"],
  ];
  const bad = cases
    .filter(([input, want]) => joinTriggerParts(input) !== want)
    .map(([input, want]) => `${JSON.stringify(input)} 應該是 ${JSON.stringify(want)}，實際 ${JSON.stringify(joinTriggerParts(input))}`);
  ok(`joinTriggerParts 逐例正確（${cases.length} 例）`, bad.length === 0, bad.join("; "));

  const slots = [
    [{ lora: null, twPicks: new Set() }, "", "沒選 LoRA 就沒有觸發詞"],
    [{ lora: { trainedWords: [] }, twPicks: new Set() }, "", "LoRA 沒有觸發詞"],
    [{ lora: { trainedWords: ["only"] }, twPicks: new Set() }, "only", "只有一個觸發詞時不看勾選"],
    [{ lora: { trainedWords: ["x", "y", "z"] }, twPicks: new Set([2, 0]) }, "x, z", "多個時照原順序出，不是照勾選順序"],
    [{ lora: { trainedWords: ["x", "y"] }, twPicks: new Set() }, "", "多個但一個都沒勾＝不給觸發詞"],
  ];
  const bad2 = slots
    .filter(([slot, want]) => slotTriggerText(slot) !== want)
    .map(([slot, want, why]) => `${why}：應該是 ${JSON.stringify(want)}，實際 ${JSON.stringify(slotTriggerText(slot))}`);
  ok(`slotTriggerText 逐例正確（${slots.length} 例）`, bad2.length === 0, bad2.join("; "));
}

// --- 4. 鎖背景捲動：鎖對元素，而且要開幾個就解幾個 --------------------------
// 這一段守的是一個真的發生過的 bug：三個彈窗各自寫 `body.style.overflow = "hidden"`，
// 各自維護一份「還有沒有別的彈窗開著」的選擇器清單（telegram 漏了兩個、
// discord 漏了一個、lora 根本沒鎖）。而且鎖錯了元素 —— boot.css 給 html 設了
// overflow-x: clip，body 的 overflow 就不會往視窗傳遞，所以背景照捲；
// body 反而自己變成捲動容器，把 .rail 的 position: sticky 打斷：
// 捲到 900 開彈窗，左欄往上跳 900px，關掉又跳回來。
{
  const style = document.documentElement.style;
  const bodyStyle = document.body.style;
  style.overflow = "clip";
  bodyStyle.overflow = "";
  const log = [];
  lockScroll("a");
  const bodyUntouched = bodyStyle.overflow === "";
  log.push(["開第一個", style.overflow, scrollLockCount()]);
  lockScroll("b");
  log.push(["開第二個", style.overflow, scrollLockCount()]);
  unlockScroll("a");
  log.push(["關掉第一個", style.overflow, scrollLockCount()]);
  unlockScroll("b");
  log.push(["關掉第二個", style.overflow, scrollLockCount()]);

  ok(
    "鎖的是 documentElement 不是 body",
    log[0][1] === "hidden" && bodyUntouched,
    `html=${log[0][1]} body=${JSON.stringify(bodyStyle.overflow)}`
  );
  ok(
    "還有別的彈窗開著時不能解鎖",
    log[2][1] === "hidden" && log[2][2] === 1,
    JSON.stringify(log[2])
  );
  ok(
    "全部關掉才還原成原本的值（不是清成空字串）",
    log[3][1] === "clip" && log[3][2] === 0,
    JSON.stringify(log[3])
  );

  // 同一個 key 重複開關都不該把帳算錯 —— 這是用集合而不是計數器的理由。
  style.overflow = "clip";
  lockScroll("x");
  lockScroll("x");
  unlockScroll("x");
  const dbl = style.overflow;
  unlockScroll("x");
  unlockScroll("沒開過的");
  ok("同一個 key 開兩次，關一次就解得開", dbl === "clip" && scrollLockCount() === 0, dbl);
  ok("解一把沒開過的鎖不會有事", style.overflow === "clip", style.overflow);
}

// --- Discord 面板的兩種連接方式 ---
// webhook 模式的重點是「少一樣東西」：不必建 bot。但面板上多一個模式，就多一個
// 「加了欄位卻忘記送上去」的失敗方式 —— 那正是這份契約檔開頭講的 rating 出事的樣子。
{
  const src = readFileSync(join(ROOT, "web", "discord.js"), "utf8");
  ok(
    "Discord 面板有兩種連接方式的按鈕",
    src.includes('id="dc-mode-bot"') && src.includes('id="dc-mode-hook"')
  );
  ok("Discord 面板有 webhook 網址欄位", src.includes('id="dc-webhook"'));
  // webhook 網址整條就是憑證（token 在路徑最後一段），跟 bot token 一樣不能是明碼欄位。
  ok(
    "webhook 網址是密碼欄位",
    src.includes('id="dc-webhook" type="password"'),
    "它是憑證，不該用 type=text"
  );
  // 存設定時兩個新欄位都要真的送出去，否則伺服器永遠停在 bot 模式。
  // 要看的是 save() 那一段，不是 refresh() 的 GET —— 兩處打同一個網址，
  // 這條的第一版就切錯視窗、誤報了一次，所以改成從函式本身找起。
  const at = src.indexOf("async function save()");
  const saveBody = at >= 0 ? src.slice(at, at + 900) : "";
  ok("找得到 save() 這一段", at >= 0, "切視窗的錨點不見了，下面兩條會失去意義");
  ok("存設定會把 mode 送上去", saveBody.includes("mode:"), "save() 的 body 裡沒有 mode");
  ok("存設定會把 webhook 送上去", saveBody.includes("webhook:"), "save() 的 body 裡沒有 webhook");

  // 送上去的必須是**面板上選著的**模式，不是伺服器回來的那個。第一版寫成
  // status.mode，於是點了 Webhook 也存不進去（存的還是舊模式），而且狀態列會
  // 立刻改用新模式描述舊資料 —— 面板對使用者說謊。
  ok(
    "存設定送的是面板上選的模式",
    // 只搜 "uiMode" 不夠：save() 的成功分支裡也有一行 uiMode = ...，
    // 整段搜尋照樣命中，把判斷改回 status.mode 也不會紅（第一版就是這樣假綠的）。
    saveBody.includes("mode: uiMode"),
    "save() 送的是 status.mode 的話，切模式永遠存不進去"
  );

  // 連接方式是「你在哪一邊」的選擇，不是「按了會做事」的動作，所以用全站那組
  // 分段控制（方／直／橫 用的 .seg），不要用 primary／ghost 那種動作鈕。
  const modeRow = src.slice(src.indexOf('id="dc-modes"'), src.indexOf('id="dc-modes"') + 420);
  ok("連接方式用全站的分段控制", modeRow.split('class="seg"').length - 1 === 2, modeRow.slice(0, 160));
  ok("分段控制標得出目前選哪一個", src.includes('aria-pressed'), "選中狀態是 .seg[aria-pressed=true] 畫的");
  // role="radiogroup" 對螢幕閱讀器的承諾：Tab 只停在選著的那一個，方向鍵換選項。
  // 以前兩顆都在 Tab 順序裡、方向鍵沒反應 —— 宣告了 radio 卻表現得像兩顆普通按鈕。
  ok("連接方式只有選著的那個在 Tab 順序裡", /el\.tabIndex = on \? 0 : -1/.test(src));
  ok("連接方式用方向鍵切換", /\$\("dc-modes"\)\?\.addEventListener\("keydown"[\s\S]{0,400}Arrow/.test(src));
}

// --- 8. 切換畫面的動效：掛對地方，而且不會變成死按鈕 ------------------------
// 這一段守的三件事，都是這一輪真的踩到的，不是預防性的。
{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
  const css = readFileSync(join(ROOT, "web", "boot.css"), "utf8");

  // (1) 動畫掛在呼叫端，不是掛在 renderCats 的 mode 上。
  //     第一版寫成 `if (mode === "filter") playCatsSwap()`，結果三顆檢視按鈕
  //     完全沒動效 —— 因為「釘選／封禁／只看該時代」走的是 renderCats("search")
  //     （它們只改可見性，共用搜尋那條快路徑），mode 上跟真的搜尋分不出來。
  //     瀏覽器實測才看出 class 從來沒被加上去。
  const vAt = src.indexOf('$("view-filters").addEventListener');
  const vBody = vAt >= 0 ? src.slice(vAt, vAt + 700) : "";
  ok("找得到檢視按鈕的處理函式", vAt >= 0, "切視窗的錨點不見了，下面兩條會失去意義");
  ok(
    "檢視按鈕自己叫動效，不靠 renderCats 的 mode",
    (vBody.match(/playCatsSwap\(\)/g) || []).length === 2,
    "[data-view] 與 #era-only 兩個分支各要一次；靠 mode 判斷的話這三顆按鈕沒有動效"
  );

  // (1b) 動效跑完必須把 is-swapping 拿掉。留著的話，之後任何一個分類由
  //      hidden 轉可見都會**重新符合選擇器**而再放一次 —— 搜尋正好會這樣，
  //      於是「搜尋不給動效」從另一邊被繞過去。實測打字篩掉四個分類再清空，
  //      六個分類全部 cats-swap-in@running。這條擋的是那個。
  const pAt = src.indexOf("function playCatsSwap()");
  const pBody = pAt >= 0 ? src.slice(pAt, src.indexOf("function buildCats()")) : "";
  ok("找得到 playCatsSwap()", pAt >= 0);
  ok(
    "動效跑完會把 class 拿掉",
    pBody.includes("setTimeout") && pBody.split('remove("is-swapping")').length - 1 === 2,
    "要兩次：一次重播前清掉，一次跑完收尾。少了收尾那次，搜尋會跟著閃"
  );
  // 錯開的間隔只能有一份。CSS 算 animation-delay、JS 算「什麼時候跑完」，
  // 兩邊各寫一個數字遲早走散：CSS 改大、JS 提早收尾，動畫會被切斷。
  ok("錯開間隔是共用的 token", pBody.includes("--cats-stagger") && css.includes("--cats-stagger:"));

  // (2) 搜尋輸入刻意不給動效。連續輸入每 120 毫秒觸發一次，每打一個字閃一下
  //     只會更吵 —— 「動效要有目的」那條。這裡守住它不會被順手加回去。
  const qAt = src.indexOf('$("q").addEventListener("input"');
  const qBody = qAt >= 0 ? src.slice(qAt, qAt + 260) : "";
  ok("找得到搜尋輸入的處理函式", qAt >= 0);
  ok("搜尋輸入不放動效", !qBody.includes("playCatsSwap"), "連續輸入每打一個字閃一下會更吵");

  // (3) 檢視器換圖的 decode 要有保底。decode() 不保證 settle（分頁在背景時
  //     實測就不會），沒有保底的話 ‹ › 兩顆按鈕是**死的** —— 按三下、等三秒，
  //     seed 完全不動。卡片淡入那段早就踩過同一個坑，所以那裡有 3000ms 保底。
  const fAt = src.indexOf("function fillViewer(");
  const fBody = fAt >= 0 ? src.slice(fAt, src.indexOf("function fillViewerInfo(")) : "";
  ok("找得到 fillViewer()", fAt >= 0);
  ok("換圖前先解碼", fBody.includes(".decode()"), "直接換 src 會空一幀，那就是「硬跳」");
  ok(
    "解碼有保底，按鈕不會變死的",
    /setTimeout\(paint/.test(fBody),
    "decode() 不 settle 的時候（分頁在背景）上一張／下一張會完全沒反應"
  );
  ok("連按時只畫最後一張", fBody.includes("VIEW_NAV_GEN"), "非同步 decode 回來的順序可能跟按鍵順序不同");

  // (4) 三條警告改成收合式之後，任何一條分支再寫 hidden = true 就會變回硬跳。
  const cAt = src.indexOf("function updateHeatClash()");
  const cEnd = src.indexOf("function identitySummary(");
  const cBody = cAt >= 0 && cEnd > cAt ? src.slice(cAt, cEnd) : "";
  ok("找得到三條警告那一段", cBody.length > 0);
  ok(
    "警告用收合，不用 display:none",
    cBody.length > 0 && !cBody.includes("note.hidden = true"),
    "hidden 沒有過場：一條兩三行的警告一出現就把底下整條側欄推開幾十像素"
  );

  // 收合靠的是 .clash > span 能被裁掉。少了 overflow:hidden，0fr 的格子
  // 會被子元素的 min-content 撐開，收不回去。span 在 HTML 裡也要存在。
  //
  // 下面三條要切出**規則本體**再看宣告，不能整份搜字串 —— 這兩條的第一版就是
  // 這樣假綠的：搜 "grid-template-rows" 會命中同一條規則裡的 transition，
  // 搜 ".clash.is-on" 會命中下面那條 `.clash.is-on > span`。把 0fr 整行刪掉、
  // 把展開規則改名，兩條都照樣通過。
  const rule = (sel) => {
    const at = css.indexOf(sel + " {");
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };
  ok(
    "警告的收合軌道還在",
    rule(".clash").includes("grid-template-rows: 0fr"),
    "沒有 0fr 就沒有收合，警告會用原本的高度直接卡在那裡"
  );
  ok(
    "展開狀態還在",
    rule(".clash.is-on").includes("grid-template-rows: 1fr"),
    "沒有 1fr 就展不開，警告永遠是 0 高、等於看不見"
  );
  ok(
    "裡層裁得掉",
    rule(".clash > span").includes("overflow: hidden"),
    "少了 overflow:hidden，0fr 的格子會被子元素的 min-content 撐開，收不回去"
  );
  ok(
    "三條警告的 HTML 都有裡層",
    (html.match(/class="hint clash" id="[a-z-]+" hidden><span><\/span>/g) || []).length === 3,
    "少了 <span> 就沒有能裁的子元素"
  );

  // (5) 分級變動原本有自己的 .rating-changed .cats 淡入。那個意圖已經由
  //     cats-swap-in 承接，兩個都留會相乘（外層 0.45→1 疊內層 0→1，中段
  //     亮度掉到 0.67），而且收尾時間不同，看起來像慢了一拍。
  ok("分級的那層淡入已經收掉", !css.includes("rating-fade"), "兩層淡入會相乘");
  // 守的是**程式碼**不是註解：setRating 裡留著一句「這裡本來有一段
  // .rating-changed 淡入」，那是該留的說明。第一版整份搜字串，被自己的
  // 註解絆倒了 —— 契約要問「有沒有人再加這個 class」，不是「有沒有人提到它」。
  ok(
    "對應的 class 也沒人再加",
    !src.includes('classList.add("rating-changed")'),
    "CSS 收掉了，JS 這邊會變成死碼；兩層淡入也會回來"
  );
}

// --- 9. 引擎算出來的矛盾要真的顯示出來 --------------------------------------
// drawOne() 每次都算 contradictions() 並放進回傳值的 conflicts。2026-09-18 之前
// **沒有任何地方讀它** —— `grep -rn conflicts web/*.js` 只命中 engine.js 自己。
// 引擎知道「這張圖同時是室內又室外」，然後把結論丟掉。
//
// 這一條守的是那條線接著：boot.js 要呼叫 clashLine 並畫到卡片上。
{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const eng = readFileSync(join(ROOT, "web", "engine.js"), "utf8");
  ok("engine 匯出 clashLine", eng.includes("export function clashLine("));
  ok("boot.js 匯入 clashLine", src.includes("clashLine,"));
  ok("boot.js 真的呼叫它", src.includes("clashLine(lex,"));
  // 畫在卡片上，跟「釘選未入」同一個位置。只有匯入沒有畫等於沒接。
  const at = src.indexOf("function paintPinMiss(");
  const body = at >= 0 ? src.slice(at, at + 900) : "";
  ok("找得到卡片警告那一段", at >= 0);
  ok("矛盾畫成卡片上的一行警告", body.includes("pos-clash"), "沒有 .warn.pos-clash 就是算了不顯示");
  ok("釘選未入那一行還在", body.includes("pin-miss"));
}

// --- 10. 頂欄通知設定：一個入口、兩個服務 -----------------------------------
// Telegram 和 Discord 各放一顆頂欄按鈕時，狀態分散又擠壓小螢幕的工具列。
// 這裡不測某個 CSS 像素值，而是守住互動的結構：一個設定入口、兩個可辨識
// 的服務選項，並要求選單切換只走 compositor-friendly 的屬性。
{
  const servicePath = join(ROOT, "web", "service-settings.js");
  const src = existsSync(servicePath) ? readFileSync(servicePath, "utf8") : "";
  const tg = readFileSync(join(ROOT, "web", "telegram.js"), "utf8");
  const dc = readFileSync(join(ROOT, "web", "discord.js"), "utf8");
  const lora = readFileSync(join(ROOT, "web", "lora.js"), "utf8");
  const css = readFileSync(join(ROOT, "web", "boot.css"), "utf8");

  ok("通知設定有共用模組", src.length > 0, "缺少 web/service-settings.js，頂欄會回到兩顆分散按鈕");
  ok(
    "通知設定只有一個齒輪入口",
    (src.match(/id="service-settings-btn"/g) || []).length === 1 && src.includes('aria-label="通知設定"'),
    "入口應該是一顆具名的設定按鈕，不是 Telegram／Discord 各一顆"
  );
  ok(
    "通知選單保留 Telegram 與 Discord 兩個品牌選項",
    src.includes('data-service="telegram"') && src.includes('data-service="discord"') && src.includes("TELEGRAM_ICON") && src.includes("DISCORD_ICON"),
    "服務不能只剩文字或其中一個品牌圖示"
  );
  ok(
    "Telegram 與 Discord 不再自行注入頂欄按鈕",
    !tg.includes('id = "tg-btn"') && !dc.includes('id = "dc-btn"'),
    "留下舊按鈕會重新出現兩個入口"
  );
  ok(
    "服務選單的開關只轉場透明度與位移",
    css.includes(".service-menu") && css.includes("opacity var(--dur-ui)") && css.includes("transform var(--dur-ui)") && !css.includes(".service-menu {\n  transition: height"),
    "切換若動畫高度會推動頂欄，造成畫面跳動"
  );
  ok(
    "底模按鈕使用模型層疊圖示，不再誤用齒輪",
    lora.includes("ckpt-layers") && !lora.includes("ckpt-gear"),
    "底模應使用 layers 語意圖示，避免與通知設定齒輪混淆"
  );
}

// --- 11. Workflow 面板保留 ComfyUI 位址設定 --------------------------------
// README 對使用者承諾可以從畫面改 ComfyUI 位址。Workflow 面板改版時若只留下
// profile 選擇，遠端／區網 Comfy 就只能回頭改設定檔，且既有 /api/comfy 入口變死碼。
{
  const src = readFileSync(join(ROOT, "web", "workflow.js"), "utf8");
  ok("workflow 面板有 ComfyUI 網址欄位", src.includes('id="wf-url"') && src.includes('id="wf-url-save"'));
  ok("workflow 面板會讀取 ComfyUI 網址", src.includes('getJson("/api/comfy")'));
  ok("workflow 面板會儲存 ComfyUI 網址", src.includes('getJson("/api/comfy", {') && src.includes('method: "POST"'));
  const openAt = src.indexOf("function openModal(");
  const closeAt = src.indexOf("function closeModal(", openAt);
  const openBody = openAt >= 0 && closeAt > openAt ? src.slice(openAt, closeAt) : "";
  ok("workflow 面板開啟後把焦點移進 dialog", openBody.includes('$("wf-close")?.focus()'));
  ok(
    "workflow API 有逾時，不會永遠卡在讀取中",
    src.includes("AbortSignal.timeout") && src.includes("連線逾時"),
    "fetch 必須有截止時間，且要把逾時轉成畫面可讀的錯誤"
  );
  ok(
    "快速切換 workflow 會丟棄舊回應",
    src.includes("workflowRequestGeneration") && src.includes("requestedId !== WORKFLOW_ID"),
    "舊 profile 回應不可覆蓋使用者後選的新 profile"
  );
  ok(
    "mapping 寫入會依序執行",
    src.includes("mappingWrite") && src.includes("mappingWrite.then"),
    "連點 mapping 不可讓舊回應最後寫回"
  );
  ok(
    "大型 workflow 在讀入記憶體前就被拒絕",
    src.indexOf("file.size") >= 0 && src.indexOf("file.size") < src.indexOf("file.text()"),
    "必須先檢查 5 MB 上限再呼叫 file.text()"
  );
  ok(
    "workflow dialog 會攔住 Tab 焦點",
    src.includes('e.key === "Tab"') && src.includes("focusable"),
    "鍵盤焦點不可跑到 modal 背後"
  );

  const css = readFileSync(join(ROOT, "web", "lora.css"), "utf8");
  const mobileAt = css.indexOf("@media (max-width: 760px)");
  const mobileCss = mobileAt >= 0 ? css.slice(mobileAt) : "";
  ok(
    "手機版 workflow selector 能覆蓋桌面雙欄",
    mobileCss.includes(".wf-modal .lora-modal-inner") && mobileCss.includes("grid-template-columns: 1fr"),
    "手機 selector specificity 必須至少等於桌面規則"
  );
  ok(
    "手機 ComfyUI 網址輸入不觸發 iOS 自動縮放",
    mobileCss.includes(".wf-url-row input") && mobileCss.includes("font-size: 16px"),
    "mobile input font-size 必須至少 16px"
  );
}

// --- 9. 左欄搜尋：重用建表時的 DOM 索引，不在每次輸入重走祖先與選擇器 ----------
{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const at = src.indexOf("function syncVisibility(");
  const end = src.indexOf("function renderCats(", at);
  const body = at >= 0 && end > at ? src.slice(at, end) : "";
  ok("找得到左欄可見性同步函式", body.length > 0);
  ok(
    "搜尋熱路徑使用預先建立的 DOM 索引",
    body.includes("catDomIndex") && !body.includes(".closest(") && !body.includes("querySelectorAll("),
    "每打一個字都對上千個 tag 做 closest/querySelectorAll，會製造同步 layout 與大量 DOM traversal"
  );
}

{
  ok("前景輪詢是 2500ms", loraPollDelay(false, 8000) === 2500);
  ok("背景輪詢會拉長", loraPollDelay(true, 2500) === 4000);
  ok("背景輪詢有上限", loraPollDelay(true, 30000) === 30000);
  ok("LoRA 推送連不上時一次比一次等久（2.6 秒起）、最多 30 秒", loraFailDelay(0) === 2560 && loraFailDelay(2560) === 4096 && loraFailDelay(30000) === 30000);
}

{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const album = readFileSync(join(ROOT, "web", "album.js"), "utf8");
  ok("抽牌會開 trace", src.includes("trace: true"));
  ok("卡片有收藏按鈕", src.includes("fav-shot"));
  ok("有作品冊入口", existsSync(join(ROOT, "web", "album.js")));
  ok("有 commands 介面", existsSync(join(ROOT, "web", "commands.js")));
  ok("有 trace 模組", existsSync(join(ROOT, "web", "trace.js")));
  ok("有 rating 規則模組", existsSync(join(ROOT, "web", "rules", "rating.js")));
  ok(
    "commands pin 用 applyPin，不會誤切成封禁",
    /pin\(tag\) \{[\s\S]{0,180}applyPin\(lex/.test(src),
    "onTagClick 會在釘選上再點一次變成封禁",
  );
  ok(
    "配方重現時若正在抽圖就先退出",
    /async function generateFromRecipe[\s\S]{0,400}if \(running\)/.test(src),
  );
  ok(
    "為什麼入口做在卡片 bar 裡，收合不加高",
    src.includes("why-btn") && src.includes("複製 POS") && src.includes("ghost why-btn"),
  );
  ok("作品冊打開才拉清單", album.includes("function openModal") && /function openModal\(\) \{[\s\S]*refresh\(/.test(album));
  ok(
    "initAlbum 啟動時不預先打 /api/recipes",
    !/export function initAlbum[\s\S]*refresh\(\)\.catch/.test(album),
  );
  ok(
    "抽圖把 presetOwned 交給 ownedTagSet，不當 Set 展開物件",
    src.includes("ownedTagSet(") && !src.includes("new Set(presetOwned || [])"),
  );
  const applyRecipeBody = src.match(/async function applyRecipeToBench\b[\s\S]*?\n}/)?.[0] || "";
  ok(
    "套用配方會重畫時代與尺寸按鈕",
    applyRecipeBody.includes("renderEras()") && applyRecipeBody.includes("syncSizeButtons()"),
  );
  ok(
    "卡片取消收藏要確認",
    album.includes("window.confirm") && /dataset.recipeId[\s\S]{0,400}confirm/.test(album),
  );
  ok(
    "配方 LoRA 觸發詞不把兩槽合成一串再寫進每一槽",
    !/trigger:\s*currentTriggerText\(\)/.test(src),
  );
}

{
  ok("強度 0 要保留", typeof loraStrengthFromSpec === "function" && loraStrengthFromSpec({ strength: 0 }) === 0);
  ok("缺強度時用 0.8", typeof loraStrengthFromSpec === "function" && loraStrengthFromSpec({}) === 0.8);
  ok("強度 1 原樣", typeof loraStrengthFromSpec === "function" && loraStrengthFromSpec({ strength: 1 }) === 1);

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/loras")) {
      return {
        json: async () => ({
          items: [
            { file: "a.safetensors", name: "a", folder: "style", trainedWords: ["alpha", "beta"] },
            { file: "b.safetensors", name: "b", folder: "style", trainedWords: ["gamma", "delta"] },
          ],
        }),
      };
    }
    if (u.includes("/api/checkpoints")) {
      return { json: async () => ({ items: [{ ckpt_name: "wai.safetensors", file: "wai.safetensors", title: "wai" }] }) };
    }
    throw new Error("unexpected fetch " + u);
  };
  invalidateModelLists();
  // 觸發詞整串變了就發 mochi:lora-triggers（疊印台試印的尺度跟著重畫；GPT Sol 第十七輪審查）。
  const prevDispatch = globalThis.dispatchEvent;
  const triggerEvents = [];
  globalThis.dispatchEvent = (e) => {
    triggerEvents.push(e.type);
    return true;
  };
  const missing = await applyRecipeModels({
    loras: [
      { file: "a.safetensors", name: "a", strength: 0.5, trigger: "beta" },
      { file: "b.safetensors", name: "b", strength: 1, trigger: "gamma" },
    ],
  });
  const afterApply = triggerEvents.filter((t) => t === "mochi:lora-triggers").length;
  await applyRecipeModels({
    loras: [
      { file: "a.safetensors", name: "a", strength: 0.5, trigger: "beta" },
      { file: "b.safetensors", name: "b", strength: 1, trigger: "gamma" },
    ],
  });
  const afterSame = triggerEvents.filter((t) => t === "mochi:lora-triggers").length;
  globalThis.dispatchEvent = prevDispatch;
  ok("換了 LoRA（觸發詞整串變了）發 mochi:lora-triggers；一樣的不再發", afterApply === 1 && afterSame === 1, JSON.stringify(triggerEvents));
  const loraSrc = readFileSync(join(ROOT, "web", "lora.js"), "utf8");
  ok(
    "強度滑桿、勾觸發詞、選 LoRA／清空（renderGenCurrent）都走 notifyTriggers",
    /function renderGenCurrent\(\) \{\s*notifyTriggers\(\);/.test(loraSrc) && /lm-strength-out[\s\S]{0,400}notifyTriggers\(\)/.test(loraSrc) && /twPicks\.delete\(i\);[\s\S]{0,400}notifyTriggers\(\)/.test(loraSrc),
  );
  ok("只有一個觸發詞：畫成唯讀的字，不給勾選框", /const fixed = tw\.length === 1;[\s\S]{0,600}fixed \? null : document\.createElement\("input"\)/.test(loraSrc));
  globalThis.fetch = prevFetch;
  ok("套用配方時清單都找得到", Array.isArray(missing) && missing.length === 0, JSON.stringify(missing));
  const payload = currentLorasPayload();
  ok(
    "套用後每槽觸發詞跟配方一樣",
    payload[0]?.trigger === "beta" && payload[1]?.trigger === "gamma",
    JSON.stringify(payload),
  );
  ok(
    "套用後強度跟配方一樣",
    payload[0]?.strength === 0.5 && payload[1]?.strength === 1,
    JSON.stringify(payload),
  );
  ok("currentTriggerText 是兩槽分開組的", currentTriggerText() === "beta, gamma", currentTriggerText());
}

// --- 底模預覽只在底模視窗打開時才載 ------------------------------------------
// 實測：預設底模 waiIllustriousSDXL_v170 的預覽是 2048×2688、5.9 MB 的 PNG，
// 顯示成 55×55。開機時 fetchCkpts() 順手 renderCkptCurrent()，把它塞進**關著的**
// 底模視窗 —— 佔每次開頁總傳輸的 95%，快取命中也要再解碼一次（約 42 ms、21 MB）。
// 套用作品冊配方走 selectCkpt()，還會連整份清單（17 列、8.7 MB）一起畫。
// 打開視窗的 openCkptModal() 本來就會重畫，所以關著的時候什麼都不必畫。
{
  const loads = [];
  let modalOpen = false;
  const fakeEl = (id) => {
    const el = {
      id,
      value: "",
      dataset: {},
      style: {},
      children: [],
      classList: {
        contains: (c) => id === "ckpt-modal" && c === "open" && modalOpen,
        add() {},
        remove() {},
        toggle() {},
      },
      setAttribute() {},
      addEventListener() {},
      querySelector: () => fakeEl(""),
      append(...xs) { el.children.push(...xs); },
      appendChild(x) { el.children.push(x); return x; },
      replaceChildren() { el.children = []; },
    };
    let src = "";
    Object.defineProperty(el, "src", {
      get: () => src,
      set: (v) => {
        src = String(v);
        loads.push({ src, lazy: el.loading === "lazy" });
      },
    });
    return el;
  };
  const prevDoc = { get: document.getElementById, create: document.createElement };
  document.getElementById = (id) => (id === "lora-toast" ? null : fakeEl(id));
  document.createElement = () => fakeEl("");
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/checkpoints")) {
      return {
        json: async () => ({
          items: [
            { ckpt_name: "wai.safetensors", file: "wai.safetensors", title: "wai", preview: "wai.preview.png" },
            { ckpt_name: "hsk.safetensors", file: "hsk.safetensors", title: "hsk", preview: "hsk.preview.png" },
          ],
        }),
      };
    }
    if (u.includes("/api/loras")) return { json: async () => ({ items: [] }) };
    throw new Error("unexpected fetch " + u);
  };

  invalidateModelLists();
  await applyRecipeModels({ checkpoint: "hsk.safetensors" });
  const closedLoads = loads.filter((l) => l.src.includes("ckpt-preview"));
  ok(
    "底模視窗關著時不載任何預覽圖",
    closedLoads.length === 0,
    `關著的視窗裡載了 ${closedLoads.length} 張：${closedLoads.map((l) => l.src).join("、")}`,
  );

  loads.length = 0;
  modalOpen = true;
  await applyRecipeModels({ checkpoint: "wai.safetensors" });
  const openLoads = loads.filter((l) => l.src.includes("ckpt-preview"));
  ok("底模視窗打開時照常畫預覽", openLoads.length > 0, "修過頭：打開視窗也看不到預覽");
  const eagerRows = openLoads.filter((l) => !l.lazy && l.src.includes("hsk"));
  ok(
    "清單裡非目前底模的縮圖延後載入",
    eagerRows.length === 0,
    `${eagerRows.length} 張清單縮圖沒有 loading="lazy"，一打開視窗就全部下載`,
  );

  globalThis.fetch = prevFetch;
  document.getElementById = prevDoc.get;
  document.createElement = prevDoc.create;
  invalidateModelLists();
}

// --- 介面與交互的六道守衛 -----------------------------------------------------
// 這六條各自對應一個量到的洞，不是泛用的可及性清單。寫在這裡的理由跟檔頭一樣：
// 能抽成純函式的就抽（存組合、背景 inert），抽不動的就守原始碼的形狀。

// 1. 生圖失敗不是斷頭路：重抽鈕在 .card.is-done 以外也要露出來。
//    redo 的機制（resetCardForRedo 會清掉 is-fail）本來就吃得下失敗的卡片，
//    擋住它的一直只有這幾條 CSS 選擇器。
{
  // 工作目錄的行尾是 CRLF（.gitattributes 是 text=auto），跨行比對前先正規化，
  // 不然這條守衛會因為 git 換了一次行尾就無聲地變成永遠綠。
  const css = readFileSync(join(ROOT, "web", "boot.css"), "utf8").split(CR).join("");
  ok(
    "失敗的卡片看得到重抽鈕",
    css.includes(".card.is-fail .redo-shot") && css.includes(".card.is-img-fail .redo-shot"),
    "boot.css 只讓 .card.is-done 顯示 .redo-shot",
  );
  // display:grid 只讓它進版面，.redo-shot 的基準是 opacity:0 / pointer-events:none。
  // 少了這一組就是畫出來卻永遠透明、按不到。
  // 同一組選擇器出現兩次：一次開 display，一次開 opacity。要的是後者。
  const sel = ".card.is-fail .redo-shot," + NL + ".card.is-img-fail .redo-shot {";
  let alwaysOn = false;
  for (let at = css.indexOf(sel); at >= 0; at = css.indexOf(sel, at + 1)) {
    const body = css.slice(at, css.indexOf("}", at));
    if (body.includes("opacity: 1;") && body.includes("pointer-events: auto;")) alwaysOn = true;
  }
  ok("失敗卡片的重抽鈕不必滑過就看得見、按得到", alwaysOn, "只有 display:grid，沒有把 opacity／pointer-events 打開");
  const touchBlock = css.slice(css.indexOf("@media (hover: none) {"));
  ok(
    "觸控裝置上失敗卡片的重抽鈕直接常亮",
    touchBlock.includes(".card.is-fail .redo-shot"),
    "手機沒有 hover，不常亮就等於沒有",
  );
}

// 2.「清除釘選」會連封禁一起清掉 —— 那就得說出口，而且要收得回來。
{
  const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  ok(
    "清除鈕的字面說得出它也清封禁",
    /id="clear-pins"[^>]*>[^<]*關掉/.test(html) || /id="clear-pins"[^>]*>[^<]*封禁/.test(html),
    "按鈕只寫「清除釘選」，但 handler 同時清掉 userBanned",
  );
  ok("清除釘選有復原窗", src.includes("clearedSnapshot"), "清掉就沒了，沒有任何回頭路");
  ok(
    "復原窗開著時又動了釘選，窗要收掉",
    src.includes("onPinsTouched") && /onPinsTouched = \(\) => \{[\s\S]{0,200}?endClearUndo\(\)/.test(src),
    "七秒內新釘的字會被「復原」連帶抹掉",
  );
  ok(
    "清除釘選會出聲（跟清除權重／清除必抽一致）",
    /clear-pins[\s\S]{0,900}?speak\(/.test(src),
    "隔壁兩顆都有 speak()，只有這顆靜悄悄",
  );
}

// 3. 存釘選組合：sanitize 丟掉的時候不准還說「已存」。
{
  // knownTags 查的是 lex.byTag，兩個字夠了。
  const lexStub = { byTag: new Map([["a", {}], ["b", {}]]) };
  const base = [{ name: "有的", tags: ["a"] }];
  const blank = addPinPreset(base, { name: "   ", tags: ["a"] }, lexStub);
  ok("空白名稱存不進去，而且說得出原因", blank.ok === false && blank.reason === "empty", JSON.stringify(blank));
  const dup = addPinPreset(base, { name: "有的", tags: ["b"] }, lexStub);
  ok("重名存不進去，而且說得出原因", dup.ok === false && dup.reason === "duplicate", JSON.stringify(dup));
  const full = Array.from({ length: 16 }, (_, i) => ({ name: "n" + i, tags: ["a"] }));
  const over = addPinPreset(full, { name: "第十七個", tags: ["b"] }, lexStub);
  ok("滿 16 組之後存不進去，而且說得出原因", over.ok === false && over.reason === "full", JSON.stringify(over));
  const good = addPinPreset(base, { name: "新的", tags: ["b"] }, lexStub);
  ok("正常的存得進去", good.ok === true && good.list.length === 2, JSON.stringify(good));
  ok("存進去不會動到原本那份", base.length === 1, JSON.stringify(base));
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  ok("存組合的 handler 走 addPinPreset", src.includes("addPinPreset("), "還在自己 push 完就無條件說已存");
}

// 4. 權重要有鍵盤進得去的路。.w-flag 是 <button> 裡的 span[role=button]，
//    永遠拿不到焦點 —— 唯一能補的位置是字牌自己身上的一個按鍵。
{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  ok("字牌上有按鍵可以打開權重彈窗", src.includes("openWeightPopFromFocus"), "權重只有滑鼠進得去");
  const help = readFileSync(join(ROOT, "web", "lora.js"), "utf8");
  const panelStart = help.indexOf("shortcuts-panel");
  const panel = help.slice(panelStart, help.indexOf("document.body.appendChild(ov)", panelStart));
  ok("快捷鍵面板列了開權重那顆鍵", panel.includes(">W<"), "加了鍵卻沒寫在說明裡，等於沒加");
  ok("快捷鍵面板也列了無限抽的 I", panel.includes(">I<"), "I 早就綁了，面板一直沒寫");
}

// 5. 權重彈窗關掉要把焦點還回去 —— 大圖檢視器（VIEW_RETURN）做對了，這裡漏了。
{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  ok("權重彈窗記得從哪裡開的", src.includes("weightPopReturn"), "關掉之後焦點掉到 body，Tab 要從頭來過");
}

// 6. 彈窗開著時背景要 inert —— 七個疊層都是 aria-modal，但背後的 .shell／.dock
//    還在 tab 序裡，Tab 會直接走出去。共同的掛勾是 lockScroll：七個都呼叫它。
{
  const style = document.documentElement.style;
  const prevKids = document.body.children;
  style.overflow = "clip";
  const mk = (id) => ({ id, tagName: "DIV", inert: false });
  const mast = mk("mast");
  const shell = mk("shell");
  const dock = mk("dock");
  const live = mk("live");
  const loraModal = mk("lora-modal");
  const tarot = mk("lora-tarot");
  const closedModal = mk("tg-modal");
  closedModal.inert = true;
  document.body.children = [mast, shell, dock, live, loraModal, tarot, closedModal];

  loraModal.inert = false;
  lockScroll("lora-modal");
  ok(
    "彈窗開著時背景進 inert",
    mast.inert === true && shell.inert === true && dock.inert === true,
    `mast=${mast.inert} shell=${shell.inert} dock=${dock.inert}`,
  );
  ok("開著的那個彈窗自己不會被 inert", loraModal.inert === false, String(loraModal.inert));
  ok("aria-live 區不能被 inert，不然彈窗裡的播報會消失", live.inert === false, String(live.inert));

  tarot.inert = false;
  lockScroll("lora-tarot");
  ok("疊第二層時兩層都是活的", loraModal.inert === false && tarot.inert === false, `${loraModal.inert} ${tarot.inert}`);

  unlockScroll("lora-tarot");
  ok("關掉第二層，第一層還是活的、背景還鎖著", loraModal.inert === false && shell.inert === true, `${loraModal.inert} ${shell.inert}`);

  unlockScroll("lora-modal");
  ok(
    "全部關掉，背景放出來",
    mast.inert === false && shell.inert === false && dock.inert === false,
    `mast=${mast.inert} shell=${shell.inert} dock=${dock.inert}`,
  );
  ok(
    "本來就關著的彈窗不會被順手打開",
    closedModal.inert === true,
    "解鎖時不分青紅皂白清 inert，會把關著的彈窗放回 tab 序",
  );
  document.body.children = prevKids;
  style.overflow = "clip";
}

// --- 作品冊：印樣、篩選、缺件 -------------------------------------------------
// 這一組守的是「重新設計之後不要又退回檔名列表」。三個篩選變數以前被讀、
// 卻從來沒有人寫，整組篩選器是空殼而且沒有任何測試看得見 —— 所以先把純的
// 那一半（篩選、排序、籤條選項、說明行）抽出來，讓它們有斷言可守。

const ALBUM_FIXTURE = [
  { id: "a", name: "江戶 · 煮飯", era: "edo", rating: "explicit", seed: 1, checkpoint: "m/wai17.safetensors", loras: ["s/film.safetensors"], updatedAt: "2026-09-03T00:00:00Z", image: { file: "a.png" } },
  { id: "b", name: "泳池 · 逆光", era: "modern", rating: "sensitive", seed: 2, checkpoint: "m/wai17.safetensors", loras: [], updatedAt: "2026-09-05T00:00:00Z" },
  { id: "c", name: "維多利亞舞會", era: "victorian", rating: "general", seed: 3, checkpoint: "m/wai14.safetensors", loras: ["s/film.safetensors", "c/nurse.safetensors"], updatedAt: "2026-09-01T00:00:00Z", image: { file: "c.png" }, thumbnail: { file: "c-thumb.png" } },
];

{
  const names = (rows) => rows.map((r) => r.id).join("");

  ok("沒有篩選就是全部", names(albumRows(ALBUM_FIXTURE, {})) === "bac", names(albumRows(ALBUM_FIXTURE, {})));
  ok(
    "預設照 updatedAt 由新到舊",
    names(albumRows(ALBUM_FIXTURE, { sort: "time" })) === "bac",
    names(albumRows(ALBUM_FIXTURE, { sort: "time" })),
  );
  ok("照名稱排是用 zh-Hant 的規則", albumRows(ALBUM_FIXTURE, { sort: "name" }).length === 3);

  // 搜得到中文時代名，是這次才加的：詞庫裡存的是 edo／victorian，
  // 畫面上寫的是江戶／維多利亞，使用者搜的一定是後者。
  ok(
    "搜尋吃得下中文時代名",
    names(albumRows(ALBUM_FIXTURE, { query: "江戶" })) === "a",
    names(albumRows(ALBUM_FIXTURE, { query: "江戶" })),
  );
  ok("搜尋吃得下底模檔名", names(albumRows(ALBUM_FIXTURE, { query: "wai14" })) === "c");
  ok("搜尋不分大小寫", names(albumRows(ALBUM_FIXTURE, { query: "WAI14" })) === "c");
  ok("搜不到就是空的，不是全部", albumRows(ALBUM_FIXTURE, { query: "zzz" }).length === 0);

  // 這三條以前都是死的：變數被讀，沒有任何一行寫進去。
  ok(
    "底模籤條篩得動",
    names(albumRows(ALBUM_FIXTURE, { ckpt: "m/wai17.safetensors" })) === "ba",
    names(albumRows(ALBUM_FIXTURE, { ckpt: "m/wai17.safetensors" })),
  );
  ok("底模是整條比對，不是字串包含", albumRows(ALBUM_FIXTURE, { ckpt: "wai17.safetensors" }).length === 0);
  ok("時代籤條篩得動", names(albumRows(ALBUM_FIXTURE, { era: "victorian" })) === "c");
  ok(
    "LoRA 籤條篩得動",
    names(albumRows(ALBUM_FIXTURE, { lora: "s/film.safetensors" })) === "ac",
    names(albumRows(ALBUM_FIXTURE, { lora: "s/film.safetensors" })),
  );
  ok("兩條籤疊起來是交集", names(albumRows(ALBUM_FIXTURE, { ckpt: "m/wai17.safetensors", era: "edo" })) === "a");
  ok("篩不到任何一筆就回空陣列", albumRows(ALBUM_FIXTURE, { ckpt: "m/wai14.safetensors", era: "edo" }).length === 0);
  ok("傳進來的陣列不會被就地排序", ALBUM_FIXTURE[0].id === "a", ALBUM_FIXTURE.map((r) => r.id).join(""));
}

{
  const opts = albumChipOptions(ALBUM_FIXTURE);
  ok(
    "底模籤條照出現次數排",
    opts.ckpt.map((o) => `${o.value}:${o.count}`).join(" ") === "m/wai17.safetensors:2 m/wai14.safetensors:1",
    JSON.stringify(opts.ckpt),
  );
  ok("LoRA 籤條把每一個都算進去", opts.lora.length === 2 && opts.lora[0].count === 2, JSON.stringify(opts.lora));
  ok("時代籤條三種各一", opts.era.length === 3, JSON.stringify(opts.era));

  // 只有一種值的那條籤，按下去篩不掉任何東西 —— 列出來只是佔掉印樣的高度。
  const same = ALBUM_FIXTURE.map((it) => ({ ...it, checkpoint: "only.safetensors" }));
  ok("整本只有一個底模時整條籤不列", albumChipOptions(same).ckpt.length === 0, JSON.stringify(albumChipOptions(same).ckpt));
  ok("空的作品冊不會炸", albumChipOptions([]).era.length === 0 && albumChipOptions(null).ckpt.length === 0);
}

{
  // 自動命名是「現代 · seed 2928072855」。說明行再印一次時代和 seed，
  // 同一格就把同一件事講兩遍，第二遍不帶任何新消息。
  const auto = { name: "現代 · seed 2928072855", era: "modern", rating: "explicit", seed: 2928072855, checkpoint: "m/wai17.safetensors" };
  const line = captionMeta(auto);
  ok("說明行不重複名字裡已經有的時代", !line.includes("現代"), line);
  ok("說明行不重複名字裡已經有的 seed", !line.includes("seed"), line);
  ok("說明行留下名字沒講的分級", line.includes("色情"), line);
  ok("底模只留最後一段路徑", line.includes("wai17.safetensors") && !line.includes("m/"), line);
  ok(
    "整本同一個底模時說明行不印底模",
    !captionMeta(auto, { showCkpt: false }).includes("wai17"),
    captionMeta(auto, { showCkpt: false }),
  );
  const named = captionMeta({ name: "我自己取的", era: "edo", rating: "general", seed: 7, checkpoint: "a.safetensors" });
  ok("名字沒提到的就照常印出來", named === "江戶 · 全年齡 · seed 7 · a.safetensors", named);
}

{
  ok("有縮圖就用縮圖", recipeThumbUrl(ALBUM_FIXTURE[2]) === "/api/recipes/files/c-thumb.png", recipeThumbUrl(ALBUM_FIXTURE[2]));
  ok("沒縮圖就退回原圖", recipeThumbUrl(ALBUM_FIXTURE[0]) === "/api/recipes/files/a.png");
  ok("兩個都沒有就給空字串，不是 undefined", recipeThumbUrl(ALBUM_FIXTURE[1]) === "");
  ok("檔名要跳脫，不能直接串進網址", recipeThumbUrl({ image: { file: "a b&c.png" } }).includes("a%20b%26c.png"));
}

{
  // 底模或工作流不在就真的生不出來；LoRA 不在只是風格會掉。
  ok("底模不在就重現不了", canReproduce({ checkpoint: true, loras: [], workflow: false }) === false);
  ok("工作流不在就重現不了", canReproduce({ checkpoint: false, loras: [], workflow: true }) === false);
  ok("只有 LoRA 不在仍然重現得了", canReproduce({ checkpoint: false, loras: ["x"], workflow: false }) === true);
  ok("什麼都不缺當然可以", canReproduce({}) === true && canReproduce(null) === true);

  const lines = missingLines({ checkpoint: true, loras: ["a.safetensors", "b.safetensors"], workflow: false }, { checkpoint: "gone.safetensors" });
  ok("缺件是一行一件，不是用分號串成一句", lines.length === 3, JSON.stringify(lines));
  ok("缺件講得出是哪一個底模", lines[0].includes("gone.safetensors"), lines[0]);
  ok("沒缺件就回空陣列", missingLines({}, {}).length === 0);
}

{
  const src = readFileSync(join(ROOT, "web", "album.js"), "utf8");
  ok("印樣真的畫圖出來，不是印檔名", src.includes('createElement("img")') && src.includes("recipeThumbUrl("), "作品冊又變回檔名列表了");
  ok("縮圖延後載入", src.includes('img.loading = "lazy"'), "一次把幾十張原圖全塞進去");
  // <button> 當 grid item 時貢獻給 auto 列的高度是錯的，每一列會疊在上一列身上。
  ok("格線的項目是外層 div 不是按鈕", src.includes('wrap.className = "album-cell-wrap"'), "列高會被算錯，格子互相重疊");
  ok("容器 role=list 的話項目要有 role=listitem", src.includes('wrap.setAttribute("role", "listitem")'));
  ok("重現不了的時候那顆鈕按不下去", /go\.disabled = true/.test(src), "以前按得下去，按了才失敗");
  ok("套用到工作台會先問過", /album-apply[\s\S]{0,400}?window\.confirm\(/.test(src) || /apply\.addEventListener[\s\S]{0,400}?window\.confirm\(/.test(src), "這顆會把工作臺整組換掉且不能復原");
  ok("籤條真的寫得進那三個篩選變數", /filterCkpt = v/.test(src) && /filterEra = v/.test(src) && /filterLora = v/.test(src), "篩選器又變回空殼");
  ok("按籤條不重建整排（不然焦點會掉）", src.includes("paintChipStates"), "用鍵盤連按兩條籤會掉焦點");
  ok("改得了名字", src.includes("async function rename("), "只能靠「複製後微調」改名");

  const css = readFileSync(join(ROOT, "web", "lora.css"), "utf8").split(CR).join("");
  ok("作品冊有自己的版面，不再借 LoRA 挑選器的比例", css.includes(".album-modal .album-inner"), "又回去用 320px 檔名側欄");
  ok("印樣是格線", css.includes(".album-grid {") && css.includes("grid-template-columns: repeat(auto-fill"), "");
  ok("標題／工具列／籤條不准被壓縮", /\.album-head,\s*\n\.album-tools,\s*\n\.album-chips \{\s*\n\s*flex: 0 0 auto;/.test(css), "籤條會被 max-height 壓扁並溢出容器");
  ok("印樣自己捲，不會蓋到右邊詳情", /\.album-main \{[\s\S]*?overflow: hidden;/.test(css), "手機版格子會畫到「目前選擇」上面");
}

// --- 卡片與左欄的版面：量到的四個洞 -------------------------------------------
{
  const strip = (t) => t.split(CR).join("");
  const boot = strip(readFileSync(join(ROOT, "web", "boot.css"), "utf8"));
  const web = strip(readFileSync(join(ROOT, "web", "styles.css"), "utf8"));
  const w4 = strip(readFileSync(join(ROOT, "web4", "styles.css"), "utf8"));
  const block = (css, sel) => {
    const out = [];
    let at = css.indexOf(sel + " {");
    while (at >= 0) {
      out.push(css.slice(at, css.indexOf("}", at) + 1));
      at = css.indexOf(sel + " {", at + 1);
    }
    return out.join(NL);
  };

  // 只抽牌的 .shot 原本寫 min-height: 4.5rem 想要一條窄帶，但基本樣式的 aspect-ratio
  // 照樣生效，實測 299×299 的空白方框只寫「只抽牌 · 無圖」，真正的輸出（tag）被推到下面。
  ok(
    "只抽牌卡片的圖片區是窄帶，不是空白方框",
    /aspect-ratio:\s*auto/.test(block(boot, '.card[data-pos-only="1"] .shot')),
    "基本樣式的 aspect-ratio 會把窄帶撐成正方形",
  );

  // 權重小標 15×15，::before 只往外擴 3px（21×21），低於 24px 的最小點擊範圍。
  const flagHit = block(boot, ".w-flag::before").match(/inset:\s*-(\d+)px/);
  ok("權重小標的點擊範圍至少 24px", !!flagHit && 15 + 2 * Number(flagHit[1]) >= 24, flagHit ? `15 + 2×${flagHit[1]}` : "找不到 inset");

  // 左欄 224px 放不下五顆 52px 的尺度鈕：3+2 折行、時代七顆寬度 52～78 不等排成三行。
  // 對齊到同一個三欄格線，每一列看起來就是刻意排的。
  ok("排字匣左欄的選項列對齊三欄格線", /\.step > \.row \{[^}]*grid-template-columns:\s*repeat\(3,/.test(web), "");
  ok("導影台左欄的選項列對齊三欄格線", /\.step > \.row \{[^}]*grid-template-columns:\s*repeat\(3,/.test(w4), "");

  // 還沒有成片時「拷貝 POS／放大成片」按下去只會說「還沒有成片」。
  ok(
    "導影台沒有成片時不顯示成片工具",
    /\.stage:has\(\.results:empty\) \.stage-tools \{[^}]*display:\s*none/.test(w4),
    "按鈕看起來能按，按了才告訴你沒東西",
  );

  // 導影台的卡片把每個 tag 畫成有框的方塊（flex），boot.js 在中間放的 " · " 文字節點
  // 因此各自變成一個孤立的 flex 項目，換行時掛在行尾。有框就不需要分隔點。
  ok(
    "導影台卡片的 tag 之間沒有孤立的分隔點",
    /\.studio \.card \.pos \{[^}]*font-size:\s*0/.test(w4) && /\.studio \.card \.pos > \[data-tag\] \{[^}]*font-size:\s*var\(--text-sm\)/.test(w4),
    "text node 的「·」在 flex 裡會掛在行尾",
  );

  // 導影台在手機寬度（390px）頂欄不換行：工具區只分到 166px，裡面的鈕比那寬，
  // justify-content:flex-end 讓溢出往左跑，整排工具壓在「導影台」三個字上。
  // 排字匣早就修過同一個洞（web/styles.css 的 .mast-tools 註解），導影台沒帶上。
  const narrow = w4.slice(w4.indexOf("@media (max-width: 900px)"));
  ok(
    "導影台窄螢幕頂欄會換行，工具不壓在標題上",
    /\.studio-mast \{[^}]*flex-wrap:\s*wrap/.test(narrow) && /\.studio-mast \.mast-tools \{[^}]*flex:\s*1 1 auto/.test(narrow),
    "390px 寬時工具按鈕疊在品牌字上",
  );

  // 換到第二列之後還有下一個洞：工具區本身不換行、靠右對齊，七顆鈕 511px 塞進 366px，
  // 多的往左溢出、沒有捲軸。實測兩個版面第一顆（通知設定齒輪）都在 x = -129／-133，
  // 手機上根本按不到。
  const webNarrow = web.slice(web.indexOf("@media (max-width: 900px)"));
  const toolsRule = (css, sel) => {
    const at = css.indexOf(sel + " {");
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at) + 1);
  };
  for (const [name, css, sel] of [["排字匣", webNarrow, ".mast-tools"], ["導影台", narrow, ".studio-mast .mast-tools"]]) {
    const rule = toolsRule(css, sel);
    ok(
      `${name}窄螢幕工具列換行、靠左，齒輪不會跑出畫面`,
      /flex-wrap:\s*wrap/.test(rule) && /justify-content:\s*flex-start/.test(rule),
      "第一顆鈕在畫面左緣外面：" + (rule || "找不到規則"),
    );
  }
}

// --- 複製在非安全環境也要能用 ---------------------------------------------------
// start.bat 印的 Tailscale 網址是 http://100.x.x.x —— 不是 HTTPS 也不是 localhost，
// 瀏覽器在那裡根本不提供 navigator.clipboard。專案裡六個「複製」全部直接呼叫
// navigator.clipboard.writeText，在手機上按下去是 TypeError：沒複製、沒回饋。
{
  const clipPath = join(ROOT, "web", "clipboard.js");
  const have = existsSync(clipPath);
  ok("有剪貼簿備援模組", have, "缺 web/clipboard.js");
  const boot = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  ok("boot.js 第一個載入剪貼簿備援", /^\s*import\s+["']\.\/clipboard\.js["'];/m.test(boot.split("\n").slice(0, 3).join("\n")), "要在其他模組碰剪貼簿之前裝好");

  if (have) {
    const { installClipboardFallback } = await import("../web/clipboard.js");
    const fakeDoc = (execResult) => {
      const log = { appended: 0, removed: 0, selected: false, cmd: null };
      const doc = {
        body: {
          append(el) { log.appended += 1; el._in = true; },
        },
        createElement() {
          return {
            style: {},
            setAttribute() {},
            select() { log.selected = true; },
            setSelectionRange() { log.selected = true; },
            remove() { log.removed += 1; },
            focus() {},
          };
        },
        execCommand(cmd) { log.cmd = cmd; return execResult; },
        activeElement: null,
        getSelection: () => null,
      };
      return { doc, log };
    };

    // 1. 非安全環境：沒有 navigator.clipboard
    {
      const nav = {};
      const { doc, log } = fakeDoc(true);
      installClipboardFallback(nav, doc);
      ok("沒有 clipboard 時會補上 writeText", typeof nav.clipboard?.writeText === "function");
      let resolved = false;
      await nav.clipboard.writeText("1girl, solo").then(() => { resolved = true; });
      ok("補上的 writeText 用 execCommand('copy') 複製", resolved && log.cmd === "copy" && log.selected);
      ok("暫用的 textarea 用完就拿掉", log.appended === 1 && log.removed === 1);
    }
    // 2. execCommand 也失敗時要 reject，讓呼叫端知道
    {
      const nav = {};
      const { doc } = fakeDoc(false);
      installClipboardFallback(nav, doc);
      let rejected = false;
      await nav.clipboard.writeText("x").catch(() => { rejected = true; });
      ok("execCommand 失敗時 reject，不假裝成功", rejected);
    }
    // 3. 原生存在但被拒（沒權限、文件沒焦點）時改走備援
    {
      const nav = { clipboard: { writeText: () => Promise.reject(new Error("NotAllowedError")) } };
      const { doc, log } = fakeDoc(true);
      installClipboardFallback(nav, doc);
      let resolved = false;
      await nav.clipboard.writeText("x").then(() => { resolved = true; });
      ok("原生 writeText 被拒時改走 execCommand", resolved && log.cmd === "copy");
    }
    // 4. 原生正常時不碰備援
    {
      let nativeCalls = 0;
      const nav = { clipboard: { writeText: () => { nativeCalls += 1; return Promise.resolve(); } } };
      const { doc, log } = fakeDoc(true);
      installClipboardFallback(nav, doc);
      await nav.clipboard.writeText("x");
      ok("原生正常時只用原生", nativeCalls === 1 && log.cmd === null);
    }
  }
}

// --- 收藏星星：看起來能按就要能按，按了要有回應 --------------------------------------
{
  const bootJs = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const albumJs = readFileSync(join(ROOT, "web", "album.js"), "utf8");
  const css = readFileSync(join(ROOT, "web", "boot.css"), "utf8").split(CR).join("");

  // 只抽牌的卡片也顯示星星（.card.is-done .fav-shot），card._recipe 也有，
  // 但 ensureFavButton() 只在生圖那條路徑呼叫 —— 按下去什麼都不會發生。
  const posOnlyBranch = bootJs.slice(bootJs.indexOf('card.dataset.posOnly = "1";'), bootJs.indexOf("} else {", bootJs.indexOf('card.dataset.posOnly = "1";')));
  ok("只抽牌的卡片也綁上收藏", /ensureFavButton\(card\)/.test(posOnlyBranch), "星星畫出來了但沒有 click handler");

  ok("收藏星星有按壓回饋", /\.fav-shot:active/.test(css), "skip／redo 都有 :active，只有星星沒有");
  ok(
    "已收藏的星星用強調色，不只靠實心與否",
    /\.fav-shot\.is-on\s*\{[^}]*color:\s*var\(--color-accent\)/.test(css),
    "只差填色，暗底上很難一眼看出",
  );
  ok("收藏成功時彈一下", /@keyframes fav-pop/.test(css) && /\.fav-shot\.is-popping/.test(css));
  ok(
    "彈跳只在按下時觸發，不是每次重畫都跳",
    /is-popping/.test(albumJs) && !/is-popping/.test(albumJs.slice(albumJs.indexOf("export function paintFavButton"), albumJs.indexOf("export function ensureFavButton"))),
    "寫進 paintFavButton 的話，重新整理時每張已收藏的都會跳",
  );
  const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
  ok("減少動態時不彈", /\.fav-shot\.is-popping[^{]*\{[^}]*animation:\s*none/.test(css), "prefers-reduced-motion 沒關掉 fav-pop");
}

// --- 抽完了，新的那張在畫面外 ---------------------------------------------------
// 八格牆第二輪之後不自動捲（刻意的：使用者可能正捲在詞庫深處挑字），而且第 9 張起
// 原地蓋掉最舊那格，新卡可能在牆上任何位置。實測捲到詞庫中段按只抽牌：新卡在
// y = -376、完全在畫面外，唯一的回饋是 dock 一行「抽牌完成 1 張」。
{
  const cuePath = join(ROOT, "web", "new-card-cue.js");
  const have = existsSync(cuePath);
  ok("有「看新的一張」提示模組", have, "缺 web/new-card-cue.js");
  const bootJs = readFileSync(join(ROOT, "web", "boot.js"), "utf8");
  const done = bootJs.slice(bootJs.indexOf("抽牌完成 ${done} 張"), bootJs.indexOf("queueNextRound();", bootJs.indexOf("抽牌完成 ${done} 張")));
  ok("抽完之後會提示新卡", /cueNewCard\(/.test(done), "runBatch 結束時沒呼叫 cueNewCard");
  ok("第一次抽的自動捲動也看減少動態", !/scrollIntoView\(\{ behavior: "smooth"/.test(bootJs), "smooth 寫死，prefers-reduced-motion 的人也會被滑動");
  const css = readFileSync(join(ROOT, "web", "boot.css"), "utf8").split(CR).join("");
  ok("提示鈕有樣式與進場", /\.new-card-cue\s*\{/.test(css) && /@keyframes cue-in/.test(css));
  ok("減少動態時提示鈕不做進場", /\.new-card-cue[^{]*\{[^}]*animation:\s*none/.test(css));

  if (have) {
    const mod = await import("../web/new-card-cue.js");
    const mkEnv = (reduced = false) => {
      const observers = [];
      const status = { parent: null, before(el) { this.parent.kids.unshift(el); el.parentNode = this.parent; } };
      const dock = { kids: [status] };
      status.parent = dock;
      const doc = {
        documentElement: { clientHeight: 768 },
        getElementById: (id) => (id === "status" ? status : null),
        createElement: () => {
          const el = {
            hidden: true,
            textContent: "",
            className: "",
            type: "",
            attrs: {},
            listeners: {},
            classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
            setAttribute(k, v) { this.attrs[k] = v; },
            addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
            click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {} }); },
          };
          return el;
        },
      };
      const win = {
        innerHeight: 768,
        matchMedia: (q) => ({ matches: reduced && /reduce/.test(q) }),
        IntersectionObserver: class {
          constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
          observe(t) { this.targets.push(t); }
          disconnect() { this.targets = []; }
        },
      };
      const card = (top) => ({
        isConnected: true,
        scrolled: null,
        focused: null,
        attrs: {},
        getBoundingClientRect: () => ({ top, bottom: top + 300 }),
        getAttribute(k) { return this.attrs[k] ?? null; },
        setAttribute(k, v) { this.attrs[k] = v; },
        scrollIntoView(o) { this.scrolled = o; },
        focus(o) { this.focused = o; },
      });
      return { doc, win, dock, observers, card };
    };

    {
      const env = mkEnv();
      mod.resetNewCardCue();
      const shown = mod.cueNewCard(env.card(100), { doc: env.doc, win: env.win });
      const pill = env.dock.kids.find((k) => k !== env.dock.kids.at(-1));
      ok("新卡在畫面內就不提示", shown === false && (!pill || pill.hidden));
    }
    {
      const env = mkEnv();
      mod.resetNewCardCue();
      const c = env.card(-376);
      const shown = mod.cueNewCard(c, { doc: env.doc, win: env.win });
      const pill = env.dock.kids[0];
      ok("新卡在畫面上方時出現提示，箭頭朝上", shown === true && pill && !pill.hidden && /↑/.test(pill.textContent));
      pill.click();
      ok("按提示會捲到那張新卡（平滑）", c.scrolled && c.scrolled.behavior === "smooth" && c.scrolled.block === "center");
      ok("捲過去之後焦點落在新卡上", c.focused && c.focused.preventScroll === true && c.attrs.tabindex === "-1");
      ok("按完提示就收起來", pill.hidden === true);
    }
    {
      const env = mkEnv();
      mod.resetNewCardCue();
      mod.cueNewCard(env.card(1200), { doc: env.doc, win: env.win });
      const pill = env.dock.kids[0];
      ok("新卡在畫面下方時箭頭朝下", !pill.hidden && /↓/.test(pill.textContent));
      const io = env.observers.at(-1);
      io.cb([{ isIntersecting: true, target: io.targets[0] }]);
      ok("新卡自己捲進畫面時提示消失", pill.hidden === true);
    }
    {
      const env = mkEnv(true);
      mod.resetNewCardCue();
      const c = env.card(-376);
      mod.cueNewCard(c, { doc: env.doc, win: env.win });
      env.dock.kids[0].click();
      ok("減少動態時直接跳過去，不滑動", c.scrolled && c.scrolled.behavior === "auto");
    }
  }
}

// --- 導影台：詞庫置中變大，成片先看圖 ----------------------------------------------
// 1024px 寬時詞庫是右側 430px 的抽屜：「畫質與風格」標題折成兩行，一千三百多個字擠在窄欄。
// 成片卡圖片下面直接攤開整串 tag（一張卡的 .meta 量到 843px 高），看圖要一直往下捲。
{
  const w4css = readFileSync(join(ROOT, "web4", "styles.css"), "utf8").split(CR).join("");
  const wide = w4css.slice(w4css.lastIndexOf("@media (min-width: 901px)"));
  const rule = (css, sel) => {
    const at = css.indexOf(sel + " {");
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at) + 1);
  };
  const panel = rule(wide, ".lex-panel");
  ok("詞庫在寬螢幕是置中的大面板", /width:\s*min\(1120px/.test(panel) && /left:\s*50%/.test(panel) && /top:\s*50%/.test(panel), panel || "找不到寬螢幕的 .lex-panel");
  ok("詞庫左邊是一條分類脊", /\.lex-panel \.filter-bar\s*\{[^}]*display:\s*contents/.test(wide) && /\.lex-panel \.jump\s*\{[^}]*flex-direction:\s*column/.test(wide));
  ok("只有字庫區捲動，標題與搜尋不動", /\.lex-panel \.cats\s*\{[^}]*overflow:\s*auto/.test(wide) && /\.lex-panel\s*\{[^}]*overflow:\s*hidden/.test(wide));
  ok("置中的詞庫關閉時縮回去，不是往右滑", /\.lex-sheet\.is-closing \.lex-panel\s*\{[^}]*sheet-pop-out/.test(wide));
  const narrowClose = w4css.slice(0, w4css.indexOf("@media (min-width: 901px) {\n  .lex-sheet.is-closing"));
  ok("手機詞庫從底部上來、也往底部下去", /\.lex-sheet\.is-closing \.lex-panel\s*\{\s*animation:\s*sheet-up-out/.test(narrowClose), "手機是底部 sheet，關閉卻往右滑出");

  ok("托盤預設收起 tag", /\.studio \.tray:not\(\.is-pins-open\) #tray-pins\s*\{[^}]*display:\s*none/.test(w4css));
  ok("有圖的成片預設收起 tag", /\.studio \.card:not\(\[data-pos-only="1"\]\):not\(\.is-pos-open\) \.meta > \.pos\s*\{[^}]*display:\s*none/.test(w4css));
  const app = readFileSync(join(ROOT, "web4", "app.js"), "utf8");
  ok("導影台載入成片模組", /import\s+["']\.\/shots\.js["']/.test(app));

  const shotsPath = join(ROOT, "web4", "shots.js");
  ok("有成片模組", existsSync(shotsPath));
  if (existsSync(shotsPath)) {
    const { enhanceShots } = await import("../web4/shots.js");
    let writes = 0;
    const mkEl = (tag = "div") => {
      const el = {
        tagName: tag.toUpperCase(),
        children: [],
        attrs: {},
        dataset: {},
        listeners: {},
        className: "",
        _text: "",
        classList: {
          _s: new Set(),
          add(c) { this._s.add(c); },
          remove(c) { this._s.delete(c); },
          contains(c) { return this._s.has(c); },
          toggle(c, on) { const v = on === undefined ? !this._s.has(c) : on; if (v) this._s.add(c); else this._s.delete(c); return v; },
        },
        set textContent(v) { writes += 1; this._text = v; },
        get textContent() { return this._text; },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
        prepend(x) { writes += 1; this.children.unshift(x); x.parent = this; },
        append(x) { writes += 1; this.children.push(x); x.parent = this; },
        querySelector(sel) {
          const want = sel.replace(/^:scope > /, "").replace(/^\./, "");
          const walk = (n) => { for (const c of n.children || []) { if (c.className.split(" ").includes(want)) return c; const d = walk(c); if (d) return d; } return null; };
          return walk(this);
        },
        click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {} }); },
      };
      return el;
    };
    const doc = { createElement: (t) => mkEl(t) };
    const mkCard = ({ posOnly = false, positive = "1girl, solo, smile" } = {}) => {
      const card = mkEl();
      card.className = "card is-done";
      card.dataset.positive = positive;
      if (posOnly) card.dataset.posOnly = "1";
      const meta = mkEl(); meta.className = "meta";
      const bar = mkEl(); bar.className = "bar";
      const actions = mkEl(); actions.className = "bar-actions";
      bar.children.push(actions);
      meta.children.push(bar);
      card.children.push(meta);
      return { card, actions };
    };
    const img = mkCard();
    const pos = mkCard({ posOnly: true });
    const results = { querySelectorAll: () => [img.card, pos.card] };
    enhanceShots(results, doc);
    const btn = img.actions.children.find((c) => c.className.includes("pos-toggle"));
    ok("有圖的成片多一顆 POS 切換鈕", !!btn && btn.getAttribute("aria-expanded") === "false" && /3/.test(btn.textContent), btn ? btn.textContent : "沒有");
    ok("只抽牌的卡片不加（沒有圖，字就是成果）", !pos.actions.children.some((c) => c.className.includes("pos-toggle")));
    btn.click();
    ok("按了展開 tag", img.card.classList.contains("is-pos-open") && btn.getAttribute("aria-expanded") === "true");
    btn.click();
    ok("再按收起", !img.card.classList.contains("is-pos-open") && btn.getAttribute("aria-expanded") === "false");
    const before = writes;
    enhanceShots(results, doc);
    enhanceShots(results, doc);
    ok("重複處理同一批卡片不再動 DOM（不然觀察者會自己觸發自己）", writes === before, `多寫了 ${writes - before} 次`);

    // 圖上方的「這張 POS」托盤也是整串攤開（實測 269px），圖被推到畫面中段才開始。
    const { ensureTrayToggle } = await import("../web4/shots.js");
    ok("有托盤展開函式", typeof ensureTrayToggle === "function");
    if (typeof ensureTrayToggle === "function") {
    const tray = mkEl();
    tray.className = "tray is-on";
    const head = mkEl(); head.className = "tray-head";
    tray.children.push(head);
    ensureTrayToggle(tray, doc);
    const tbtn = head.children.find((c) => c.className.includes("tray-toggle"));
    ok("托盤標題列多一顆展開鈕，預設收起", !!tbtn && tbtn.getAttribute("aria-expanded") === "false" && !tray.classList.contains("is-pins-open"));
    tbtn.click();
    ok("按了托盤展開", tray.classList.contains("is-pins-open") && tbtn.getAttribute("aria-expanded") === "true");
    const w0 = writes;
    ensureTrayToggle(tray, doc);
    ok("托盤鈕只加一次", writes === w0 && head.children.filter((c) => c.className.includes("tray-toggle")).length === 1);
    }
  }
}

// --- 詞庫分類脊：捲到哪一類就亮哪一類 -------------------------------------------------
{
  const spinePath = join(ROOT, "web4", "lexicon-spine.js");
  ok("有分類脊模組", existsSync(spinePath));
  const app = readFileSync(join(ROOT, "web4", "app.js"), "utf8");
  ok("導影台載入分類脊模組", /import\s+["']\.\/lexicon-spine\.js["']/.test(app));
  if (existsSync(spinePath)) {
    const { sectionAt, paintSpine } = await import("../web4/lexicon-spine.js");
    const secs = [
      { id: "sec-quality", top: -900 },
      { id: "sec-subject", top: -120 },
      { id: "sec-feature", top: 40 },
      { id: "sec-pose", top: 700 },
    ];
    ok("頂端還沒碰到下一類時，亮的是正在看的那一類", sectionAt(secs, 24) === "sec-subject");
    ok("下一類的標題一捲過門檻就換過去", sectionAt(secs, 60) === "sec-feature");
    ok("一類都還沒捲到時亮第一類", sectionAt([{ id: "sec-quality", top: 300 }], 24) === "sec-quality");
    ok("沒有分類時不亮", sectionAt([], 24) === null);
    const mk = (hash) => ({ hash, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } });
    const links = [mk("#sec-quality"), mk("#sec-subject"), mk("#sec-feature")];
    links[0].attrs["aria-current"] = "true";
    paintSpine(links, "sec-feature");
    ok("只有目前那一類是 aria-current", !links[0].attrs["aria-current"] && !links[1].attrs["aria-current"] && links[2].attrs["aria-current"] === "true");
  }
}

// --- 導影台 hallmark audit：3 major · 3 minor ----------------------------------------
{
  const html = readFileSync(join(ROOT, "web4", "index.html"), "utf8");
  const tok = readFileSync(join(ROOT, "web4", "tokens.css"), "utf8");
  const css = readFileSync(join(ROOT, "web4", "styles.css"), "utf8").split(CR).join("");
  // major 1：Syne 沒有中文字，導影台／場記／詞庫全部退回系統預設字，標題字體等於沒設。
  const display = (tok.match(/--font-display:\s*([^;]+);/) || [])[1] || "";
  ok("標題字體鏈裡有中文字體", /Noto Serif TC/.test(display) && display.indexOf("Syne") < display.indexOf("Noto Serif TC"), display);
  ok("中文標題字體有真的載入", /family=Noto\+Serif\+TC/.test(html));
  // major 2：Intent／Lexicon／Pins 只是把下面的中文標題用英文再講一次。
  ok("沒有裝飾用的英文小標", !/class="eyebrow"/.test(html), "每一區上面都有一行大寫英文，跟標題講同一件事");
  // major 3：顏色要走 token，不能在規則裡直接寫 oklch(...)。
  const raw = css.match(/oklch\(/g) || [];
  ok("styles.css 沒有寫死的顏色值", raw.length === 0, `還有 ${raw.length} 處 oklch(…)`);
  // minor 4：面板本身 94% 不透明，背後的模糊看不到，只是白付 GPU。
  const panelRule = css.slice(css.indexOf(".lex-panel,\n.pin-panel {"), css.indexOf("}", css.indexOf(".lex-panel,\n.pin-panel {")));
  ok("詞庫／釘選面板不再疊毛玻璃", panelRule.length > 0 && !/backdrop-filter/.test(panelRule));
  // minor 5：陰影與遮罩帶底色的色相（250 左右），不是中性純黑。
  ok("陰影與遮罩的 token 帶藍色調", /--color-scrim:\s*oklch\([^)]*\s2[45]\d\s*\//.test(tok) && /--shadow-float:/.test(tok));
  // minor 6：分類脊的目前項目用左側色條 —— side-stripe。
  const spine = css.slice(css.indexOf('.lex-panel .jump a[aria-current="true"]'));
  // 卡片的動作鈕用 44px 的大鈕，300px 寬的卡片裡排成三列（POS／為什麼｜複製｜同種子重抽）。
  {
    const at = css.indexOf(".studio .card .same-seed {");
    const cardBtn = at < 0 ? "" : css.slice(css.lastIndexOf(".studio .card .bar-actions .ghost,", at), css.indexOf("}", at));
    ok("成片卡的動作鈕是緊湊尺寸", /min-height:\s*32px/.test(cardBtn), cardBtn || "找不到 .studio .card .bar-actions .ghost / .same-seed 的規則");
  }
  ok("分類脊目前項目不用側邊色條", !/inset 2px 0 0/.test(spine.slice(0, spine.indexOf("}"))));
}

// --- 排字匣 hallmark audit ---------------------------------------------------------
{
  const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
  const tok = readFileSync(join(ROOT, "web", "tokens.css"), "utf8");
  const css = readFileSync(join(ROOT, "web", "styles.css"), "utf8");
  // Bricolage Grotesque 沒有中文字：「排字匣」和所有分類標題都退回系統字。
  // 排字匣是鉛字排版的字盒，活字就是宋體 —— 用 Chiron Sung HK，跟導影台的粗明體分開。
  const display = (tok.match(/--font-display:\s*([^;]+);/) || [])[1] || "";
  ok("排字匣的標題字體鏈裡有宋體", /Chiron Sung HK/.test(display) && display.indexOf("Bricolage") < display.indexOf("Chiron Sung HK"), display);
  ok("排字匣的宋體有真的載入", /family=Chiron\+Sung\+HK/.test(html));
  const raw = css.match(/oklch\(/g) || [];
  ok("web/styles.css 沒有寫死的顏色值", raw.length === 0, `還有 ${raw.length} 處 oklch(…)`);
  // 空的成片區：以前是一大片空白、兩行小字。排字匣是字盒，空的時候畫一格格的分隔。
  ok("排字匣空的成片區是一格格的字盒", /\.stage \.results:empty\s*\{[^}]*var\(--color-case-line\)/.test(css) && /--color-case-line:/.test(tok));
}

// --- 開視窗時背景不能跳 ---------------------------------------------------------------
// 1. 導影台的詞庫用 body { overflow: hidden } 鎖捲動。html 有 overflow-x: clip，body 的
//    overflow 不會傳到視窗，body 反而變成自己的捲動容器（scroll-lock.js 的註解寫過這個坑），
//    黏在頂端的頂欄改對齊 body：頁面捲了 24px 再開詞庫，頂欄實測從 y=0 跳到 y=-24
//    （上面 24px 被切掉，看起來像縮短），關掉又跳回來。
// 2. 右上角的視窗（LoRA／底模／工作流／作品冊）鎖 html 是對的，但捲軸被拿掉，
//    頁面實測從 1009 變 1024px 寬，頂欄跟著變寬 15px、工具列位移。
{
  const w4 = readFileSync(join(ROOT, "web4", "styles.css"), "utf8").split(CR).join("");
  const boot = readFileSync(join(ROOT, "web", "boot.css"), "utf8").split(CR).join("");
  ok("導影台開詞庫不再鎖 body（會讓頂欄跳位）", !/body\.studio\.sheet-open\s*\{[^}]*overflow:\s*hidden/.test(w4));
  ok("導影台開詞庫改鎖 html", /html:has\(body\.studio\.sheet-open\)\s*\{[^}]*overflow:\s*hidden/.test(w4));
  ok("捲軸位置永遠保留，鎖捲動時寬度不變", /html\s*\{[^}]*scrollbar-gutter:\s*stable/.test(boot));
}

// --- 微互動：每個控制項都要有滑過、按下、停用的樣子 ---------------------------------------
// 逐一盤點排字匣 38 種可互動元件（樣式表裡有沒有對應的 :hover／:active／:disabled 規則）：
// 開關三顆滑過、按下都沒變化；19 個輸入框滑過沒變化；作品冊格子、分類展開、42 個必抽 +、
// 99 列 LoRA 按下沒有回饋；而 .ghost／.seg／.chip-toggle 停用時滑上去照樣浮起來、變色。
{
  const css = readFileSync(join(ROOT, "web", "boot.css"), "utf8").split(CR).join("");
  const has = (re) => re.test(css);
  ok("開關滑過時圓鈕往要去的方向挪", has(/\.same-switch:hover \.same-knob i\s*\{[^}]*translate:/));
  ok("開關按下時圓鈕拉長", has(/\.same-switch:active \.same-knob i\s*\{[^}]*scale:/));
  ok("開關滑過時外框有反應", has(/\.same-switch:hover:not\(\.is-on\)\s*\{[^}]*border-color/));
  ok("輸入框滑過時邊框有反應", has(/input\[type="search"\]:hover:not\(:focus\)[\s\S]{0,200}?\{[^}]*border-color/));
  const press = (css.match(/:is\(([^)]*)\):active:not\(:disabled\)\s*\{[^}]*scale:/) || [])[1] || "";
  for (const cls of [".cat-toggle", ".must-add", ".lora-row", ".album-cell", ".lm-cat", ".album-chip", ".w-flag"]) {
    ok(`${cls} 按下有回饋`, press.includes(cls), press ? `按壓規則裡沒有 ${cls}` : "找不到共用的按壓規則");
  }
  ok("停用的按鈕游標是 not-allowed", has(/:is\(:disabled, \[aria-disabled="true"\]\)[^{]*\{[^}]*cursor:\s*not-allowed/));
  // 用 :where() 包住排除條件：權重不變，.ghost.mini:hover 這類更具體的覆蓋仍然有效。
  ok("停用的 ghost 滑過不會浮起來", has(/\.ghost:hover:where\(:not\(:disabled\):not\(\[aria-disabled="true"\]\)\)/));
  ok("停用的 seg／chip 滑過不會浮起來", has(/\.chip-toggle:hover:where\(:not\(:disabled\)/));
  ok("減少動態時開關圓鈕不做形變", has(/prefers-reduced-motion[\s\S]{0,400}\.same-knob i\s*\{[^}]*(translate|scale):\s*none/));
}

// 導影台釘選台「每段目標數」整列可點，滑過卻毫無變化，「展開」一直是灰字。
{
  const css = readFileSync(join(ROOT, "web4", "styles.css"), "utf8").split(CR).join("");
  ok("每段目標數滑過整列有反應", /\.pin-row-more > summary:hover\s*\{[^}]*background/.test(css));
  ok("每段目標數滑過時「展開」變亮", /\.pin-row-more > summary:hover::after\s*\{[^}]*color:\s*var\(--color-ink\)/.test(css));
  ok("每段目標數按下有回饋", /\.pin-row-more > summary:active\s*\{[^}]*scale:/.test(css));
  // 卡片的「POS · N」有會翻的小箭頭，托盤的「展開」沒有 —— 同一種操作要同一種樣子。
  ok("托盤展開鈕跟 POS 鈕用同一個箭頭", /\.studio \.pos-toggle::after,\s*\.studio \.tray-toggle::after/.test(css) && /\.tray-toggle\[aria-expanded="true"\]::after/.test(css));
  ok("每段目標數展開時內容淡入", /\.pin-row-more\[open\] \.count-grid\s*\{[^}]*animation:\s*pos-reveal/.test(css));
}

// 每段目標數：旁邊的「特徵」「姿勢」是 <span>，沒接到輸入框上 —— 螢幕閱讀器只念得出
// 「數字欄位 3」，四個一模一樣。另外打 99 會存成 10，框裡卻還寫 99。
{
  const src = readFileSync(join(ROOT, "web", "boot.js"), "utf8").split(CR).join("");
  const at = src.indexOf("function renderCounts(");
  const body = at < 0 ? "" : src.slice(at, src.indexOf(NL + "}" + NL, at));
  ok("每段目標數的輸入框有名字", /input\.setAttribute\("aria-label", `\$\{label\}/.test(body));
  ok("超出範圍的數字存進去之後框裡也改成實際的值", /input\.value = String\(settings\.counts\[key\]\)/.test(body));

  // 「一次幾張」沒有上限是刻意的（infinite.js 開頁就拿掉 max：無限抽一輪可能想排很多張）。
  // 但 change 還留著舊的 min(10)：打 99 → settings 存 10、框裡寫 99、開拍時又從框裡讀
  // 到 99 並存回去 —— 同一個數字三個地方三種說法。統一成一條規則，框裡寫的就是會送的。
  ok("一次幾張只有一條規則（整數、至少 1）", /function clampBatch\([^)]*\)\s*\{[^}]*Math\.max\(1, Math\.floor\(/.test(src));
  const run = src.slice(src.indexOf("// 整段包 try/finally"), src.indexOf("// 整段包 try/finally") + 600);
  ok("開拍時的張數走同一條規則", /const n = clampBatch\(\$\("n"\)\.value\)/.test(run), run.slice(0, 300));
  const nChange = src.slice(src.indexOf('$("n").addEventListener("change"'), src.indexOf('$("n").addEventListener("change"') + 300);
  ok("一次幾張改完框裡寫實際的值", /settings\.n = clampBatch\(/.test(nChange) && /\$\("n"\)\.value = String\(settings\.n\)/.test(nChange) && !/Math\.min\(10/.test(nChange));
  // SDXL 的潛空間是 1/8：ComfyUI 收到 1000 會默默變成 1000//8*8。框裡寫的要是實際出圖的尺寸。
  // 通知設定的齒輪宣告了 role="menu"：螢幕閱讀器會告訴使用者「用方向鍵」，但方向鍵完全
  // 沒反應，焦點也從來不會進選單 —— 用鍵盤只能靠 Tab 碰運氣。照 APG 的 menu button 做。
  const svc = readFileSync(join(ROOT, "web", "service-settings.js"), "utf8").split(CR).join("");
  ok("用鍵盤打開通知選單時焦點進到第一項", /focusItem\(0\)/.test(svc) && /ArrowDown/.test(svc));
  ok("通知選單裡上下鍵、Home、End 會移動", /ArrowUp/.test(svc) && /"Home"/.test(svc) && /"End"/.test(svc));
  ok("Tab 離開通知選單時選單收起來", /e\.key === "Tab"[\s\S]{0,80}setOpen\(false\)/.test(svc));
  ok("選單項目不在 Tab 順序裡（選單內靠方向鍵）", /tabindex="-1"[^>]*data-service="telegram"|data-service="telegram"[^>]*tabindex="-1"/.test(svc));
  // 自動傳送的狀態只是一顆有顏色的點；點上掛的 aria-label 在沒有 role 的 <span> 上會被忽略，
  // 螢幕閱讀器完全不知道它開著還是關著。狀態要寫進選項本身的名字。
  ok("通知選單的項目名字裡有自動傳送開著還是關著", /choice\.setAttribute\("aria-label", `[^`]*自動傳送\$\{active \? "開著" : "關著"\}/.test(svc));
  ok("狀態點本身不再掛沒用的 aria-label", !/class="service-dot" aria-label=/.test(svc));
  ok("寬高對齊 8 的倍數",/function clampSide\([^)]*\)\s*\{[^}]*\/ 8\)\s*\*\s*8/.test(src));
}

// 底模選單、快捷鍵說明（還有 LoRA 的兩個浮層）按 Esc 關掉之後，焦點留在已經藏起來的
// 搜尋框／關閉鈕上 —— 鍵盤使用者被丟在一個看不見的地方。作品冊、工作流是對的（會回到開它的鈕）。
{
  const lora = readFileSync(join(ROOT, "web", "lora.js"), "utf8").split(CR).join("");
  const open = lora.slice(lora.indexOf("function overlayOpen("), lora.indexOf("function fadeCloseOverlay("));
  const close = lora.slice(lora.indexOf("function fadeCloseOverlay("), lora.indexOf("let _toastT"));
  ok("LoRA 這一族浮層打開時記住焦點在哪", /_returnFocus = /.test(open) && /document\.activeElement/.test(open));
  ok("關掉時焦點回到打開它的地方", /_returnFocus/.test(close) && /\.focus\(/.test(close));
  // 浮層開著時背景（頂欄，開它的鈕就在裡面）是 inert 的，對它 focus() 會靜靜失敗。
  // 第一版在關閉一開始就還焦點，實測完全沒用 —— 要等 unlockScroll 把背景放回來之後才還。
  ok("還焦點在背景解除 inert 之後", close.indexOf(".focus(") > close.indexOf("unlockScroll("));
}

// 導影台的詞庫／釘選台寫了 aria-modal="true"，卻：Esc 關掉後焦點留在已經藏起來的搜尋框；
// 釘選台打開時焦點不進去；而且背景沒關出 tab 序，Tab 幾下就掉到被蓋住的頁面裡。
// 排字匣那邊的彈窗全靠 scroll-lock.js 解決這件事，這裡接同一把鎖。
{
  const w4 = readFileSync(join(ROOT, "web4", "studio.js"), "utf8").split(CR).join("");
  const at = w4.indexOf("function setSheet(");
  const body = at < 0 ? "" : w4.slice(at, w4.indexOf(NL + "}" + NL, at));
  ok("導影台的 sheet 接 scroll-lock（背景關出 tab 序）", /import \{[^}]*lockScroll[^}]*\} from "\.\/scroll-lock\.js"/.test(w4) && /lockScroll\(el\.id\)/.test(body) && /unlockScroll\(el\.id\)/.test(body));
  ok("導影台的 sheet 打開時記住焦點在哪", /_returnFocus = /.test(body));
  ok("導影台的 sheet 關掉時焦點回去", /_returnFocus[\s\S]*\.focus\(/.test(body));
  // 背景還是 inert 的時候對它 focus() 會靜靜失敗（排字匣那邊第一版就栽在這裡）。
  ok("還焦點在解鎖之後", body.lastIndexOf("unlockScroll(el.id)") >= 0 && body.indexOf(".focus(", body.indexOf("unlockScroll(el.id)")) > 0);
  ok("打開釘選台時焦點進到面板裡", /function openPins\(\)[\s\S]{0,200}\.focus\(/.test(w4));
}

// 打開詞庫、底模、LoRA、作品冊時直接把焦點塞進搜尋框：桌機很方便，手機上卻是一打開就
// 彈出螢幕鍵盤，蓋掉半個底部抽屜 —— 使用者多半只是想看看。觸控時焦點給關閉鈕。
{
  const fe = join(ROOT, "web", "focus-entry.js");
  ok("有共用的 focusEntry", existsSync(fe));
  if (existsSync(fe)) {
    const { focusEntry } = await import(pathToFileURL(fe).href);
    const hit = [];
    const el = (name) => ({ focus: () => hit.push(name) });
    const prev = globalThis.matchMedia;
    globalThis.matchMedia = (q) => ({ matches: /pointer:\s*coarse/.test(q) });
    focusEntry(el("search"), el("close"));
    globalThis.matchMedia = () => ({ matches: false });
    focusEntry(el("search"), el("close"));
    focusEntry(null, el("close"));
    globalThis.matchMedia = prev;
    ok("觸控時焦點給關閉鈕、桌機給搜尋框、沒有搜尋框時退回關閉鈕", hit.join(",") === "close,search,close", hit.join(","));
  }
  const uses = [
    ["導影台詞庫", "web4/studio.js", /focusEntry\(\$\("q"\)/],
    ["LoRA 選單", "web/lora.js", /focusEntry\(\$\("lm-search"\)/],
    ["底模選單", "web/lora.js", /focusEntry\(\$\("ckpt-search"\)/],
    ["作品冊", "web/album.js", /focusEntry\(\$\("album-q"\)/],
  ];
  for (const [name, file, re] of uses) {
    const src = readFileSync(join(ROOT, ...file.split("/")), "utf8");
    ok(`${name}打開時走 focusEntry`, re.test(src));
  }
  const ckptMenu = readFileSync(join(ROOT, "web", "lora.js"), "utf8");
  ok(
    "底模不是 Illustrious 時標題旁標 Pony／Anima",
    ckptMenu.includes("ckpt-fmt") && ckptMenu.includes('return "Pony"') && ckptMenu.includes('return "Anima"'),
  );
}

// web5（中控室）：boot.js 直接用 id 找的元素、boot.css 直接用的 CSS 變數，
// 兩份契約都是從「排字匣」canonical 版反推出來的（見 web/index.html、web/boot.css），
// 這裡改成量它們自己、不是把清單寫死——契約本身變了，測試才會跟著變，不必兩邊改兩次。
// 動態元素（w-pop、shot-viewer、infinite…）boot.js 自己 createElement，不在這份清單裡；
// 用「排字匣本身也沒有這些 id」反過來篩掉它們，不用整理一份「哪些是動態的」名單。
{
  const idsOf = (html) => new Set([...html.matchAll(/\sid="([a-zA-Z0-9_-]+)"/g)].map((m) => m[1]));
  const refHtml = readFileSync(join(ROOT, "web", "index.html"), "utf8");
  const w5Html = readFileSync(join(ROOT, "web5", "index.html"), "utf8");
  const refIds = idsOf(refHtml);
  const w5Ids = idsOf(w5Html);
  const missing = [...refIds].filter((id) => !w5Ids.has(id));
  ok("web5 有排字匣的每一個靜態 id（boot.js 用 $() 直接找）", missing.length === 0, missing.join("、"));

  const bootCss = readFileSync(join(ROOT, "web", "boot.css"), "utf8");
  const w5Tokens = readFileSync(join(ROOT, "web5", "tokens.css"), "utf8");
  const usedVars = new Set(
    [...bootCss.matchAll(/var\(--([a-zA-Z0-9_-]+)/g)]
      .map((m) => m[1])
      // JS 逐格塞進 style 的（--thumb-x、--shot-w…），tokens.css 本來就不會有，篩掉。
      .filter((name) => !/^(i|thumb-x|thumb-w|shot-w|shot-h|cats-stagger|cats-swap-dur)$/.test(name)),
  );
  const definedVars = new Set([...w5Tokens.matchAll(/^\s*--([a-zA-Z0-9_-]+):/gm)].map((m) => m[1]));
  const missingVars = [...usedVars].filter((v) => !definedVars.has(v));
  ok("web5 的 tokens.css 定義了 boot.css 用到的每個變數", missingVars.length === 0, missingVars.map((v) => "--" + v).join("、"));

  const w5Css = readFileSync(join(ROOT, "web5", "styles.css"), "utf8");
  ok("web5 有自己的 Hallmark 印章", /Hallmark · genre:.*macrostructure:.*theme:/.test(w5Css));
  const w5App = readFileSync(join(ROOT, "web5", "app.js"), "utf8");
  ok("web5 的 app.js 掛了 boot.js", /import\s+"\.\/boot\.js"/.test(w5App));
  ok("web5 掛了自己的訊號讀出條（panel-fx.js，不是照抄別套 app.js）", /import\s+"\.\/panel-fx\.js"/.test(w5App));
  ok("讀出條會補上重建過的控制項（不是只看屬性變化）", /childList:\s*true/.test(readFileSync(join(ROOT, "web5", "panel-fx.js"), "utf8")));
}


{
  const boot = readFileSync(join(ROOT, "web/boot.js"), "utf8");
  ok("排字匣卡片顯示 webp（viewSrc），原圖記在 dataset.full", boot.includes("img.src = viewSrc(job.image)") && boot.includes("el.dataset.full = job.image"));
  ok("放大檢視在背景換回原圖", boot.includes("const full = card.dataset.full;"));
  ok("排字匣出圖可以接回去（X-Gen-Resume＋/api/gen/attach）", boot.includes('"X-Gen-Resume": "1"') && boot.includes("/api/gen/attach?job="));
  ok("排字匣跳過／看門狗／按停會明講取消（接回模式斷線不會自己中斷）", boot.includes("await cancelGenJob(link.job)") && boot.includes("if (liveJob) cancelGenJob(liveJob)"));
  const loraSrc = readFileSync(join(ROOT, "web/lora.js"), "utf8");
  ok("lora-push 前景走長輪詢，舊伺服器退回 2.5 秒", loraSrc.includes("&wait=25") && loraSrc.includes("LORA_LONG_POLL = false"));
  ok("第一次連上從現在開始聽，不重播開頁前的推送", loraSrc.includes("LORA_PUSH_VER = Number(st.ver) || 0;"));
  const tagCards = readFileSync(join(ROOT, "web/tag-cards.js"), "utf8");
  ok("排字匣詞庫只抓一次（boot 和卡牌模式共用 loadLexicon）", boot.includes("await loadLexicon()") && tagCards.includes("loadLexicon()") && !tagCards.includes('loadJson("lexicon.json")'));
  ok("排字匣分得出連不到主機和 ComfyUI 沒開", boot.includes('downReason = "net"') && boot.includes("連不到主機"));
  const gen6 = readFileSync(join(ROOT, "web6/gen.js"), "utf8");
  ok("墨池／疊印台的狀態燈分三態、網路回來馬上重探", gen6.includes("export async function linkState()") && gen6.includes('window.addEventListener("online", run)'));
  for (const f of ["web6/index.html", "web6/fuse.html", "web/index.html"]) {
    ok(`${f} 預載卡面清單`, readFileSync(join(ROOT, f), "utf8").includes('<link rel="preload" href="cards/manifest.json" as="fetch" crossorigin />'));
  }
  ok("排字匣網路斷掉的那張不算連續失敗，等網路回來接著抽", boot.includes("lastFailNet = true;") && boot.includes("} else if (!aborting && lastFailNet) {") && boot.includes("async function waitForLink("));
  ok("無限抽開跑時剛好斷線：等，不直接停", boot.includes('isInfinite() && downReason === "net" && (await waitForLink(waitNet))'));
  ok("墨池／疊印台佇列：網路斷掉的不算失敗，等網路回來、畫面說一聲", // 2026-10-18：連不到主機的那張排回最前面等網路回來（runOne 回 "net"），不管後面有沒有排著的。
    gen6.includes('if (ok === "net") {') && gen6.includes("await waitOnline(() => !halted && queue[0] === shot") && readFileSync(join(ROOT, "web6/fuse.js"), "utf8").includes("NET_WAIT_TEXT") && readFileSync(join(ROOT, "web6/app.js"), "utf8").includes("waiting: (on, back) => (on || back) && toast(")); // 按停而不等的那次不說「網路回來了」
  const bootCss = readFileSync(join(ROOT, "web/boot.css"), "utf8");
  ok("排字匣預覽幀交疊（上一幀墊底，新的一幀淡進來）", boot.includes("function underlay(el, img)") && bootCss.includes(".shot-img.is-pv-in"));
  ok("排字匣成品從預覽上顯影、等解碼好才開始", boot.includes('img.classList.add("is-developed")') && bootCss.includes("@keyframes shot-develop"));
  ok("排字匣卡片說出在等什麼（排隊中／載入模型中）", boot.includes('setPhase("warming")') && bootCss.includes('.card[data-phase="warming"] .shot::before'));
  ok("排字匣進度列有剩餘時間，預覽幀不再把狀態改成「預覽…」", boot.includes("約 ${s} 秒") && !boot.includes('status: "預覽…"'));
  ok("釘一個字：帶進來的、被擠掉的都有回饋", boot.includes('flashTag(t, "carry")') && boot.includes('flashTag(t, "drop")') && bootCss.includes(".tag.is-drop-flash"));
  const tabp = readFileSync(join(ROOT, "web/tab-progress.js"), "utf8");
  ok("分頁標題＋小圖示畫出圖進度（排字匣、墨池／疊印台共用）", tabp.includes("export function tabProgress") && boot.includes("tab().run(") && gen6.includes("tabProgress({ base })"));
  const app6 = readFileSync(join(ROOT, "web6/app.js"), "utf8");
  const fuse6 = readFileSync(join(ROOT, "web6/fuse.js"), "utf8");
  // 別的分頁改了規則：規則視窗裡每段的選格列（亮暗、隨機開關）都對齊，不只姿勢（GPT Sol 第十七輪審查）。
  ok("疊印台跨分頁改規則：每段選格列都對齊", /onOtherTab\(FK\.settings[\s\S]{0,1600}rulesPicker\?\.update\(\);/.test(fuse6) && !/onOtherTab\(FK\.settings[\s\S]{0,1600}rulesPicker\?\.update\("pose"\)/.test(fuse6));
  // GPT Sol 第二十輪審查：開著的規則視窗跟著別的分頁換尺寸、人物、時代、附帶；開著的群組面板跟著換勾選。
  ok("疊印台跨分頁改規則：開著的規則視窗尺寸、人物、時代、附帶跟著換", /onOtherTab\(FK\.settings[\s\S]{0,1600}rulesSyncBasics\?\.\(\);/.test(fuse6) && fuse6.includes("pickSeg(whoSeg,") && fuse6.includes("pickSeg(companionsSeg,") && fuse6.includes("if (eraSel.value !== era) eraSel.value = era;"));
  const gp6 = readFileSync(join(ROOT, "web6/group-picks.js"), "utf8");
  ok("墨池跨分頁、伺服器換了群組勾選：膠囊和開著的群組面板都重畫", gp6.includes("return { pill, paint, refresh };") && gp6.includes("openRender?.();") && (app6.match(/groupPicksApi\?\.refresh\(\);/g) || []).length === 2);
  ok("墨池／疊印台：預覽交疊、成品載好才顯影", app6.includes('class: "shot-under"') && fuse6.includes('class: "pv-under"') && fuse6.includes('img.addEventListener("load", go, { once: true })'));
  ok("放大檢視：圖從卡片飛出去、關的時候飛回來，保底計時器不會搶到下一趟", boot.includes("flyToViewer(card);") && boot.includes("flyFromViewer(card);") && boot.includes("if (my === flyToken)") && bootCss.includes(".view-flyer"));
  ok("墨池合成池看得出關係：附帶、相剋（虛線＋一行說明）、指到一張牌相關的一起亮", app6.includes("relationsOf({ pins: allTags, carried: carriedBy }") && app6.includes('src: carriedBy[t] ? "附帶" : null') && app6.includes("function renderPoolClash(pairs)") && app6.includes('classList.add("is-related")'));
  ok("墨池：跟著進來的牌一張接一張彈上來，不是憑空出現", app6.includes("carried.forEach((t, i) => popCarried(t, 200 + i * 90));"));
  ok("疊印台：滑鼠停在別張試印上先預覽它補的牌（只看不換，觸控不觸發）", fuse6.includes("function peekAt(i)") && fuse6.includes('if (e.pointerType !== "mouse") return;') && fuse6.includes("預覽試印 ${t.letter}"));
  const motion6 = readFileSync(join(ROOT, "web6/motion.js"), "utf8");
  const ui6 = readFileSync(join(ROOT, "web6/ui.js"), "utf8");
  ok("墨池／疊印台：分段選項有滑塊、數字增減會滾（motion.js 自動套用）", motion6.includes("function syncThumbs(") && motion6.includes("function syncSteppers(") && app6.includes("initMotion();") && fuse6.includes("initMotion();"));
  ok("撤下成品／從繩上撤下：縮掉、旁邊讓位，五秒內可以復原", ui6.includes("action = null") && app6.includes('toast("撤下了一張", { action: { label: "復原"') && fuse6.includes('toast("從繩上撤下了一張"') && fuse6.includes("lineSeen?.delete(p.id);"));
  ok("墨池：複製 POS 按鈕自己說已複製；同種子重印讓位＋進場；牌在成品詳情視窗裡看（牆上不攤開，只抽牌的也是）；換花色發牌", app6.includes("confirmButton(btn)") && app6.includes("wallFlip(() => $(\"wall\").prepend(node));") && app6.includes('toggle.addEventListener("click", () => showShot(shot, { focus: shot.image || shot.preview ? "cards" : undefined }));') && !app6.includes("node._setOpen") && app6.includes("dealLibrary = true;"));
  ok("墨池：「一次」張數一按，主按鈕和浮動列上的 ×N 當場跟著換（不必等整排重畫）", app6.includes("syncGoCount(was);") && app6.includes('document.querySelectorAll("#go-bar .btn-primary .count, #go-float .btn-primary .count")'));
  ok("疊印台拿下／撤回／清版：牌飛回字盒（不再原地往上飄走），撤回的牌從字盒飛回來", fuse6.includes("function flyHome(snap, delay = 0)") && fuse6.includes("snaps.forEach((s, i) => flyHome(s, i * 60));") && fuse6.includes("flyIn(l.t, l.rect, { delay,"));
  ok("墨池被擠掉的牌也飛回字盒", app6.includes("const homeNow = () => (hand?.has(tag) && hand.nodeOf(tag)) || libCardNode(tag);") && app6.includes("leaving.forEach((l, i) => liftOut(l, i * 60));"));
  {
    // 2026-10-12：起手組合搬到 web6/starters.js，墨池跟疊印台共用。
    const { STARTERS: starters } = await import(pathToFileURL(join(ROOT, "web6/starters.js")).href);
    ok("疊印台起手組合 20 組以上，每次隨機三組、可以換一組", starters.length >= 20 && fuse6.includes("function pickStarters(") && fuse6.includes("換一組"), `目前 ${starters.length} 組`);
  }
  ok("重新整理清掉沒印出來的（墨池、疊印台；剛剛還排著的除外）；疊印台取消的不掛上繩子", app6.includes('s.status === "done" || s.status === "drawn" || (s.live && s.job) || S.stillWaiting(s)') && fuse6.includes('.filter((p) => p.status === "done" || (p.live && p.job) || S.stillWaiting(p))') && fuse6.includes('else if (p.status === "cancelled") dropCancelled(p);'));
  const drag6 = readFileSync(join(ROOT, "web6/drag.js"), "utf8");
  ok("整塊重畫也讓位（flipBy 用牌名認人）：墨池合成池、疊印台卡池（卡池捲出畫面時不量）；影子收下從影子的位置滑進去", motion6.includes("export function flipBy(") && app6.includes('flipBy($("pool-well"), ".pool-slot"') && fuse6.includes('(plateSeen ? flipBy : (_box, _sel, _key, mutate) => mutate())(box, ".plate-card, .ghost-card", cardKey') && fuse6.includes('alias: (k) => (k.startsWith("p:") ? "g:" + k.slice(2) : null)'));
  ok("首屏兩包 JSON：fetch 跟 preload 用同一個（帶版本的）網址，不會下載兩次", (app6.includes(`fetch(document.querySelector('link[rel="preload"][href^="lexicon.json"]')?.href || "lexicon.json")`) || (app6.includes(`const lexUrl = document.querySelector('link[rel="preload"][href^="lexicon.json"]')?.href || "lexicon.json";`) && app6.includes("fetch(lexUrl)"))) && fuse6.includes(`fetch(document.querySelector('link[rel="preload"][href^="cards/manifest.json"]')?.href || "cards/manifest.json")`));
  // 背景執行緒（draw-pool.js）的詞庫要等這邊抓完（進了快取）才去讀，不然第一次開頁會下載兩次。
  ok("背景抽牌的 worker 在詞庫抓到之後才叫它去讀", [app6, fuse6].every((s) => s.indexOf("warmDrawWorker(") > s.indexOf("data = lexicon;") && s.indexOf("data = lexicon;") > 0));
  {
    const loraSrc = readFileSync(join(ROOT, "web", "lora.js"), "utf8");
    ok("LoRA 清單：失敗或伺服器回 error 都不快取空清單（下次開選單再問）", loraSrc.includes("if (!got.error) GEN_LORAS = got.items || [];") && !/catch \(e\) \{\s*GEN_LORAS = \[\];/.test(loraSrc));
  }
  ok("拖曳落點先讓讓位動畫到位再量（連它所在那一列的進場也先到位）", drag6.includes("for (let e = target; e && e !== zone.el.parentElement; e = e.parentElement) for (const a of e.getAnimations()) a.finish();"));
  ok("墨池：× 拿出飛回字盒、按鈕封鎖飛進廢字簍、清空一張張收回可以復原（拖曳的不重演）", app6.includes("function unpin(tag, { viaDrag = false } = {})") && app6.includes("function flyToTrash(") && app6.includes("清空了合成池") && app6.includes("ban(p.tag, { viaDrag: true })") && app6.includes("unpin(p.tag, { viaDrag: true })"));
  const wf = readFileSync(join(ROOT, "web/workflow.js"), "utf8");
  const fuseHtml = readFileSync(join(ROOT, "web6/fuse.html"), "utf8");
  ok("墨池／疊印台右上角：工作流、聲音是圖示（名字在 aria-label），排字匣的工作流照舊是字", wf.includes('class="wf-ico"') && fuseHtml.includes('id="sound-btn"') && !fuseHtml.includes(">聲音</button>") && fuse6.includes("snd.innerHTML = sfx.on") && readFileSync(join(ROOT, "web/boot.css"), "utf8").includes("#wf-pick-btn .wf-ico {"));
  ok("清版／清空／一次撤回四張以上：先掃成一疊再整疊收回字盒（不各飛各的）", motion6.includes("export function gatherHome(") && fuse6.includes("sweepHome(toCase, toCase.map((s) => s.node.dataset.tag)") && fuse6.includes("if (leaveCase.length >= 4) sweepHome(") && app6.includes("gatherHome(toLib,"));
  const peekSrc = readFileSync(join(ROOT, "web/card-peek.js"), "utf8");
  ok("放大卡：停一下才出現、從牌那一側長出來、換到隔壁那張滑過去（離開延遲一下才收）", peekSrc.includes("const INTENT_MS = 120;") && peekSrc.includes("const LEAVE_MS = 80;") && peekSrc.includes('peek.classList.toggle("is-gliding", wasShown);') && peekSrc.includes('p.dataset.side = side;'));
  {
    const tp6 = readFileSync(join(ROOT, "web6/trash-panel.js"), "utf8");
    ok("墨池廢字簍：開著的面板不擋畫面，點字盒的牌一直丟進去、再點一次撿回來；牌飛進面板；撿回來的浮起來、旁邊補位", !tp6.includes("openSheet") && tp6.includes("document.body.dataset.trashEdit") && app6.includes("if (trashPanel?.isOpen) {") && app6.includes("if (bans.has(card.tag)) unban(card.tag);") && app6.includes("flight(ghost, src.rect, () => trashPanel.nodeOf(tag)") && tp6.includes("flip(grid, mutate)") && tp6.includes('translateY(-30px) scale(0.9)'));
    ok("墨池廢字簍：跟挑偏好卡牌同時只開一個；Esc 收起；全部撿回來可以 Z 復原；可以拖進面板、從面板拖回字盒", app6.includes("if (open && hand?.editing) hand.toggleEdit(false);") && app6.includes("if (hand.editing && trashPanel?.isOpen) trashPanel.close();") && app6.includes('e.key === "Escape" && trashPanel?.isOpen') && app6.includes('key: "Z"') && app6.includes('{ id: "trash-panel", el: trashPanel?.el') && app6.includes('zone === "library" && p.from === "trash"'));
  }
  ok("疊印台的小選單：從那張牌長出來、尖角指著它、那張牌亮著，關的時候收回去", fuse6.includes('pop.dataset.side = fitsRight ? "right" : "left";') && fuse6.includes('anchor.classList.add("is-popped")') && fuse6.includes('gone.classList.add("is-closing")') && readFileSync(join(ROOT, "web6/fuse.css"), "utf8").includes(".pop::before"));
  ok("墨池的詳情：圖從點的那張牌飛進去；放進合成池／丟進廢字簍從那張大圖飛出去", app6.includes("function flyToDetail(src, sheetEl)") && app6.includes("pin(tag); if (a) flyInto(tag, a.rect);") && app6.includes("ban(tag, { from: a })"));
  ok("印製中的進度不整排重畫按鈕（「停」不閃、一按就停）", app6.includes('if (bar.dataset.key === key && bar.childElementCount) return renderGoFloat();') && app6.includes('if (float.dataset.key === key && float.childElementCount) return;') && fuse6.includes('if (bar.dataset.key === key && go) {'));
  {
    const hand6 = readFileSync(join(ROOT, "web6/hand.js"), "utf8");
    const fuseHtml6 = readFileSync(join(ROOT, "web6/fuse.html"), "utf8");
    const css6 = readFileSync(join(ROOT, "web6/card.css"), "utf8").replace(/\r\n/g, "\n");
    ok("偏好卡牌：共用 hand.js，不限張數；所有房間、所有裝置同一份（hand-store.js，存在伺服器），疊印台以前那份併進來", hand6.includes("export function createHand(") && hand6.includes("max = Infinity") && app6.includes("store: handStore,") && fuse6.includes("store: handStore,") && fuse6.includes('mergeLegacyHand("mochi.fuse.hand.v1");') && readFileSync(join(ROOT, "web6/book.js"), "utf8").includes('const HAND_KEY = "mochi.hand.v1";'));
    ok("偏好卡牌多到疊也看不清：平平一排、左右捲（滾輪也捲），新加的捲到看得到", hand6.includes("const scrolls = (n, w, room) =>") && hand6.includes("body.scrollLeft += e.deltaY;") && hand6.includes("else reveal0(tag);") && css6.includes('.fav-hand[data-scroll="true"] .fav-body {'));
    ok("偏好卡牌鈕：墨池在只抽牌左邊、疊印台在撤回左邊", fuseHtml6.indexOf('id="hand-btn"') >= 0 && fuseHtml6.indexOf('id="hand-btn"') < fuseHtml6.indexOf('id="undo"') && app6.indexOf("hand-btn") < app6.indexOf('"只抽牌"'));
    ok("已經在卡池的不擺在托盤上；從卡池拿下來飛回托盤、不回字盒", hand6.includes("ordered().filter((t) => !inPool(t) && groups.shows(t))") && fuse6.includes("(hand?.has(tag) && hand.nodeOf(tag)) || caseCard(tag)") && app6.includes("const homeNow = () => (hand?.has(tag) && hand.nodeOf(tag)) || libCardNode(tag);"));
    ok("挑牌模式：字盒點一下加、再點一下拿掉；托盤可以拖進拖出", fuse6.includes("if (hand?.editing) hand.toggle(card.tag") && app6.includes("if (hand?.editing) return void hand.toggle(card.tag") && fuse6.includes('{ id: "hand", el: hand?.el') && app6.includes('{ id: "hand", el: hand?.el'));
    ok("托盤的牌跟墨池字盒同一張：墨池量、存起來，兩個房間都用同一個大小（開頁就用存著的，不跳），圖立刻載", hand6.includes("n?.offsetWidth") && hand6.includes('img.loading = "eager"') && !fuse6.includes('sample: () => $("case-grid")') && app6.includes('sample: () => $("lib-grid")?.querySelector(".card")') && hand6.includes('const SIZE_KEY = "mochi.fav.size";') && hand6.includes("write(SIZE_KEY, { w: size.w, fs: size.fs });") && !/\n\.fav-card \{[^}]*box-shadow/.test(css6));
    {
      // 托盤的落點排第一個：它浮在卡池上面，放在托盤上不能穿過去掉進卡池。
      const zf = fuse6.slice(fuse6.indexOf("zones: () => ["));
      const za = app6.slice(app6.indexOf("zones: () => ["));
      ok("托盤的落點比卡池先認", zf.indexOf('id: "hand"') < zf.indexOf('id: "plate"') && za.indexOf('id: "hand"') < za.indexOf('id: "pool"'));
    }
    ok("托盤開著的時候底下墊出它的高度，不蓋住字盒和卡池", hand6.includes('setProperty("--fav-h"') && css6.includes("padding-bottom: var(--fav-h, 0px)") && readFileSync(join(ROOT, "web6/fuse.css"), "utf8").includes("height: var(--fav-h, 0px)"));
    ok("× 隨時都有（指到才亮，觸控一直在），疊在指到的牌上面", /\.fav-x \{[^}]*z-index: 5/.test(css6) && css6.includes("@media (hover: none)"));
    {
      const drag6 = readFileSync(join(ROOT, "web6/drag.js"), "utf8");
      const peek = readFileSync(join(ROOT, "web/card-peek.js"), "utf8");
      ok("拖曳：onDrop 拿得到放開的位置，回傳 false 影子彈回原位；onMove 每動一下都報", drag6.includes("onDrop(state.payload, zone.id, { x: state.px, y: state.py })") && drag6.includes("if (result === false) goHome(state);") && drag6.includes("if (onMove) onMove(state.over ? state.over.id : null, state.payload, x, y);"));
      ok("托盤：拖著經過先空出插入的那一格，放在哪就插在哪（托盤上的牌＝換位置），滿了收不下", hand6.includes("function hover(x, tag)") && hand6.includes("function drop(tag, x)") && hand6.includes("function insertAt(tag, at)") && fuse6.includes("if (!hand.drop(p.tag, at?.x)) return false;") && app6.includes("if (!hand.drop(p.tag, at?.x)) return false;") && fuse6.includes('onMove: (zone, p, x) => hand?.hover(zone === "hand" ? x : null, p.tag)') && /onMove: \(zone, p, x, y\) => \{\s*hand\?\.hover\(zone === "hand" \? x : null, p\.tag\);/.test(app6));
      ok("托盤收著或沒有牌：拖牌時變成「放這裡加入」的標籤", css6.includes('body[data-dragging="true"] .fav-hand[data-hidden="true"][data-droppable="true"]') && css6.includes('content: "放這裡加入"'));
      ok("托盤鍵盤：只有一張在 Tab 順序裡，方向鍵移動、Shift＋方向鍵排順序，出牌／拿掉後焦點留在托盤", hand6.includes("function focusCard(card)") && hand6.includes("e.shiftKey && (e.key === \"ArrowLeft\" || e.key === \"ArrowRight\")") && hand6.includes("if (i >= 0) refocus(i);") && hand6.includes("x.tabIndex = -1;"));
      ok("托盤的牌也有放大卡，開在牌的正上方", hand6.includes('fan.dataset.peek = "above"') && peek.includes(`anchor.closest("[data-peek='above']")`) && fuse6.includes("attachPeek(hand.fan") && app6.includes("hand?.fan]) {") && app6.includes('attachPeek(root, ".card[data-tag]", peekInfo);'));
    }
    // 2026-09-30：托盤收成中間的小膠囊時，右下角的廢字簍跟它碰不到，不必讓（以前照讓，浮在內容中間）；
    // 左下的「卡池」跟膠囊會撞，一律讓。托盤打開（佔滿底邊）時兩個都讓。
    ok("窄螢幕角落的「卡池」標籤一律讓到托盤上面、廢字簍在托盤打開時讓；寬螢幕托盤兩旁留位置；提示浮在托盤上面", css6.includes('.pool-pill,\n  body[data-fav-hand-open="true"] .trash {\n    translate: 0 calc(-1 * var(--fav-h, 0px));') && css6.includes("width: min(var(--tray-room, calc(100vw - 200px))") && hand6.includes("vw >= 1100 ? 200 : 20") && css6.includes("body .toast {\n  bottom: calc(var(--fav-h, 0px)") && hand6.includes("Math.ceil(innerHeight - r.top) + 12"));
    ok("疊印台字盒：在池又在手牌的牌，「手」排在「在池」下面", css6.includes('.case-grid .card[data-state="pinned"][data-in-hand="true"]::before {\n  top: 22px;'));
    ok("從托盤拿掉一張：提示帶「復原」，放回原位（挑牌模式不問）", hand6.includes("if (!quiet && !editing)") && hand6.includes("for (const id of had) groups.add(id, tag);") && hand6.includes("restore(tag, was);") && hand6.includes("function restore(tag, at)") && fuse6.includes('onRemoved: (t, undo) => toast(') && app6.includes('onRemoved: (t, undo) => toast('));
    ok("墨池：合成池捲出畫面時，牌往合成池的方向收進去＋「看合成池」，不飛出螢幕", app6.includes("function tuckAway(tag, from, dir)") && app6.includes("return from ? tuckAway(tag, from, to.top < 0 ? -1 : 1) : undefined;") && app6.includes('label: "看合成池"'));
    {
      const cards6 = readFileSync(join(ROOT, "web6/cards.js"), "utf8");
      ok("找牌框：Enter 放上第一張（注音選字的 Enter 不算，已經在的不拿下來），字全選著接著打；↓ 走進字盒", fuse6.includes("function caseSearchKeys(e)") && app6.includes("function libSearchKeys(e)") && fuse6.includes("e.isComposing || e.keyCode === 229") && app6.includes("e.isComposing || e.keyCode === 229") && fuse6.includes("q.select();") && app6.includes("q.select();"));
      ok("找牌框打了字：第一張標出「按 Enter 就是它」（兩個房間共用 setEnterTarget）", cards6.includes("export function setEnterTarget(grid, on)") && fuse6.includes('setEnterTarget($("case-grid")') && app6.includes('setEnterTarget($("lib-grid")') && css6.includes(".enter-chip {"));
      // 2026-10-11：角色頁的作品籤（動漫、遊戲）七十幾顆，家族名改成「動漫 41 ▸」按鈕，預設收著。
      const fold = ["web6/app.js", "web6/book.js", "web7/book.js"].map((f) => readFileSync(join(ROOT, f), "utf8"));
      const caseFold = ["web6/fuse.js", "web7/fuse.js"].map((f) => readFileSync(join(ROOT, f), "utf8"));
      ok("角色頁的動漫、遊戲兩串預設收著，點家族名才展開；選中的作品那串自動開（字盒、卡冊、疊印台都是）", ["web6/cards.js", "web7/cards.js"].every((f) => readFileSync(join(ROOT, f), "utf8").includes("let want = famOpen.has(r.fam) ? famOpen.get(r.fam) : has;")) && fold.every((s) => s.includes('{ fold: ui.suit === "chara", picked: ui.group }') || /fold: ui\.suit === "chara"( \|\| \(editing && shelf\?\.active\(\)\?\.section === "character"\))?,\s+picked: ui\.group,/.test(s)) && caseFold.every((s) => s.includes('{ fold: caseTab === "chara", picked: caseGroup }')) && ["web6/styles.css", "web7/styles.css"].every((f) => readFileSync(join(ROOT, f), "utf8").replace(/\r\n/g, "\n").includes('.chip-run[data-fold="shut"] > .group-chip {\n  display: none;')) && readFileSync(join(ROOT, "web6/locale.css"), "utf8").includes('.chip-fam:not(.chip-fold)::after { content: ":"; }'));
      // 2026-10-11 深度檢查：手機上收著的串一串佔一行（卡冊角色頁五行才見到牌）、兩個「全部」並排、疊印台找牌搜不到作品名。
      const styles67 = ["web6/styles.css", "web7/styles.css"].map((f) => readFileSync(join(ROOT, f), "utf8").replace(/\r\n/g, "\n"));
      const cards67 = ["web6/cards.js", "web7/cards.js"].map((f) => readFileSync(join(ROOT, f), "utf8"));
      ok("點「動漫」「遊戲」開合有過場：籤列高度慢慢長／收、後面的串滑過去、籤依序淡進來；收合先淡出；減少動態就直接切", cards67[1].includes("function foldMotion(run, chips, open)") && cards67[1].includes("if (reducedMotion()) return apply();") && cards67[1].includes("box.animate([{ height: `${h0}px` }, { height: `${h1}px` }]") && cards67[0].includes("function foldMotion(run, chips, open)") && cards67[0].includes("if (reducedMotion() || !box.isConnected) {") && cards67[0].includes("    return setFold(open);") && cards67[0].includes("box.animate([{ height: `${from}px` }, { height: `${to}px` }]") && styles67.every((s) => s.includes("  align-content: flex-start;") && s.includes(".chip-series {\n  flex-basis: 100%;\n}")));
      // 2026-10-11：卡冊換花色卡將近一秒（每張牌都是 container query 容器，grid 一重排就每張重算樣式）。
      const cardCss6 = readFileSync(join(ROOT, "web6/card.css"), "utf8").replace(/\r\n/g, "\n");
      const locale6 = readFileSync(join(ROOT, "web6/locale.css"), "utf8");
      ok("同樣寬的一整格牌（卡冊、字盒、疊印台字盒）量一次牌寬寫在格子上，牌不當容器；英文底條也跟著換；開頁先用上次量到的寬度（第一次排版不走慢路）", cards67[0].includes("export function sizeCards(grid)") && cards67[0].includes("const key = `mochi.cardcq.${grid.id}`;") && cards67[0].includes("localStorage.setItem(key, String(w / 100));") && readFileSync(join(ROOT, "web6/book.js"), "utf8").includes('sizeCards($("book-grid"));') && app6.includes('sizeCards($("lib-grid"));') && caseFold[0].includes('sizeCards($("case-grid"));') && cardCss6.includes("[data-sized] .card {\n  container-type: normal;\n  --card-f: calc(var(--card-cq) * 12.5);") && locale6.includes('html[lang="en"] [data-sized] .card { container-type: normal; }') && locale6.includes('html[lang="en"] [data-sized] .card-spine { --u: max(8px, calc(var(--card-cq) * 9)); }'));
      ok("合成池空的時候就留一張牌的高度：放第一張牌，底下的規則、抽牌列不會被推一下", styles67[0].includes("min-height: max(150px, calc(var(--pool-card-w) * 702 / 480 + 2 * var(--space-md)));"));
      ok("手機上收著的作品串不佔整行，跟「全部」排同一行", styles67.every((s) => s.includes('  .chip-run[data-fold="shut"] {\n    flex-basis: auto;\n  }')));
      // 2026-11-25 專案主：電腦上展開「動漫」看起來是斷的（後面那串斜飛被外框切掉、九十幾顆籤各自淡入、按下去先頓 38ms）。
      ok("系列開合像抽屜：外框和按的那顆同一條曲線；換排的串留殘影、晚一點淡進來；不再一顆一顆淡入；收起分兩段（按的那顆一直看得到）", cards67[0].includes("const ease = css(CURVE.travel);") && cards67[0].includes('const head = run.querySelector(":scope > .chip-fold") || run;') && cards67[0].includes("ghostOut(box, FOLD_MOVERS, { key: (n) => n })") && !cards67[0].includes("delay: 40 + i * step") && cards67[0].includes("const hMid = Math.min(h0, headAt.bottom - boxTop + padBottom);"));
      ok("收著的作品籤趁空檔先排一次字（第一次展開不用當場排）；照籤上的字記，同樣的字只排一次", cards67[0].includes("if (!want) warmChips(chips);") && cards67[0].includes("const warmed = new Set();") && styles67[0].includes('.chip-run[data-fold="shut"] > .group-chip[data-warm] {'));
      ok("系列開合時下面的牌格只在動畫那零點幾秒升成獨立圖層（搬圖層不重畫整片牌），動畫完就放下", cards67[0].includes("function liftBelow(box)") && cards67[0].includes("function dropBelow(box)") && cards67[0].includes('n.style.willChange = "transform";') && cards67[0].includes("if (!keep) dropBelow(box);") && cards67[0].includes("const first = grow(h0, hMid, Math.round(dur * 0.75), { keep: true });"));
      ok("分頁切到背景：介紹片、教學片停迴圈、暫停配樂，回來接著播；導覽不量位置；螢幕保護在背景載入完也停著", ["web6/film.js", "web6/tutorial.js"].every((f) => { const t = readFileSync(join(ROOT, f), "utf8"); return t.includes("function watchHidden()") && t.includes("cancelAnimationFrame(raf);") && t.includes("watchHidden();"); }) && readFileSync(join(ROOT, "web6/tour.js"), "utf8").includes("if (!document.hidden) place();") && readFileSync(join(ROOT, "web6/screensaver.js"), "utf8").includes("if (document.hidden) gl.pause(true);"));
      ok("卡冊角色頁：「動漫」「遊戲」「其他」整類篩選（按下去順便打開，已經在篩再按才開合）、性別旁「♥ 偏好 N」只看偏好角色", fold[1].includes("famPick: pickFam, famPicked: ui.group === famKey(r.fam)") && fold[1].includes("function pickFam(fam)") && fold[1].includes("favChip(), seriesRun(all)") && fold[1].includes("favOk(c) &&") && fold[1].includes("groupOk(c)) &&") && cards67[0].includes("if (picking && want) return;"));
      ok("墨池字盒角色頁也有「♥ 偏好 N」（跟卡冊同一顆 favOnlyChip）：只看偏好角色、搜到不在名單裡的會說、關掉名單彈窗後重排", app6.includes("favOnlyChip(ui.favOnly, favCount(), pickFav), seriesRun(all)") && app6.includes("visible(c) && genderOk(c) && favOk(c)") && app6.includes("favOnlyReason(() => ui.suit === \"chara\" && ui.favOnly, () => pickFav())") && fold[1].includes("const favChip = () => favOnlyChip(ui.favOnly, favCount(), pickFav);") && readFileSync(join(ROOT, "web6/fav-chars.js"), "utf8").includes("export function favOnlyChip(on, count, pick)"));
      ok("疊印台字盒角色頁也有「♥ 偏好 N」（同一顆 favOnlyChip）：只看偏好角色、搜到不在名單裡的會說、名單變了只換數字", caseFold[0].includes("favOnlyChip(caseFav, caseFavCount(), pickFav), seriesRun(all)") && caseFold[0].includes('if (caseTab === "chara" && caseFav) list = list.filter((c) => favChars.has(c.tag));') && caseFold[0].includes("favOnlyReason(() => caseTab === \"chara\" && caseFav,") && caseFold[0].includes('paintFavOnlyChip($("case-groups"), caseFavCount());'));
      ok("「只看偏好」三個房間共用 fav-chars.js 的計數（照名單數，不掃整盒）、沒有牌的說明、搜到不在名單的那一條", (() => { const fc = readFileSync(join(ROOT, "web6/fav-chars.js"), "utf8"); return fc.includes("export function favOnlyCount(byTag, visible)") && fc.includes("export function favOnlyEmpty(count)") && fc.includes("export function favOnlyReason(isOn, turnOff)") && fold[1].includes("favOnlyCount(lib.byTag, visibleCard)") && app6.includes("favOnlyCount(lib.byTag, visible)") && caseFold[0].includes("favOnlyCount(lib.byTag, visibleCard)") && [fold[1], app6, caseFold[0]].every((s) => !s.includes("「${c.zh}」不在偏好角色裡")); })());
      ok("卡冊點一部作品不再整排重做籤：只換選中的標記（籤、家族鈕、收著那串的墨色框、✕）", fold[1].includes("function paintPicked()") && /function pickGroup\(g, from\) \{\s*if \(ui\.group === g\) return;\s*ui\.group = g;\s*saveUi\(\);\s*paintPicked\(\);/.test(fold[1]) && fold[1].includes('querySelectorAll(".group-chip[data-g]")].find((b) => b.getAttribute("aria-pressed") === "true")'));
      ok("卡冊（電腦）：偏好角色的實心愛心一開頁就在，不是滑過一次才冒出來；別處剛加的也立刻補上；其他牌照舊滑過去才做按鈕", fold[1].includes('if (HOVER.matches && !(card.suit === "chara" && favChars.has(card.tag))) cell._lazyButtons = true;') && fold[1].includes("if (cell._lazyButtons && favChars.has(tag)) addButtons(cell, card);"));
      ok("角色頁的作品籤前面有「系列：」標頭，不跟性別的「全部」並排混淆（字盒、卡冊、疊印台）", [...fold, ...caseFold].every((s) => s.includes("seriesRun(all)")));
      // 2026-10-21：web6 改用 cards.js 的 searchCards（排序、簡體、底線、分別找、猜），小分類名照樣對；web7 還是舊的那一行。
      ok("疊印台找牌跟字盒同一套比對：角色牌對得上作品名（one piece、jojo）", caseFold.every((s) => s.includes("if (q) list = list.filter((c) => cardMatches(c, q) || (c.groupZh || \"\").toLowerCase().includes(q));") || (s.includes("found = searchCards(list, q);") && s.includes('(c.groupZh || "").toLowerCase().includes(q)'))));
      ok("字盒、疊印台篩了作品往下捲：選中的籤看不見就浮出一顆「航海王」清除鈕（不佔位置、淡入，離開比進來快）", ["web6/cards.js", "web7/cards.js"].every((f) => readFileSync(join(ROOT, f), "utf8").includes("export function groupNow(box, chips)")) && app6.includes('libNow ||= groupNow($("lib-group-now"), chips);') && caseFold.every((s) => s.includes('caseNow ||= groupNow($("case-group-now"), box);')) && styles67.every((s) => s.includes(".group-now {\n  position: relative;\n  z-index: 3;\n  height: 0;") && s.includes('.group-now:not([data-out="true"]) > .group-chip {\n  visibility: hidden;')));
      ok("第一次準備的面板收合／展開：大小從舊的長到新的，展開時清單淡進來；內容換好才量", ((setupPanel) => setupPanel.includes("function setCollapsed(v, remember = true) {\n  const was = box.getBoundingClientRect();") && setupPanel.indexOf("if (asking && asking !== stored(ASKED_KEY)) setCollapsed(false);") > setupPanel.indexOf("foot.hidden = !acts.length;"))(readFileSync(join(ROOT, "web6/setup-panel.js"), "utf8").replace(/\r\n/g, "\n")));
      const setup6 = readFileSync(join(ROOT, "web6/setup-panel.js"), "utf8");
      ok("第一次準備的面板：收合記在分頁裡（換頁不再展開、手機上不蓋頁首），冒出新的問題才打開", setup6.includes('const COLLAPSED_KEY = "mochi.setup.collapsed";') && setup6.includes("if (asking && asking !== stored(ASKED_KEY)) setCollapsed(false);"));
      ok("第一次準備的面板：只剩在等 ComfyUI 開時收成一行標題、同一句「等…」併成一行；開始跑就自己打開（自己按過就照他）", setup6.includes('const waiting = snap.active && pending.length > 0 && pending.every((it) => it.state === "wait");') && setup6.includes("else if (!chosen && collapsed !== waiting) setCollapsed(waiting, false);") && setup6.includes("const nodes = mergeWaits(shown).map((it) => {"));
      ok("墨池字盒：只有一張在 Tab 順序裡，方向鍵走，第一排往上回到搜尋框（疊印台也是）", app6.includes("function libKeys(e)") && app6.includes('$("lib-grid").onkeydown = libKeys;') && app6.includes('if (e.key === "ArrowUp" && i < cols) return void $("lib-q").focus();') && fuse6.includes('if (e.key === "ArrowUp" && i < cols) return void $("case-q").focus();'));
    }
    {
      const fuseCss6 = readFileSync(join(ROOT, "web6/fuse.css"), "utf8").replace(/\r\n/g, "\n");
      ok("疊印台牌的選單：主要動作排第一、拿到焦點，加入偏好卡牌排後面", fuse6.includes('el("div", { class: "pop-acts" }, [...acts, handAct(tag, anchor)])'));
      ok("疊印台牌的選單：兩邊都放不下（手機）就開在牌的下面／上面，不蓋住那張牌", fuse6.includes('pop.dataset.side = below ? "below" : "above";') && fuseCss6.includes("@keyframes pop-in-below") && fuseCss6.includes('.pop:is([data-side="below"], [data-side="above"])::before'));
      // 2026-10-11：角色頁的性別篩選（全部／女／男）也算換分類，第三處。
      ok("疊印台字盒換花色、換小分類、換性別、切「偏好」：捲回最上面、前二十張依序發進來；放牌、打字重畫不發", fuse6.includes("let dealCase = false;") && fuse6.includes("const deal = dealCase;") && (fuse6.match(/dealCase = true;/g) || []).length === 4);
      ok("手機上卡池的說明自己一行，不被按鈕擠成好幾行", /@media \(max-width: 40rem\) \{\n  \.plate-sub \{\n    grid-row: 2;/.test(fuseCss6));
    }
    {
      const motion6 = readFileSync(join(ROOT, "web6/motion.js"), "utf8");
      const { bezier, CURVE, travelTime } = await import(pathToFileURL(join(ROOT, "web6/motion.js")).href);
      const ease = bezier([0.25, 0.1, 0.25, 1]);
      ok("動態詞彙：JS 的曲線跟 CSS 一樣（bezier 解出來的 ease 在 0.5 是 0.802），飛行曲線從靜止起步、不瞬移", Math.abs(ease(0.5) - 0.8024) < 0.002 && bezier(CURVE.travel)(0.055) < 0.08 && bezier(CURVE.travel)(0.5) > 0.75 && CURVE.exit && travelTime(300) < travelTime(1000));
      // 2026-11-19 起影子在起飛時設一次就不動：每一格改 box-shadow 要整張牌重畫，抽並生圖時十幾張一起飛會掉幀。
      ok("牌飛過去會追落點（每格重量）、有阻尼；影子起飛時設一次、途中不改（不逼每一格重畫）", motion6.includes("export function flight(ghost, from, target, opts = {})") && motion6.includes("const w = e * e * e * e;") && motion6.includes('boxShadow: "0 1px 0 var(--color-shine) inset, 0 15px 25px var(--color-shade)",') && !motion6.includes("ghost.style.boxShadow ="));
      ok("疊印台放牌：影子追落點，飛的路上版重畫出來的那張也藏著（不會出現兩張）", fuse6.includes("flight(ghost, from, () => plateNode(tag)") && fuse6.includes('if (inbound.has(tag)) node.style.visibility = "hidden";'));
      ok("同一張牌飛兩趟：只有最後一趟落地才揭牌（舊影子的回呼不會提早亮出新那趟）", fuse6.includes("if (!releaseInbound(tag, tok)) return;") && app6.includes("if (poolInbound.get(tag) !== tok) return;"));
      ok("墨池放牌：影子追落點，池裡那一格（牌＋×）落地才一起出現", app6.includes("flight(ghost, from, () => poolNode(tag)") && app6.includes('style: poolInbound.has(t) ? "visibility: hidden" : undefined'));
      ok("拿下來飛回托盤：托盤那格等影子落地才亮（reveal），不是猜一個固定時間", hand6.includes("function reveal(tag)") && fuse6.includes("hand.reveal(tag)") && app6.includes("hand.reveal(tag)") && hand6.includes("flight(f, from,"));
      ok("清版：疊在牌自己的中心、兩段各用各的曲線，「空白的版」等那一疊離開才浮上來", motion6.includes('easing: "linear", fill: "both"') && fuse6.includes("cs.reduce((a, c) => a + c.x, 0)") && fuse6.includes("const away = Math.max(ms * 0.58, handMs * 0.45);") && fuse6.includes("delay: Math.round(away),"));
      ok("托盤收起／打開有變形（外框縮成標籤、牌由外往內沉下去；打開由中間往兩旁浮上來）", hand6.includes("function morphTo(change, changed)") && hand6.includes("function riseCards(delay0)") && css6.includes(".fav-hand.is-collapsing[data-open]"));
    }
    {
      // 動態詞彙只有一套：tokens.css 的 --ease-*／--dur-* 跟 motion.js 的 CURVE／DUR 一模一樣，
      // 其他地方不自己寫曲線、不寫裸的毫秒數（長按 280ms 跟 drag.js 綁在一起，是唯一的例外）。
      const { CURVE: C, DUR: D } = await import(pathToFileURL(join(ROOT, "web6/motion.js")).href);
      const tok = readFileSync(join(ROOT, "web6/tokens.css"), "utf8");
      const names = { out: "ease-out", in: "ease-in", exit: "ease-exit", inOut: "ease-in-out", travel: "ease-travel", settle: "ease-settle" };
      const curveBad = Object.entries(names).filter(([k, v]) => {
        const m = tok.match(new RegExp(String.raw`--${v}: cubic-bezier\(([^)]*)\)`));
        return !m || m[1].split(",").map(Number).join(",") !== C[k].join(",");
      });
      const durBad = Object.entries(D).filter(([k, v]) => {
        const m = tok.match(new RegExp(String.raw`--dur-${k}: (\d+)ms`));
        return !m || +m[1] !== v;
      });
      ok("動態詞彙：tokens.css 跟 motion.js 的曲線、時間一模一樣", !curveBad.length && !durBad.length, JSON.stringify({ curveBad, durBad }));
      const files = ["card.css", "styles.css", "fuse.css", "app.js", "fuse.js", "hand.js", "drag.js", "cards.js", "ui.js"].map((f) => [f, readFileSync(join(ROOT, "web6", f), "utf8")]);
      const adhoc = files.filter(([, t]) => /cubic-bezier\(/.test(t)).map(([f]) => f);
      ok("曲線只在 tokens.css／motion.js 定義，其他地方用 var(--ease-*) 或 css(CURVE.*)", !adhoc.length, adhoc.join("、"));
      const raw = [];
      for (const [f, t] of files.filter(([f]) => f.endsWith(".css"))) {
        t.split("\n").forEach((line, i) => {
          if (/(transition|animation)(-duration)?\s*:|^\s+[a-z-]+ \d/.test(line) && /\b\d+(\.\d+)?m?s\b\s+(var\(--ease|ease|linear|cubic)/.test(line) && !line.includes("280ms linear")) raw.push(`${f}:${i + 1}`);
        });
      }
      for (const [f, t] of files.filter(([f]) => f.endsWith(".js"))) {
        t.split("\n").forEach((line, i) => {
          if (/\bduration: \d{2,}/.test(line) || /easing: "(ease|cubic)/.test(line)) raw.push(`${f}:${i + 1}`);
        });
      }
      ok("CSS 的轉場／動畫、JS 的 animate() 都用時間 token（不寫裸的毫秒數）", !raw.length, raw.slice(0, 8).join("、"));
    }
    {
      const motion6b = readFileSync(join(ROOT, "web6/motion.js"), "utf8");
      ok("清版／清空：偏好卡牌回到手上（托盤開著回那一格、收著收進標籤），其他的收成一疊回字盒；偏好卡牌先動身", hand6.includes("function receive(snaps, { delay = 0, stagger = 45 } = {})") && fuse6.includes("const toHand = snaps.filter((s) => hand?.has(s.node.dataset.tag));") && app6.includes("const toHand = leaving.filter((l) => hand?.has(l.node.dataset.tag));") && fuse6.includes("{ start: toHand.length ? 110 : 0 }") && app6.includes("{ start: toHand.length ? 110 : 0 }"));
      ok("單張回手上也走同一條路（拿下來、被擠掉、拿出合成池）：托盤收著就收進標籤，不回字盒", fuse6.includes("if (tag && hand?.has(tag)) return void hand.receive([snap], { delay });") && app6.includes("if (hand?.has(tag)) return void hand.receive([{ node, rect }], { delay });"));
      ok("回到托盤：落地轉到扇形那一格的角度；收進標籤：一路是一張牌、最後才縮，最後一張進去標籤脹一下；不自己打開托盤", motion6b.includes("endRotate * e") && motion6b.includes("scaleLate") && hand6.includes("endRotate: angleOf(tag)") && hand6.includes("if (!left && !open) pulse();") && motion6b.includes("const w = n.offsetWidth || r.width;"));
    }
    {
      const motion6c = readFileSync(join(ROOT, "web6/motion.js"), "utf8");
      ok("撤回清版／復原清空是清版的反過來：回來的牌重畫出來就藏著，偏好卡牌從手上打出去（托盤那格／標籤），其他的從字盒來", fuse6.includes("hand.launchFrom(t, cardW)") && app6.includes("hand.launchFrom(t, cardW)") && fuse6.includes("if (!reduced()) for (const l of launch) claimInbound(l.t);") && app6.includes("for (const l of launch) claimPoolInbound(l.t);") && hand6.includes("function launchFrom(tag, cardW = 84)"));
      ok("撤回時撤掉的牌也分兩路（偏好卡牌回手上），影子都在同一刻做好、用 delay 錯開（不是 setTimeout 之後才飛）", fuse6.includes("if (hand) hand.receive(leaveHand);") && !fuse6.includes("if (seen) setTimeout(() => flyIn(t, r), 40 + i * 70);") && fuse6.includes("flyIn(l.t, l.rect, { delay, src: l.node, startRotate: l.rotate, startScale: l.scale || 1 });"));
      ok("從標籤長出來的影子是正常大小的牌、用 scale 縮放（不縮寬度，不然固定 px 的墨點會被放大好幾倍）", motion6c.includes("startScale = 1") && hand6.includes("node: makeNode(tag), rotate: 0, scale: 0.2"));
    }
    {
      const cards6b = readFileSync(join(ROOT, "web6/cards.js"), "utf8");
      ok("整塊重畫的牌（卡池、影子、合成池）圖立刻載、同步解碼：重畫後第一格畫面不會整排空白", cards6b.includes("export function eagerArt(node)") && fuse6.includes("const node = eagerArt(cardNode(card, assets, { src: bed.carried[tag]") && fuse6.includes("const node = eagerArt(cardNode(card, assets, {}));") && app6.includes("const node = eagerArt(cardNode(card, assets, { flag: blocked"));
      // 2026-12-03：只顯影被 card.css 的 art-hold 藏起來的圖；60～220ms 到的還沒藏，重演顯影會先閃一格整張圖。
      ok("晚到的圖淡進來（快取裡的直接出現，不先藏起來等 load；只顯影真的被藏起來的）",
        cards6b.includes("const develop = !i._quiet && i.isConnected && performance.now() - born > 60 && !reducedMotion() && held;") &&
          // 用 animationstart 記，不在每張圖到的時候叫 getAnimations()：那會逼整頁重算樣式，教學頁卡 1.6 秒。
          cards6b.includes('if (e.animationName === "art-hold") held = true;') && !cards6b.includes("getAnimations?.()"));
      {
        // 2026-12-03 開頁閃動：卡冊書架先照上次的樣子畫（不先畫「0 組」）；托盤佔位框照托盤上次真正的大小、位置畫。
        const shelf6 = readFileSync(join(ROOT, "web6/book-groups.js"), "utf8");
        const hand6b = readFileSync(join(ROOT, "web6/hand.js"), "utf8");
        const index6b = readFileSync(join(ROOT, "web6/index.html"), "utf8");
        const fuseHtml6b = readFileSync(join(ROOT, "web6/fuse.html"), "utf8");
        ok("卡冊書架：清單還沒回來先照上次的樣子畫，第一次開才等清單（不先畫一個「0 組」）",
          shelf6.includes("const all = loaded ? groups() : shelfSnap() || [];") && shelf6.includes("if (cachedGroups() !== null || shelfSnap()) renderShelf();"));
        ok("托盤佔位框：照托盤上次的寬、高、離底距離畫；疊印台讀共用的牌清單",
          hand6b.includes('write(key + ".box", box)') && hand6b.includes("b: Math.round(innerHeight - r.bottom)") &&
            index6b.includes('localStorage.getItem("mochi.hand.v1.box")') && fuseHtml6b.includes('localStorage.getItem("mochi.fuse.hand.v1.box")') &&
            fuseHtml6b.includes('const cards = JSON.parse(localStorage.getItem("mochi.hand.v1") || "[]");') && !index6b.includes("/10`") && !fuseHtml6b.includes("/10`"));
        // 2026-12-04 開頁位移：腳本晚放進來的東西先留好位置，看得到的地方不再被往下推。
        const locale6c = readFileSync(join(ROOT, "web6/locale.css"), "utf8").replace(/\r\n/g, "\n");
        const styles6c = readFileSync(join(ROOT, "web6/styles.css"), "utf8").replace(/\r\n/g, "\n");
        const fuseCss6c = readFileSync(join(ROOT, "web6/fuse.css"), "utf8").replace(/\r\n/g, "\n");
        ok("手機頂欄：字標上下墊 2px（第一排一開始就是外觀、語言兩顆的 32px），兩顆晚放進來時整條頂欄不往下跳 4px",
          locale6c.includes(".wordmark { order: 0; flex: none; padding-block: 2px; }"));
        ok("手機頂欄：LoRA、底模、工作流三顆跟旁邊工具鈕一樣 34px（lora.css 給 36px，插進來頂欄長高 2px）",
          /\.mast-tools :is\(#lora-pick-btn, #ckpt-pick-btn, #wf-pick-btn\) \{\n    min-width: 36px;\n    min-height: 34px;/.test(styles6c));
        ok("疊印台卡池說明空的時候先留一行高（手機上一填字底下整頁跳 19px）；圖例等卡池畫好、有牌才出現（平板寬開頁先閃一下）",
          fuseCss6c.includes('.plate-sub:empty::before {\n  content: "\\a0";') &&
            fuseCss6c.includes('.plate:has(#registers:not([data-empty="false"])) .pool-legend {\n  display: none;'));
        ok("平板寬字盒：讀詞庫時牌格撐到放好牌的高度（收著 192px、展開 60dvh）、花色籤先留一排，合成池不被往下推 130px",
          styles6c.includes('html[data-booting] .library:not([data-collapsed="false"]) #lib-grid:empty {\n    min-height: calc(var(--space-2xl) * 4);') &&
            styles6c.includes('html[data-booting] .library[data-collapsed="false"] #lib-grid:empty {\n    min-height: 60dvh;') &&
            styles6c.includes("html[data-booting] #suit-tabs:empty {\n    min-height: 44px;"));
        // 2026-12-04 第二段：牌組面板、新裝置的托盤。
        const decks6c = readFileSync(join(ROOT, "web6/decks.js"), "utf8");
        const hand6c = readFileSync(join(ROOT, "web6/hand.js"), "utf8");
        ok("牌組面板第一次開：先等清單（最多 FIRST_WAIT）再出來，不在往上滑的時候被撐高；等的時候再按不重開、清單不重抓",
          decks6c.includes("export const FIRST_WAIT = 80;") && decks6c.includes("if (cache !== null) return showDecks(opts);") &&
            decks6c.includes("Promise.race([first.catch(() => {}), new Promise((r) => setTimeout(r, FIRST_WAIT))])") &&
            decks6c.includes("initialLoad = (first || loadDecks({ strict: true })).then("));
        ok("新裝置第一次開：伺服器的偏好卡牌晚到、自己沒開關過托盤，就跟下次開頁一樣打開（不再第一次收著、第二次才開）；手機第一次都先收著，不蓋住起手組",
          hand6c.includes("if (wasEmpty && tags.length && !open && startOpen == null && roomy() && read(openKey, null) === null) return setOpen(true);") && hand6c.includes("read(openKey, startOpen ?? (tags.length > 0 && roomy()))"));
        ok("拖牌停在浮著的落點上（托盤、廢字簍、群組膠囊）：整頁不跟著捲；離開還在畫面邊緣才捲",
          /if \(state\.overFloats\) return false;\r?\n\s*const doc = document\.scrollingElement/.test(readFileSync(join(ROOT, "web6/drag.js"), "utf8")));
        // 2026-12-04：偏好卡牌的群組（托盤上方的膠囊）。
        const fg6 = readFileSync(join(ROOT, "web6/fav-groups.js"), "utf8");
        const hg6 = readFileSync(join(ROOT, "web6/hand-groups.js"), "utf8");
        const decksPy = readFileSync(join(ROOT, "card_decks.py"), "utf8");
        const app6g = readFileSync(join(ROOT, "web6/app.js"), "utf8");
        const fuse6g = readFileSync(join(ROOT, "web6/fuse.js"), "utf8");
        const book6g = readFileSync(join(ROOT, "web6/book.js"), "utf8");
        ok("偏好卡牌群組：伺服器共用一份、改動排隊送（跟伺服器同一套 applyOp）、沒指定時放在偏好卡牌旁邊（測試、沙箱跟著隔離）",
          fg6.includes('const URL_ = "/api/fav-groups";') && fg6.includes("export function applyOp(groups, op)") && fg6.includes("queue = queue.slice(sent.length);") &&
            decksPy.includes('os.environ.get("CARD_FAV_GROUPS_PATH") or FAV_HAND_PATH.parent / "fav_groups.json"') && decksPy.includes("def _apply_fav_group_op(groups: list[dict], op) -> list[dict]:"));
        ok("偏好卡牌群組：托盤照選的群組擺、照花色分段（拖曳的空格夾在自己那段）、拿掉牌從群組拿掉、只選一組時加的牌進那一組",
          hand6c.includes("const bySuit = (list) =>") && hand6c.includes("clampSuit(gapIndex(x, skip), tag, skip)") &&
            hand6c.includes("const had = groups.drop([tag]);") && hand6c.includes("if (sel.length === 1 && real.length === 1) groups.add(real[0], tag);"));
        ok("偏好卡牌群組：膠囊可複選、全部清掉選擇、未分組；右鍵／長按選單；拖到膠囊上放進去（影子收進膠囊）",
          hg6.includes("if (!gid) return store.select([]);") && hg6.includes('gid === UNGROUPED ? "未分組"') && hg6.includes('sink: "pocket"') &&
            readFileSync(join(ROOT, "web6/drag.js"), "utf8").includes('const pocket = zone.sink === "pocket";') &&
            [app6g, fuse6g].every((s) => s.includes("...(hand?.groupZones() || []),") && s.includes('if (zone.startsWith("favgroup:")) return hand.dropToGroup(zone.slice(9), p.tag);') && s.includes('if (p.from === "hand" && hand?.menuAt(p.tag, node)) return;')) &&
            book6g.includes("holdMenu: true,"));
        {
          const qp = readFileSync(join(ROOT, "web6/quick-parse.js"), "utf8");
          const parse6q = readFileSync(join(ROOT, "web6/parse.js"), "utf8");
          const pp6 = readFileSync(join(ROOT, "web6/paste-prompt.js"), "utf8");
          const idx6q = readFileSync(join(ROOT, "web6/index.html"), "utf8");
          const fuseH6q = readFileSync(join(ROOT, "web6/fuse.html"), "utf8");
          ok("墨池、疊印台原地從圖變成牌：拖圖、貼圖（捕捉階段先看、文字照舊交給貼上提示詞）、「從圖」按鈕；解析完先挑／確定直接放／全部直接放（跟解析池設定同一個）；在解析池打開不重跑",
            qp.includes('const AFTER_KEY = "mochi.parse.after.v1";') && qp.includes('const TAB_KEY = "mochi.parse.tab.v1";') && qp.includes('fetch("/api/parse", {') &&
              /e\.stopPropagation\(\);\s*take\(f\);\s*\},\s*true\s*\);/.test(qp) && pp6.includes("if (e.defaultPrevented) return;") &&
              qp.includes('if (autoT && !e.target.closest(".qp-add")) stopAuto();') &&
              parse6q.includes('import { AFTER_MODES, parseAfter, setParseAfter } from "./quick-parse.js";') &&
              [app6g, fuse6g].every((s) => s.includes("mountQuickParse({")) &&
              idx6q.includes('id="pool-image"') && fuseH6q.includes('id="image-btn"') && [idx6q, fuseH6q].every((s) => s.includes('href="quick-parse.css"')));
        }
        ok("偏好卡牌照花色分段可以關（每台裝置記在 mochi.fav.bysuit）：tags 存自己排的順序、分段只在擺出來時排；分段時插牌只換同花色那幾格，關掉時跨花色的順序還在",
          hand6c.includes('const SUIT_KEY = "mochi.fav.bysuit";') && hand6c.includes("const ordered = () => (segmented ? bySuit(tags) : tags);") &&
            hand6c.includes("tags = base.map((t) => (suitRank(t) === r ? seq[k++] : t));") && hand6c.includes("if (!segmented) return at;") &&
            hand6c.includes("const multi = segmented && ") && !hand6c.includes("tags = bySuit(tags);") &&
            hg6.includes('mk("button", "fav-gsort"') && hand6c.includes("bySuit: { on: () => segmented, set: (v) => setSegmented(v) },"));
        ok("偏好卡牌群組：托盤至少擺得下標頭（選了群組只剩一兩張時膠囊不被擠扁）",
          hand6c.includes("Math.max(Math.max(m, 1) * (w + GAP) - GAP + 40, 360, headW)") && hand6c.includes("function measureHead(sig)"));
      }
      {
        const book6q = readFileSync(join(ROOT, "web6/book.js"), "utf8");
        const bookCss6q = readFileSync(join(ROOT, "web6/book.css"), "utf8");
        ok("效能：卡冊捲動時接在畫面外的牌不掃光、不顯影（quietArt），閒下來先把下方幾屏的牌放進預排區排一次版（牌名的字先整形）、先抓圖；捲動中只做格子不排版",
          cards6b.includes("export function quietArt(node)") && cards6b.includes("if (!i.dataset.ready) i.dataset.ready = \"1\";") &&
            book6q.includes("if (seenRows && (row < seenRows[0] || row >= seenRows[1])) quietArt(cell);") &&
            book6q.includes("function stageNow()") && book6q.includes("const busy = performance.now() - scrolledAt < 250;") && book6q.includes("if (i < artEnd) aheadArt(cell, i);") &&
            /\.book-stage \{[^}]*visibility: hidden;[^}]*contain: strict;/.test(bookCss6q));
        // 慢網路（2026-11-21）：連甩一大段時甩過去的幾百張圖不再全排著抓（電腦實測 773 個請求、停下來等 5.6 秒 → 299 個、0.5 秒）。
        const images6q = readFileSync(join(ROOT, "web6/card-images.js"), "utf8");
        ok("卡冊的圖輪到才抓：新做的格子圖先收著（holdArt），看得到的先抓、看不到的同時最多 ART_MAX 張；格子捲出去時還沒到就撤掉，捲回來再抓；最近常撤又甩得快就先不抓，停下 110ms 再抓",
          images6q.includes("export function holdArt(img)") && images6q.includes("export function resumeArt(img)") && images6q.includes("if (img._heldSrc != null) img._heldSrc = url;") &&
            images6q.includes("img.hasAttribute(\"srcset\")") && images6q.includes("source.currentSrc || source.src || source._heldSrc") &&
            book6q.includes("for (const img of node.querySelectorAll(\".card-art > img\")) holdArt(img);") &&
            book6q.includes("function pumpArt()") && book6q.includes("if (artBusy.size >= ART_MAX) break;") && book6q.includes("function dropArt(cell, miss = true)") &&
            book6q.includes("const flinging = () => artMiss > ART_MISS && scrollSpeed > FLING_SPEED") && book6q.includes("artSettle = setTimeout(pumpArt, 110);") &&
            book6q.includes("if (cell._art || artBusy.size >= ART_SOFT || flinging()) return;"));
        // 2026-11-22 走查：主機回來自己接上；疊印台換一批先洗牌再抽（手機 CPU÷4：按下去 0.5～0.9 秒才動 → 40～56ms）。
        const ping6r = readFileSync(join(ROOT, "web6/ping.js"), "utf8");
        const album6r = readFileSync(join(ROOT, "web6/album.js"), "utf8");
        const fuse6r = readFileSync(join(ROOT, "web6/fuse.js"), "utf8");
        ok("連線：主機回來（伺服器重開，瀏覽器不會發 online）燈號替它發一次 online；作品冊重讀（讀不到的那一頁換掉）、卡冊次數馬上補；連不到的是主機時燈號寫「主機」不寫 Comfy",
          ping6r.includes('const back = prev === "net";') && ping6r.includes('if (back) dispatchEvent(new Event("online"));') &&
            // 實驗功能「內建生圖引擎」正在用時寫「內建」（關著時 linkEngine() 是 null，照舊寫 Comfy）
            ping6r.includes('p.querySelector(".ping-name").textContent = st === "net" ? "主機" : viaEngine || starting ? "內建" : "Comfy";') &&
            ping6r.includes("const viaEngine = st === \"ok\" && !!eng?.active;") &&
            album6r.includes('addEventListener("online", () => {') && album6r.includes("async function refreshAlbum()") && album6r.includes("(failedBefore && !loadFailed && !before)") &&
            book6q.includes('addEventListener("online", tick);') && /^主機\|Server\r?$/m.test(readFileSync(join(ROOT, "web6/locales/en.js"), "utf8")));
        ok("疊印台換一批：按下去那一格只讓洗牌動、聲音先出，抽牌和重畫留到下一個任務；中間再有任何輸入先抽完（capture 的 flushReroll）",
          fuse6r.includes("let rerollSoon = null;") && fuse6r.includes("rerollSoon = run;") && fuse6r.includes("if (rerollSoon !== run) return;") &&
            fuse6r.includes('for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, flushReroll, true);') &&
            /function reroll\(\) \{\s*flushReroll\(\);[\s\S]*?sfx\.shuffle\(\);[\s\S]*?const run = \(\) => \{[\s\S]*?seeds = freshSeeds\(\);\s*\/\/[^\n]*\n\s*retrialLater\(\);/.test(fuse6r));
        // 2026-11-22 專案主的推薦解析度表：加五種；滑鼠移到選項上跳出比例、用途（三個尺寸選單都有）。
        {
          const { SIZES: sizes6, sizeTip: sizeTip6 } = await import(pathToFileURL(join(ROOT, "web6/sizes.js")).href);
          const en6s = readFileSync(join(ROOT, "web6/locales/en.js"), "utf8");
          const enHas = (zh) => new RegExp(`^${zh.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\|`, "m").test(en6s);
          const want = [[1024, 1344], [896, 1344], [832, 1216], [1024, 1536], [960, 1280], [1152, 896], [1216, 832], [1344, 768], [1024, 1024]];
          const app6s = readFileSync(join(ROOT, "web6/app.js"), "utf8");
          ok("尺寸：推薦表的九種都在（加 1024×1344、896×1344、1024×1536、960×1280、1152×896；舊的 id 不動），每種都有比例、用途，寬高是 64 的倍數；推薦的兩種打星",
            want.every(([w, h]) => sizes6.some((x) => x.w === w && x.h === h)) && sizes6.length === 11 && sizes6[0].id === "square" &&
              ["square", "portrait-45", "portrait", "portrait-tall", "landscape", "landscape-wide"].every((id) => sizes6.some((x) => x.id === id)) &&
              new Set(sizes6.map((x) => x.id)).size === sizes6.length &&
              sizes6.every((x) => x.w % 64 === 0 && x.h % 64 === 0 && x.ratio && x.note) &&
              sizes6.filter((x) => x.star).map((x) => `${x.w}×${x.h}`).join() === "1024×1344,896×1344");
          ok("尺寸：滑鼠移到選項上跳出說明（墨池的選單、疊印台的付印列和規則都是選單，選項和選單本身都掛 sizeTip）；英文版每個選單字和說明都有",
            app6s.includes("el(\"option\", { value: s.id, title: sizeTip(s) }, s.zh)") && app6s.includes("sizeSel.title = sizeTip(s);") &&
              fuse6r.includes("selected: s.id === sizeId, title: sizeTip(s) }") && fuse6r.includes("row(\"尺寸\", sizeSel),") && !fuse6r.includes("sizeKind(") &&
              sizes6.every((x) => enHas(x.zh) && enHas(sizeTip6(x))));
        }
        // 2026-11-22 深度檢查：每個操作「內容一樣卻整塊重做」的地方（churn 探針），留下來的牌沿用原本的節點。
        {
          const read6c = (f) => readFileSync(join(ROOT, f), "utf8");
          const book6c = read6c("web6/book.js"), app6c = read6c("web6/app.js"), fuse6c = read6c("web6/fuse.js"), hand6c = read6c("web6/hand.js"), motion6c = read6c("web6/motion.js");
          ok("效能：卡冊整段重接（換分級、只看用過的、看群組）只動有變的格子，不再整批拔下來接回去（手機一次 60～140ms）",
            book6c.includes("function placeChildren(parent, nodes)") && book6c.includes("placeChildren(grid, [padTop, ...live, padBottom, ...(tail ? [tail] : [])]);") &&
              !book6c.includes("grid.replaceChildren(padTop, ...live"));
          ok("效能：墨池（電腦）、疊印台的字盒重畫沿用原本的牌（同一個牌物件才沿用），疊印台版上的牌、影子沿用原本的節點（還在版上才沿用），圖不必重新解碼",
            app6c.includes("libReuse = new Map([...grid.querySelectorAll(\":scope > .card[data-tag]\")]") && app6c.includes("function libCardNow(card)") && app6c.includes("if (old && old._card === card) {") &&
              fuse6c.includes("caseReuse = new Map([...grid.querySelectorAll(\":scope > .card[data-tag]\")]") && fuse6c.includes("if (old && old._card === card && old._src === src) {") &&
              fuse6c.includes("function platePiece(tag)") && fuse6c.includes("function ghostPiece(tag, t)") && fuse6c.includes("prunePlateCache(used);") &&
              fuse6c.includes("const onPlate = (node) => !!node && $(\"registers\").contains(node);"));
          ok("疊印台改規則（分級、尺度、時代…）跟放牌一樣四張都丟背景執行緒（以前按下去 240ms）",
            /saveFuseSettings\(prev\);\s*(\/\/[^\n]*\n\s*)*retrialLater\(\);\s*renderAll\(\);\s*renderCase\(\);/.test(fuse6c));
          ok("疊印台放牌、撤回、清版連選中那張也丟背景執行緒（手機以前放一張牌 0.8 秒才動）；付印、付印鈕、看提示詞先在這邊抽完；版上不把已經上版的牌當影子",
            /rowNotes\[suit\] = \{[\s\S]*?\r?\n  retrialLater\(\);\r?\n  renderAfterPlace\(events\);/.test(fuse6c) && !/^\s*retrialPicked\(\);/m.test(fuse6c) &&
              /function printNow\(\{ fresh = false \} = \{\}\) \{\s*ensurePicked\(\);/.test(fuse6c) && /function printAction\(btn\) \{\s*ensurePicked\(\);/.test(fuse6c) && /function showPos\(\) \{\s*ensurePicked\(\);/.test(fuse6c) &&
              fuse6c.includes("t.extra.filter((x) => regOf(x) === suit && !bed.pins.includes(x))") && fuse6c.includes("if (i === picked) pickedArrived();"));
          ok("偏好卡牌托盤：量不到字盒寬度（手機字盒收在面板裡）只重量、量到才重擺；標籤內容沒變不重寫（以前開頁十秒每 250ms 重擺一次）",
            /measure\(\);\r?\n\s*if \(measured\) layout\(false\);/.test(hand6c) && hand6c.includes("if (tab._html !== tabHtml) {"));
          ok("殘影的圖同步解碼：第一格就有圖，不會先白一格再淡出", motion6c.includes('n.decoding = "sync";'));
          // 2026-11-22：捲動的托盤出一張牌，整排中心挪半張，所有牌先跳半張再滑（電腦 71px、手機 43px）。
          // 行為由 test_hand_reflow_browser.mjs 實測；這裡只釘住做法：從原處滑過去、捲動的範圍不被滑動中的牌撐大。
          const card6c = readFileSync(join(ROOT, "web6/card.css"), "utf8");
          ok("偏好卡牌托盤補位：擺到新位置再從畫面上原處滑過去（FLIP、離空格近的先動）；捲到最右邊被夾回來也補滑；滑動中的牌不撐大捲動範圍",
            hand6c.includes("function startFlips(entries, focusV, hold)") && hand6c.includes("function checkClamp(assumed, focus, hold)") &&
              hand6c.includes("if (fanW < fw0) checkClamp(s, focus, hold);") && hand6c.includes("for (const c of [...fan.children]) if (!keep.has(c)) leave(c);") &&
              /\.fav-hand\[data-scroll="true"\] \.fav-fan \{\s*overflow-x: clip;/.test(card6c));
          ok("疊印台的偏好卡牌也接伺服器那份、別的分頁改了就重擺（以前新裝置第一次開托盤是空的）", fuse6c.includes("handStore.onChange(() => hand.reload());"));
          // 2026-11-23：偏好角色彈窗。行為由 test_fav_chars_browser.mjs、test_fav_chars_sync.mjs 實測；這裡只釘住做法。
          const fav6c = readFileSync(join(ROOT, "web6/fav-chars.js"), "utf8");
          const css6c = readFileSync(join(ROOT, "web6/styles.css"), "utf8").replace(/\r\n/g, "\n");
          ok("偏好角色：名單有順序、按錯再按回來放回原位（伺服器那份也照順序）；彈窗的牌整格量一次寬度（不是每張各自當容器）；子分類沿用字盒那套籤；搜尋用字盒的排序",
            /url: "\/api\/fav-chars",\s*order: true,/.test(fav6c) && fav6c.includes("store.add(t, slotOf(t))") && fav6c.includes("sizeCards(grid);") &&
              fav6c.includes("genderChips(gender,") && fav6c.includes("seriesRun([allBtn,") && fav6c.includes("searchCards(pool, q)"));
          ok("偏好角色彈窗：好幾頁時固定高度、翻頁鈕貼底；「找不到」那行藏起來就真的藏（display: flex 以前蓋過 hidden）",
            /\.sheet\.favc-sheet\[data-paged="true"\] \{\s*display: flex;/.test(css6c) && /\.favc-empty\[hidden\] \{\s*display: none;/.test(css6c));
          // 視窗高度：行為由 test_fav_chars_browser.mjs 逐格量（舊程式一格就跳完）。
          const ui6c = readFileSync(join(ROOT, "web6/ui.js"), "utf8");
          ok("視窗內容變了高度慢慢變：openSheet 自己看內容（MutationObserver＋圖載好），ResizeObserver 只記高度不改大小；呼叫端自己演的（sheet._grow）不重演；偏好角色換內容時從原本的高度變過去（貼上提示詞等其他視窗交給 openSheet）",
            ui6c.includes("autoHeight(sheet, overlay);") && ui6c.includes("const own = sheet._grow && sheet._grow.playState === \"running\";") &&
              fav6c.includes("const grow = opened ? heightChange(sheet.sheet) : null;"));
        }
        ok("效能：整本牌名的字閒下來照字級分組先排一次（warmGlyphs，跟牌上的字名同一套字級：cards.js 的 spineFace），往下捲多遠都不必當場排新字；閒置一次最多用 12ms 就交還（手指放上去不必等）",
          cards6b.includes("export function spineFace(card)") && cards6b.includes("const { spine, len, wrap, marks, size } = spineFace(card);") &&
            book6q.includes("function warmGlyphs(deadline)") && book6q.includes("if (!warmGlyphs(deadline)) return buildAhead();") && book6q.includes("if (english || !list.length) return true;") &&
            book6q.includes("const SLICE_MS = 12;") && book6q.includes("Math.min(SLICE_MS, idleDeadline.timeRemaining())") &&
            book6q.includes("Math.min(prepCost, 4)") && book6q.includes("Math.min(glyphCost * 4, 4)"));
      }
      {
        // body 當 :has 的主體：頁面上任何地方插入、拿掉一個元素（:has 的括號裡有屬性選擇器時一律算），瀏覽器都把所有 :has 規則牽涉到的元素重算一次樣式。
        const css6all = ["styles.css", "card.css", "book.css", "custom.css", "locale.css", "tokens.css", "fonts.css", "fuse.css", "album.css", "arch.css", "about.css", "parse.css", "models.css", "film.css", "discord.css", "intro.css", "tutorial.css"]
          .filter((f) => existsSync(join(ROOT, "web6", f)))
          .map((f) => readFileSync(join(ROOT, "web6", f), "utf8"))
          .join(NL);
        const ui6o = readFileSync(join(ROOT, "web6/ui.js"), "utf8");
        const app6o = readFileSync(join(ROOT, "web6/app.js"), "utf8");
        {
          // 2026-11-14 議會（claude、codex、grok）深度檢查，主席核實過的 13 項。
          const w6 = (f) => readFileSync(join(ROOT, "web6", f), "utf8");
          const appC = w6("app.js");
          const enC = w6("locales/en.js");
          const enParam = enC.slice(enC.indexOf("const parameterized = String.raw`"));
          ok("按住 G／P／X 不放（鍵盤自動重複）只算第一下；疊印台的 G 也是",
            appC.includes('if (e.repeat && (e.key === "g" || e.key === "G" || e.key === "p" || e.key === "P" || e.key === "x" || e.key === "X"))') && w6("fuse.js").includes("if (!e.repeat) printNow();"));
          ok("Z 復原的指紋含權重（之後調過份量就不給復原）；封鎖時拿掉的偏好卡牌復原時放回托盤",
            appC.includes('[...weights].map(([t, w]) => `${t}=${w}`).sort().join("|")') && appC.includes("undoTo.hand = tag;") && appC.includes("hand.add(s.before.hand, null, { quiet: true })"));
          ok("「全部撤下」整批撤、一則提示、一次全部放回去（removeShot 的 quiet）",
            appC.includes("function removeShot(shot, { quiet = false } = {})") && appC.includes("removeShot(s, { quiet: true })") && appC.includes("undos.reverse().forEach((u) => u())"));
          ok("localStorage 寫不進去（滿了、不允許）會說一次（mochi-store-full）",
            w6("store.js").includes('new CustomEvent("mochi-store-full"') && w6("hand.js").includes('new CustomEvent("mochi-store-full"') && w6("ui.js").includes('globalThis.addEventListener?.("mochi-store-full"'));
          ok("自製卡：問不到預覽時越等越久、8 次就停下來說（存檔鈕不再卡在「卡面還在烤」）；存檔中改欄位不會把存檔鈕又打開",
            w6("custom-editor.js").includes("if (++pollMisses < 8) return poll(Math.min(wait * 2, 5000));") && w6("custom-editor.js").includes("saveBtn.disabled = !!why || saving || !!conflict;"));
          ok("第一次準備面板：問不到伺服器時不收起來、越等越久再問（以前斷一次就再也不問）",
            w6("setup-panel.js").includes("return schedule(Math.min(POLL_MS * 2 ** misses, 30000));"));
          ok("announce() 寫只給讀屏的 #live，不再清掉畫面上的提示和它的「復原」",
            w6("index.html").includes('<div class="sr-only" id="live" aria-live="polite"></div>') && /function announce\(text\) \{\s*const t = \$\("live"\);/.test(appC));
          ok("焦點在搜尋框時 Esc 照樣能停（框裡有字先清字）；用 Esc 停會說一句，無限抽也關了就一起講",
            appC.includes("return stopAll({ say: true });") && appC.includes('if (say) toast(wasInfinite ? "停下了，無限抽也關了" : "停下了");'));
          ok("英文版：含 {0} 的六句在 parameterized（以前放在逐字比對的 copy，永遠不會套用）",
            ["印 {0} 張停|", "無限抽 {0} / {1}|", "無限抽印完 {0} 張", "略過 {0} 張", "收掉了 {0} 張取消的", "修臉 {0}|"].every((k) => enParam.includes(NL + k) && !enC.slice(0, enC.indexOf("const parameterized")).includes(NL + k)));
          ok("無限抽自己接著抽的那幾輪不把畫面捲回成品",
            appC.includes('if (!intent.auto) document.getElementById("wall-head").scrollIntoView({'));
          ok("手機浮動列：印的時候狀態字浮在上方（成品列的「印製中」那時藏起來了）",
            appC.includes('float.toggleAttribute("data-busy", busy);') && readFileSync(join(ROOT, "web6/styles.css"), "utf8").includes(".go-float[data-busy] .go-float-state {"));
          ok("照這張再印：LoRA 連權重一起比，權重不同不說「跟現在選的一樣」",
            appC.includes("const loraKey = (l, withStrength) =>") && appC.includes("currentLorasPayload().map((l) => loraKey(l, strengths))"));
          ok("卡冊、Discord 條件的搜尋框擋注音／倉頡選字的 Enter",
            /q\.addEventListener\("keydown", \(e\) => \{\s*\/\/[^\n]*\n\s*if \(e\.isComposing \|\| e\.keyCode === 229\) return;/.test(w6("book.js")) && w6("discord-routes.js").includes("if (ev.isComposing || ev.keyCode === 229) return;"));
        }
        ok("換房間：除了左右相鄰，墨池↔卡冊、解析池→墨池也在背後先開好（prerender.js 的 ALSO）",
          readFileSync(join(ROOT, "web6/prerender.js"), "utf8").includes('const ALSO = { index: ["book"], book: ["index"], parse: ["index"] };') &&
            readFileSync(join(ROOT, "web6/prerender.js"), "utf8").includes("const near = [...[here - 1, here + 1].filter((i) => ROOMS[i]).map((i) => ROOMS[i]), ...also];"));
        ok("效能：web6 的 CSS 不拿 body／html 當 :has 的主體（有彈窗、浮動列出來改由 ui.js、app.js 標在 <html data-overlay／data-go-float>）",
          !/(^|[\s,}])(body|html|:root)(\[[^\]]*\]|\.[\w-]+)*:has\(/m.test(css6all.replace(/\/\*[\s\S]*?\*\//g, "")) &&
            css6all.includes('.toast.toast[data-at="top"] {') && ui6o.includes("placeToast(t, toastPlace());") && css6all.includes("html[data-go-float] .wall-busy {") &&
            ui6o.includes('document.documentElement.toggleAttribute("data-overlay", !!document.querySelector("body > .overlay"))') &&
            app6o.includes('document.documentElement.toggleAttribute("data-go-float", show);'));
      }
      ok("剛加進手牌的那張，字盒上的「手」像橡皮章壓下來；本來就有的不重蓋", hand6.includes('n.classList.add("is-hand-stamp")') && hand6.includes('if (n.dataset.inHand !== "true" && !reduced())') && css6.includes("@keyframes hand-stamp"));
    }
    ok("托盤上現在的分級出不了的牌：蓋「分級擋掉」、變淡；分級一換（兩個房間）就重新蓋／拿掉", hand6.includes("const why = blocked(t);") && fuse6.includes('blocked: (t) => (cardOf(t) && !rankOk(cardOf(t)) ? "分級擋掉" : null)') && app6.includes("ratingBlocked(lib.byTag.get(t).item, ratingOf(settings))") && /hand\?\.update\(\);/.test(app6.match(/^function setSettings\(patch\) \{[\s\S]*?^\}/m)?.[0] || "") && css6.includes(".fav-slot.is-blocked .fav-card"));
    ok("效能：托盤量過之後不再每次重擺都逼整頁排版（字盒真的變寬才量），托盤高度下一格畫面才量", hand6.includes("if (measured && watched && !force) return size;") && hand6.includes("measure(true);") && hand6.includes("spaceRaf = requestAnimationFrame(syncSpace);"));
    ok("效能＋動態：新的牌寬跟新的牌在同一次變動裡套上（FLIP 量到的就是最後的位置），卡池先畫、托盤後動", fuse6.includes('if (plan.w) box.style.setProperty("--pool-card", plan.w + "px");') && /function renderAll\(events = \[\]\) \{[\s\S]{0,300}renderPlate\(events\);\s*hand\?\.update\(\);/.test(fuse6));
    ok("工具列鈕：沒牌直接進挑牌，有牌打開／收起托盤；選單和詳情也能加", hand6.includes("function fromButton()") && fuse6.includes("hand?.fromButton()") && app6.includes("hand?.fromButton()") && fuse6.includes('"加入偏好卡牌"') && app6.includes('"加入偏好卡牌"'));
  }
  ok("疊印台的規則鈕也是圖示", fuseHtml.includes('id="rules-btn" type="button" aria-label="規則"') && !fuseHtml.includes(">規則</button>"));
  ok("池中／封鎖／在池的章：新蓋上去的像橡皮章壓下來，沒變的不重蓋", readFileSync(join(ROOT, "web6/cards.js"), "utf8").includes("old.dataset.kind === flag.kind && old.textContent === t(flag.text)") && fuse6.includes('node.classList.add("is-flag-stamp")'));
  ok("疊印台的規則自己一份（跟墨池分開），規則裡可以設每段補幾張", fuse6.includes('settings: "mochi.fuse.settings.v1"') && !fuse6.includes("S.saveSettings(") && fuse6.includes("每段補幾張"));
  {
    const ui = ["web6/app.js", "web6/fuse.js", "web6/hand.js", "web6/motion.js", "web6/ui.js", "web/tab-progress.js", "web6/fuse.html", "web6/index.html"].map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n");
    ok("墨池／疊印台畫面上不用表情符號或 ✓ ✕ 當標記", !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(ui));
  }
  {
    const hires6 = readFileSync(join(ROOT, "web6/hires.js"), "utf8");
    const app6h = readFileSync(join(ROOT, "web6/app.js"), "utf8");
    const fuse6h = readFileSync(join(ROOT, "web6/fuse.js"), "utf8");
    const store6h = readFileSync(join(ROOT, "web6/store.js"), "utf8");
    const sfx6 = readFileSync(join(ROOT, "web6/sfx.js"), "utf8");
    ok("Hires 永遠從原圖放大（baseImage），不會拿放大過的再放大", hires6.includes("image: t.baseImage || t.image"));
    ok("Hires 快速預設 1.5、深度預設 2，倍率上限跟伺服器一樣（每邊 4096、總像素一半）", /quick: \{ zh: "快速", def: 1\.5/.test(hires6) && /deep: \{ zh: "深度", def: 2,/.test(hires6) && hires6.includes("const SIDE_MAX = 4096;") && hires6.includes("(4096 * 4096) / 2"));
    ok("Hires 的大圖換在原本那張的位置、存檔帶原圖（墨池、疊印台）", store6h.includes("baseImage: s.baseImage || null") && fuse6h.includes("baseImage: p.baseImage || null"));
    {
      const run = readFileSync(join(ROOT, "scripts/run_mochi_tests.py"), "utf8");
      const quick = run.slice(0, run.indexOf('if "--full"'));
      const sources = [...quick.matchAll(/\("[^"]+", "([^"]+)"\)/g)].map((m) => m[1]);
      const bat = readFileSync(join(ROOT, "test.bat"), "utf8");
      const missing = sources.filter((f) => !bat.includes("scripts\\" + f));
      ok("test.bat 跑的包含開源版的快速測試（run_mochi_tests.py 的清單）：兩邊驗的範圍不會漂開" + (missing.length ? `；缺 ${missing.join("、")}` : ""), sources.length > 5 && !missing.length);
    }
    ok("同種子重印、原檔不在重印都不帶 Hires 和修臉的結果", app6h.split("hi: null, hires: null, face: null, baseImage: null").length === 3);
    // 2026-10-21：疊印台印好的那張，主鈕改成「換種子再印」，Hires、修臉放在旁邊（種子固定時主鈕照舊是 Hires）。
    ok("墨池成品的「放大」鈕換成 Hires（點圖仍是放大）；疊印台印好的那張：主鈕換種子再印、Hires 在旁邊（種子固定時主鈕是 Hires）", !app6h.includes('onclick: () => showShot(shot) }, "放大")') && app6h.includes("onclick: (e) => openHires(shot, e.currentTarget)") && fuse6h.includes('if (p && p.status === "done") return isFixedSeed() ? openHires(p, btn) : printNow({ fresh: true });') && fuse6h.includes('class: "btn pb-hires"') && fuse6h.includes("onclick: (e) => printAction(e.currentTarget)"));
    ok("原檔被刪（404／410）才算不在：墨池成品換成說明＋照原樣再印／撤下，疊印台繩上寫原檔已刪、付印鈕變再印一次；開頁面閒下來時逐張問（no-cache 重新驗證）", readFileSync(join(ROOT, "web6/gone.js"), "utf8").includes('return r.status === 404 || r.status === 410;') && readFileSync(join(ROOT, "web6/gone.js"), "utf8").includes('fetch(src, { cache: "no-cache" })') && readFileSync(join(ROOT, "web6/app.js"), "utf8").includes("whenActive(() => setTimeout(sweepShots, 1500));") && fuse6h.includes("whenActive(() => setTimeout(sweepPrints, 1500));") && fuse6h.includes('} else if (p && p._gone) label = "再印一次";'));
    ok("手機：付印那排捲走時右下角留一顆付印鈕（跟付印同一個動作、Hires 選單貼著它彈出），托盤打開時讓到上面", fuse6h.includes('float.addEventListener("click", (e) => printAction(e.currentTarget));') && fuse6h.includes("const show = narrowFuse.matches && !printBarSeen && !!go && !!t;") && readFileSync(join(ROOT, "web6/fuse.html"), "utf8").includes('id="print-float"') && readFileSync(join(ROOT, "web6/fuse.css"), "utf8").includes('body[data-fav-hand-open="true"] .print-float'));
    {
      // 2026-10-06：手機沒有懸停、iPhone 長按不送 contextmenu —— 長按原地放開是觸控唯一看得到牌的地方。
      const drag6 = readFileSync(join(ROOT, "web6/drag.js"), "utf8");
      const peek = readFileSync(join(ROOT, "web/card-peek.js"), "utf8");
      ok("手機：長按牌原地放開＝看詳情（墨池開詳情抽屜、疊印台浮出放大卡，點別處收起）",
        drag6.includes("const held = !cancelled && state.touch && onHold") &&
          app6h.includes('if (p.from === "hand" && hand?.menuAt(p.tag, node)) return;') && app6h.includes('showCard(p.tag, p.from === "pool" || p.from === "library" ? p.from : null);') &&
          fuse6h.includes("if (info) showPeek(node, info);") &&
          peek.includes('document.addEventListener("pointerdown", touchDismiss, true)'));
      // 2026-10-06：卡冊（book.html）。次數由墨池、疊印台在存成品之前記（先存的話第一次補算會算兩次）。
      const usage6 = readFileSync(join(ROOT, "web6/usage.js"), "utf8");
      const book6 = readFileSync(join(ROOT, "web6/book.js"), "utf8");
      const bookHtml = readFileSync(join(ROOT, "web6/book.html"), "utf8");
      ok("卡冊：墨池抽牌、同種子重印、疊印台付印都記使用次數，而且記在存檔之前",
        /shots\.unshift\(\.\.\.made\.slice\(\)\.reverse\(\)\);\s*\/\/[^\n]*\n[^\n]*\n\s*noteUses\(made\);/.test(app6h) &&
          app6h.includes("noteUses([copy]);") &&
          /prints\.unshift\(p\);\s*\/\/[^\n]*\n\s*recordUses\(/.test(fuse6h) &&
          usage6.includes("if (u.seeded) return u;"));
      ok("卡冊：三頁的換版認得三個房間（墨池 0、疊印台 1、卡冊 2），分頁底線從剛才那一頁滑過來",
        ["web6/index.html", "web6/fuse.html", "web6/book.html"].every((f) => {
          const h = readFileSync(join(ROOT, f), "utf8");
          return h.includes("/book\\.html$/.test(u) ? 2") && h.includes("room(new URL(x.href).pathname) === was") && h.includes('href="book.html"');
        }) && bookHtml.includes('src="book.js"'));
      ok("卡冊同步到 web7：頁面、導覽、三個房間的換版、墨池與疊印台記使用次數",
        ["web7/book.html", "web7/book.js", "web7/book.css", "web7/usage.js"].every((f) => existsSync(join(ROOT, f))) &&
          ["web7/index.html", "web7/fuse.html", "web7/book.html"].every((f) => {
            const h = readFileSync(join(ROOT, f), "utf8");
            return h.includes("/book\\.html$/.test(u) ? 2") && h.includes('href="book.html"');
          }) &&
          readFileSync(join(ROOT, "web7/app.js"), "utf8").includes("noteUses(made);") &&
          /prints\.unshift\(p\);\s*\/\/[^\n]*\n\s*recordUses\(/.test(readFileSync(join(ROOT, "web7/fuse.js"), "utf8")));
      ok("卡冊：次數存在伺服器（/api/usage，所有裝置共用），瀏覽器只是快取＋有上限的待送；詳情看得到用過的圖（web6、web7）",
        readFileSync(join(ROOT, "server.py"), "utf8").includes('if path == "/api/usage":') &&
          ["web6", "web7"].every((d) => {
            const u = readFileSync(join(ROOT, d, "usage.js"), "utf8");
            const js = readFileSync(join(ROOT, d, "book.js"), "utf8");
            return u.includes("const PENDING_MAX = 300;") && u.includes('fetch("/api/usage"') && js.includes("worksOf(card)") && js.includes("(first || fetchUsage()).then");
          }));
      ok("卡冊：這個瀏覽器還沒對過伺服器時，先等正本一下（最多 700ms）再畫，不畫兩遍（web6、web7）",
        ["web6", "web7"].every((d) => {
          const js = readFileSync(join(ROOT, d, "book.js"), "utf8");
          return /if \(!usage\.synced\) \{\s*first = fetchUsage\(\);\s*const u = await Promise\.race\(\[first, new Promise\(\(r\) => setTimeout\(r, 700\)\)\]\);/.test(js) &&
            js.indexOf("Promise.race([first") < js.indexOf("render({ animate: false, deal: true });");
        }));
      // 2026-10-27：web6 的卡盒改成偏好卡牌（墨池同一份）＋「＋」送去墨池；web7 照舊是卡盒。
      {
        const js = readFileSync(join(ROOT, "web6/book.js"), "utf8");
        const store6 = readFileSync(join(ROOT, "web6/store.js"), "utf8");
        ok("卡冊：牌上的＋，固定送去墨池合成池（交接便條、頂欄墨池「+N」、蓋送墨池章，再按拿回來）；展開時點牌是挑牌不開詳情；舊卡盒併進偏好卡牌",
          js.includes('toggleSend(card, cells.get(card.tag)?.querySelector(".card"))') && js.includes('S.handOffPool(sending, "book")') && js.includes('kind: "send", text: "送墨池"') && js.includes("badge.textContent = `+${sending.length}`;") &&
            js.includes("if (picking()) return pickHand(cell._card, node);") && js.includes("openPicks: true,") && js.includes('openKey: "mochi.book.hand.open",') && js.includes("function mergeOldBox()") &&
            store6.includes("export function peekPoolHandoff(from)") && !js.includes("const BOX_KEY") && readFileSync(join(ROOT, "web6/app.js"), "utf8").includes('if (handoff.length && S.handoffFrom === "book" && kept.length)'));
      }
      ok("卡冊的卡盒：牌上的＋放進盒子（飛進去、蓋盒中章）、盒子點開能拿掉、全部放進墨池走交接便條（web7）",
        ["web7"].every((d) => {
          const js = readFileSync(join(ROOT, d, "book.js"), "utf8");
          return js.includes('const BOX_KEY = "mochi.book.box.v1";') && js.includes("flight(ghost") && js.includes('kind: "box", text: "盒中"') && js.includes('S.handOffPool(box, "book")') && js.includes("leaveAndFlip(grid, slot)") &&
            readFileSync(join(ROOT, d, "app.js"), "utf8").includes("function greetHandoff()") &&
            readFileSync(join(ROOT, d, "store.js"), "utf8").includes("export let handoffFrom");
        }));
      ok("牌面細縮圖（card-images.js）web7 也接上：字盒、卡池、卡冊、手牌都照牌實際大小 × DPR 挑",
        readFileSync(join(ROOT, "web7/card-images.js"), "utf8").replace(/\r\n/g, "\n") === readFileSync(join(ROOT, "web6/card-images.js"), "utf8").replace(/\r\n/g, "\n") &&
          readFileSync(join(ROOT, "web7/cards.js"), "utf8").includes("bindArt(el(\"img\"") &&
          readFileSync(join(ROOT, "web7/app.js"), "utf8").includes("art ? handArt(t) :"));
      ok("卡冊：右下角的＋／✓ 用兩條線畫（全形＋在中文字型裡偏上），按下去折成勾（web6、web7）",
        ["web6", "web7"].every((d) => {
          const js = readFileSync(join(ROOT, d, "book.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "book.css"), "utf8");
          return !js.includes('b.textContent = on ? "✓" : "＋"') && cssText.includes(".box-add::before,") && cssText.includes('.box-add[aria-pressed="true"]::after {');
        }));
      ok("手機：輸入框、下拉選單最少 16px（iPhone 點到才不會整頁放大；要 !important 才蓋得過元件自己的字級），種子框不因此掉到下一行（web6、web7）",
        ["web6", "web7"].every((d) => {
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          return cssText.includes("font-size: max(1rem, 16px) !important;") && cssText.includes(".seed-ctl .seed-ctl-input {");
        }));
      ok("卡冊：電腦上工具列捲下去黏在頂欄底下（手機不黏），換花色／小分類／只看用過的／搜尋／排序都捲回牌格頂端（web6、web7）",
        ["web6", "web7"].every((d) => {
          const js = readFileSync(join(ROOT, d, "book.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "book.css"), "utf8");
          const htmlText = readFileSync(join(ROOT, d, "book.html"), "utf8");
          return htmlText.includes('<div class="book-tools" id="book-tools">') && /@media \(min-width: 40\.0625rem\) \{\s*\.book-tools \{\s*position: sticky;\s*top: var\(--mast-h, 0px\);/.test(cssText) &&
            (js.match(/backToTop\(/g) || []).length >= 6 && js.includes("backToTop({ always: true });") && js.includes("watchMast();");
        }));
      ok("字盒：細分類籤跟牌在同一個捲動區（電腦側欄、手機抽屜），往下捲籤就捲走；換花色捲回最上面（web6、web7）",
        ["web6", "web7"].every((d) => {
          const htmlText = readFileSync(join(ROOT, d, "index.html"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          const js = readFileSync(join(ROOT, d, "app.js"), "utf8");
          return htmlText.includes('<div class="lib-scroll" id="lib-scroll">') && cssText.includes("body[data-picker=\"open\"] .library .lib-scroll {") &&
            cssText.includes(".library .lib-scroll > .lib-grid {") && js.includes("libBackToTop(true);") && js.includes("function libBackToTop(all = false)");
        }));
      ok("疊印台字盒：細分類籤跟牌在同一個捲動區（寬螢幕），換花色捲回最上面（web6、web7）",
        ["web6", "web7"].every((d) => {
          const htmlText = readFileSync(join(ROOT, d, "fuse.html"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "fuse.css"), "utf8");
          const js = readFileSync(join(ROOT, d, "fuse.js"), "utf8");
          return htmlText.includes('<div class="case-scroll" id="case-scroll">') && /\.case-scroll \{\s*display: flex;/.test(cssText) &&
            js.includes("caseBackToTop(true);") && js.includes("function caseBackToTop(all = false)");
        }));
      ok("手機：LoRA／底模彈窗清單 62dvh、目前選擇 26dvh（工作流不動），分類籤一排左右滑（web7）",
        ["web7"].every((d) => {
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          return cssText.includes(".lora-modal:not(.wf-modal) .lm-left {") && cssText.includes(".lora-modal .lm-cats {");
        })
      );
      {
        // 墨池的三個面板是畫廊版：web/lora.js、web/workflow.js 的 gallery 模式＋web6/models.css（其他版面不傳 gallery，照舊）。
        const lora = readFileSync(join(ROOT, "web/lora.js"), "utf8");
        const wf = readFileSync(join(ROOT, "web/workflow.js"), "utf8");
        const models = readFileSync(join(ROOT, "web6/models.css"), "utf8");
        const pages = ["index.html", "fuse.html"].map((f) => readFileSync(join(ROOT, "web6", f), "utf8"));
        const inits = ["app.js", "fuse.js"].map((f) => readFileSync(join(ROOT, "web6", f), "utf8"));
        ok("墨池的 LoRA／底模／工作流面板是畫廊版（大圖網格、捲到底自動多載、選中飛進右邊的槽），樣式在 models.css",
          inits.every((t) => t.includes("initLoraPicker({ gallery: true, motion: { DUR, CURVE, css } })") && t.includes("initWorkflow({ sampling: true, faceFix: true, gallery: true, motion: { DUR, CURVE, css } })")) &&
            pages.every((t) => t.indexOf('href="models.css"') > t.indexOf('href="lora.css"')) &&
            lora.includes("function renderLoraGallery(box, items, q, deal)") && lora.includes("function flyToSeat(from, to)") && lora.includes("function refreshGalleryMarks(box)") &&
            models.includes(".lg-grid") && models.includes("@keyframes lg-deal") && models.includes("@keyframes lg-seal"));
        ok("墨池的 ComfyUI 網址在頂欄燈號的小窗（可以按「自動找」回到 8188／8000 自動偵測）",
          wf.includes("function openComfyPop()") && wf.includes('id="comfy-pop-auto"') && wf.includes("saveComfy({ auto: true })") && models.includes(".comfy-pop {"));
        ok("畫廊版的卡選中、清空只原地改記號，不整片重畫（不然每張圖重載一次會閃）",
          lora.includes("return refreshGalleryMarks(box);") && lora.includes("box._gallery?.key === loraGalleryKey(q)"));
        const motionRaw = models.split("\n").filter((line) => /(transition|animation)(-duration)?\s*:|^\s+[a-z-]+ \d/.test(line) && /\b\d+(\.\d+)?m?s\b\s+(var\(--ease|ease|linear|cubic)/.test(line));
        {
          // 2026-10-16：牌拿在手上（滑過跟著游標傾斜、插畫上一道反光；只動滑鼠底下那一張）、抽牌的主秀（牌一張張飛進新的那一格）。
          const tilt = readFileSync(join(ROOT, "web6/card-tilt.js"), "utf8");
          const card = readFileSync(join(ROOT, "web6/card.css"), "utf8");
          const app = readFileSync(join(ROOT, "web6/app.js"), "utf8");
          ok("牌的手感：card-tilt.js 只在電腦、沒開減少動態時掛；只有滑鼠底下那張是 3D（data-tilt），按下去先放平",
            tilt.includes('matchMedia("(hover: hover) and (pointer: fine)")') && tilt.includes("REDUCED.matches") && tilt.includes("pressed = true;") &&
              card.includes('.card[data-tilt="on"] {') && card.includes("perspective(560px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg))") &&
              ["app.js", "fuse.js", "book.js"].every((f) => readFileSync(join(ROOT, "web6", f), "utf8").includes('import { attachTilt } from "./card-tilt.js";')));
          ok("抽牌的主秀：手動按（不是無限抽自動接）、電腦上才演，牌飛進最上面那一格、最後一張落地那一格暈開墨光",
            app.includes("if (!narrow && !intent.auto && epoch === drawEpoch) {") && app.includes("function dealInto(shot, node, done = () => {})") && app.includes('frame.classList.add("is-dealt");'));
        }
        ok("models.css 的轉場、動畫也用時間 token", !motionRaw.length && !/cubic-bezier\(/.test(models), motionRaw.join(" | "));
      }
      ok("回饋：疊印台放牌擠掉別張時給撤回，web7 的尺度列保留分級提示",
        ["web6", "web7"].every((d) => {
          const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
          const fuse = readFileSync(join(ROOT, d, "fuse.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          if (!fuse.includes("replacedNote(tag, events);")) return false;
          if (d === "web6") return fuse.includes('toastUndo(parts.join("；"));') && fuse.includes("function dropStaleUndo()");
          return app.includes("function explainBlockedHeat(h, btn, rating)") && fuse.includes("function explainBlockedHeat(h, btn, rating)") &&
            !app.includes("disabled: heatBlockedByRating(h, settings.rating),") && !fuse.includes("disabled: blocked || undefined,") &&
            fuse.includes('toast(parts.join("；"), { action: { label: "撤回", run: undo } });') &&
            cssText.includes(".segmented.is-hint {") && cssText.includes('.chip-toggle[aria-disabled="true"] {');
        }));
      ok("墨池與疊印台透過共用姿勢選格調整尺度",
        ["app.js", "fuse.js"].every((file) => {
          const js = readFileSync(join(ROOT, "web6", file), "utf8");
          return js.includes("skeletonPicker({") && !/effectiveHeats|withEffectiveHeats|settings\.heats|toggleHeat\(|explainBlockedHeat/.test(js);
        }));
      ok("排隊的成品也攤著牌（等前面的印完、排隊中），開始畫時牌合起來；畫框只拿自己那張圖，不會把手牌的插畫當成品圖拿掉（web6）",
        (() => {
          const app = readFileSync(join(ROOT, "web6/app.js"), "utf8");
          const cssText = readFileSync(join(ROOT, "web6/styles.css"), "utf8");
          return app.includes("function holdsHand(shot)") && app.includes("function mergeHand(frame, hand)") && app.includes("if (oldHand && !handNow) mergeHand(frame, oldHand);") &&
            app.includes('let img = frame.querySelector(":scope > img:not(.shot-under)");') && !app.includes('let img = frame.querySelector("img");') &&
            cssText.includes(".shot-merge {") && cssText.includes("@keyframes hand-ready");
        })());
      ok("狀態：無限抽／同一個人有說明，一次 1 張時開同一個人會說沒作用；手機斷線時頂欄露出字；提示框不再只拿半個螢幕寬（web6、web7）",
        ["web6", "web7"].every((d) => {
          const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          return app.includes('"同一個人：一次 2 張以上才有作用"') && app.includes("function renderGoStatus()") && (app.includes('"抽完一輪自動接著抽下一輪，一直到按「停」"') || app.includes('"抽完一輪自動接著抽下一輪，一直到按「停」，或印到右邊設定的張數"')) &&
            cssText.includes('.ping[data-ok="0"] span {') && /\.toast \{[^}]*width: max-content;/.test(cssText);
        }));
      ok("開機中有交代（頂欄掃光、空牌格寫正在讀詞庫，settleMotion 收掉、15 秒保底）；連不到主機不再顯示英文 Failed to fetch；卡冊找牌框有焦點外框（web6、web7）",
        ["web6", "web7"].every((d) => {
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          const motion = readFileSync(join(ROOT, d, "motion.js"), "utf8");
          const gen = readFileSync(join(ROOT, d, "gen.js"), "utf8");
          const bookCss = readFileSync(join(ROOT, d, "book.css"), "utf8");
          return ["index.html", "fuse.html", "book.html"].every((f) => readFileSync(join(ROOT, d, f), "utf8").includes('document.documentElement.dataset.booting = "";')) &&
            cssText.includes("html[data-booting] .mast::after {") && motion.includes("delete document.documentElement.dataset.booting;") &&
            gen.includes("function netFailText(err)") && gen.includes("netFailText(err)") &&
            /\.book-q:focus-visible \{\s*outline: 2px solid var\(--color-focus\);/.test(bookCss);
        }));
      ok("第三輪：卡冊記住看到哪一張（換頁回來停原地）；手機頂欄往上滑就冒出來；抽屜收起後新牌落定；觸控的小按鈕擴點擊範圍（web6、web7）",
        ["web6", "web7"].every((d) => {
          const book = readFileSync(join(ROOT, d, "book.js"), "utf8");
          const motion = readFileSync(join(ROOT, d, "motion.js"), "utf8");
          const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          const fuseCss = readFileSync(join(ROOT, d, "fuse.css"), "utf8");
          return book.includes('const SPOT_KEY = "mochi.book.spot.v1";') && book.includes("restoreSpot();") && book.includes('addEventListener("pagehide", saveSpot);') &&
            motion.includes("function watchMastPeek()") && motion.includes("watchMastPeek();") && cssText.includes('html[data-mast="away"] .mast {') &&
            app.includes("function greetPicked()") && app.includes("pickerFrom = new Set(pool);") &&
            cssText.includes(".stepper button::before {") && fuseCss.includes(".case-tab::before {");
        }));
      ok("作品冊照這張再印：先讀完整配方（LoRA 強度、選過的觸發詞），讀不到才用清單那一列（第五輪 Astra）",
        (() => {
          const src = readFileSync(join(ROOT, "web6", "album.js"), "utf8");
          return src.includes("async function reprintWork(all, w, btn)") && src.includes("onclick: (e) => reprintWork(all, w, e.currentTarget)") && /fetch\(`\/api\/recipes\/\$\{encodeURIComponent\(w\.id\)\}`/.test(src) && src.includes("src = { ...w, loras: full.recipe.loras }");
        })());
      ok("日誌：縮圖換成作品冊那份之後，詳情大圖和「開原圖」也用那份；大圖自己載不到也換（第五輪 Astra）",
        (() => {
          const src = readFileSync(join(ROOT, "web6", "album-log.js"), "utf8");
          return src.includes("e._useFav = true;") && src.includes("const useFav = !!e._favImg && (e._useFav || e._gone);") && src.includes("onerror: swapToFav") && (src.match(/dataset: \{ orig: \"\" \}/g) || []).length === 2;
        })());
      ok("牌組：沒取名、預設名撞到舊的牌組時接編號，不蓋掉那一組（第五輪 Astra；按鈕寫的是「存成牌組」）",
        (() => {
          const src = readFileSync(join(ROOT, "web6", "decks.js"), "utf8");
          const fn = src.match(/export function freeName\(base, decks\) \{[\s\S]*?\n\}/)[0].replace("export ", "");
          const freeName = new Function("english", fn + "; return freeName;")(false), freeNameEn = new Function("english", fn + "; return freeName;")(true);
          const ds = [{ name: "紅髮・和服・站姿" }, { name: "紅髮・和服・站姿（2）" }];
          return freeName("紅髮・和服・站姿", ds) === "紅髮・和服・站姿（3）" && freeName("黑髮", ds) === "黑髮" && freeNameEn("rain, night", [{ name: "rain, night" }]) === "rain, night (2)" &&
            // 第六輪：有取名才找同名的那一組（帶開面板時看到的版本）；沒取名、另存都接編號。
            src.includes("const hit = target || (!asCopy && typed ? available.find((d) => d.name === typed) : null);") && src.includes("const n = asCopy || !typed ? freeName(base, available) : base;");
        })());
      ok("牌組：三頁共用面板（decks.js，/api/decks）；墨池合成池、疊印台卡池（空白版列出你的牌組、撤回回原版）、卡冊（web6 偏好卡牌、web7 卡盒）都能存、能套用（web6、web7）",
        ["web6", "web7"].every((d) => {
          const decks = readFileSync(join(ROOT, d, "decks.js"), "utf8");
          return decks.includes("export function openDecks(") && decks.includes('"/api/decks"') && decks.includes("apply(deck)");
        }) &&
          readFileSync(join(ROOT, "server.py"), "utf8").includes('if path == "/api/decks":') &&
          ["web6", "web7"].every((d) => {
            const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
            const fuse = readFileSync(join(ROOT, d, "fuse.js"), "utf8");
            const book = readFileSync(join(ROOT, d, "book.js"), "utf8");
            return readFileSync(join(ROOT, d, "index.html"), "utf8").includes('id="pool-decks"') && app.includes("const applyDeck = (deck) => applyCards(") &&
              readFileSync(join(ROOT, d, "fuse.html"), "utf8").includes('id="decks-btn"') && fuse.includes("function deckStarters()") && fuse.includes('startWith({ name: deck.name, tags: ok }, btn, { fresh, kind });') &&
              (d === "web6" ? book.includes("handTools({") && readFileSync(join(ROOT, d, "hand-tools.js"), "utf8").includes("openDecks({") : book.includes("function deckToBox(deck)") && book.includes("onclick: openBoxDecks"));
          }));
      ok("作品冊：第四個房間（四頁頂欄都有、換頁方向算 3）；墨池成品、疊印台作品詳情有收藏鈕（存伺服器、圖另存、縮圖）；作品冊照分級、能帶牌回墨池、刪除要按兩次（web6、web7）",
        ["web6", "web7"].every((d) => {
          const save = readFileSync(join(ROOT, d, "album-save.js"), "utf8");
          return ["export function canSave(", "export async function saveToAlbum(", "export function favButton(", "export const removeFromAlbum", "/image`", "DELETE"].every((s) => save.includes(s));
        }) &&
          readFileSync(join(ROOT, "recipes.py"), "utf8").includes("def save_thumbnail(") &&
          ["web6", "web7"].every((d) => {
            const pages = ["index.html", "fuse.html", "book.html", "album.html"].map((f) => readFileSync(join(ROOT, d, f), "utf8"));
            const album = readFileSync(join(ROOT, d, "album.js"), "utf8");
            return pages.every((h) => h.includes('href="album.html"') && h.includes("/album\\.html$/.test(u) ? 3")) &&
              readFileSync(join(ROOT, d, "app.js"), "utf8").includes("favButton(shot, { zh, persist: () => S.saveShots(shots) })") &&
              readFileSync(join(ROOT, d, "fuse.js"), "utf8").includes("favButton(p, { zh, persist: savePrints") &&
              readFileSync(join(ROOT, d, "store.js"), "utf8").includes("albumId: s.albumId || null,") &&
              album.includes('S.handOffPool(tags, "album", ') && /再按一次：(連存的圖一起刪|圖也刪掉)/.test(album) && album.includes("const visible = (w) =>");
          }));
      ok("貼上提示詞變成牌：詞庫有的變牌、詞庫沒有的只列出來（不另外記）、禁用字不收；墨池（貼上鈕、Ctrl+V）、疊印台、卡盒都從牌組面板進得去（web6、web7）",
        ["paste-prompt.js", "english-names.js"].every((f) => readFileSync(join(ROOT, "web6", f), "utf8") === readFileSync(join(ROOT, "web7", f), "utf8")) &&
          readFileSync(join(ROOT, "web6/paste-prompt.js"), "utf8").includes("export function parsePrompt(") &&
          readFileSync(join(ROOT, "web6/paste-prompt.js"), "utf8").includes('group("不收（禁用的字）"') &&
          !readFileSync(join(ROOT, "web6/paste-prompt.js"), "utf8").includes("/api/") &&
          ["web6", "web7"].every((d) => {
            const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
            return readFileSync(join(ROOT, d, "index.html"), "utf8").includes('id="pool-paste"') && app.includes("function applyCards(tags, { replace = true") &&
              app.includes("listenPaste(") && readFileSync(join(ROOT, d, "fuse.js"), "utf8").includes("paste: () => openPastePlate()") &&
              (d === "web6" ? readFileSync(join(ROOT, d, "hand-tools.js"), "utf8").includes("openPaste({") : readFileSync(join(ROOT, d, "book.js"), "utf8").includes('where: "卡盒"')) && readFileSync(join(ROOT, d, "decks.js"), "utf8").includes("貼上提示詞變成牌…");
          }));
      ok("牌的份量：五段 0.7～1.4、牌面右下角寫數字（1.0 不標）、滾輪（停 250ms、頁面沒在捲）／+－／詳情與選單一排；送出 (tag:w)；牌組、貼上、作品冊、疊印台交接都帶份量（web6、web7）",
        readFileSync(join(ROOT, "web6/weights.js"), "utf8") === readFileSync(join(ROOT, "web7/weights.js"), "utf8") &&
          readFileSync(join(ROOT, "web6/weights.js"), "utf8").includes("export const WEIGHTS = [0.7, 0.9, 1, 1.2, 1.4];") &&
          readFileSync(join(ROOT, "card_decks.py"), "utf8").includes("def _clean_weights(") &&
          ["web6", "web7"].every((d) => {
            const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
            const fuse = readFileSync(join(ROOT, d, "fuse.js"), "utf8");
            // 2026-12-15 web6 送出前先照合成池的順序排（pinOrder），排好的那一串再加份量；web7 沒有排順序。
            const sent = d === "web6"
              ? app.includes("let prompt = drawn.positive;") && app.includes("insertTriggerAfterCast(weightPositive(prompt, snapshot?.weights), trigger)")
              : app.includes("weightPositive(drawn.positive,");
            return sent && app.includes("inPool ? weightRow(") && app.includes("wireWeightInput(node,") &&
              fuse.includes("function trialPositive(t)") && !fuse.includes("insertTriggerAfterCast(t.positive, currentTriggerText())") && fuse.includes('from === "plate" ? weightRow(') &&
              readFileSync(join(ROOT, d, "fuse-bed.js"), "utf8").includes("function keepWeights(") && readFileSync(join(ROOT, d, "store.js"), "utf8").includes("export let handoffWeights") &&
              readFileSync(join(ROOT, d, "card.css"), "utf8").includes(".card-w {");
          }));
      ok("手機視窗：浮動抽牌列看主按鈕整顆在不在畫面（Safari 一打開就有）、空池也浮；廢字簍跟著浮動列出現不壓按鈕；24rem 以下頂欄擠回兩行（web6、web7）",
        ["web6", "web7"].every((d) => {
          const app = readFileSync(join(ROOT, d, "app.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          return app.includes("(shots.length > 0 || pool.size > 0 || pickerMQ.matches") && app.includes('const main = bar.querySelector(".btn-primary");') &&
            cssText.includes("廢字簍跟著浮動抽牌列出現") && /@media \(max-width: 24rem\) \{\s*\.mast-controls \{\s*flex-wrap: nowrap;/.test(cssText);
        }));
      ok("快捷鍵說明：四個房間都掛（頂欄 ?、按 ? 打開，打字時不觸發），照房間列出能用的鍵；手機不出現那顆鈕（web6、web7）",
        // web6 跟 web7 刻意不同的幾行（其他一字不差）：
        //   2026-10-17 疊印台的付印改成 G（跟墨池一樣 G＝會生圖），web7 還是 P；
        //   2026-10-18 墨池的 Z／Ctrl+Z 也撿回剛封鎖、拿出的那張，字盒的 Delete 寫進說明。
        [
          ['["G", "付印"]', '["P", "付印"]'],
          ['["Z", "復原（Ctrl Z 也可以）：提示上的「復原」；沒有的話撿回剛才封鎖、拿出的那一張"]', '["Z", "提示上有「復原」時：復原（清空合成池、撤下成品…）"]'],
          ['\n      ["Delete", "字盒的牌：丟進廢字簍（按 Z 撿回來）"],', ""],
          // 2026-12-27 web6 正在畫的那張可以跳過（X）。
          ['\n      ["X", "跳過正在畫的那張，後面的照印"],', ""],
          // 2026-10-27 web6 的卡冊：卡盒改成偏好卡牌（web7 照舊）。
          ['["B", "打開、收起偏好卡牌"]', '["B", "打開、收起卡盒"]'],
          // 2027-01-01 web6 的滾輪只在牌右下角的份量上才調（2026-11-20 起），說明照實寫。
          ['滑鼠指著牌右下角的份量再滾：', '滑鼠停在牌上一下再滾：'],
          // 2026-12-06 web6 的解析池沒有找牌的框，「/」不列（web7 沒有解析池）。
          ['  // 解析池沒有找牌的框，按 / 什麼都不會發生：那一行不列。\n  const common = room === "parse" ? COMMON.filter(([k]) => k !== "/") : COMMON;\n  const groups = [...(ROOMS[room] || []), ["每一頁", common]];', '  const groups = [...(ROOMS[room] || []), ["每一頁", COMMON]];'],
        ].reduce((text, [a, b]) => text.replace(a, b), readFileSync(join(ROOT, "web6/keys-help.js"), "utf8").replace(/\r\n/g, "\n")) === readFileSync(join(ROOT, "web7/keys-help.js"), "utf8").replace(/\r\n/g, "\n") &&
          ["web6", "web7"].every((d) =>
            [["app.js", "mochi"], ["fuse.js", "fuse"], ["book.js", "book"], ["album.js", "album"]].every(([f, room]) => readFileSync(join(ROOT, d, f), "utf8").includes(`mountKeysHelp("${room}");`)) &&
            readFileSync(join(ROOT, d, "styles.css"), "utf8").includes(".mast-tools .help-btn {")
          ));
      ok("姿勢編輯器：姿勢面板「自己擺」拖骨架（連動、起手式、鏡像、轉、縮放、藏點、多人、復原），畫成 OpenPose 骨架圖送去、帶 skeleton 不再抓骨架；尺寸跟著規則（web6、web7）",
        ["pose.js", "pose-editor.js"].every((f) => readFileSync(join(ROOT, "web6", f), "utf8") === readFileSync(join(ROOT, "web7", f), "utf8")) &&
          readFileSync(join(ROOT, "web6/pose-editor.js"), "utf8").includes("export function openPoseEditor(") &&
          readFileSync(join(ROOT, "web6/pose.js"), "utf8").includes('state.kind === "skeleton" ? { skeleton: true }') &&
          readFileSync(join(ROOT, "server.py"), "utf8").includes('"skeleton": raw.get("skeleton") is True') &&
          ["web6", "web7"].every((d) => readFileSync(join(ROOT, d, "app.js"), "utf8").includes("size: () => ({ w: settings.width, h: settings.height })") && readFileSync(join(ROOT, d, "styles.css"), "utf8").includes(".pe-canvas {")));
      ok("新手導覽：頂欄「教學」右邊的「導覽」，四個房間各自一步一步（亮出目標、文字小視窗、要動手的步驟做到才往下、找不到目標就略過、手機另一套步驟）；第一次來邀請一次（自動化測試不出現）；導覽層不被彈窗設成 inert（web6、web7）",
        (() => {
          // 2026-12-15 web6 桌面頂欄把教學那幾顆收成「學習」「社群」兩個選單（窄畫面照舊攤開）；web7 一直攤開。其他一字不差。
          // 2026-12-25 web6 選單每一列有圖示和說明：圖示、列的那段只有 web6 有，先拿掉再比。
          const [full, t7] = ["web6", "web7"].map((d) => readFileSync(join(ROOT, d, "tour.js"), "utf8").replace(/\r\n/g, "\n"));
          const rowsAt = full.indexOf("\nconst icon = (paths) =>");
          const rowsEnd = full.indexOf("\n};\n", rowsAt) + 4;
          if (rowsAt < 0 || rowsEnd < rowsAt) return false;
          const t6 = full.slice(0, rowsAt) + full.slice(rowsEnd);
          const from = t6.indexOf("    const items = [intro, learn, b, arch]");
          const tail = "      layout();\n    }\n";
          const to = t6.indexOf(tail, from) + tail.length;
          if (from < 0 || to < from) return false;
          return t6.slice(from, to).includes("(desktop.matches ? panel : links).append(...children);") &&
            (t6.slice(0, from) + "    links.append(...[intro, learn, b, arch].filter((n) => n && n.parentElement === links.parentElement), communityButton());\n" + t6.slice(to))
              .replace('import { el, anyOverlay, wirePopover } from "./ui.js";', 'import { el, anyOverlay } from "./ui.js";') === t7;
        })() &&
          // web6 跟 web7 刻意不同的一行：2026-10-24 web6 的卡冊多了新到舊／舊到新、含禁用（web7 沒有）。
          // 2026-10-27 web6 的卡盒改成偏好卡牌＋送去墨池（web7 照舊）。
          // 2026-11-19 web6 墨池、卡冊各多一步群組（web7 沒有卡片群組）。
          // 同一天 web6 補上貼上、牌組、偏好卡牌、廢字簍、分級、墨池助手、疊印台的偏好卡牌與牌組（web7 是卡盒，另外一套）。
          [
            [`  {
    target: () => $("#pool-paste"),
    title: "貼上提示詞",
    text: "合成池上的「貼上」：貼一段別處看到的提示詞（Civitai 的範例、別人的 POS），詞庫有的直接變成牌放進來；沒有的會列出來，可以複製。",
  },
  {
    target: () => $("#pool-decks"),
    title: "牌組",
    text: "「牌組」把現在的合成池取名存起來，下次一鍵套用；手機、電腦共用同一份。只存牌，不存規則。",
  },
  {
    target: () => $(".fav-hand .fav-tab") || $("#hand-btn"),
    title: "偏好卡牌",
    text: "視窗底部的偏好卡牌：常用的牌收在這裡，點一下就放進合成池。把字盒的牌拖到托盤，或按「＋ 挑牌」再點牌就加進來；墨池、疊印台、卡冊和每台裝置共用同一份。",
  },
  {
    target: () => $("#trash"),
    title: "廢字簍",
    text: "右下角的廢字簍：丟進去的牌不會被抽到（例如永遠不想要的服裝）。把牌拖進去；或點開它，再點字盒的牌丟進來，點第二次撿回去。",
  },
  {
    target: () => $("#rating"),
    title: "分級",
    text: "頂欄的分級：全年齡、敏感、情色、色情，決定哪些牌抽得到、哪些尺度能用。旁邊的「不限」打開後，所有牌都不受分級限制。",
  },
`, ""],
            [`  {
    // AI 助手是實驗功能：關著時頂欄沒有這顆印章，整步不算進步數（關著跟原本一模一樣）。
    when: () => !!$("#ai-chat-btn"),
    target: () => $("#ai-chat-btn"),
    title: "墨池助手",
    text: "頂欄的印章是墨池助手（實驗功能）：用一句話說想要的畫面，它幫你配牌、改規則、勾群組、抽一輪；每一步都看得到，寫入的可以復原。Ctrl+/ 開關。",
  },
`, ""],
            [`  {
    target: () => $(".fav-hand .fav-tab") || $("#hand-btn"),
    title: "偏好卡牌",
    text: "視窗底部的偏好卡牌：常用的牌收在這裡，點一下就放上卡池。跟墨池、卡冊和每台裝置共用同一份。",
  },
  {
    target: () => $("#decks-btn"),
    title: "牌組",
    text: "「牌組」把卡池取名存起來，或套用存過的牌組；跟墨池共用。只存牌，不存規則。",
  },
`, ""],
            [`  {
    // 卡片群組（group-picks.js）：「更多規則」收著就幫忙打開，亮出每段張數那一列（旁邊的疊牌圖示）。
    // 導覽先看目標在不在才進這一步，所以收著時先拿「更多規則」本身當目標，打開之後才換成那一列。
    enter: () => {
      const more = $("#more-rules-btn");
      if (more?.getAttribute("aria-expanded") === "false") more.click();
    },
    target: () => ($("#more-rules-btn")?.getAttribute("aria-expanded") === "true" && $("#rules .gp-pill")?.closest(".rule-row")) || $("#more-rules-btn"),
    title: "群組：指定從哪幾組抽",
    text: "「更多規則」裡，每段張數旁邊那顆疊牌圖示是群組。長相、服裝、姿勢、場景各自可以建好幾組牌（在卡冊上方的書架建）；勾了哪幾組，那一段就只從那幾組抽，可以選整組一起或混著抽。沒勾就照常隨機。姿勢的群組面板裡還能勾每個尺度格抽哪些小分類、每張抽幾張。",
  },
`, ""],
            [`  {
    // 群組書架（book-groups.js）
    target: () => $("#book-shelf"),
    title: "群組",
    text: "上方的書架是卡片群組：長相、服裝、姿勢、場景各自可以建好幾組牌。按「＋」建一組，再點牌加進去；點一疊只看那組的牌，標頭有「在墨池用這組」。墨池抽牌時就能指定從哪幾組抽。",
  },
`, ""],
            [
              "多到少、少到多、新到舊、舊到新；「出好圖」「常撤下」看哪些牌常出好圖、哪些常被你撤下（要先印一陣子才排得出來）。「含禁用」把不能用的角色也列出來。",
              "多到少、少到多；「出好圖」「常撤下」看哪些牌常出好圖、哪些常被你撤下（要先印一陣子才排得出來）。",
            ],
            ["可以帶去墨池，或加進偏好卡牌。", "可以帶去墨池，或放進卡盒。"],
            // 2026-12-15 web6 桌面的「加入社群」收在「社群」選單裡：那一步改指選單的按鈕。
            ['$("#social-menu #community-btn") ? $("[popovertarget=social-menu]") : $("#community-btn")', '$("#community-btn")'],
            // 2026-11-30 web6 第一次打開每段 0、尺度框換成尺度格：規則和抽牌那兩步的說明跟著改（web7 照舊）。
            [
              "時代、人物、尺寸、姿勢參考；「更多規則」裡是每段抽幾張、姿勢的尺度格、角色。一開始每段都是 0，只抽合成池的牌；想讓引擎補長相、服裝、姿勢、場景，就把那一段調上去。灰掉的尺度格要先在頂欄把分級換成敏感或色情。",
              "尺度、時代、人物、尺寸、姿勢參考；「更多規則」裡是每段抽幾張、角色。灰掉的尺度要先在頂欄把分級換成敏感或色情。不確定就先用預設。",
            ],
            [
              "按下去：合成池的牌加上引擎照「每段抽幾個」補的牌，送 ComfyUI 畫。「一次」可以一次印好幾張；「只抽牌」只看抽到什麼、不畫。",
              "按下去：引擎照規則補齊其他牌，送 ComfyUI 畫。「一次」可以一次印好幾張；「只抽牌」只看抽到什麼、不畫。",
            ],
            [
              `    target: () => document.querySelector(".fav-hand .fav-tab"),
    title: "偏好卡牌、送去墨池",
    text: "牌上的 ＋ 把牌送去墨池合成池，人留在這裡繼續挑。展開底下的偏好卡牌時，點牌就收進長期常用的那一排（跟墨池同一份）。",`,
              `    target: () => $("#box-pill"),
    title: "卡盒",
    text: "邊逛邊把牌收進卡盒（牌上的 ＋），收好一次帶去墨池，或存成牌組。",`,
            ],
          ].reduce((text, [a, c]) => text.replace(a, c), readFileSync(join(ROOT, "web6/tour-steps.js"), "utf8").replace(/\r\n/g, "\n")) === readFileSync(join(ROOT, "web7/tour-steps.js"), "utf8").replace(/\r\n/g, "\n") &&
          readFileSync(join(ROOT, "web/scroll-lock.js"), "utf8").includes('"tour", "toast"]);') &&
          ["web6", "web7"].every((d) =>
            [["app.js", "mochi"], ["fuse.js", "fuse"], ["book.js", "book"], ["album.js", "album"]].every(([f, room]) => readFileSync(join(ROOT, d, f), "utf8").includes(`mountTour("${room}");`)) &&
            readFileSync(join(ROOT, d, "styles.css"), "utf8").includes(".tour-ring {")
          ) &&
          (() => {
            const t = readFileSync(join(ROOT, "web6/tour.js"), "utf8");
            const st = readFileSync(join(ROOT, "web6/tour-steps.js"), "utf8");
            return t.includes("navigator.webdriver") && t.includes('.mast-extra[href="tutorial.html"]') && ["MOCHI", "FUSE", "BOOK", "ALBUM"].every((k) => st.includes(`const ${k} = [`)) && st.includes("when: mobile");
          })());
      ok("卡冊「用它做過的圖」從出圖日誌撈（/api/genlog/bytag）：收藏過的排前面、用作品冊那份圖，撤下的排最後，可以再多看；日誌以前留在成品牆的照樣併進來；點開可以把牌帶回墨池（web6、web7）",
        readFileSync(join(ROOT, "server.py"), "utf8").includes('if path == "/api/genlog/bytag":') &&
          ["web6", "web7"].every((d) => {
            const book = readFileSync(join(ROOT, d, "book.js"), "utf8");
            return book.includes("/api/genlog/bytag?") && book.includes("function localWorks(card)");
          }));
      ok("姿勢編輯器：拖點時繞著上一節轉、骨頭長度不變（「長度不變」關掉或按 Shift 才平移拉長），拖出畫面不壓扁（外圍留一圈邊看得到、拖得回來，「拉回中間」）（web6、web7）",
        readFileSync(join(ROOT, "web6/pose-editor.js"), "utf8") === readFileSync(join(ROOT, "web7/pose-editor.js"), "utf8") &&
          (() => {
            const e = readFileSync(join(ROOT, "web6/pose-editor.js"), "utf8");
            return e.includes("const PARENT = ") && e.includes("linked && rigid && !e.shiftKey") && e.includes('"長度不變"') && !e.includes("Math.max(0, Math.min(W") && e.includes("const PAD = ") && e.includes('tool("拉回中間"');
          })());
      ok("姿勢優化：參考圖可以「拿這張的骨架來改」（/api/pose/keypoints，原圖墊底圖）；骨架預覽是暫存圖，破了就重抓（web6、web7）",
        ["pose.js", "pose-editor.js"].every((f) => readFileSync(join(ROOT, "web6", f), "utf8") === readFileSync(join(ROOT, "web7", f), "utf8")) &&
          readFileSync(join(ROOT, "web6/pose.js"), "utf8").includes('post("/api/pose/keypoints"') && readFileSync(join(ROOT, "web6/pose-editor.js"), "utf8").includes('"底圖"') &&
          readFileSync(join(ROOT, "server.py"), "utf8").includes("def prune_pose_inputs(") && readFileSync(join(ROOT, "server.py"), "utf8").includes("def genlog_stats()"));
      ok("姿勢參考的節點與模型：web7 啟動檔檢查、web6 由伺服器的第一次準備（setup_tasks）檢查並在網頁上先問，缺了自動裝 comfyui_controlnet_aux、下載 OpenPose ControlNet（大小＋sha256 才放、可續傳）",
        readFileSync(join(ROOT, "start-web7.bat"), "utf8").includes('call "%~dp0scripts\\pose-assets-check.bat"') &&
          !readFileSync(join(ROOT, "start-web6.bat"), "utf8").includes("-check.bat") &&
          readFileSync(join(ROOT, "setup_tasks.py"), "utf8").includes('_check("fetch_pose_assets.py")') &&
          readFileSync(join(ROOT, "web6/setup-panel.js"), "utf8").includes('pose: [["yes"') &&
          readFileSync(join(ROOT, "scripts/pose-assets-check.bat"), "utf8").includes("fetch_pose_assets.py\" --check") &&
          readFileSync(join(ROOT, "scripts/fetch_pose_assets.py"), "utf8").includes('MODEL_SHA256 = "0d8bacf24534dc6f2716f5d0ffa6085571928776f8687565ef290a17d9f3615c"'));
      ok("姿勢參考：規則裡「姿勢」選一張圖（上傳、最近印的、作品冊），先縮小再傳、看骨架預覽、三檔強度；每張成品記下自己的姿勢、送印帶 pose；疊印台簽名含姿勢（web6、web7）",
        readFileSync(join(ROOT, "web6/pose.js"), "utf8") === readFileSync(join(ROOT, "web7/pose.js"), "utf8") &&
          readFileSync(join(ROOT, "server.py"), "utf8").includes('"preprocessor": "OpenposePreprocessor"') &&
          ["web6", "web7"].every((d) => {
            const read = (f) => readFileSync(join(ROOT, d, f), "utf8");
            return read("app.js").includes("pose: shot.pose") && (read("app.js").includes('rulePair("姿勢", poseButton(') || (read("app.js").includes("const poseBtn = poseButton(") && read("app.js").includes('rulePair("姿勢", poseBtn)'))) && read("fuse.js").includes('row("姿勢參考", poseButton(') &&
              read("fuse.js").includes("${poseSig()}") && read("fuse.js").includes("onPoseChange(() =>") && read("store.js").includes("pose: s.pose || null,") && read("styles.css").includes(".pose-sheet {");
          }));
      ok("作品冊分輯與相似的作品：作品分頁可依時代、髮色、服裝、場景分段（記住選擇），詳情列出用牌重疊多的作品、點了換過去（web6、web7）",
        ["album.css", "album-groups.js"].every((f) => readFileSync(join(ROOT, "web6", f), "utf8") === readFileSync(join(ROOT, "web7", f), "utf8")) &&
          ["web6", "web7"].every((d) => readFileSync(join(ROOT, d, "album.html"), "utf8").includes('id="works-group"')) &&
          ["web6", "web7"].every((d) => {
            const a = readFileSync(join(ROOT, d, "album.js"), "utf8");
            const g = readFileSync(join(ROOT, d, "album-groups.js"), "utf8");
            return a.includes("groupWorks(shown,") && a.includes("function similarBox(w, sheetOf)") && g.includes("export function similarWorks(") && g.includes('["place", "場景"]');
          }));
      const achievementStyles = ["web6", "web7"].map((d) =>
        readFileSync(join(ROOT, d, "book.css"), "utf8").replaceAll("\r\n", "\n")
          .match(/\.book-suits \.suit-tab b \{[^}]*\}\s*\.book-suits \.suit-tab b::after \{[\s\S]*?\.ach-progress \.ach-bar i \{[^}]*\}/)?.[0]
      );
      ok("成就與收集進度：卡冊標題旁「成就 N / M」打開成就牆（每個花色點亮進度、分級成就、解鎖日期），花色圖章外圈一圈點亮進度；新解鎖跳提示、第一次只說總數；只看不擋（web6、web7）",
        achievementStyles[0]?.includes("var(--lit") && achievementStyles[0].includes(".ach-wall") &&
          achievementStyles[0] === achievementStyles[1] &&
          ["web6", "web7"].every((d) => readFileSync(join(ROOT, d, "book.html"), "utf8").includes('id="book-ach"')) &&
          ["web6", "web7"].every((d) => {
            const b = readFileSync(join(ROOT, d, "book.js"), "utf8");
            const a = readFileSync(join(ROOT, d, "achievements.js"), "utf8");
            return b.includes("renderAch({ announceNew: true });") && b.includes("--lit: ${") && a.includes("export function announce(") && a.includes("成就牆開張") && !/ratingBlocked|disabled/.test(a);
          }));
      ok("模型成績單：作品冊多「模型」分頁（每個底模、LoRA：代表作、印好、收藏、撤下、印壞、平均畫多久、常配的牌），點一張跳到日誌只看它印的（web6、web7）",
        ["web6", "web7"].every((d) => {
          const a = readFileSync(join(ROOT, d, "album.js"), "utf8");
          const m = readFileSync(join(ROOT, d, "album-models.js"), "utf8");
          return a.includes('["models", "模型"]') && a.includes("openLogFor: (name) =>") && m.includes('fetch("/api/genlog/stats"') && m.includes("ctx.openLogFor(m.name)") && readFileSync(join(ROOT, d, "album.html"), "utf8").includes('id="album-models"');
        }));
      ok("牌的戰績：卡冊多「出好圖」「常撤下」排序（日誌統計 /api/genlog/stats，少於 3 張不排、信賴下界排名），摘要給整體比例，詳情多一行戰績（web6、web7）",
        readFileSync(join(ROOT, "server.py"), "utf8").includes('if path == "/api/genlog/stats":') &&
          ["web6", "web7"].every((d) => {
            const b = readFileSync(join(ROOT, d, "book.js"), "utf8");
            return b.includes('good: "出好圖", bad: "常撤下"') && b.includes("const WAR_MIN = 3;") && b.includes("function lowerBound(") && b.includes("function warText(tag)") && b.includes("整體收藏");
          }));
      ok("出圖日誌：伺服器記每張印好／印壞（按停不記），作品冊多「日誌」分頁（依日期、篩選、補收藏、帶回墨池）；成品牆／晾紙繩單張撤下記 discard、復原撤回（web6、web7）",
        ["web6", "web7"].every((d) => readFileSync(join(ROOT, d, "album-log.js"), "utf8").includes("export function createLog(ctx)") && readFileSync(join(ROOT, d, "album-log.js"), "utf8").includes("/api/genlog?limit=")) &&
          readFileSync(join(ROOT, "server.py"), "utf8").includes('if path == "/api/genlog/mark":') &&
          ["web6", "web7"].every((d) => {
            const read = (f) => readFileSync(join(ROOT, d, f), "utf8");
            return read("album.js").includes("createLog({") && read("album.html").includes('id="album-log"') && read("album.html").includes('id="album-tabs"') &&
              read("gen.js").includes("export function markGenLog(job, mark)") &&
              read("app.js").includes('if (shot.status === "done") markGenLog(shot.job, "discard");') && read("app.js").includes('if (shot.status === "done") markGenLog(shot.job, null);') &&
              read("fuse.js").includes('if (p.status === "done") markGenLog(p.job, "discard");') && read("fuse.js").includes('if (p.status === "done") markGenLog(p.job, null);');
          }));
      ok("頂欄生圖進度：四個房間都掛，送印帶 origin（墨池、疊印台、Hires）；別頁開著就替沒人接的那張續命，排著的離開再回來接著印；離開頁面砍掉的連線不記成失敗；手機改掛換頁鈕的小圈（web6、web7）",
        readFileSync(join(ROOT, "web6/gen-status.js"), "utf8") === readFileSync(join(ROOT, "web7/gen-status.js"), "utf8") &&
          readFileSync(join(ROOT, "web6/gen-status.js"), "utf8").includes('fetch("/api/gen/active?keep=1"') &&
          readFileSync(join(ROOT, "server.py"), "utf8").includes('if path == "/api/gen/active":') &&
          ["web6", "web7"].every((d) => {
            const read = (f) => readFileSync(join(ROOT, d, f), "utf8");
            const css = read("styles.css");
            return [["app.js", "mochi"], ["fuse.js", "fuse"], ["book.js", "book"], ["album.js", "album"]].every(([f, room]) => read(f).includes(`mountGenStatus("${room}");`)) &&
              read("app.js").split('origin: "mochi",').length === 3 && read("fuse.js").split('origin: "fuse",').length === 3 &&
              read("gen.js").includes("origin: hooks.origin") && read("hires.js").includes("origin: hooks.origin,") &&
              read("gen.js").includes("if (leaving && !(err instanceof GenError)) return false;") &&
              read("store.js").includes("waiting: isWaiting(s),") && read("fuse.js").includes("waiting: S.isWaiting(p),") &&
              // web6 改成只由一個分頁接著印（tab-sync.js 的 whenPrinter），web7 還是開頁就接。
              (read("app.js").includes("for (const s of waiting) generator.enqueue(s);") || (read("app.js").includes("for (const s of waitNow) generator.enqueue(s, { reserved: s.reserved });") && read("app.js").includes('whenPrinter("mochi"'))) &&
              (read("fuse.js").includes("const waiting = prints.filter((p) => p._waiting).reverse();") || (read("fuse.js").includes("S.stillWaiting(stored.get(p.id)) : p._waiting)).reverse();") && read("fuse.js").includes('whenPrinter("fuse"'))) &&
              css.includes(".page-switch a[data-gen] .page-switch-gen {") && /\.mast-tools \.gen-badge \{\s*display: none;/.test(css);
          }));
      ok("疊印台手機挑牌抽屜：字盒收成一行＋挑牌，抽屜裡點牌飛進「卡池 N 張」，完成／暗幕／握把／返回手勢收（window.history，不是撤回的 history），收起捲到新牌；提示框不蓋完成（web6、web7）",
        ["web6", "web7"].every((d) => {
          const fuse = readFileSync(join(ROOT, d, "fuse.js"), "utf8");
          const fcss = readFileSync(join(ROOT, d, "fuse.css"), "utf8");
          return fuse.includes("function openCasePicker()") && fuse.includes("window.history.pushState({ casePicker: true }") && !fuse.includes("    history.pushState(") &&
            fuse.includes("tuckIntoCaseFoot(tag, from);") && fuse.includes("function greetPlaced()") && fuse.includes("caseMQ.matches ? openCasePicker()") &&
            fcss.includes('body[data-picker="open"] .case {') && readFileSync(join(ROOT, d, "styles.css"), "utf8").includes('body[data-picker="open"] .toast {');
        }));
      ok("卡冊：沒用過的牌不灰掉；滑鼠停上去有浮空放大卡（web6、web7）",
        ["web6", "web7"].every((d) => {
          const js = readFileSync(join(ROOT, d, "book.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "book.css"), "utf8");
          return js.includes('attachPeek($("book-grid"), ".card[data-tag]", peekInfo' + (d === "web6" ? ", 350)" : ")")) && !/data-unused="true"\][^{]*\.card\s*\{[^}]*filter/.test(cssText);
        }));
      ok("卡冊：多到少／少到多、換排序時牌從舊位置滑過去（FLIP）、別的分頁抽完牌會跟著更新",
        book6.includes('ui.order === "desc"') && book6.includes("filterCard(cell, was, r,") && readFileSync(join(ROOT, "web6/motion.js"), "utf8").includes("translate: `${dx}px ${dy}px`") && book6.includes('addEventListener("storage"'));
      ok("手機：字盒是挑牌抽屜（收著只剩標題列；打開是字盒本身固定在底部，返回手勢、Esc、握把下拉、完成都會收）",
        ["web6", "web7"].every((d) => {
          const js = readFileSync(join(ROOT, d, "app.js"), "utf8");
          const cssText = readFileSync(join(ROOT, d, "styles.css"), "utf8");
          return js.includes('const pickerMQ = matchMedia("(max-width: 40rem)")') && js.includes("history.pushState({ mochiPicker: true }") &&
            js.includes('addEventListener("popstate"') && js.includes("tuckIntoPicker(tag, from)") && cssText.includes('body[data-picker="open"] .library {');
        }));
      ok("加到主畫面：manifest、iPhone 圖示與全螢幕標記，三頁都有；全螢幕時讓出瀏海",
        ["web6", "web7"].every((d) => {
          const m = JSON.parse(readFileSync(join(ROOT, d, "manifest.json"), "utf8"));
          return m.display === "standalone" && m.start_url === "./" && ["icon-180.png", "icon-192.png", "icon-512.png"].every((f) => existsSync(join(ROOT, d, f))) &&
            ["index.html", "fuse.html", "book.html"].every((f) => {
              const h = readFileSync(join(ROOT, d, f), "utf8");
              return h.includes('<link rel="manifest" href="manifest.json" />') && h.includes('name="apple-mobile-web-app-capable" content="yes"');
            }) && readFileSync(join(ROOT, d, "styles.css"), "utf8").includes("padding-top: env(safe-area-inset-top);");
        }));
      ok("手機頂欄放不下時工具換行，不會整頁左右滑",
        /\.mast-controls \{\s*overflow-x: visible;\s*flex-wrap: wrap;/.test(readFileSync(join(ROOT, "web6/styles.css"), "utf8")));
    }
    ok("Hires 自己一條佇列，按停付印不會連 Hires 一起砍；單張可以停", hires6.includes("const gen = createGenerator(") && readFileSync(join(ROOT, "web6/gen.js"), "utf8").includes("cancelOne(shot)"));
    ok("聲音：總線放大加壓縮器、兩頁共用一個引擎與開關，按鈕有敲擊聲", sfx6.includes("const MASTER = 1.6;") && sfx6.includes("createDynamicsCompressor") && app6h.includes('$("sound-btn")') && readFileSync(join(ROOT, "web6/motion.js"), "utf8").includes("getSfx().tap()"));
  }
  ok("排字匣不送全域中斷（空的 {}）", !boot.includes('body: "{}"') && !boot.includes("prompt_id: jobPromptId } : {}"));
}

{
  // 2026-10-24：解析池（web6/parse.html）。圖丟進 WD14 Tagger、字對詞庫變牌，帶去合成池或疊印台。
  const read = (f) => readFileSync(join(ROOT, f), "utf8");
  const parse = read("web6/parse.js");
  const html = read("web6/parse.html");
  const server = read("server.py");
  ok("解析池：五個房間的頂欄都有它、換版方向表是第五個（解析池 4）",
    ["index.html", "fuse.html", "book.html", "album.html", "parse.html"].every((f) => {
      const h = read("web6/" + f);
      return h.includes('href="parse.html"') && h.includes("/parse\\.html$/.test(u) ? 4");
    }) && html.includes('<a href="parse.html" aria-current="page">') && read("web6/prerender.js").includes('["parse", "parse.html"]'));
  ok("解析池：跟「貼上提示詞」同一套比對（parsePrompt），帶走用交接便條（合成池 from=parse、疊印台也寫 from）",
    parse.includes('import { parsePrompt } from "./paste-prompt.js"') && parse.includes('S.handOffPool(tags, "parse", {}, null, ctx)') && parse.includes('S.handOffFuse(tags, {}, "parse", ctx)') &&
      read("web6/app.js").includes('parse: "解析池" }[S.handoffFrom]') && read("web6/fuse.js").includes('handoff.from === "parse"'));
  ok("解析池：設定存在瀏覽器、每次解析一起送；伺服器只收 /api/parse，插到佇列最前面、跑完刪自己的歷史",
    parse.includes('const SETTINGS_KEY = "mochi.parse.v1"') && parse.includes("const curSettings = tagger();") && parse.includes("settings: curSettings,") &&
      server.includes('if path == "/api/parse":') && server.includes('{"prompt": wf, "front": True}') && server.includes('api("POST", "/history", {"delete": [pid]}'));
  ok("解析池：第一次準備會偵測 WD14 Tagger 節點和模型，缺了問要不要裝",
    read("setup_tasks.py").includes('_check("fetch_tagger.py")') && read("web6/setup-panel.js").includes("tagger: [[") && read("scripts/fetch_tagger.py").includes('MODEL = "wd-vit-tagger-v3"'));
  ok("解析池：手機頂欄五格一排", read("web6/locale.css").includes(".page-switch { order: 3; width: 100%; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); }"));
  ok("廢字簍圓鈕：三列整組置中（不撐滿貼下緣）、平板 64px 圖示縮小；英文鈕上寫 Blocked（Blocked cards 會折兩行壓到圓邊）",
    /\.trash \{[^}]*align-content: center;/.test(read("web6/styles.css")) && read("web6/app.js").includes('<span>${english ? "Blocked" : "廢字簍"}</span>'));
  ok("Discord 設定的開關列不會被直排 flex 壓回 48px（說明字長一點就從框上下凸出去）", /\.same-switch\.tg-switch \{\r?\n  appearance: none;\r?\n  flex-shrink: 0;/.test(read("web6/discord.css")));
  ok("快捷鍵說明：解析池沒有找牌的框，「/」那一行不列", read("web6/keys-help.js").includes('room === "parse" ? COMMON.filter(([k]) => k !== "/") : COMMON') && !read("web6/parse.js").includes('e.key === "/"'));
  // 2026-12-06：墨池那格五頁都沒有說明、作品冊的卡冊也漏了；換頁鈕游標停上去每格都要講這間做什麼。
  ok("頂欄換頁鈕：每頁連到別間的那幾格都有 title", ["index", "fuse", "book", "album", "parse"].every((page) => {
    const links = [...read(`web6/${page}.html`).matchAll(/<a href="([^"]+)"([^>]*)><span class="page-switch-(?:ink|label)/g)];
    return links.length === 5 && links.every(([, , attrs]) => attrs.includes('aria-current="page"') || / title="[^"]+"/.test(attrs));
  }));
}

{
  // 2026-11-15：iPhone 17。橫拿時靈動島、圓角那兩條讓開；加到主畫面時底下的橫槓讓開；iPhone 也有觸覺回饋。
  const read = (f) => readFileSync(join(ROOT, f), "utf8").replace(/\r\n/g, "\n");
  const styles = read("web6/styles.css");
  const card = read("web6/card.css");
  const fuse = read("web6/fuse.css");
  ok("iPhone 橫拿：body 左右讓開安全區，貼邊的浮動鈕（廢字簍、字盒、付印、導覽、第一次準備、比較的關閉）各自加上",
    styles.includes("padding-inline: env(safe-area-inset-left) env(safe-area-inset-right);") &&
      [".trash {", ".trash-panel {", ".cmp-close {"].every((sel) => styles.split(sel + "\n")[1]?.split("}")[0].includes("env(safe-area-inset-right)")) &&
      [".tour-offer {", ".setup-panel {"].every((sel) => styles.split(sel + "\n")[1]?.split("}")[0].includes("env(safe-area-inset-left)")) &&
      fuse.split(".pool-pill {\n")[1].split("}")[0].includes("env(safe-area-inset-left)") &&
      fuse.split(".print-float {\n")[1].split("}")[0].includes("env(safe-area-inset-right)"));
  ok("iPhone 主畫面：偏好卡牌托盤讓開底下的橫槓，讓位給操作列時不重複算安全區",
    card.includes("bottom: calc(10px + env(safe-area-inset-bottom));") && card.includes("bottom: calc(8px + env(safe-area-inset-bottom));") &&
      // 讓位那條規則：只用 translate 往上讓操作列的高度（2026-11-30 改成照操作列的間距算，不寫死 62px），
      // 裡面不能再加安全區（bottom 已經算過）。位置和點不點得到由 test_hand_dock_browser 量。
      (() => { const rule = card.split(".go-float[data-show=\"true\"] ~ .fav-hand {\n")[1]?.split("}")[0] || ""; return /translate: -50% calc\(/.test(rule) && !rule.includes("safe-area"); })());
  const haptic = read("web6/haptic.js");
  ok("iPhone 觸覺回饋：沒有 vibrate 時點一個看不見的 switch 開關（只在觸控螢幕），點擊不往外傳；三處震動都走它",
    haptic.includes('"switch" in HTMLInputElement.prototype') && haptic.includes('matchMedia("(pointer: coarse)")') &&
      haptic.includes('input.setAttribute("switch", "")') && haptic.includes("e.stopPropagation()") &&
      ["web6/app.js", "web6/fuse.js", "web6/drag.js"].every((f) => {
        const s = read(f);
        return s.includes('import { vibrate } from "./haptic.js";') && !s.includes("navigator.vibrate");
      }));
}

if (failed) {
  console.error(NL + failed + " failed");
  process.exit(1);
}
console.log(NL + "ok");
