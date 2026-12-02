// 規則體檢：把詞庫規則跟 Danbooru 實際標法對不上的地方列出來，給維護詞庫的人逐條看。
// 只算、不改任何規則。輸入全由呼叫端給（不 import），牌系頁和 node 測試共用同一份。
//
// 四類（數字都是千分比，跟 tag_links.json 一樣）：
//   mutex   引擎說同格互斥，Danbooru 卻常一起標 → 一起放會被擠掉
//   missing 兩邊的圖幾乎都互相標了對方，規則卻沒連 → 像同一件事，可補親戚
//           （只有單邊幾乎必標的有四千多對，多半是 Danbooru 自己的上下位：大胸→胸部、聖代→食物，
//           照寫進提示詞反而囉嗦，不列）
//   weak    有附帶／綁定，來源牌的圖卻很少標目標 → 放來源牌就硬塞一個不常一起出現的字
//   same    幾張牌在資料集裡被併成同一個 Danbooru tag（別名、廢棄字）→ 數字是同一份，一組列一列
//
// 2026-12-02 專案主：「做規則體檢」。

export const AUDIT_KINDS = {
  mutex: {
    label: "互斥卻常一起標",
    blurb: "引擎把這兩張當同一格，一起放只剩後放的那張；Danbooru 上卻常一起出現。",
  },
  missing: {
    label: "像同一件事・沒連起來",
    blurb: "兩張的圖幾乎都互相標了對方，詞庫卻沒有規則連起來：可能是同一件事，該當親戚。",
  },
  weak: {
    label: "附帶很少成立",
    blurb: "放左邊那張，引擎一定寫出右邊那張；Danbooru 上左邊的圖卻很少標右邊。",
  },
  same: {
    label: "同一個 Danbooru tag",
    blurb: "資料集把這幾張併成同一個 tag（別名或廢棄字），數字是同一份；牌系上它們的比例不能信，模型也多半只認其中一個寫法。",
  },
};

// 門檻（千分比）。改了要一起改 scripts/test_tagmap_audit.mjs 的說明。
export const AUDIT_LIMITS = {
  mutexShare: 500, // 互斥：任一方向同標 ≥ 50%
  mutexCos: 200,
  childShare: 900, // 像同一件事：P(右|左) ≥ 90%
  twoWayShare: 800, //             而且 P(左|右) ≥ 80%
  childPosts: 500, // 兩張都至少這麼多張圖（太少的比例不準）
  weakShare: 300, // 附帶很少成立：P(目標|來源) < 30%
  weakPosts: 1000,
  samePosts: 1, // 同一個 tag：圖數一樣、cos ≥ 99.5%
  sameCos: 995,
};

// 人數、性別這類由引擎的人數規則處理，不靠附帶。
const CAST = /^(?:\d+\+?|multiple|no) ?(?:girls?|boys?|others?|humans?)$|^(?:solo|solo focus|male focus|female focus|other focus|everyone)$/;

/** Danbooru 數字查詢：pairOf(a, b) → {cos, ab: P(b|a), ba: P(a|b)} 或 null。 */
export function linkIndex(links) {
  const at = new Map(links.tags.map((t, i) => [t, i]));
  const rows = links.links.map((flat) => {
    const m = new Map();
    for (let k = 0; k + 3 < flat.length; k += 4) m.set(flat[k], k);
    return m;
  });
  const posts = (t) => {
    const i = at.get(t);
    return i == null ? -1 : links.posts[i];
  };
  const pairOf = (a, b) => {
    const i = at.get(a), j = at.get(b);
    if (i == null || j == null) return null;
    let k = rows[i]?.get(j);
    if (k != null) {
      const f = links.links[i];
      return { cos: f[k + 1], ab: f[k + 2], ba: f[k + 3] };
    }
    k = rows[j]?.get(i);
    if (k != null) {
      const f = links.links[j];
      return { cos: f[k + 1], ab: f[k + 3], ba: f[k + 2] };
    }
    return null;
  };
  return { at, posts, pairOf };
}

/** 從 tag 沿著規則一路走得到的牌（不含自己）。rels 例如 ["implies", "bind"]。 */
function reach(lex, tag, rels, memo) {
  if (memo.has(tag)) return memo.get(tag);
  const out = new Set();
  const q = [tag];
  while (q.length) {
    const it = lex.byTag.get(q.pop());
    if (!it) continue;
    for (const rel of rels) for (const d of it[rel] || []) if (d !== tag && !out.has(d)) { out.add(d); q.push(d); }
  }
  memo.set(tag, out);
  return out;
}

/**
 * 算整份體檢。
 * @param {object} o
 * @param {object} o.lex        indexLexicon 的結果
 * @param {object} o.links      tag_links.json（{tags, posts, links}）
 * @param {(t:string)=>boolean} o.visible  看得到的牌（hardban、禁用角色、不在詞庫的回 false）
 * @param {(lex:object, t:string)=>string[]} o.mutexSiblings  引擎的同格互斥
 * @param {(t:string)=>string} [o.zhOf]
 * @param {object} [o.review]  web/rule_audit_review.json（審過的決定），有的話每列帶 review、待審的排前面
 */
export function auditRules({ lex, links, visible, mutexSiblings, zhOf = (t) => lex.byTag.get(t)?.zh || t, review = null }) {
  const L = AUDIT_LIMITS;
  const { posts, pairOf } = linkIndex(links);
  const chain = new Map(), family = new Map();
  const chainOf = (t) => reach(lex, t, ["implies", "bind"], chain);
  const familyOf = (t) => reach(lex, t, ["implies", "bind", "kin"], family);
  const linked = (a, b) => familyOf(a).has(b) || familyOf(b).has(a);
  const mx = new Map();
  const mutexOf = (t) => {
    if (!mx.has(t)) mx.set(t, new Set(mutexSiblings(lex, t)));
    return mx.get(t);
  };
  const out = { mutex: [], missing: [], weak: [], same: [] };
  const skipped = { lineage: 0, cast: 0, chained: 0, alt: 0 };
  // 新舊名（scripts/alt_names.json → 詞庫的 altOf）：刻意兩張都留、同格互斥、資料集裡是同一個 tag，不算毛病
  const isAlt = (a, b) => lex.byTag.get(a)?.altOf === b || lex.byTag.get(b)?.altOf === a;

  // 一對一對看（每對只看一次）
  const seen = new Set();
  links.links.forEach((flat, i) => {
    const x = links.tags[i];
    if (!visible(x)) return;
    for (let k = 0; k + 3 < flat.length; k += 4) {
      const y = links.tags[flat[k]];
      if (!y || y === x || !visible(y)) continue;
      const key = x < y ? x + "\u0000" + y : y + "\u0000" + x;
      if (seen.has(key)) continue;
      seen.add(key);
      // 統一成「a 是比較常帶著 b 的那張」：P(b|a) ≥ P(a|b)
      let a = x, b = y, cos = flat[k + 1], ab = flat[k + 2], ba = flat[k + 3];
      if (ba > ab) [a, b, ab, ba] = [y, x, ba, ab];
      const pa = posts(a), pb = posts(b);
      const row = { a, b, cos, ab, ba, pa, pb };
      if (isAlt(a, b)) { skipped.alt++; continue; }

      if (cos >= L.sameCos && pa === pb && pa >= L.samePosts) {
        out.same.push({ ...row, sameZh: zhOf(a) === zhOf(b) });
        continue;
      }
      const isMutex = mutexOf(a).has(b) || mutexOf(b).has(a);
      if (isMutex) {
        if (ab < L.mutexShare || cos < L.mutexCos) continue;
        // 隔代附帶（絨球毛帽 → 毛帽 → 帽子）引擎本來就當同格，牌系上已標「隔代」，不重複列
        if (chainOf(a).has(b) || chainOf(b).has(a)) { skipped.lineage++; continue; }
        out.mutex.push({ ...row, suggest: ab >= L.childShare ? "kin" : "unmutex" });
        continue;
      }
      if (ab >= L.childShare && ba >= L.twoWayShare && Math.min(pa, pb) >= L.childPosts) {
        if (CAST.test(a) || CAST.test(b)) { skipped.cast++; continue; }
        if (linked(a, b)) { skipped.chained++; continue; }
        out.missing.push(row);
      }
    }
  });

  // 附帶／綁定：來源牌的圖裡，有多少標了目標
  for (const it of lex.byTag.values()) {
    if (!visible(it.tag)) continue;
    const pa = posts(it.tag);
    if (pa < L.weakPosts) continue;
    const types = new Map();
    for (const rel of ["implies", "bind"]) for (const t of it[rel] || []) if (t !== it.tag && visible(t)) types.set(t, [...(types.get(t) || []), rel]);
    for (const [t, rels] of types) {
      const p = pairOf(it.tag, t);
      const ab = p ? p.ab : -1; // 不在清單裡：兩邊同標都不到 2%
      if (ab >= L.weakShare) continue;
      out.weak.push({ a: it.tag, b: t, cos: p ? p.cos : -1, ab, ba: p ? p.ba : -1, pa, pb: posts(t), rels });
    }
  }

  out.mutex.sort((x, y) => y.cos - x.cos || y.ab - x.ab);
  out.missing.sort((x, y) => y.ba - x.ba || y.pa - x.pa);
  out.weak.sort((x, y) => x.ab - y.ab || y.pa - x.pa);
  out.same = sameGroups(out.same, zhOf);
  if (review) attachReview(out, review);
  return { ...out, skipped };
}

/** 一列的審查鍵：同一對牌不管誰在前都一樣。 */
export function reviewKey(kind, tags) {
  return kind + ":" + [...tags].sort().join("|");
}

/** 審過的決定：每類能下的決定。kin 寫進詞庫（merge_lexicon.py 讀 web/rule_audit_review.json），其餘只是記錄。 */
export const REVIEW_DECISIONS = {
  mutex: { kin: "改成親戚", keep: "保留互斥" },
  missing: { implies: "補成附帶", kin: "連成親戚", keep: "維持分開" },
  weak: { keep: "保留附帶", drop: "拿掉附帶", wrong: "附帶錯了", free: "室內外都行" },
  same: { keep: "照舊", flag: "要實測" },
};

function attachReview(out, review) {
  const map = new Map((review.decisions || []).map((d) => [reviewKey(d.kind, d.tags), d]));
  for (const kind of Object.keys(out)) {
    for (const r of out[kind]) {
      const d = map.get(reviewKey(kind, r.tags || [r.a, r.b]));
      if (d) r.review = d;
    }
    // 待審的排前面，其餘照原本的順序
    out[kind] = out[kind].map((r, i) => [r, i]).sort((x, y) => Number(!!x[0].review) - Number(!!y[0].review) || x[1] - y[1]).map((x) => x[0]);
  }
}

/** 同一個 tag 的對連成一組：胸針、藍胸針、紅胸針、綠胸針 → 一列。 */
function sameGroups(pairs, zhOf) {
  const up = new Map();
  const find = (t) => {
    while (up.has(t) && up.get(t) !== t) t = up.get(t);
    return t;
  };
  for (const { a, b } of pairs) {
    if (!up.has(a)) up.set(a, a);
    if (!up.has(b)) up.set(b, b);
    up.set(find(a), find(b));
  }
  const groups = new Map();
  const postsOf = new Map(pairs.flatMap((r) => [[r.a, r.pa], [r.b, r.pb]]));
  for (const t of up.keys()) {
    const root = find(t);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(t);
  }
  return [...groups.values()]
    .map((tags) => {
      tags.sort((x, y) => x.length - y.length || x.localeCompare(y)); // 最短的通常是 Danbooru 留下的那個
      return { a: tags[0], b: tags[1], tags, pa: postsOf.get(tags[0]), sameZh: new Set(tags.map(zhOf)).size === 1 };
    })
    .sort((x, y) => Number(x.sameZh) - Number(y.sameZh) || y.pa - x.pa);
}

/** 一列的純文字（複製給別人看、或交給 Grok 審）。 */
export function auditLine(kind, r, zhOf) {
  const name = (t) => `${zhOf(t)}（${t}）`;
  const p = (x) => (x == null || x < 0 ? "<2%" : `${Math.round(x / 10)}%`);
  if (kind === "mutex") return `${name(r.a)} ⟷ ${name(r.b)}：互斥，但 ${p(r.ab)} 的「${zhOf(r.a)}」也標了「${zhOf(r.b)}」（反過來 ${p(r.ba)}）。建議：${r.suggest === "kin" ? "改成親戚" : "拿掉互斥"}`;
  if (kind === "missing") return `${name(r.a)} ⟷ ${name(r.b)}：${p(r.ab)} 的「${zhOf(r.a)}」也標了「${zhOf(r.b)}」，反過來 ${p(r.ba)}，規則沒連。建議：親戚`;
  if (kind === "weak") return `${name(r.a)} → ${name(r.b)}：${r.rels.map((x) => (x === "bind" ? "綁定" : "附帶")).join("・")}，但只有 ${p(r.ab)} 的「${zhOf(r.a)}」標了「${zhOf(r.b)}」`;
  return `${r.tags.map(name).join(" = ")}：資料集裡是同一個 tag（${r.pa.toLocaleString()} 張圖）${r.sameZh ? "，中文也一樣：詞庫裡重複了" : ""}`;
}
