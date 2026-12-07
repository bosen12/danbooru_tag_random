# danbooru_tag_random（排字匣）

## 授權

本 repo 與 Mochi 的目前程式發布均採 GPLv3（GPL-3.0-only），見 LICENSE 與 NOTICE。兩邊同步新 GPL 貢獻時必須保留作者、版權及 GPL 聲明，不可重新授權為 MIT。先前已公開的 MIT 程式碼保留原有使用權；卡圖、字型與第三方程式庫維持各自授權。

## 墨池（web6）改了，要同步到開源版

`web6/` 另外開源成 **`../danbooru_tag_mochi`**（https://github.com/bosen12/danbooru_tag_mochi，public）。那邊是複製，不會自動跟上。

**以下任何一個有改，commit 前都要同步：**
- `web6/` 底下任何檔
- web6 會載入的 `web/` 共用檔（`engine.js`、`card-art.js`、`rules/*`、`lexicon.json`、`lora.js`…）
- `server.py` 與它 import 的 `card_usage.py`、`data_import.py`、`card_decks.py`、`card_groups.py`、`discord_routes.py`、`negative_prompts.py`、`file_lock.py`、`gen_log.py`、`image_parse.py`、`lora_scan.py`、`recipes.py`、`workflows.py`、`prompt_formats.py`、`config.example.json`
- 卡面／放大模型／姿勢參考／LoRA Manager 的腳本（`scripts/fetch_*.py`、`bake_card_art.py`、`card_jobs.json`、`*-check.bat`…）
- `web/lora.js`、`web/lora.css`、`lora_scan.py`（LoRA／底模面板，所有版面共用）
- `scripts/test_web6_i18n.mjs`
- `desktop/`（桌面版的殼、安裝檔設定、更新）、`scripts/build_desktop.py` 和它的測試 `scripts/test_build_desktop.py`；開場 `web6/ink-intro.js` 和 `scripts/test_ink_intro_browser.mjs`
- `mcp/`（給 AI 用的 MCP 伺服器，載入 `web/engine.js`、`web/trace-copy.js`、`web/card-art.js`、`web6/card-search.js`（字盒同一套搜尋）、`web6/t2s.js`）和它的測試 `scripts/test_mochi_mcp.mjs`
- 詞庫的原料與重做腳本（`web/lexicon_parts/`、`merge_lexicon.py` 和它 import 的模組、`add_zh.py`、`characters.json`、`character_series.json`、`alt_names.json`…，清單在 `sync_mochi.py` 的 `LEXICON_FILES`）。詞庫腳本多讀一個新檔時，`LEXICON_FILES` 和 `scripts/test_lexicon_rebuild.py` 的清單都要補，不然開源版重做不出來

```bash
python scripts/sync_mochi.py --check   # 先看會動哪些檔
python scripts/sync_mochi.py           # 寫過去
cd ../danbooru_tag_mochi
python tests/run.py                    # 開源版自己的測試（核心、伺服器、啟動檔、i18n）；--browser 加跑畫面測試
git diff                               # 看過再 commit、push
```

- 腳本自己爬 web6 用到哪些 `web/` 檔，不必手動列；上游刪掉的檔，那邊也會刪掉。
- 開源版有幾處字樣不一樣（啟動檔叫 `start.bat`、預設埠 8796、卡面從自己的 Release 下載、影片裡的 clone 網址），寫在腳本的 `REWRITES`。印出 **WARN** 代表這邊改到那幾行：去改 `REWRITES`，不要到那邊手改。
- 開源版的 `tests/` 也是從這邊複製的（對照表在 `sync_mochi.py` 的 `TEST_FILES`，例如 `tests/test_engine_release.mjs` ← `scripts/test_mochi_engine.mjs`）：要改那邊的測試，改這邊的來源檔。
- 開源版自己的檔不會被蓋：`README.md`（英文在上、中文在下）、`CLAUDE.md`、`start.bat`、`start.sh`、`.gitignore`、`.gitattributes`、`LICENSE`、`.github/`（CI）。功能改了、README 要跟著改的話，到那邊改。
- **發新的卡面包**（`card-art-vN`）：`python scripts/pack_card_art.py 輸出資料夾 --previous 上一版的縮圖包.zip` 打出縮圖包、原圖包（v7 起；新使用者先抓縮圖就有圖），和只放新增、重畫那些卡的增量包 `card-art-update.zip`（v13 起；有上一版的人只抓這包）。打包前會掃空白的卡面（`scripts/scan_card_art.py`），有就不打包。兩個 repo 的 Release 都要發同樣三個檔，`scripts/fetch_card_art.py` 的 `PACK_VERSION`（完成標記照它命名，忘了換舊使用者會抓不到增量包）、`BASE`、`THUMBS`、`FULL`、`UPDATE`（`from` 寫上一版）跟著換（網址同步時 `REWRITES` 會換）。
- **發桌面版安裝檔**：同步、commit 開源版之後，在開源版跑 `python scripts/build_desktop.py --version vN`（打包的是開源版 HEAD，要先 commit）。產出 `Mochi-vN-windows-setup.exe`、`.sig`、`latest.json`，三個都傳到開源版同一個 Release，那個 Release 要是 Latest：已裝的桌面版讀「最新版 Release 的 latest.json」決定要不要更新。卡面包的 Release 要用 `--latest=false` 發。更新簽章的私鑰在 `~/.tauri/mochi-updater.key`，弄丟就再也發不了已裝的人認得的更新。
- **開場動畫**（`web6/ink-intro.js`）：網頁每次啟動伺服器後第一次打開播一次（伺服器的 `BOOT_ID` 放在 cookie）；桌面版每次開都播（啟動畫面 `desktop/splash` 用同一支，`build.rs` 編譯時複製過去）。自動化的瀏覽器預設不播，測試要看開場設 `localStorage mochi.intro.test=1`。
- 只動到其他版面（web、web1～web5、web7、zipu、game）不用同步。
- **開源版合併了外人的 PR**：同步之前先把那些改動搬回這邊，否則同步會蓋掉。`sync_mochi.py --check` 列出的檔如果不是這邊改的，就是還沒搬回來的。

## 第一次使用的準備（web6）

墨池的第一次準備不寫在 bat 裡：`setup_tasks.py`（伺服器背景執行）＋ `web6/setup-panel.js`（網頁上的進度與詢問）。`start-web6.bat` 只開伺服器。要加新的準備步驟（下載、安裝、要不要問），加在 `setup_tasks.py`，畫面上的字補進 `web6/locales/en.js`，測試在 `scripts/test_setup_tasks.py`。伺服器只有在 `WEB_DIR` 裡有 `setup-panel.js` 時才開這套（其他版面照舊用啟動檔檢查）。

## 英文版（web6）

程式照舊寫中文，`web6/i18n.js` 在畫面畫好後把中文換成 `web6/locales/en.js` 的英文。
- 新增中文文案：`en.js` 補一行。模板裡的使用者內容（牌組、作品、模型名、搜尋字）用 `{0!}` 原樣插入。
- 「先比對畫面上的字再重寫」的程式，比對要用 `t(text)`：英文版畫面上永遠是英文，直接比中文永遠不一樣（會每次重畫、重播動畫）。
- 尺度＝Content level，分級＝Rating。
- 測試：`node scripts/test_web6_i18n.mjs`（快，在 test.bat 裡）；`node scripts/test_web6_i18n_browser.mjs`（掃畫面上漏翻的中文，約 5 分鐘）。

## 詞庫表（danbooru_lexicon.xlsx）

由 `python scripts/export_lexicon_xlsx.py` 從 `web/lexicon.json`、`scripts/characters.json` 產生，不要手改。要先 `pip install openpyxl`（只有產這張表需要，網頁和伺服器不用）。改了詞庫就重跑一次。
