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
  step(0);
  assert.equal(row.inert, true);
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
