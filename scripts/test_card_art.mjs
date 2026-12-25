#!/usr/bin/env node
/**
 * 共用卡面（web/card-art.js）的回歸測試：墨池、字鋪、排字匣的卡牌模式都吃這份。
 * 守三件事：底線封鎖的字永遠不是牌、畫人一定畫成年人、分級尾巴跟分級一致。
 * 秒跑完，不需要 ComfyUI。
 */
import { existsSync, readFileSync } from "fs";
import { register } from "node:module";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { cardArtJobs, jobsFileText, JOBS_FILE } from "./card_art.mjs";
import { HARD_BANNED, isCard, artPrompt, artFile, cardSuit, CARD_SUITS } from "../web/card-art.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
function ok(name, cond, detail) {
  if (!cond) {
    failed += 1;
    console.error(`FAIL ${name}${detail ? "\n  " + detail : ""}`);
  } else console.log(`ok   ${name}`);
}

const { data, cards, jobs } = cardArtJobs();
const byTag = new Map(data.tags.map((t) => [t.tag, t]));
const tagsOf = (positive) => positive.split(",").map((s) => s.trim());

/* ---------- 底線封鎖 ---------- */
{
  const minor = [
    "loli", "shota", "aged down", "onee-shota", "oppai loli", "baby", "kodomo doushi",
    "toddlercon", "toddlersex", "mother and child", "father and child", "carrying baby",
    "kindergarten uniform", "tomoeda elementary school uniform", "children",
    // 2026-11-26：alltags 的未成年字與小學、國中制服，專案主說照 loli 與既有制服處理。
    "if they mated", "kono lolicon domome", "age regression", "lolidom", "mesugaki", "onee-loli", "onii-shota", "child on child",
    "seishou elementary school uniform", "nami junior high school uniform",
    "tokyo-3 middle school uniform",
    "mitakihara school uniform",
    "tokiwadai school uniform",
    "nanamori school uniform",
    "sakugawa school uniform",
    "nanairogaoka middle school uniform",
    "raimon",
    "pacifier",
    "diaper",
    "bib",
    "onesie",
    "training bra",
    "age progression",
    "age comparison",
    "parent and child",
    "father and son",
    "child carry", "child",
    // 2026-11-27 tagcomplete 那批：國中、小學、幼兒相關和抱著嬰兒。
    "tokiwadai school gym uniform", "kamihama university affiliated school uniform", "raimon soccer uniform",
    "blueberry academy school uniform", "randoseru", "problem solver 68 (blue archive)", "holding baby",
  ];
  ok("底線封鎖名單跟 HARD_BANNED 一致", HARD_BANNED.length === minor.length && minor.every((t) => HARD_BANNED.includes(t)), HARD_BANNED.join(", "));
  for (const t of HARD_BANNED) {
    const item = byTag.get(t) || { tag: t, section: "subject", group: "other" };
    ok(`「${t}」不是牌`, !isCard(item));
    ok(`「${t}」沒有插畫 prompt`, artPrompt(item) === null);
  }
  const leaked = jobs.filter((j) => tagsOf(j.positive).some((t) => HARD_BANNED.includes(t)));
  ok("沒有任何插畫 prompt 帶到底線封鎖的字", !leaked.length, leaked.slice(0, 3).map((j) => j.tag).join(", "));
  ok("children 維持不進詞庫", !byTag.has("children"));
  ok("child 照 loli 進詞庫（不被 BANNED 丟掉）", byTag.get("child")?.zh === "孩童");
  ok("carrying person 是一般的牌（2026-10-25 拿出封鎖）", isCard(byTag.get("carrying person")) && !HARD_BANNED.includes("carrying person"));
  ok("封鎖字除了 children 都有詞庫分類", minor.filter((t) => t !== "children").every((t) => {
    const item = byTag.get(t);
    return item?.group && item?.sub && item.sub !== "other";
  }));
  ok("封鎖制服不帶出一般制服", [
    "kindergarten uniform", "tomoeda elementary school uniform",
    "tokyo-3 middle school uniform", "mitakihara school uniform", "tokiwadai school uniform",
    "nanamori school uniform", "sakugawa school uniform", "nanairogaoka middle school uniform",
  ].every((t) => !byTag.get(t)?.implies.includes("school uniform")));
  ok("發育期胸罩不帶出胸罩", !(byTag.get("training bra")?.implies || []).includes("bra"));
}

/* ---------- 畫人一定畫成年人 ---------- */
{
  // others：看不出性別的角色（4others，2026-11-02 起畫成四個人）。
  const PEOPLE = /^(\d\+?(girls?|boys?|others?)|multiple (girls|boys|others)|solo)$/;
  const bad = jobs.filter((j) => {
    const t = tagsOf(j.positive);
    const person = t.some((x) => PEOPLE.test(x));
    if (!person) return !t.includes("no humans");
    return !t.some((x) => x === "adult" || x === "adult male");
  });
  ok("有人的插畫都標了 adult；沒人的都標了 no humans", !bad.length, bad.slice(0, 3).map((j) => `${j.tag}: ${j.positive}`).join("\n  "));
  // 同性別兩人以上：底模會把其中一個畫成小孩（2girls、3girls、2boys 實際烤出來過），
  // 所以一定要帶 mature female／mature male。
  const MULTI = /^(?:[2-9]\+?(?:girls|boys)|multiple (?:girls|boys)|yuri)$/;
  const young = jobs.filter((j) => {
    const t = tagsOf(j.positive);
    if (!t.some((x) => MULTI.test(x))) return false;
    // 前面不能是字母：2026-10-24「cowboy shot」被 /boy/ 當成男生（clothed female nude female 那張）；2boys 照樣算。
    const girls = t.some((x) => /(?:^|[^a-z])girls?\b|^yuri$/.test(x));
    const boys = t.some((x) => /(?:^|[^a-z])boys?\b/.test(x));
    return (girls && !t.includes("mature female")) || (boys && !t.includes("mature male"));
  });
  ok("多人（同性別兩個以上）的插畫都帶 mature female／male", !young.length, young.slice(0, 4).map((j) => `${j.tag}: ${j.positive}`).join("\n  "));
  // 一男一女也一樣：kabedon、carrying 實際烤出過穿得像學生的女生。
  const GIRLS = /^(?:\d\+?girls?|multiple girls|yuri)$/;
  const BOYS = /^(?:\d\+?boys?|multiple boys)$/;
  const pairs = jobs.filter((j) => {
    const t = tagsOf(j.positive);
    return t.some((x) => GIRLS.test(x)) && t.some((x) => BOYS.test(x));
  });
  const soft = pairs.filter((j) => !["mature female", "mature male"].every((x) => tagsOf(j.positive).includes(x)));
  ok("男女同框的插畫都帶 mature female 和 mature male", pairs.length > 0 && !soft.length, soft.slice(0, 4).map((j) => j.tag).join(", "));
  // 負面：有人的牌一定擋未成年；多人的牌再擋全家福構圖。沒有人的牌不加。
  const guard = ["loli", "shota", "child", "aged down"];
  const unguarded = jobs.filter((j) => !tagsOf(j.positive).includes("no humans") && !guard.every((g) => tagsOf(j.negative || "").includes(g)));
  ok("有人的插畫負面詞都擋 loli、shota、child、aged down", !unguarded.length, unguarded.slice(0, 4).map((j) => j.tag).join(", "));
  const groupNoFamily = [...pairs, ...jobs.filter((j) => tagsOf(j.positive).some((x) => MULTI.test(x)))].filter((j) => j.tag !== "family" && !tagsOf(j.negative || "").includes("family"));
  ok("多人的插畫負面詞都擋 family（全家福構圖）", !groupNoFamily.length, groupNoFamily.slice(0, 4).map((j) => j.tag).join(", "));
  const selfFight = jobs.filter((j) => tagsOf(j.negative || "").some((n) => n && tagsOf(j.positive).includes(n)));
  ok("負面詞不會跟正面詞打架", !selfFight.length, selfFight.slice(0, 4).map((j) => j.tag).join(", "));
  ok("沒有人的插畫不加負面詞", jobs.filter((j) => tagsOf(j.positive).includes("no humans")).every((j) => !j.negative));
  for (const t of ["school uniform", "serafuku", "gym uniform"]) {
    const j = jobs.find((x) => x.tag === t);
    if (j) ok(`學校味的「${t}」畫成熟女性`, tagsOf(j.positive).includes("mature female"), j.positive);
  }
  const heteroPicture = ["cum in mouth", "facial", "gokkun", "cum on tongue", "cum on body", "cum in ass", "cum pool", "penis over eyes", "penis on face", "looking at penis", "after sex", "after vaginal", "after anal", "deep penetration", "internal cumshot", "stomach bulge", "cum on pussy", "nursing handjob", "straddling paizuri", "mutual masturbation", "licking nipple", "leg lock", "grabbing from behind", "kissing neck", "head between breasts", "breast smother", "spanking"];
  for (const t of heteroPicture) {
    const j = jobs.find((x) => x.tag === t);
    const tags = j ? tagsOf(j.positive) : [];
    ok(`${t} 畫一男一女`, !!j && tags.includes("1girl") && tags.includes("1boy") && tags.includes("hetero") && !tags.includes("solo") && (j.negative || "").includes("yaoi"), j?.positive);
  }
  for (const t of ["ejaculation", "cumdrip from penis", "cum on penis", "projectile cum", "handsfree ejaculation", "penis"]) {
    const j = jobs.find((x) => x.tag === t);
    const tags = j ? tagsOf(j.positive) : [];
    ok(`${t} 畫男生自己`, !!j && tags.includes("1boy") && tags.includes("solo") && !tags.includes("1girl"), j?.positive);
  }
  const pool = jobs.find((x) => x.tag === "cum pool");
  ok("cum pool 不是空景", !!pool && !tagsOf(pool.positive).includes("no humans"), pool?.positive);
  for (const t of ["tentacle sex", "tentacles", "anal fingering", "butt plug", "anal beads", "folded", "spread ass", "hickey", "crotch rope", "pussy juice trail", "sideboob", "pasties", "torogao", "female ejaculation"]) {
    const j = jobs.find((x) => x.tag === t);
    const tags = j ? tagsOf(j.positive) : [];
    ok(`${t} 畫女生自己`, !!j && tags.includes("1girl") && tags.includes("solo") && !tags.includes("1boy"), j?.positive);
  }
  const tentacle = jobs.find((x) => x.tag === "tentacle sex");
  ok("觸手性交的牌有觸手、沒有 yaoi", !!tentacle && tagsOf(tentacle.positive).includes("tentacles") && !(tentacle.negative || "").includes("yaoi"), tentacle?.positive);
  const nurse = jobs.find((x) => x.tag === "nursing handjob");
  ok("乳交手交的牌看得到手交", !!nurse && tagsOf(nurse.positive).includes("handjob") && tagsOf(nurse.positive).includes("1boy"), nurse?.positive);
  // group 預設是一個女生加多個男生。下面這些 Danbooru 上是多個女生，或是兩個男生、沒有女生。
  const castOfJob = (tag) => tagsOf(jobs.find((x) => x.tag === tag)?.positive || "");
  const castCases = [
    ["teamwork (sexual)", ["2girls", "1boy", "multiple girls", "full body"], ["multiple boys", "yuri", "1girl"]],
    ["girl sandwich", ["3girls", "multiple girls", "sandwiched"], ["yuri", "1boy", "multiple boys"]],
    ["bust chart", ["4girls", "multiple girls", "full body"], ["1boy", "multiple boys"]],
    ["surrounded by breasts", ["4girls", "multiple girls", "full body"], ["1boy", "multiple boys"]],
    ["cooperative breast smother", ["3girls", "multiple girls", "teamwork (sexual)", "full body"], ["multiple boys", "1boy"]],
    ["cooperative breast sucking", ["3girls", "multiple girls"], ["multiple boys", "1boy"]],
    ["breast pile", ["3girls", "multiple girls"], ["multiple boys", "1boy"]],
    ["take your pick", ["3girls", "multiple girls"], ["multiple boys", "1boy"]],
    ["double arm hug", ["3girls", "multiple girls"], ["multiple boys", "1boy"]],
    ["sandwiched", ["3girls", "multiple girls"], ["multiple boys", "yuri"]],
    ["group picture", ["3girls", "multiple girls", "full body"], ["multiple boys"]],
    ["grabbing multiple others' breasts", ["2girls", "1boy"], ["multiple boys", "yuri"]],
    ["cooperative nipple licking", ["2girls", "1boy"], ["multiple boys", "yuri"]],
    ["sucking on multiple breasts", ["2girls", "1boy"], ["multiple boys", "yuri"]],
    ["assisted paizuri", ["2girls", "1boy", "multiple girls", "paizuri", "full body"], ["multiple boys"]],
    ["paizuri while penetrated", ["1girl", "2boys", "paizuri"], ["multiple girls", "multiple boys"]],
    ["pecjob", ["2boys"], ["1girl", "multiple girls"]],
    ["pectoral docking", ["2boys"], ["1girl", "multiple girls"]],
    ["gangbang", ["1girl", "multiple boys"], ["multiple girls", "2girls"]],
    ["threesome", ["1girl", "multiple boys"], ["multiple girls"]],
    ["group sex", ["1girl", "multiple boys"], ["multiple girls"]],
    ["surrounded by hands", ["1girl", "multiple boys"], ["multiple girls"]],
    ["ffm threesome", ["2girls", "1boy"], ["yuri", "multiple boys"]],
    ["mmf threesome", ["1girl", "2boys"], ["multiple girls"]],
    ["cooperative handjob", ["2girls", "1boy"], ["multiple boys", "yuri"]],
  ];
  for (const [tag, want, forbid] of castCases) {
    const tags = castOfJob(tag);
    const missing = want.filter((w) => !tags.includes(w));
    const hit = forbid.filter((w) => tags.includes(w));
    ok(`${tag} 的人數`, tags.length > 0 && !missing.length && !hit.length, `missing=${missing.join("/")} forbid=${hit.join("/")} :: ${tags.slice(0, 12).join(", ")}`);
  }
}

/* ---------- 分級尾巴 ---------- */
{
  const TAIL = { general: ["sfw", "general"], sensitive: ["sensitive"], explicit: ["nsfw", "explicit"] };
  const wrong = jobs.filter((j) => {
    const t = tagsOf(j.positive);
    const want = TAIL[j.rating];
    if (!want || !want.every((x) => t.includes(x))) return true;
    if (j.rating !== "explicit" && t.includes("nsfw")) return true;
    if (j.rating === "explicit" && t.includes("sfw")) return true;
    return false;
  });
  ok("每張插畫的分級尾巴跟它的分級一致", !wrong.length, wrong.slice(0, 3).map((j) => `${j.tag} [${j.rating}]: ${j.positive}`).join("\n  "));
  ok("三級都有牌", ["general", "sensitive", "explicit"].every((r) => jobs.some((j) => j.rating === r)));
}

/* ---------- 檔名與花色 ---------- */
{
  const files = new Map();
  const clash = [];
  for (const c of cards) {
    const f = artFile(c.tag);
    if (files.has(f)) clash.push(`${files.get(f)} / ${c.tag} → ${f}`);
    files.set(f, c.tag);
  }
  ok("每張牌的插畫檔名都不撞", !clash.length, clash.slice(0, 3).join("\n  "));
  ok("檔名只有小寫英數和底線", jobs.every((j) => /^[a-z0-9_]+\.webp$/.test(j.file)), jobs.find((j) => !/^[a-z0-9_]+\.webp$/.test(j.file))?.file);
  ok("每張牌都落在六種花色之一", cards.every((c) => CARD_SUITS.includes(cardSuit(c))));
  ok("畫質固定詞（masterpiece 那類）不是牌", !cards.some((c) => c.section === "quality" && c.group !== "style" && c.group !== "boost"));
}

/* ---------- 沒裝 node 的人烤圖用的清單 ---------- */
{
  // 一般使用者只有 python：bake_card_art.py 讀 scripts/card_jobs.json。改了詞庫或 card-art.js 沒重寫這份，
  // 他們烤出來的圖就跟規則對不上（例如少了 mature female 那條）。
  const onDisk = existsSync(JOBS_FILE) ? readFileSync(JOBS_FILE, "utf8").split("\r\n").join("\n") : "";
  ok("scripts/card_jobs.json 跟現在的規則一致（不一致就跑 node scripts/card_art.mjs --write）", onDisk === jobsFileText(jobs));
}

/* ---------- 已烘焙的 manifest（有烤過才檢查） ---------- */
{
  const path = join(ROOT, "web", "cards", "manifest.json");
  if (existsSync(path)) {
    const man = JSON.parse(readFileSync(path, "utf8"));
    const stale = Object.entries(man).filter(([t, m]) => {
      const j = jobs.find((x) => x.tag === t);
      return j && m.rating && m.rating !== j.rating;
    });
    ok("manifest 記的分級跟現在算出來的一致（不一致就要 --force 重烤）", !stale.length, stale.slice(0, 5).map(([t, m]) => `${t}: ${m.rating}`).join(", "));
  } else {
    console.log("skip manifest（web/cards 還沒烤）");
  }
}

register(pathToFileURL(join(ROOT, "scripts", "resolve_shared_web.mjs")).href);

/* ---------- 封鎖的字資料照存（詞庫、manifest 都可以有），顯示時擋 ---------- */
{
  // 字盒、卡冊、疊印台的牌都從 buildLibrary 來：不在裡面就畫不出來，也搜不到。
  const { buildLibrary } = await import("../web6/cards.js");
  const { wikiAllowed } = await import("../web6/related.js");
  const { ratingBlocked } = await import("../web/engine.js");
  const lib = buildLibrary(data, { ratingBlocked });
  const stored = HARD_BANNED.filter((t) => byTag.has(t));
  ok("詞庫裡真的存著封鎖的字（不然下面兩條等於沒測）", stored.length > 0);
  const shown = [...stored, ...(data.characterBan || [])].filter((t) => lib.byTag.has(t) || lib.cards.some((c) => c.tag === t));
  ok("封鎖的字、禁用角色都不在牌裡", lib.cards.length > 1000 && !shown.length, shown.slice(0, 5).join(", "));
  // 不經過 buildLibrary 的那條：詳情裡相關的牌、wiki 連結照名字比對。
  const ctx = { hardBanned: HARD_BANNED, characterBan: data.characterBan || [] };
  const linked = [...HARD_BANNED, ...ctx.characterBan].filter((t) => wikiAllowed(t, ctx));
  ok("相關的牌、wiki 連結也不顯示它們", wikiAllowed("school uniform", ctx) && !linked.length, linked.slice(0, 5).join(", "));
}

/* ---------- 貼上提示詞：封鎖字進不收，一般制服與母女照舊 ---------- */
{
  // parsePrompt 會載入 weights.js；純 parser 測試沒有瀏覽器的 scroll 事件。
  const savedAddEventListener = globalThis.addEventListener;
  globalThis.addEventListener = () => {};
  const { parsePrompt } = await import("../web6/paste-prompt.js");
  if (savedAddEventListener) globalThis.addEventListener = savedAddEventListener;
  else delete globalThis.addEventListener;
  const lexTags = data.tags.map((t) => t.tag);
  const isCardTag = (tag) => {
    const item = byTag.get(tag);
    return !!item && isCard(item);
  };
  const zh = (tag) => byTag.get(tag)?.zh || tag;
  const opts = { lexTags, isCard: isCardTag, zh, banned: [] };
  // 英文的另一種說法換成詞庫的那張，份量照帶；說法本身是禁用字的照樣擋。
  const alias = parsePrompt("(silver_hair:1.2), twin tails, hand on hip, peace sign, grey hair", opts);
  ok(
    "貼上英文的另一種說法（silver_hair、twin tails、peace sign）：換成詞庫的那張、份量照帶",
    alias.cards.map((c) => c.tag).join("|") === "grey hair|twintails|hand on own hip|v" && alias.unknown.length === 0 && alias.cards[0].w > 1,
    JSON.stringify(alias),
  );
  const sample = parsePrompt("1girl, oppai_loli, baby", opts);
  ok(
    "貼上 1girl, oppai_loli, baby：兩個封鎖字不收，1girl 仍是牌",
    sample.cards.some((c) => c.tag === "1girl") && sample.blocked.length === 2,
    `cards=${sample.cards.map((c) => c.tag).join(",")} blocked=${sample.blocked.join("|")}`,
  );
  const names = [
    "loli", "shota", "aged down", "onee-shota", "oppai loli", "baby", "kodomo doushi",
    "toddlercon", "toddlersex", "mother and child", "father and child", "carrying baby",
    "kindergarten uniform", "tomoeda elementary school uniform", "children",
    // 2026-11-26：alltags 的未成年字與小學、國中制服，專案主說照 loli 與既有制服處理。
    "if they mated", "kono lolicon domome", "age regression", "lolidom", "mesugaki", "onee-loli", "onii-shota", "child on child",
    "seishou elementary school uniform", "nami junior high school uniform",
    "tokyo-3 middle school uniform",
    "mitakihara school uniform",
    "tokiwadai school uniform",
    "nanamori school uniform",
    "sakugawa school uniform",
    "nanairogaoka middle school uniform",
    "raimon",
    "pacifier",
    "diaper",
    "bib",
    "onesie",
    "training bra",
    "age progression",
    "age comparison",
    "parent and child",
    "father and son",
    "child carry", "child",
  ];
  const full = parsePrompt(names.map((t) => t.replace(/ /g, "_")).join(", "), opts);
  const missed = names.filter((t) => !full.blocked.some((raw) => raw.replace(/_/g, " ") === t));
  ok("貼上封鎖字都進不收", !missed.length && full.cards.length === 0, missed.join(", ") || full.blocked.join("|"));
  const keep = parsePrompt("1girl, mother_and_daughter, school_uniform, serafuku, gakuran, babydoll, sisters, family", opts);
  ok("貼上母女、姊妹、家人、一般制服、babydoll 不會被擋", keep.blocked.length === 0, keep.blocked.join("|"));
}

/* ---------- v12 卡面包畫壞的（2026-11-02 走查） ---------- */
{
  // 名字就是好幾個人的牌，以前寫 1girl, solo：4others 畫成一個戴面具的女生、多名騎乘者只有一個人。
  const MANY = /^(?:\d\+?(?:girls|boys|others)|multiple (?:girls|boys|others|riders|crossover)|crowd|crowded|people|audience|army)$/;
  const solo = jobs.filter((j) => MANY.test(j.tag) && tagsOf(j.positive).includes("solo"));
  ok("名字是好幾個人的牌不寫 solo", !solo.length, solo.map((j) => j.tag).join(", "));
  // 「沒戴／沒有某樣東西」當靜物畫，牌面是一張空白（no eyepatch、no blindfold）。
  const blankNo = jobs.filter((j) => /^no /.test(j.tag) && j.tag !== "no humans" && j.tag !== "no symbol" && tagsOf(j.positive).includes("no humans")); // no symbol 是禁止標誌（🚫）本身，本來就畫成靜物
  ok("「沒戴、沒有」的牌要畫人，不畫成空白靜物", !blankNo.length, blankNo.map((j) => j.tag).join(", "));
  const want = new Map([
    ["4others", "4others"],
    ["multiple riders", "2girls"],
    ["multiple crossover", "4girls"],
    ["string", "holding string"],
    ["blending", "abstract background"],
  ]);
  for (const [tag, must] of want) {
    const j = jobs.find((x) => x.tag === tag);
    ok(`${tag} 的卡面有 ${must}`, !!j && tagsOf(j.positive).includes(must), j?.positive);
  }
  const blend = jobs.find((x) => x.tag === "blending");
  ok("融合畫面不用白底（白底會整張變白）", !!blend && !tagsOf(blend.positive).includes("white background"), blend?.positive);
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nok");
