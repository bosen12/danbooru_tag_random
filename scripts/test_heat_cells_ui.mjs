import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { heatCellsLit, sanitizeSettings } from "../web/engine.js";
import { settingsToWrite } from "../web6/tab-sync.js";

// Resolve shared files the same way the server resolves them for web6.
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

class TestNode {
  constructor(tag, text = "") {
    this.tag = tag;
    this.children = [];
    this.textContent = text;
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = { add() {}, remove() {} };
    this.isConnected = true;
  }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.text = text; this.children.length = 0; }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  click() { if (!this.disabled) this.listeners.get("click")?.({ currentTarget: this }); }
  querySelectorAll(selector) {
    const matches = (node) => {
      const [cls, attr] = selector.split("[");
      if (!node.className?.split(" ").includes(cls.slice(1))) return false;
      if (!attr) return true;
      const [key, value] = attr.slice(0, -1).split("=");
      return node.getAttribute(key) === JSON.parse(value);
    };
    return this.children.flatMap((node) => [...(matches(node) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
// 別的分頁改了AI補牌的設定：pool-complete.js 聽 storage 事件。
const windowEvents = new Map();
globalThis.window = { addEventListener: (name, fn) => windowEvents.set(name, [...(windowEvents.get(name) || []), fn]) };

const pickerModule = await import(new URL("skeleton-picker.js", front));
globalThis.Node = TestNode;
globalThis.document = {
  createElement: (tag) => new TestNode(tag),
  createTextNode: (text) => new TestNode("#text", text),
};
globalThis.matchMedia = () => ({ matches: true });

function panel(pose, settings = {}) {
  const data = { defaults: { counts: { pose: 5 }, heats: ["tease", "flash", "sex"] }, heatWeights: {} };
  let current = sanitizeSettings({ ...settings, counts: { pose } }, data);
  const save = (patch) => { current = sanitizeSettings({ ...current, ...patch }, data); };
  const picker = pickerModule.skeletonPicker({ settings: () => current, save });
  const row = picker.node.querySelectorAll(".skel-row").find((el) => el.dataset.section === "pose");
  return { row, picker, save, settings: () => current, step(n) {
    save(pickerModule.stepPickerSkeleton(current, "pose", n));
    picker.update("pose");
  } };
}

test("the first write stores the migrated scale state and its version together", () => {
  const data = { defaults: { counts: { pose: 5 }, heats: ["tease", "flash", "sex"] }, heatWeights: {} };
  const old = { heats: ["tease", "flash", "sex"], rating: "explicit", offGroups: ["feature:eyes"] };
  const previous = sanitizeSettings(old, data);
  const migrated = pickerModule.settingsWithHeatCells(old, data);
  assert.deepEqual(heatCellsLit(sanitizeSettings({ ...previous, ...migrated }, data)), ["tease", "flash", "sex"]);
  const next = sanitizeSettings({ ...previous, offGroups: ["feature:eyes"] }, data);
  const saved = settingsToWrite(migrated, previous, next);
  assert.equal(saved.heatCellsV, 1);
  assert.deepEqual(saved.offGroups, ["feature:eyes"]);
  assert.deepEqual(heatCellsLit(sanitizeSettings(saved, data)), ["activity", "tease", "flash", "sex"]);
});

test("free pose keeps four scale controls available while basic slots are inert", () => {
  const { row, settings } = panel(5, { rating: "explicit" });
  const basic = row.querySelector(".skel-pose-basic");
  const scale = row.querySelector(".skel-pose-scale");
  assert.equal(row.inert, false);
  assert.equal(basic.inert, true);
  const chips = scale.querySelectorAll(".skel-chip");
  assert.deepEqual(chips.map((chip) => chip.dataset.key), ["pose:activity", "pose:tease", "pose:flash", "pose:sex"]);
  assert.deepEqual(heatCellsLit(settings()), ["tease", "flash", "sex"]);
  for (const chip of chips.slice(1)) chip.click();
  assert.deepEqual(heatCellsLit(settings()), []);
  assert.match(row.querySelector(".skel-heat-note").textContent, /沒亮任何尺度/);
});

test("General makes exposure and sex unavailable and restores their selections with No limit", () => {
  const { row, picker, save, settings } = panel(5, { rating: "general" });
  const chip = row.querySelectorAll(".skel-chip").find((el) => el.dataset.key === "pose:sex");
  assert.equal(chip.disabled, true);
  assert.match(row.querySelector(".skel-rating-note").textContent, /全年齡不會有走光／性愛/);
  assert.equal(picker.setHeatCell("sex", false).code, "rating");
  chip.click();
  assert.deepEqual(heatCellsLit(settings()), ["tease", "flash", "sex"]);
  save({ ratingFree: true });
  picker.repaint();
  assert.equal(chip.disabled, false);
  assert.equal(chip.getAttribute("aria-pressed"), "true");
});

test("pose count changes preserve scale choices across the free-draw threshold", () => {
  const { row, settings, step } = panel(5, {
    rating: "explicit",
    heatCellsV: 1,
    offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:activity", "pose:tease", "pose:flash", "pose:sex"],
  });
  step(6);
  assert.deepEqual(heatCellsLit(settings()), []);
  step(4);
  const basic = row.querySelector(".skel-pose-basic");
  assert.equal(basic.inert, false);
  assert.equal(basic.querySelectorAll('.skel-chip[aria-pressed="true"]').length, 4);
  assert.deepEqual(heatCellsLit(settings()), []);
  step(5);
  assert.deepEqual(heatCellsLit(settings()), []);
  // 姿勢 0：引擎不抽，但AI補牌照尺度格補，所以只收起基本格，尺度照樣能點。
  step(0);
  assert.equal(row.inert, false);
  assert.equal(basic.hidden, true);
  const tease = row.querySelectorAll(".skel-chip").find((chip) => chip.dataset.key === "pose:tease");
  tease.click();
  assert.deepEqual(heatCellsLit(settings()), ["tease"]);
});

// 2026-12-24 檢查：AI補牌只補場景／服裝／長相時，伺服器不保證補進亮著的那一格，說明不能還寫「每張都會補到」。
test("no pose cards: the guarantee is only promised when Smart Fill adds poses", () => {
  const set = (section) => {
    if (section) stored.set("mochi.aiFill.v1", JSON.stringify({ section }));
    else stored.delete("mochi.aiFill.v1");
    for (const fn of windowEvents.get("storage") || []) fn({ key: "mochi.aiFill.v1" });
  };
  set("");
  const { row, picker, save } = panel(0, { rating: "explicit", heatCellsV: 1, offGroups: ["pose:activity", "pose:tease", "pose:sex"] });
  const note = () => row.querySelector(".skel-heat-note").textContent;
  const activity = row.querySelectorAll(".skel-chip").find((chip) => chip.dataset.key === "pose:activity");
  for (const section of ["", "all", "pose"]) {
    set(section);
    assert.match(note(), /只亮一格，每張都會補到那一格/, section);
    assert.match(activity.title, /仍可能補到/, section);
  }
  for (const section of ["env", "clothing", "feature"]) {
    set("");
    set(section); // 開著的面板直接換字，不用重畫
    assert.doesNotMatch(note(), /每張都會補到|仍可能補到/, section);
    assert.match(note(), /不一定補得到.*「全部」或「姿勢」/, section);
    assert.doesNotMatch(activity.title, /仍可能補到/, section);
  }
  save({ aiHeatRandom: true });
  picker.repaint();
  assert.match(note(), /^隨機：.*不一定補得到/);
  assert.doesNotMatch(note(), /一定會補到/);
  set("all");
  assert.match(note(), /一定會補到/);
  set("");
});

test("no pose cards in General: the levels stay visible but greyed out, with the reason", () => {
  const { row, step } = panel(5, { rating: "general" });
  step(0);
  assert.equal(row.inert, false);
  const chips = row.querySelector(".skel-pose-scale").querySelectorAll(".skel-chip");
  assert.equal(chips.length, 4);
  assert.ok(chips.every((chip) => chip.disabled));
  assert.match(row.querySelector(".skel-heat-note").textContent, /全年齡時，AI補牌不看尺度/);
  assert.equal(row.querySelector(".skel-heat-note").hidden, false);
  assert.equal(row.querySelector(".skel-rating-note").hidden, true);
  step(3);
  assert.ok(chips.some((chip) => !chip.disabled));
});

test("fixed pose slots support selecting a scale and switching it back to a basic slot", () => {
  const { row, settings } = panel(1, { rating: "explicit" });
  const scale = row.querySelector(".skel-pose-scale");
  const tease = scale.querySelectorAll(".skel-chip").find((chip) => chip.dataset.key === "pose:tease");
  assert.equal(tease.getAttribute("aria-pressed"), "false");
  tease.click();
  assert.equal(tease.getAttribute("aria-pressed"), "true");
  assert.deepEqual(heatCellsLit(settings()), ["tease"]);
  tease.click();
  assert.equal(tease.getAttribute("aria-pressed"), "false");
  assert.deepEqual(heatCellsLit(settings()), []);
});

test("random pose slots can turn off the last scale while keeping a basic candidate", () => {
  const { row, settings } = panel(1, {
    rating: "explicit",
    heatCellsV: 1,
    skelRandom: ["pose"],
    offGroups: ["pose:body", "pose:face", "pose:camera", "pose:gaze", "pose:activity", "pose:flash", "pose:sex"],
  });
  const chips = row.querySelectorAll(".skel-chip");
  const tease = chips.find((chip) => chip.dataset.key === "pose:tease");
  const body = chips.find((chip) => chip.dataset.key === "pose:body");
  tease.click();
  assert.deepEqual(heatCellsLit(settings()), []);
  assert.equal(body.getAttribute("aria-pressed"), "true");
  tease.click();
  assert.equal(body.getAttribute("aria-pressed"), "true");
  assert.deepEqual(heatCellsLit(settings()), ["tease"]);
});

// Grok 4.7 第九輪審查：面板重建後（重開規則、改人物、分頁同步…都會重建），再點第二個尺度格，換掉的是基本格。
test("a rebuilt panel replaces a basic slot, not the already selected scale, when a second scale is picked", () => {
  const first = panel(2, { rating: "explicit" });
  const chipOf = (row, key) => row.querySelector(".skel-pose-scale").querySelectorAll(".skel-chip").find((chip) => chip.dataset.key === key);
  chipOf(first.row, "pose:activity").click();
  const withActivity = first.settings();
  assert.ok(heatCellsLit(withActivity).includes("activity") || withActivity.offGroups.every((k) => k !== "pose:activity"));
  // 用同一份設定新建一個面板（沒有先後紀錄），再點誘惑：活動還在
  const rebuilt = panel(2, withActivity);
  chipOf(rebuilt.row, "pose:tease").click();
  const lit = rebuilt.settings().offGroups;
  assert.ok(!lit.includes("pose:activity") && !lit.includes("pose:tease"), lit.join());
});

// Grok 4.7 第十輪審查：面板開著時調張數、熄掉一格之後，再點尺度格換掉的還是基本格（跟新建面板一樣）。
test("an open panel keeps scales newest after count steps and toggles", () => {
  const chipOf = (row, key) => row.querySelector(".skel-pose-scale").querySelectorAll(".skel-chip").find((chip) => chip.dataset.key === key);
  const lit = (s) => ["activity", "tease", "flash", "sex"].filter((c) => !s.offGroups.includes(`pose:${c}`) && s.counts.pose > 0);
  // 姿勢 2 點活動、點誘惑 → 調到 3 → 點走光：活動、誘惑、走光都在
  const open = panel(2, { rating: "explicit" });
  chipOf(open.row, "pose:activity").click();
  chipOf(open.row, "pose:tease").click();
  open.step(3);
  chipOf(open.row, "pose:flash").click();
  for (const c of ["activity", "tease", "flash"]) assert.ok(!open.settings().offGroups.includes(`pose:${c}`), `${c}: ${open.settings().offGroups}`);
  assert.ok(lit(open.settings()).length >= 3);
});

// GPT Sol 第十四輪審查：這次拿掉的欄位（撤回清掉的尺度格記憶）存檔也拿掉。
test("settings writes drop keys that were removed in this change", () => {
  const stored = { rating: "general", posePickKeys: ["pose:camera"], poseHeatFreeOff: ["pose:activity"] };
  const prev = { rating: "general", posePickKeys: ["pose:camera"], poseHeatFreeOff: ["pose:activity"] };
  const next = { rating: "general" };
  const out = settingsToWrite(stored, prev, next);
  assert.equal("posePickKeys" in out, false);
  assert.equal("poseHeatFreeOff" in out, false);
  // 別的分頁剛寫進去、這邊本來就沒有的欄位不動
  assert.equal(settingsToWrite({ ...stored, other: 1 }, prev, next).other, 1);
});

// Grok 第十八輪審查：別的分頁清掉群組勾選，這邊收到也拿掉（不然一直從群組抽）；存檔不留 undefined 欄位。
test("other-tab settings drop cleared group picks", async () => {
  const { mergeOtherTabSettings } = await import("../web6/tab-sync.js");
  const mine = { rating: "explicit", groups: { pose: ["g1"] }, posePickKeys: ["pose:body"], poseHeatFreeOff: ["pose:activity"] };
  const merged = mergeOtherTabSettings(mine, { rating: "explicit" });
  assert.equal("groups" in merged, false);
  assert.equal("posePickKeys" in merged, false);
  assert.equal("poseHeatFreeOff" in merged, false);
  assert.deepEqual(mergeOtherTabSettings(mine, { rating: "general", groups: { pose: ["g2"] } }).groups, { pose: ["g2"] });
  const out = settingsToWrite({ rating: "explicit", groups: { pose: ["g1"] } }, { rating: "explicit", groups: { pose: ["g1"] } }, { rating: "explicit", groups: undefined });
  assert.equal("groups" in out, false);
});
