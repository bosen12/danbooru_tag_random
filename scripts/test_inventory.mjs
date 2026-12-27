#!/usr/bin/env node
/** 每一支 scripts/test_* 都要有流程會跑（test.bat、開源版的 run_mochi_tests.py，或分片的那幾支），不然就寫在下面、說明為什麼。
 *  2026-12-28：查到 26 支沒人跑、其中 6 支早就壞了，沒有人知道。 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const once = "加字當時（2026-09～10）的一次性驗收：原始 CSV 只在當時的下載資料夾，裡面的附帶規則 2026-11-29 專案主改掉了";
const NOT_RUN = {
  "test_round2_tags.mjs": once,
  "test_round3_tags.mjs": once,
  "test_round4_tags.mjs": once,
  "test_round5_tags.mjs": once,
  "test_motion_browser.mjs": "跟 2026-09 重構前的動畫逐項比對用的；之後動畫有意改過（2026-11-19 掉幀），不再適用",
  "test_web6_style_browser.mjs": "跟上一個 commit 比樣子：只在「純重構、不准改樣子」時手動跑，平常有意改樣式就會紅",
  "test_engine_parity.py": "要真的 ComfyUI 和顯示卡，手動跑：比內建引擎和 ComfyUI 印出來的圖",
};
const read = (f) => readFileSync(join(DIR, f), "utf8");
const flows = readFileSync(join(DIR, "../test.bat"), "utf8") + read("run_mochi_tests.py") + ["test_loop_shards.mjs", "test_block_shards.mjs", "test_engine_shards.mjs"].map(read).join("");
const all = readdirSync(DIR).filter((f) => /^test_.*\.(mjs|py)$/.test(f));
const lost = all.filter((f) => !flows.includes(f) && !NOT_RUN[f]);
const stale = Object.keys(NOT_RUN).filter((f) => !all.includes(f) || flows.includes(f));
if (lost.length) console.error(`FAIL 沒有流程會跑：加進 test.bat，或在 test_inventory.mjs 寫明為什麼\n  ${lost.join("\n  ")}`);
if (stale.length) console.error(`FAIL test_inventory.mjs 寫著不跑，但已經有人跑或檔案不在了\n  ${stale.join("\n  ")}`);
if (lost.length || stale.length) process.exit(1);
console.log(`ok   ${all.length} 支測試，${Object.keys(NOT_RUN).length} 支寫明不跑，其餘都有流程會跑`);
