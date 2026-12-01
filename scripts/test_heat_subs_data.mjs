// 尺度格的小分類（姿勢群組面板、疊印台規則）不碰畫面的部分：抽不到的判斷、「調過」的小記號、選項。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

// 跟伺服器一樣：web6 找不到的共用檔到 web/ 找（engine.js、rules/rating.js）。
const front = new URL("../web6/", import.meta.url);
const shared = new URL("../web/", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(front.href) && specifier.startsWith("./") && !existsSync(new URL(specifier, context.parentURL))) {
      return next(new URL(specifier, shared).href, context);
    }
    return next(specifier, context);
  },
});
const eng = await import("../web/engine.js");
const { heatSubOptionsOf, heatCardBlocked, heatSubsTuned } = await import("../web6/heat-subs-data.js");
const data = JSON.parse(readFileSync(new URL("../web/lexicon.json", import.meta.url), "utf8"));
const S = (o = {}) => eng.sanitizeSettings({ ...eng.defaultSettings(data), heatCellsV: 1, ...o }, data);

test("options: every listed sub has its cards, counts match, cached per lexicon", () => {
  const o = heatSubOptionsOf(data);
  assert.equal(heatSubOptionsOf(data), o);
  for (const cell of eng.HEAT_CELLS) {
    assert.ok(o.list[cell].length > 0, cell);
    for (const sub of o.list[cell]) assert.equal(o.items[cell][sub].length, o.counts[cell][sub], `${cell}/${sub}`);
  }
  assert.ok(o.list.tease.includes("pose_situ"));
});

test("blocked: rating, cast and era, same rules as the group panel", () => {
  const o = heatSubOptionsOf(data);
  const sex = o.items.sex.sex_oral[0];
  assert.equal(heatCardBlocked(sex, S({ rating: "general" })), "分級");
  assert.equal(heatCardBlocked(sex, S({ rating: "explicit", girl: true, boy: true })), null);
  const female = o.items.sex.sex_touch.find((it) => it.gate === "female" || (it.needs || []).includes("female"));
  assert.equal(heatCardBlocked(female, S({ rating: "explicit", girl: false, boy: true })), "人物");
  const male = Object.values(o.items.sex).flat().find((it) => it.gate === "male" || (it.needs || []).includes("male"));
  assert.equal(heatCardBlocked(male, S({ rating: "explicit", girl: true, boy: false })), "人物");
  assert.equal(heatCardBlocked({ ...sex, era: ["ancient_greece"] }, S({ rating: "explicit", girl: true, boy: true, eras: ["modern"], eraMix: false })), "時代");
});

test("tuned mark: defaults are not tuned; ticking a sub or setting a range is", () => {
  assert.equal(heatSubsTuned(S()), false);
  assert.equal(heatSubsTuned(S({ poseHeatSubs: { tease: ["pose_situ"] } })), false);
  assert.equal(heatSubsTuned(S({ ...eng.toggleHeatSub(S(), "sex", "sex_oral") })), true);
  assert.equal(heatSubsTuned(S({ poseHeatSubs: { tease: [] } })), true);
  assert.equal(heatSubsTuned(S({ ...eng.setHeatCount(S(), "sex", "max", 1) })), true);
  assert.equal(heatSubsTuned(S({ ...eng.clearHeatCount(S({ poseHeatCount: { sex: [1, 2] } }), "sex") })), false);
  // 照實際抽的範圍比：活動沒設定跟空陣列都是整組，不算調過
  assert.equal(heatSubsTuned(S({ poseHeatSubs: { tease: ["pose_situ"], activity: [] } })), false);
  // 勾的小分類全都不在了（舊存檔）：回到預設，不變成整組
  assert.deepEqual(S({ poseHeatSubs: { tease: ["deleted_sub"], sex: [], flash: ["flash_lift", "gone"] } }).poseHeatSubs, { flash: ["flash_lift"], sex: [] });
  assert.deepEqual([...eng.heatSubsOf(S({ poseHeatSubs: { tease: ["deleted_sub"] } }), "tease")], ["pose_situ"]);
});
