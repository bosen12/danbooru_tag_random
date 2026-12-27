// The invalidation contract: state is written at its owner, never rediscovered by :has(body).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
const read = name => readFileSync(new URL('../web6/' + name, import.meta.url), 'utf8');
const app = read('app.js');
const fn = name => {
  const start = app.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' exists');
  return app.slice(start, app.indexOf('\n}', start) + 2);
};
test('wall empty lifecycle updates its own heading state', () => {
  const nodes = { 'wall-empty': {hidden: false}, 'wall-head': {dataset: {}} };
  const ctx = { $: id => nodes[id] };
  vm.createContext(ctx);
  const sync = vm.runInContext(fn('syncWallEmpty') + '\nsyncWallEmpty', ctx);
  for (const hasShots of [false, true, false, true]) {
    sync(hasShots);
    assert.equal(nodes['wall-empty'].hidden, hasShots);
    assert.equal(nodes['wall-head'].dataset.hasShots, String(hasShots));
  }
  assert.equal((app.match(/syncWallEmpty\(/g) || []).length, 8, 'draw/render/remove/restore/cancel and other tabs removing shots all synchronize wall state');
});
test('float lifecycle keeps its existing show and inert states on cached button renders', () => {
  const attrs = node => ({ on: new Set(), toggleAttribute(name, force) { force ? this.on.add(name) : this.on.delete(name); return !!force; }, ...node });
  const float = attrs({ dataset: {key: 'false|0|false|1|1|false|false|'}, childElementCount: 1, inert: true, hidden: false });
  const html = attrs({});
  let locked = false;
  const ctx = { $: () => float, document: { body: {dataset: {}}, documentElement: html }, settings: {n: 1}, generator: {busy: false, pending: 0}, looping: false, comfyHeld: false, drawingRounds: 0, goBarVisible: false, shots: [], pool: new Set(['x']), pickerMQ: {matches: false}, busyNow: () => false, infinite: false, hiresStatusKey: () => '', scrollLocked: () => locked };
  vm.createContext(ctx);
  const render = vm.runInContext(fn('renderGoFloat') + '\nrenderGoFloat', ctx);
  render();
  assert.equal(float.dataset.show, 'true');
  assert.equal(float.inert, false);
  assert.ok(html.on.has('data-go-float'), 'page state lives on <html data-go-float>');
  assert.deepEqual(Object.keys(ctx.document.body.dataset), [], 'float CSS consumes its existing sibling state; overlays own inert changes');
  // 視窗開著（捲動鎖住）：浮動列照樣看得到，但點不到後面的它。
  locked = true;
  render();
  assert.equal(float.dataset.show, 'true');
  assert.equal(float.inert, true);
  locked = false;
  ctx.goBarVisible = true;
  render();
  assert.equal(float.dataset.show, 'false');
  assert.equal(float.inert, true);
  assert.ok(!html.on.has('data-go-float'));
});
test('broad body/html/section relational selectors are absent; local relations remain', () => {
  for (const file of ['styles.css', 'card.css', 'fuse.css']) assert.doesNotMatch(read(file), /\b(?:body|html|section):has\(/, file);
  assert.match(read('styles.css'), /\.switch:has\(input:checked\)/);
  assert.match(read('fuse.css'), /\.trial-face:has\(img\)/);
});

test('room stylesheets do not style the shared model-picker frame by a bare .lg', () => {
  // LoRA／底模／工作流面板的外框是 .lora-modal-inner.lg（models.css）。疊印台卡池圖例以前也叫 .lg，
  // 它的 ::before 在疊印台變成面板格線的第一格，三欄全部錯位。房間自己的 .lg 要限定在自己的容器裡。
  for (const file of ['styles.css', 'card.css', 'fuse.css']) {
    assert.doesNotMatch(read(file), /^\.lg(?![\w-])/m, file);
  }
  assert.match(read('fuse.css'), /\.pool-legend \.lg::before/);
});
