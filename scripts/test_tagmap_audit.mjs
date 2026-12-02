/**
 * 規則體檢（tagmap/audit.js）：四類怎麼分、門檻、hardban 不出現、同一個 tag 連成一組，以及真資料跑得動。
 * 只算，不開瀏覽器、不打 API。畫面（tagmap/index.html 的「規則體檢」）手動驗。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { auditRules, auditLine, AUDIT_KINDS, AUDIT_LIMITS } = await import(pathToFileURL(join(root, "tagmap/audit.js")).href);
const { indexLexicon, mutexSiblings } = await import(pathToFileURL(join(root, "web/engine.js")).href);
const { HARD_BANNED } = await import(pathToFileURL(join(root, "web/card-art.js")).href);

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}` + (detail ? "\n  " + detail : ""));
  }
}

const data = JSON.parse(readFileSync(join(root, "web/lexicon.json"), "utf8"));
const lex = indexLexicon(data);
const banned = new Set([...HARD_BANNED, ...(data.characterBan || []).map((x) => String(x).toLowerCase())]);
const visible = (t) => lex.byTag.has(t) && !banned.has(t);
const zhOf = (t) => lex.byTag.get(t)?.zh || t;
const has = (list, a, b) => list.some((r) => (r.a === a && r.b === b) || (r.a === b && r.b === a));

/** 假的 tag_links：pairs = [[a, b, cos, P(b|a), P(a|b)]]，posts = {tag: n}。 */
function fakeLinks(pairs, posts) {
  const tags = [...new Set([...Object.keys(posts), ...pairs.flatMap((p) => [p[0], p[1]])])];
  const at = new Map(tags.map((t, i) => [t, i]));
  const links = tags.map(() => []);
  for (const [a, b, cos, ab, ba] of pairs) links[at.get(a)].push(at.get(b), cos, ab, ba);
  return { tags, posts: tags.map((t) => posts[t] ?? 0), links };
}
const run = (links) => auditRules({ lex, links, visible, mutexSiblings, zhOf });

/* ---------- 前提：拿來當例子的牌，規則真的長這樣 ---------- */
// 2026-12-02 規則體檢審完：涼鞋／露趾鞋履改成親戚，例子換成審過「保留互斥」的直笛／長笛
const sandalSlot = mutexSiblings(lex, "recorder");
ok("前提：直笛、長笛同格互斥", sandalSlot.includes("flute"));
ok("審過判親戚的涼鞋／露趾鞋履：不再互斥", !mutexSiblings(lex, "sandals").includes("toeless footwear"));
ok("前提：絨球毛帽、帽子同格（隔代附帶）", mutexSiblings(lex, "pom pom beanie").includes("hat"));
ok("前提：老師附帶西裝外套", (lex.byTag.get("teacher")?.implies || []).includes("blazer"));
ok("前提：眼下痣、痣沒有規則、不互斥", !mutexSiblings(lex, "mole under eye").includes("mole") && !(lex.byTag.get("mole under eye")?.implies || []).includes("mole"));
const otherSlot = sandalSlot.find((t) => t !== "flute" && visible(t));
const hard = [...HARD_BANNED].find((t) => typeof t === "string");

/* ---------- 四類 ---------- */
{
  const links = fakeLinks(
    [
      ["recorder", "flute", 980, 1000, 960], // 互斥卻幾乎都一起標 → 建議親戚
      ["recorder", otherSlot, 150, 300, 80], // 互斥、不常一起標 → 不列
      ["pom pom beanie", "hat", 600, 1000, 10], // 隔代附帶 → 牌系上已標「隔代」，不列
      ["mole under eye", "mole", 900, 1000, 900], // 兩邊都幾乎必標、沒規則 → 像同一件事
      ["teacher", "blazer", 60, 41, 30], // 附帶只有 4.1% 成立
      ["red curtains", "curtains", 400, 1000, 40], // 附帶 100% 成立 → 不列
      ["brooch", "red brooch", 1000, 1000, 1000], // 三張同一個 tag
      ["red brooch", "blue brooch", 1000, 1000, 1000],
      [hard, "hat", 1000, 1000, 1000], // hardban 的字：哪一類都不列
    ],
    {
      recorder: 90000, flute: 95000, [otherSlot]: 40000, "pom pom beanie": 2000, hat: 900000,
      "mole under eye": 60000, mole: 70000, teacher: 6456, blazer: 200000, "car interior": 5850,
      "red curtains": 3000, curtains: 80000, brooch: 90524, "red brooch": 90524, "blue brooch": 90524, [hard]: 50000,
    }
  );
  const r = run(links);
  ok("互斥卻常一起標：直笛／長笛列出、建議親戚", has(r.mutex, "recorder", "flute") && r.mutex.find((x) => x.a === "recorder")?.suggest === "kin", JSON.stringify(r.mutex));
  ok(`互斥但不常一起標（${otherSlot}）不列`, !has(r.mutex, "recorder", otherSlot));
  ok("隔代附帶不列、記在 skipped.lineage", !has(r.mutex, "pom pom beanie", "hat") && r.skipped.lineage >= 1, JSON.stringify(r.skipped));
  ok("兩邊都幾乎必標、規則沒連：眼下痣／痣", has(r.missing, "mole under eye", "mole"), JSON.stringify(r.missing));
  ok("附帶很少成立：老師 → 西裝外套（41‰）", r.weak.some((x) => x.a === "teacher" && x.b === "blazer" && x.ab === 41 && x.rels.includes("implies")), JSON.stringify(r.weak.slice(0, 5)));
  ok("附帶 100% 成立的不列", !r.weak.some((x) => x.a === "red curtains"));
  const car = r.weak.find((x) => x.a === "car interior" && x.b === "indoors");
  ok("附帶、但兩邊同標不在資料裡（< 2%）：也列、ab = -1", car && car.ab === -1, JSON.stringify(car));
  const g = r.same.find((x) => x.tags.includes("brooch"));
  ok("同一個 tag 連成一組（胸針、紅胸針、藍胸針）", g && g.tags.length === 3 && g.tags[0] === "brooch" && g.pa === 90524, JSON.stringify(r.same));
  const everyTag = [...r.mutex, ...r.missing, ...r.weak, ...r.same].flatMap((x) => x.tags || [x.a, x.b]);
  ok("hardban 的字哪一類都沒有", !everyTag.some((t) => banned.has(t)) && !everyTag.includes(hard));
  ok("同一對不會同時出現在兩類", !r.same.some((x) => has(r.mutex, x.tags[0], x.tags[1])));
  // 純文字
  ok("一列純文字：互斥", auditLine("mutex", r.mutex[0], zhOf).includes("直笛（recorder）") && auditLine("mutex", r.mutex[0], zhOf).includes("改成親戚"));
  ok("一列純文字：附帶不到 2% 寫 <2%", auditLine("weak", car, zhOf).includes("<2%"));
  ok("一列純文字：同一個 tag 一組", auditLine("same", g, zhOf).split(" = ").length === 3);
}

/* ---------- 門檻 ---------- */
{
  const mk = (ab, ba, pa = 60000, pb = 70000) => run(fakeLinks([["mole under eye", "mole", 800, ab, ba]], { "mole under eye": pa, mole: pb }));
  ok("只有單邊幾乎必標的不列（大胸→胸部這類太多、寫進提示詞反而囉嗦）", !mk(1000, 100).missing.length);
  ok(`反過來 ≥ ${AUDIT_LIMITS.twoWayShare / 10}% 才列`, mk(1000, AUDIT_LIMITS.twoWayShare).missing.length === 1 && !mk(1000, AUDIT_LIMITS.twoWayShare - 1).missing.length);
  ok(`圖太少（< ${AUDIT_LIMITS.childPosts}）的不列`, !mk(1000, 900, AUDIT_LIMITS.childPosts - 1).missing.length);
  const weak = (ab, posts) => run(fakeLinks([["teacher", "blazer", 100, ab, 30]], { teacher: posts, blazer: 200000 })).weak.filter((x) => x.a === "teacher");
  ok(`附帶 ≥ ${AUDIT_LIMITS.weakShare / 10}% 成立就不列`, !weak(AUDIT_LIMITS.weakShare, 6456).length && weak(AUDIT_LIMITS.weakShare - 1, 6456).length === 1);
  ok(`來源牌圖太少（< ${AUDIT_LIMITS.weakPosts}）的不列`, !weak(41, AUDIT_LIMITS.weakPosts - 1).length);
  const same = run(fakeLinks([["brooch", "red brooch", 1000, 1000, 1000]], { brooch: 90524, "red brooch": 90000 }));
  ok("圖數不一樣就不算同一個 tag", !same.same.length);
}

/* ---------- 新舊名（alt_names.json → altOf）不算毛病 ---------- */
{
  const alt = [...lex.byTag.values()].find((t) => t.altOf && visible(t.tag) && visible(t.altOf));
  const r = run(fakeLinks([[alt.tag, alt.altOf, 1000, 1000, 1000]], { [alt.tag]: 5000, [alt.altOf]: 5000 }));
  ok(`新舊名（${alt.tag} ← ${alt.altOf}）哪一類都不列`, !r.same.length && !r.mutex.length && !r.missing.length && r.skipped.alt === 1, JSON.stringify(r.skipped));
}

/* ---------- 審查檔（web/rule_audit_review.json） ---------- */
const reviewDoc = JSON.parse(readFileSync(join(root, "web/rule_audit_review.json"), "utf8"));
{
  const { REVIEW_DECISIONS, reviewKey } = await import(pathToFileURL(join(root, "tagmap/audit.js")).href);
  const bad = reviewDoc.decisions.filter((d) => !REVIEW_DECISIONS[d.kind]?.[d.decision] || !Array.isArray(d.tags) || d.tags.length < 2 || !d.reason);
  ok(`審查檔每條都是認得的決定、有理由（${reviewDoc.decisions.length} 條）`, !bad.length, JSON.stringify(bad.slice(0, 3)));
  const keys = reviewDoc.decisions.map((d) => reviewKey(d.kind, d.tags));
  ok("審查檔同一對只審一次", keys.length === new Set(keys).size);
  const ir = JSON.parse(readFileSync(join(root, "scripts/implies_review.json"), "utf8"));
  const drift = reviewDoc.decisions.filter((d) => d.kind === "weak").filter((d) => {
    const x = ir.find((y) => y.child === d.tags[0] && y.parent === d.tags[1]);
    return !x || x.label !== d.decision;
  });
  ok("附帶那類的決定跟 implies_review.json 一致（要改附帶去改那邊）", !drift.length, JSON.stringify(drift.slice(0, 3)));
  const notApplied = reviewDoc.decisions.filter((d) => ["kin", "implies"].includes(d.decision)).filter((d) => !(lex.byTag.get(d.tags[0])?.[d.decision] || []).includes(d.tags[1]));
  ok("判親戚、附帶的都寫進詞庫了（沒寫就是忘了重產 lexicon.json）", !notApplied.length, JSON.stringify(notApplied.slice(0, 3)));
  const r = run(fakeLinks([["recorder", "flute", 980, 1000, 960]], { recorder: 90000, flute: 95000 }));
  const withReview = auditRules({ lex, links: fakeLinks([["teacher", "blazer", 60, 41, 30]], { teacher: 6456, blazer: 200000 }), visible, mutexSiblings, zhOf, review: { decisions: [{ kind: "weak", tags: ["teacher", "blazer"], decision: "keep", reason: "x", by: "t" }] } });
  ok("帶審查檔：審過的列帶 review", withReview.weak.find((x) => x.a === "teacher")?.review?.decision === "keep");
  ok("沒審查檔：照算、沒有 review", r.mutex.every((x) => !x.review) || r.mutex.length === 0);
}

/* ---------- 真資料 ---------- */
{
  const links = JSON.parse(readFileSync(join(root, "web/tag_links.json"), "utf8"));
  const t0 = performance.now();
  const r = run(links);
  const ms = performance.now() - t0;
  ok(`真資料算得完、夠快（${Math.round(ms)} ms）`, ms < 5000);
  ok(`每一類都有東西（互斥 ${r.mutex.length}、同一件事 ${r.missing.length}、附帶 ${r.weak.length}、同一個 tag ${r.same.length}）`, Object.keys(AUDIT_KINDS).every((k) => r[k].length > 0));
  ok("真資料：審完改成親戚的涼鞋／露趾鞋履，不在互斥那類了", !has(r.mutex, "sandals", "toeless footwear"));
  const withRev = auditRules({ lex, links, visible, mutexSiblings, zhOf, review: reviewDoc });
  const pending = Object.fromEntries(Object.keys(AUDIT_KINDS).map((k) => [k, withRev[k].filter((x) => !x.review).length]));
  ok(`真資料：帶審查檔後每一類都審完了（待審 ${JSON.stringify(pending)}）`, Object.values(pending).every((n) => n === 0));
  ok("真資料：直笛／長笛還在互斥那類、已審保留", withRev.mutex.find((x) => (x.a === "recorder" && x.b === "flute") || (x.a === "flute" && x.b === "recorder"))?.review?.decision === "keep");
  ok("真資料：老師 → 西裝外套在附帶那類", r.weak.some((x) => x.a === "teacher" && x.b === "blazer"));
  ok("真資料：胸針那組有 4 張", r.same.find((x) => x.tags.includes("brooch"))?.tags.length === 4, JSON.stringify(r.same.find((x) => x.tags.includes("brooch"))));
  const all = [...r.mutex, ...r.missing, ...r.weak, ...r.same].flatMap((x) => x.tags || [x.a, x.b]);
  ok("真資料：hardban、禁用角色一個都沒有", !all.some((t) => banned.has(t)));
  ok("真資料：互斥那類照 cos 由高到低", r.mutex.every((x, i) => !i || r.mutex[i - 1].cos >= x.cos));
  ok("真資料：附帶那類照成立比例由低到高", r.weak.every((x, i) => !i || r.weak[i - 1].ab <= x.ab));
}

if (failed) {
  console.error(`規則體檢測試：${failed} 項沒過`);
  process.exit(1);
}
console.log("規則體檢測試通過");
