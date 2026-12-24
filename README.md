# 排字匣 · Danbooru case

Created by / 原作者：[bosen12](https://github.com/bosen12) · Code: GPLv3 (`GPL-3.0-only`)

> **English.** Draw a random set of Danbooru tags and send it straight to a local ComfyUI (WAI / Illustrious SDXL).
> Needs Python 3.9+ (standard library only) and ComfyUI (found automatically at `127.0.0.1:8188` or ComfyUI Desktop's `127.0.0.1:8000`).
> Windows: double-click `start-web6.bat` (the card workbench, English or Chinese) and open <http://127.0.0.1:8796>.
> macOS / Linux: `./start.sh`. Card art downloads on first start.
> Just want the card workbench? [danbooru_tag_mochi](https://github.com/bosen12/danbooru_tag_mochi) is that part on its own, with an English README.
> Community: [join the Mochi Discord server](https://discord.gg/UtDK9w3Hw).

> **Sexual imagery of minors is prohibited.** Do not use this software to generate sexual or sexualized images of anyone under 18, or of characters who are or look like minors, fictional ones included. The built-in blocks are a minimum safeguard, not a permission; removing or bypassing them to make such images is misuse.
>
> **禁止生成未成年人的性影像。** 不得用本軟體產生未滿 18 歲者、或是未成年／外觀像未成年的角色（包括虛構角色）的性或性暗示影像。內建的封鎖只是最低限度的防護，不代表沒被擋的就可以；為了產生這類影像而移除或繞過防護，就是濫用。

本機隨機抽一套 Danbooru 標籤，立刻丟進 ComfyUI（WAI / Illustrious）生圖。

社群：[加入墨池的 Discord 伺服器](https://discord.gg/UtDK9w3Hw)（分享作品、問用法、回報問題、許願新牌）。

中文介面以中文牌名顯示；真正送給 Comfy 的 POS 仍是英文 tag。滑鼠停在中文上會顯示英文。

**web6 支援繁體中文與英文。** 首次開啟依瀏覽器的偏好語言順序，選擇第一個支援的中文或英文；中文使用繁體中文，沒有支援的語言時使用英文。頂欄的地球選單可選「自動／繁體中文／English」，手動選擇會記住並套用到墨池、疊印台、卡冊、作品冊和兩支影片。「自動」會恢復依瀏覽器語言選擇。

英文卡牌改用橫排標籤，仍可用中文或英文找牌。切換語言會保留當前選牌、權重與試印種子；送給 ComfyUI 的提示詞、使用者的作品名稱和牌組名稱保持原樣。使用 `start-web6.bat` 啟動，重新整理頁面即可載入新版。

四套版面（原版／暗房／活字樓／抽籤棚）抽牌規則相同，只是排版不同。詞庫和引擎都在 `web/`。

> **成人向。** 這個工具會產生成人內容。詞庫和負向 prompt 會擋 `loli`、`shota`、`teen`、`child`。
> 只在自己的機器上跑，伺服器預設只收 loopback 和 Tailscale 的連線。

## 架構總覽

墨池的 LoRA Manager 安裝與詳情連結補丁會先問「允許／這次不要／不要再問」。
「不要再問」會建立 `.no-lora-manager-fetch`，刪除這個檔案即可恢復詢問。
Windows 的 `start-web6.bat` 尊重事先設定的 `PORT` 與 `HOST`，並要求 Python 3.9 以上。

```mermaid
flowchart LR
  subgraph CLIENT[瀏覽器端]
    UI[四套前端版面<br/>web / web1 / web2 / web3]
    GAME[猜字棚遊戲<br/>game/]
    UI -->|設定、釘選、抽圖| ENGINE
    GAME -->|題目與抽取資料| ENGINE
  end

  subgraph TAGS[詞庫與規則]
    PARTS[分類詞庫<br/>web/lexicon_parts/]
    BUILD[詞庫建置<br/>merge_lexicon.py<br/>→ add_zh.py<br/>→ token_counts.py]
    LEX[生成詞庫<br/>web/lexicon.json]
    PARTS --> BUILD --> LEX
  end

  ENGINE[Tag 抽取引擎<br/>web/engine.js]
  CONFIG[設定<br/>config.json / 環境變數]
  SERVER[API、佇列、預覽<br/>server.py]
  COMFY[ComfyUI<br/>WAI / Illustrious SDXL]
  TG[Telegram<br/>可選通知]
  DC[Discord<br/>可選通知]

  LEX --> ENGINE
  CONFIG --> SERVER
  ENGINE -->|POS + 分級 NEG<br/>+ LoRA 觸發詞| SERVER
  SERVER -->|workflow、checkpoint、LoRA| COMFY
  COMFY -->|SSE 進度、預覽、成品| SERVER
  SERVER -->|結果與狀態| UI
  SERVER -.->|成圖通知| TG
  SERVER -.->|成圖通知| DC

  subgraph VERIFY[品質閘門]
    TEST[test.bat<br/>engine / lexicon / panel / server / audit]
  end
  TEST -.-> ENGINE
  TEST -.-> LEX
  TEST -.-> SERVER

  classDef runtime fill:#e8f1ff,stroke:#3572c6,color:#102a43
  classDef data fill:#fff4d6,stroke:#c58a00,color:#4a3200
  classDef external fill:#e9f7ef,stroke:#2f855a,color:#173b2a
  classDef verify fill:#f4e8ff,stroke:#805ad5,color:#32205f
  class UI,GAME,ENGINE,SERVER,CONFIG runtime
  class PARTS,BUILD,LEX data
  class COMFY,TG,DC external
  class TEST verify
```

實際生圖的執行路徑是「前端設定／釘選 → `engine.js` 抽出 POS → `server.py` 組合
分級負面與 workflow → ComfyUI → 預覽／成品回到前端」。詞庫建置與測試是獨立的
驗證路徑，不會在每次抽圖時重新生成詞庫。

---

## 你需要先有什麼

| | 版本 | 為什麼 |
|---|---|---|
| **Python** | 3.9 以上 | 跑 `server.py`。沒有第三方套件，標準函式庫就夠 |
| **ComfyUI** | 自動找 `127.0.0.1:8188`，或 ComfyUI Desktop 的 `8000` | 真正生圖的是它 |
| **SDXL checkpoint** | 建議 WAI / Illustrious 系列 | 詞庫是照 Danbooru tag 調的 |
| 瀏覽器 | 近三年的 Chrome / Edge / Firefox / Safari | 用到 `:has()`、`popover`、`oklch()` |
| Node.js（選用） | 18 以上 | 只有跑抽牌測試才需要 |

## 五分鐘上手

```bash
git clone https://github.com/bosen12/danbooru_tag_random.git
cd danbooru_tag_random
```

**1. 先把 ComfyUI 開起來**。一般版（8188）和 ComfyUI Desktop（8000）都會自動找到；在別的位址就點頂欄的 Comfy 燈號填網址。

**2. 底模不用先設定。** 預設檔名是作者機器上的；你的 ComfyUI 裡沒有它的話，伺服器會從 ComfyUI 的清單挑一個 Illustrious／SDXL 的，之後在頂欄的模型按鈕換。想固定預設值，就設 `COMFY_CKPT`（或 `config.json` 的 `comfy.ckpt`），名字要跟 ComfyUI 的 `CheckpointLoaderSimple` 下拉選單裡**一模一樣**（含子資料夾）。

Windows：

```bat
set COMFY_CKPT=waiIllustriousSDXL_v170.safetensors
```

macOS / Linux：

```bash
export COMFY_CKPT=waiIllustriousSDXL_v170.safetensors
```

不確定名字？先直接跑第 3 步。checkpoint 對不上時，黑窗會把 ComfyUI 現有的清單印出來。

**3. 開伺服器。**

Windows 可以在檔案總管直接雙擊 `.bat`（不要用記事本打開），會自動找 `py -3` 或 `python` 並開瀏覽器：

| 雙擊這個 | 畫面 | 網址 |
|----------|------|------|
| `start.bat` | 原版詞庫工作臺 | http://127.0.0.1:8787 |
| `start-darkroom.bat` | 暗房：上面放大機井，右邊機盤，下面詞庫 | http://127.0.0.1:8788 |
| `start-typefloor.bat` | 活字樓：抽屜撿字、右邊校樣付印 | http://127.0.0.1:8789 |
| `start-stall.bat` | 抽籤棚：衣繩拍立得、櫃檯抽籤 | http://127.0.0.1:8790 |
| `start-web5.bat` | 中控室：冷色儀表面板、電鈷藍訊號 | http://127.0.0.1:8794 |
| `start-game.bat` | 猜字棚：看圖猜 tag 的遊戲 | http://127.0.0.1:8791 |
| `start-zipu.bat` | 字鋪：揀字排版的牌組構築遊戲，成交就印成一張畫 | http://127.0.0.1:8795 |
| `start-web6.bat` | 墨池：排字匣的卡牌版，把字拖進合成池、引擎抽牌補齊；旁邊的疊印台（`/fuse.html`）把牌照花色疊進六列卡池，看引擎補了什麼再付印 | http://127.0.0.1:8796 |
| `start_lora_manager.bat` | LoRA Manager（獨立埠，從 flux2klein 啟動） | http://127.0.0.1:7861/loras |

macOS / Linux 用 `./start.sh`（開墨池，埠 8796；要別的版面就 `WEB_DIR=web PORT=8787 ./start.sh`）。任何系統也都可以直接跑：

```bash
python3 server.py
```

然後開 <http://127.0.0.1:8787>。要換版面就加 `WEB_DIR`：

```bash
WEB_DIR=web1 PORT=8788 python3 server.py
```

視窗不要關。改過程式後請 **Ctrl+F5**。

**4. 卡牌插畫會自己下載。** 插畫（墨池、疊印台、排字匣的卡牌模式用的）不在 git 裡，放在 GitHub Release
[`card-art-v5`](https://github.com/bosen12/danbooru_tag_random/releases/tag/card-art-v5)（全年齡 1963 個檔，約 101MB；舊版本用的 `card-art-v1`～`v4` 還在）。
下載會切成 16 段、同時開 6 條連線（GitHub 的 release 伺服器單一連線很慢），斷了下次會接著抓。
第一次啟動發現沒有插畫時會自動下載、驗 SHA-256、解壓到 `web/cards/`：

- **`start-web6.bat`（墨池）啟動一次就全部做完**：卡面下載、ComfyUI 的 LoRA Manager、放大模型、姿勢參考、烘焙卡面都由伺服器在背景做（`setup_tasks.py`），網頁左下角的面板顯示進度、先問要不要安裝／修補 LoRA Manager、裝姿勢參考和烘成人卡面，裝進 ComfyUI 的東西要重開時給一顆「重開 ComfyUI」（透過 ComfyUI-Manager）。ComfyUI 還沒開就等它，一開就接著做，不用再跑一次 bat。卡面下載完接著烘全年齡缺的。過程記在 `data/setup.log`。
- 其他版面的 `start.bat` 等啟動檔照舊：另開一個縮小的「card art download」視窗去抓，網頁照常先開（先是字的佔位牌），視窗說 Done 之後重新整理就有圖。
- 直接跑 `python3 server.py` 的（macOS / Linux）由伺服器在背景抓，黑窗會印進度。
- 已經有的圖一張都不覆蓋（唯一的例外：上一版公開包放的、之後重畫過、而且你沒自己重烘過的卡，會換成新畫的）；沒網路就維持佔位牌，下次啟動再試。不想抓：`NO_CARD_FETCH=1`。也可以手動跑 `python3 scripts/fetch_card_art.py`。
- 已經有的卡（自己烘的或上一版下載的）照現在詞庫的卡面清單逐張對：都在就不下載，只缺幾張才去抓。
- 發新版的卡圖包：`python3 scripts/pack_card_art.py 輸出資料夾 --previous 上一版的縮圖包.zip`，會打出縮圖包、原圖包兩個 zip（新使用者先抓 30 MB 的縮圖就有圖），把印出來的大小、SHA-256、張數貼進 `scripts/fetch_card_art.py` 的 `THUMBS`、`FULL`，`BASE` 換成新的 tag。兩個 repo 的 Release 都要發同樣的兩個檔。
- 敏感、色情分級的卡面不公開。ComfyUI 開著時，Windows 的 `start.bat` 會在縮小視窗自動烘還沒有的卡，以及提示詞已經改過的卡。已經烤好、提示詞沒變的不會重烘。不想自動烘：設 `NO_CARD_BAKE=1`，或在專案根目錄放一個 `.no-card-bake` 檔。也可以手動跑 `python3 scripts/bake_card_art.py`。

**5. ComfyUI 的 LoRA Manager、放大模型、姿勢參考、修臉。** 墨池在網頁上做（見上一步）；其他版面的啟動檔檢查這些，都裝進你的 ComfyUI：

- [ComfyUI LoRA Manager](https://github.com/willmiao/ComfyUI-Lora-Manager)（custom node）：LoRA 面板的清單、預覽圖、Civitai 觸發詞、底模面板的名稱和預覽圖都從它來。**墨池會先問你要不要裝**（其他版面的啟動檔照舊自動檢查、安裝）：同意後 git clone 進 `custom_nodes`，再用 ComfyUI 自己的 Python 裝它要的套件，裝完要**重開一次 ComfyUI**。每個有 LoRA 面板的啟動檔都會檢查；只動這台電腦上的 ComfyUI。不要：`NO_LORA_MANAGER_FETCH=1`。

- Hires 放大模型 `RealESRGAN_x4plus_anime_6B`（約 18MB）：沒有就在縮小視窗下載到 `models/upscale_models`。不要：`NO_UPSCALE_FETCH=1`。
- 姿勢參考（`comfyui_controlnet_aux` 節點＋Illustrious OpenPose ControlNet，約 2.5GB，會用 ComfyUI 自己的 Python 裝節點需要的套件）：選用，**會先問**——Y 裝、N 這次不要（20 秒沒回答也是）、A 永遠不問（放一個 `.no-pose-fetch` 檔，刪掉就會再問）。裝完要重開一次 ComfyUI。不要：`NO_POSE_FETCH=1`。
- 修臉（只有墨池：Impact Pack＋Impact Subpack 節點、`face_yolov8m.pt` 臉部偵測模型、SAM `sam_vit_b`，約 425MB；有 SAM 只重畫臉的形狀，瀏海、髮飾不跟著變）：選用，墨池的第一次準備面板**會先問**——安裝、這次不要、不要再問（放一個 `.no-face-fetch` 檔，刪掉就會再問）。裝完要重開一次 ComfyUI，成品下 Hires 旁邊就有「修臉」。不要：`NO_FACE_FETCH=1`。
- macOS / Linux 手動跑 `python3 scripts/fetch_lora_manager.py`、`python3 scripts/fetch_upscale_model.py`、`python3 scripts/fetch_pose_assets.py`、`python3 scripts/fetch_face_detailer.py`。

## 設定

**一般人不需要 `config.json`。** ComfyUI 位址點頂欄的 Comfy 燈號改；LoRA、底模的資料夾在 LoRA／底模面板的「**偏好路徑**」選（點 ComfyUI 回報的資料夾、貼上路徑，或按「選資料夾…」跳出資料夾視窗），只列那個資料夾底下的，存在 `data/settings.json`，比 `config.json` 優先。下面的 `config.json` 是給進階設定（埠號、逾時…）和舊的設定方式用的。

```bash
cp config.example.json config.json
```

然後把 `config.json` 裡的路徑改成你自己的。`config.json` 已經 gitignore，不會被推出去；
`config.example.json` 才是版控裡的範本。每一項留空就退回內建預設值。

新 clone 通常只要 ComfyUI 開著（8188 或 Desktop 的 8000 會自動找到）。底模清單改問 ComfyUI，不必填安裝路徑。畫面右上「Comfy…」或「工作流」可改網址、匯入自己的 API workflow。

若清單仍對不上，再改：

| `config.json` 的位置 | 說明 |
|---|---|
| `comfy.ckpt` | 內建 workflow 的預設底模檔名，要跟 ComfyUI 選單裡的字**一模一樣** |
| `paths.loraRoot` | LoRA 收藏根目錄。ComfyUI 有 LoRA Manager 時用不到，見下面 |

### LoRA 清單從哪來

依序：

1. **ComfyUI 的 LoRA Manager**（墨池準備面板可選擇安裝）：它掃 ComfyUI 的每個 loras 資料夾（含 `extra_model_paths`），名稱、預覽圖、Civitai 觸發詞、底模都有。預覽圖由本伺服器轉送，手機走 Tailscale 也看得到。面板上的「詳情」在 LoRA Manager **直接打開那一個 LoRA** 的詳情視窗（`/loras?open=資料夾/檔名`），「用 LoRA Manager 管理」開它的清單頁。上游的 LoRA Manager 不吃網址參數，所以 `scripts/fetch_lora_manager.py --patch` 在它的 `static/js/loras.js` 補一小段（跟 flux2klein 那份獨立版的改法一樣；不必重開 ComfyUI）。LoRA Manager 更新會蓋掉，墨池每次開機會先檢查、取得同意再補（其他版面啟動檔仍按原流程）；它的檔案改得跟預期不一樣時就不動，「詳情」退回開清單頁。手機（Tailscale）上這些連結指向這台電腦的 ComfyUI，所以 ComfyUI 要用 `--listen` 開才點得開；伺服器會先試連，連不到就把 LoRA Manager 的連結藏起來、「詳情」改開 Civitai（預覽圖由本伺服器轉送，照樣看得到）。
2. 沒有 LoRA Manager、但填了 `loraRoot`：自己掃那個資料夾，讀每個檔旁邊的 `.metadata.json` 和預覽圖。
3. 都沒有：**問 ComfyUI 要清單**，能選、能送進 workflow，但沒有預覽圖和觸發詞。

`loraFolders` 有填的話，不管從哪來都只列那幾個分類（第一層資料夾）。清單為什麼是空的、或為什麼沒有預覽圖，畫面上會直接講。底模面板也一樣：名稱和預覽圖先看 LoRA Manager，再看 `checkpointDir`。

`comfy.checkpointDir` 沒填 → 底模預覽圖沒有，清單仍問 ComfyUI。生圖本身不受影響。
它指的是 `checkpointPrefix` 那一層（例如 `…\models\checkpoints\illurtrious`）；填成整個 `…\models\checkpoints` 也行，伺服器會自動接上 prefix 子資料夾。

**從舊版升級：** `config.json` 不進版控，換新資料夾或重新 clone 時它不會跟過來——把舊的 `config.json` 直接複製到新版專案根目錄就好，欄位名稱沒變。
沒有它，LoRA 就只剩 ComfyUI 給的檔名、沒有預覽圖和觸發詞。開機黑窗的 `設定檔`、`loras`、`ckptdir` 三行會說讀到了什麼、哪個路徑不存在。

### 用自己的 ComfyUI workflow

預設仍是專案內建的 Illustrious 流程。要改用自己的圖：

1. 打開頂欄的「工作流」，把 **ComfyUI 用那套工作流畫的任何一張 PNG** 拖進面板（圖裡就存著工作流）。
   也可以用 ComfyUI 的 **檔案 → 匯出工作流 (API)** 存 JSON 再拖進來。
2. 正向提示詞寫進哪個節點會自動猜（取樣器的 positive 那一個），猜不到再點一下指定。
3. 面板的「種子、尺寸、底模」一區說明排字匣會改什麼：
   - 種子：每個取樣器都換（KSamplerAdvanced 的 noise_seed、兩段式 Hires、從 Primitive 接的種子都算），作品冊記的種子就是實際用的。
   - 尺寸：有 EmptyLatentImage／EmptySD3LatentImage 就照規則裡的尺寸。
   - 底模：預設保留工作流自己的（頂欄的底模名稱會劃掉）；按「用頂欄選的」改成跟著頂欄。
4. LoRA 面板選的 LoRA：工作流沒有 LoRA 節點、或沒有指定要改哪個，就自動接在底模後面，工作流自己的 LoRA 照留。
5. 出圖時只改上面這些，存著的原始工作流不會被改。

只存了編輯器格式（有 `nodes` / `links`）的 JSON 不能直接用，請改拖 PNG 或匯出 API 格式。複雜圖（ControlNet、upscale、custom nodes）只要不刪 node，都可以只注入 prompt。

其他常用的：`comfy.api`（ComfyUI 位置，畫面也可以改）、`comfy.checkpointDir`（只給底模預覽圖）、
`server.port` / `server.host` / `server.allowNet`、`paths.webDir`（版面 `web`／`web1`／`web2`／`web3`）、
`client.streamIdleMs`（Comfy 靜默多久就放棄該張；**慢顯卡例如 AMD ROCm 建議調大**，見〈跑到一半自己停〉）、`output.keep`（ComfyUI 的 output/danbooru_case 只留最近幾張，預設 200，舊的移到資源回收筒；收進作品冊的另有一份；0 不清）。

環境變數仍然可用，而且**優先於 `config.json`**，所以既有的啟動腳本不會壞：

| 環境變數 | 預設 | 說明 |
|----------|------|------|
| `COMFY_CKPT` | `illurtrious\waiIllustriousSDXL_v170.safetensors` | **新 clone 一定要改。** 要跟 ComfyUI 選單裡的字一樣 |
| `COMFY_API` | 自動找 8188、8000 | ComfyUI 位置 |
| `WEB_DIR` | `web` | 版面：`web`／`web1`／`web2`／`web3`／`web5`／`web6`／`zipu` |
| `PORT` | `8787` | |
| `HOST` | `127.0.0.1`（`start*.bat` 設成 `0.0.0.0`） | |
| `ALLOW_NET` | `127.0.0.0/8,100.64.0.0/10` | 逗號分隔 CIDR。家用網要開要自己加 |
| `ALLOW_HOST` | 空 | 用自己的網域（反向代理）開才要填，逗號分隔，可以寫 `*.example.com`。IP、電腦名、`*.ts.net`、`*.local` 不用填（`config.json` 是 `server.allowHost`） |
| `LORA_ROOT` | `E:\Comfyui\loras` | LoRA 收藏根目錄。底下要有 `style`／`Character`／`HENTAI`／`illus` |

Telegram 的 bot token **不走環境變數**，在畫面右上角的齒輪面板填，存進 `.secrets/telegram.json`（已 gitignore）。見下面〈送到 Telegram 頻道〉。

五套版面都有「選 LoRA」大面板（兩格、分類／搜尋／觸發詞／強度），跟 flux2klein 暗房同一套。生圖時會把勾到的觸發詞拼進 POS，並在 workflow 插入 `LoraLoader`。

ComfyUI LoRA Manager 是另一個專案（GPLv3），不隨本 repo 發布：啟動檔把它裝進**你的** ComfyUI，不隨本專案散布。
舊的獨立版 LoRA Manager（埠 7861，`start_lora_manager.bat` 從 flux2klein 啟動）還能用它的「送到 workflow」把 LoRA 推進開著的分頁。

`server.py` 會讀 `config.json`（環境變數優先）。換 checkpoint／換埠也可以只靠上面這張表，不改程式。

生圖參數（`steps` 25、`cfg` 6.5、`euler_ancestral`）寫死在 `server.py` 上方的常數，要改就改那裡。

負向 prompt 寫在 `web/lexicon.json` 的 `negative`（來源是 `scripts/merge_lexicon.py`）。詞庫載入失敗時 `server.py` 才用內建後備字串。

即時預覽需要 Comfy 開著 latent 預覽（Preview method：Latent2RGB 或 TAESD）。

## 生圖種子（每個版面都有）

「一次幾張」下面（墨池在「抽並生圖」下面、疊印台在「付印」下面、字鋪和猜字棚在開始畫面）有一組**生圖種子**：

- **隨機**（預設）：每張一顆新的種子，跟以前一樣。
- **固定**：填一個數字（0 到 9007199254740991），或按「固定」／骰子自動給一顆。打數字就直接切到固定。
  一次好幾張、無限抽，**每張都用同一顆**。

固定的只是送給 ComfyUI 的那顆（KSampler 的雜訊）；**抽牌照樣每張隨機**，所以固定之後是「同一種雜訊、不同的 POS」，
拿來比較內容換了之後圖差在哪。成品上的 `seed 數字` 可以點，點了就把那顆設成固定。
設定記在每個版面自己的瀏覽器裡；墨池和疊印台是同一個網站，所以共用。程式在 `web/seed-control.js`。

## 字鋪（牌組構築遊戲）

`start-zipu.bat`（或 `啟動-字鋪.bat`），開 <http://127.0.0.1:8795>。

每個字是一張牌，一行 POS 就是一手牌。客人上門下委託，你從字盒揀字排進手盒付印：
四種花色（長相、服裝、姿勢、場景）湊齊是全版，同類的字會撞字燒掉，東西配得上地方有呼應，
三張出自同一個古代是同代。分數到了就成交，那一單最好的一版會送去 ComfyUI 印成一張作品。
ComfyUI 沒開也能玩，作品會排隊等印刷機。

規則全部讀詞庫（互斥、時代、implies、情境表、運動組合、CLIP token 數），沒有另抄一份；
牌池只收全年齡的字。卡面插畫要先用自己的底模烘焙一次（不進版控，沒烘焙的牌用鉛字版卡面）：

```bash
python scripts/bake_card_art.py                  # 整本詞庫的卡面，約 1370 張，已有的跳過
python scripts/bake_card_art.py --rating general # 只烤全年齡（字鋪只用得到這些，約 1060 張）
python scripts/bake_card_art.py --extras         # 字鋪的道具、客人、背景
```

**第一次啟動不用自己打指令。** `start.bat`、`start-web6.bat`、`start-zipu.bat`（和對應的 `啟動-*.bat`）開網頁之前會先檢查卡面：
缺圖而且本機 ComfyUI 開著，就問要不要烤（1＝只烤全年齡、2＝全部分級、3＝這次不要、4＝以後都不要問），20 秒沒回答就選 1。
烤圖在另一個縮小的視窗跑，網頁照常開，烤好的牌重新整理就看得到；關掉那個視窗就停，已經烤好的會留著，下次啟動接著烤。
ComfyUI 沒開就只提醒一句，牌先用字形當封面。不想被問：選 4（會建一個 `.no-card-bake`），或啟動前 `set NO_CARD_BAKE=1`。
沒裝 node 也能烤：清單在 `scripts/card_jobs.json`（改了詞庫或 `web/card-art.js` 要跑 `node scripts/card_art.mjs --write` 重寫，
`test_card_art.mjs` 會抓沒重寫的情況）。

卡面放在共用的 `web/cards/`，字鋪、墨池、排字匣的卡牌模式吃同一份。
每張卡另外有一張 200px 的縮圖（`web/cards/thumb/`），字盒、牌堆這些小格子由瀏覽器自己挑縮圖（約 9KB，原圖約 36KB）；
manifest 裡還記了內容雜湊 `v`，網址接上 `?v=` 之後伺服器就整年快取，重烤內容變了網址才換。
網頁本身也一樣：伺服器送出 HTML 時，把每個房間自己的 `.js`／`.css` 換成帶內容雜湊的網址，模組之間的 `import` 用 import map
對到同一個網址（`server.py` 的 `versioned_html`）。重新整理時瀏覽器直接用快取、不必一支一支回來問，走 Tailscale 時差最多；
檔案一改雜湊就換，HTML 本身每次都會回來問，不會拿到舊程式。第三方的 `vendor/`（three.js）不動。
新烤的卡兩樣都會有；**縮圖出現之前就烤好的卡**跑一次 `python scripts/make_card_thumbs.py` 補上（縮圖要 ffmpeg，雜湊不用），
沒補也能用，只是小格子拿原圖。
墨池（web6）的牌面另外用一排細縮圖（`web/cards/mini/160|240|320/`，`scripts/card_thumbnails.py`）：照牌實際畫出來的寬 × DPR
挑來源寬約 1.2～2 倍的那張（`web6/card-images.js`）——Chromium 縮小超過 2 倍時線條會出鋸齒，桌機 91px 的牌拿 200px 縮圖、
合成池拿 480px 原圖都是這樣。新烤的卡有 ffmpeg 就會一起做；舊卡跑 `python scripts/make_card_thumbs.py --mini-only` 補，
沒有或過期（原圖重烤過）就照舊用上面的縮圖／原圖。`python scripts/test_card_thumbnails.py`、`node scripts/test_web6_card_images.mjs` 守著。
每張照自己的分級送負面詞；
loli、shota 永遠不畫（`web/card-art.js` 的 `HARD_BANNED`）。有人的牌都標 adult，負面詞另外擋 loli／child／aged down；兩個人以上的牌（2girls、kabedon…）底模很愛把其中一個畫成小孩，所以再補 mature female／male、負面擋 family／height difference。`node scripts/test_card_art.mjs` 守著這些規則。

設計與平衡的細節在 [`zipu/DESIGN.md`](zipu/DESIGN.md)。`node scripts/test_zipu.mjs` 驗規則，
`node scripts/sim_zipu.mjs` 用機器人跑整局看難度。

## 墨池（排字匣的卡牌版）

`start-web6.bat`（或 `啟動-墨池.bat`），開 <http://127.0.0.1:8796>。

跟排字匣同一顆引擎、同一本詞庫、同一套分級與互斥，只是每個字都是一張有插畫的牌：

- **左邊字盒**：依花色（人、容、衣、姿、景、風）和小分類翻牌，搜尋中英文都可以。點一下或拖進合成池。
- **合成池**：放進去的牌每張圖都一定有（等於排字匣的釘選）；剩下的格子由引擎抽牌補齊。
  下面是規則（尺度、時代、誰、情境、尺寸），跟排字匣的左欄是同一組設定。
- **一次幾張、無限抽、同一個人、只抽牌、抽並生圖**；LoRA、底模、工作流跟排字匣共用同一個面板。
- **成品牆**：每張圖底下收著「牌 · N」，展開是這張用了哪些牌 —— 你放進池子的、引擎抽到的分開擺。
  成品上的牌拖回合成池＝釘選，拖到右下角的廢字簍＝封鎖。只抽牌沒有圖的那張預設展開。
- 廢字簍：點右下角的簍子，旁邊浮出面板（不擋畫面）。開著的時候點字盒的牌就一張張丟進去、再點一次撿回來；點面板裡的牌也是撿回來，也可以拖進拖出。Esc 或「完成」收起，「全部撿回來」可以按 Z 復原。
- 滑鼠停在任何一張牌上，旁邊會浮出放大牌（插畫、英文 tag、分類、跟誰互斥）。
- 找牌：`/` 跳到搜尋框，打字時第一張牌右下角出現一顆「Enter」—— 按 Enter 就放進合成池，字會全選著，直接打下一張。
  ↓ 走進字盒、方向鍵在牌之間移動，第一排再 ↑ 回到搜尋框。注音、倉頡選字時按的 Enter 不算。
- 清空合成池有五秒可以「復原」；清空時偏好卡牌回到手上，其他的收成一疊回字盒，復原時照原路飛回來。

### 安裝成 App、Windows 免安裝包

- **安裝成 App（PWA）**：Chrome、Edge 認定可以安裝時，頂欄「社群」旁邊出現「安裝成 App」（`web6/install-app.js`），裝好後墨池有自己的視窗、桌面圖示，右鍵圖示可直接開疊印台、卡冊、作品冊、解析池（`web6/manifest.json` 的 shortcuts）。已經是 App 視窗開的不出現那顆鈕。
- **Windows 免安裝包**：`python scripts/build_portable.py --repo ../danbooru_tag_mochi` 把開源版已提交的檔、官方免安裝 Python（3.12）和 Pillow 壓成一個 zip，打包時用包裡的 Python 開一次伺服器確認起得來，印出大小和 SHA-256。開源版的 `start.bat` 看到旁邊有 `python\python.exe` 就先用它，使用者不必先裝 Python。

### 介紹頁、社群

<http://127.0.0.1:8796/about.html>：一頁看完的墨池介紹（真的牌扇形攤開、五個房間、三步開始），附 [Discord](https://discord.gg/UtDK9w3Hw) 和 [GitHub](https://github.com/bosen12/danbooru_tag_mochi) 連結。
頂欄「社群」打開加入 Discord 的小視窗（邀請連結可以複製）；第一次來墨池會先問一次要不要加入，關掉之後才冒出導覽的邀請卡。
每個房間的導覽結尾前一步、使用教學影片的片尾，都會指到頂欄的「社群」。連結寫在 `web6/community.js`。

### 介紹影片

<http://127.0.0.1:8796/intro.html>（墨池右上角「介紹影片」）：**三分鐘完整版**，排字匣、墨池、疊印台一次看完。
開場和結尾是 three.js 的星河：整本詞庫有插畫的牌（最多 640 張）炸開成六條旋臂（一種花色一條），結尾攤成一整面牌牆再捲回標題。
中間除了排字匣（看中文送英文、互斥、附帶、一鍵抽整組）、墨池（合成池、送 ComfyUI 即時預覽）、疊印台（六層、影子、四張試印、付印、晾紙繩），
還有時代過濾、三段分級（牌數當場從詞庫算）、「牌 · N」攤開、無限抽的八格牆、Hires、找牌與拖曳、偏好卡牌、清版與撤回，
以及固定種子、自己的工作流與 LoRA、手機走 Tailscale 斷線接回、Telegram／Discord 推送、分頁標題報進度、本機開源的快剪。
開頭的畫面也能切到 **使用教學**（`tutorial.html`，四分半鐘）：墨池與疊印台每個功能怎麼操作 —— 放牌三法、規則與時代、抽牌與生圖、成品牆與廢字簍、偏好卡牌；疊印台的六層、影子、相剋、四張試印、付印、晾紙繩、撤回與清版。游標一步一步點給你看，牌會被誰帶上來、擠掉誰、抽到什麼都是真引擎算的。輸出影片檔加 `--page tutorial.html`（預設存成「墨池疊印台-使用教學-1080p60.mp4」）。配樂是同一套合成器（`web6/synth-engine.js`、`web6/tutorial-score.js`，112 BPM）。

畫面和配樂都是那一頁即時產生的 —— 牌是真的牌（真的插畫）、提示詞是引擎用固定種子真的抽的、疊印台的層與附帶是 `fuse-bed.js` 真的算的；
配樂（`web6/film-score.js`）是 Web Audio 現場合成的 128 BPM 電子曲（D 小調，sidechain、supersaw 主旋律、落鼓段），畫面跟著音樂的時鐘走，
轉場、甩鏡、牌落地都踩在拍子上，拖時間軸、暫停都不會錯拍。兩分鐘版的場景是加速 4/3 倍接進來的：舊的一小節 2.5 秒正好是新的一小節。
程式：`film.js`（時間軸與場景）、`film-gl.js`（星河）、`film-kit.js`（曲線、鏡頭軌道）、`film.css`。
空白鍵暫停、←→ 快轉五秒、F 全螢幕、M 靜音；網址加 `?t=秒` 從那裡開始。
輸出成影片檔（1080p60 .mp4，一格一格精準算、配樂離線合成，不是螢幕錄影；要 ffmpeg，墨池伺服器開著）：
`node scripts/export_intro_video.mjs 輸出.mp4`（預設存到桌面，三分鐘版約 15 分鐘）。影片裡的成品圖是 ComfyUI 真的畫的，
重畫用 `node scripts/render_intro_art.mjs`。

### 偏好卡牌（墨池、卡冊一份，疊印台一份）

墨池「只抽牌」左邊、疊印台「撤回」左邊的「偏好卡牌」：長期常用的牌，不限張數，攤在視窗底部的托盤上（擺不下先疊；超過 15 張就不疊，擺不下就平平一排、左右捲）。
托盤上的牌就是字盒那一張（同樣大小、同樣的樣子）。墨池和卡冊共用一份，疊印台另存一份，互不影響。
卡冊牌上的「＋」把牌直接送去墨池的合成池（頂欄墨池旁邊標「+N」），人留在卡冊繼續挑；展開卡冊底下的偏好卡牌時，點牌就收進那一排。

- **加牌**：把字盒的牌拖到托盤（放在哪就插在哪，拖的時候會先空出那一格）；或按托盤上的「＋ 挑牌」再點字盒的牌
  （再點一次拿掉）；疊印台牌的選單、墨池的牌詳情也有「加入偏好卡牌」。字盒裡在手牌的牌右上角蓋一個「手」。
- **出牌**：點托盤上的牌，或拖進合成池／卡池。已經在池裡的不擺在托盤上（十張裡有三張在池裡，托盤只擺七張）。
- **拿掉**：指到牌右上角的 ×（觸控螢幕一直都在），或拖回字盒、按 Delete；拿掉後的提示可以「復原」。
- **排順序**：在托盤裡拖，或鍵盤 Shift＋←→。鍵盤：托盤只佔一個 Tab 停點，←→ 在牌之間走，Enter 出牌。
- **收起**：點標頭收成一顆「偏好卡牌 7」的標籤；開關狀態也記著。托盤開著時頁面底下會墊出它的高度，不蓋住內容；
  手機上角落的廢字簍、「卡池」標籤會讓到托盤上面。
- **回到手上**：從池裡拿下來、被別張擠掉、清版時，偏好卡牌飛回托盤上它那一格（托盤收著就收進標籤），不回字盒；
  撤回清版時再從手上打出去。

手機上長按 0.3 秒才開始拖，免得捲動時誤拖。封鎖、設定、最近 60 張成品存在瀏覽器裡（沒有期限，清掉網站資料才會不見）；合成池不存，重新整理就是空的。

從別台裝置（Mac 走 Tailscale、手機）生圖時網路斷一下不會丟圖：伺服器把那張留 30 秒（`GEN_REATTACH_SEC`），
墨池和疊印台會自動接回去；畫到一半重新整理頁面也會接回來。按「停」才真的取消（排隊中的也從 ComfyUI 佇列拿掉）。
其他房間照舊：連線一斷就中斷。
生圖時切到別的分頁，分頁標題會顯示進度（「40% · 墨池」），印好或印壞也寫在標題上，切回來就恢復。

### 自製牌（卡冊的「自製」花色）

把常用的幾張牌（可以調權重）加上詞庫沒有的字，包成一張自己的牌。卡冊花色最後一格「自製」→「＋ 新增自製牌」，
或從墨池、疊印台成品的「做成自製牌」、作品冊的「做成自製牌」、牌組面板的「存成自製牌」帶著內容過來。

- **兩種編輯方式**（改的是同一張，隨時切換）：「挑牌」就是字盒——花色、細分類（角色頁有性別、系列）、搜尋、滑鼠停著的放大卡都一樣，
  照這張選的分級收牌（選高一級看得到更多），Enter 加第一張，字盒沒有的字一鍵當詞庫外的字加進來；「貼提示詞」整串貼上，
  詞庫有的自動變成牌、對不到的放進「詞庫外」，`(tag:1.2)` 的權重會讀進來，拼法很像的會問「是不是 blonde hair？」。
- **每張牌**可以調權重（0.5～1.5）、拿掉；重複（別張已經會帶出它）、同一格只會留一個的，籤上直接標出來。最多 20 張牌、12 個詞庫外的字。
- **分級**：全年齡／敏感／色情三選一，不能低於裡面分級最高的那張牌（例如放了爆乳就至少是敏感）。
- **兩段提示詞**：「填入」是真的送去生圖的；「卡面」只拿來烤這張牌的插畫（預設照卡面規則自動產生，補作品名、adult、
  分級尾巴；可以手動改，改過就不再自動覆蓋，旁邊有「從填入重新產生」）。
- **卡面**：「烤卡面預覽」照卡面提示詞和種子（可以自己填，留空隨機）烤一張預覽；按「存檔」才換上，沒存就丟掉。
  ComfyUI 沒開也能存，卡面先用裡面幾張牌的插畫拼成扇形。
- **用起來**：墨池、疊印台字盒的「自製」分頁、偏好卡牌都找得到。引擎眼中它就是裡面那幾張牌（照樣補其他段、照樣檢查互斥），
  詞庫外的字接在提示詞裡（人數那幾個字後面）。墨池的合成池裡它是一格，點開可以「拆開」成一張張的牌；拿出時裡面的牌一起走。
  引擎隨機抽牌不會抽到自製牌。
- **分享**：詳情的「複製分享碼」是一行 `mochi-card:` 開頭的文字，貼到 Discord；對方在卡冊「自製」按「貼上分享碼」就拿到同一張（不含卡面圖）。
- **封鎖**：未成年相關的字、名單上禁用的角色，貼進來就擋掉，伺服器存檔、烤卡面時再擋一次。詞庫外的字沒辦法判斷分級或認出角色，
  請自己確定沒問題。
- **存在哪**：伺服器那台電腦的 `data/custom_cards.json`，卡面在 `data/custom_cards/art/`（預覽暫存在 `drafts/`，一天後清掉）。
  手機、電腦共用一份，不進 git。

### 疊印台（墨池旁邊的另一張桌子）

墨池右上角的「疊印台 →」，或直接開 <http://127.0.0.1:8796/fuse.html>。

一張牌是一層墨。中間的**卡池**照花色分成六列套版（罩色、姿勢、服裝、長相、人物、底色）：
你放的牌是實牌，同一列後面排著灰色的影子 —— 選中的那張試印裡引擎替你補的牌。整個卡池就是那一張圖的配方，
每一張都能點、能拖。右欄上面是那張試印印出來的成品（還沒印就是空白的紙），下面是四張試印和付印。

- **放牌**：字盒點一下，或拖進卡池。牌自己落進它花色那一列；同一格只留一張、時代對不上、附帶，
  都是 engine 的 `applyPin` 決定的，換下來的那張會說為什麼，旁邊有「換回」。拖回字盒就拿掉。
- **影子**：引擎補的牌。點一下看它是哪張試印補的、按「收下這張」；或直接拖進卡池。一列超過四張會收成「+N」，點開看全部。
- **看關係**：卡池右邊的留白畫校對記號 —— 附帶（誰帶誰上來）、呼應（活動配地點）、相剋（晝夜、室內外…），
  線沿著列與列之間的空隙走，不壓到牌。指著一張牌，它的線會亮起來、另一端那張描一圈。
- **試印**：四張同一批種子的 engine 抽牌，每疊一張就重抽一次（一次約 25ms），所以看得到加了這張之後引擎補的牌怎麼變。
  每張牌角落四個小點是它在四張試印裡有沒有真的進 POS；都沒進就蓋斜線，點開會說原因。
  換一張試印（點它，或按 `1`–`4`），卡池裡的影子就換成那一張補的。「換一批」換種子。
- **付印**：挑一張試印按付印才送 ComfyUI。印製中右欄上方看得到預覽和進度，印好的成品由上往下顯影，點它看大圖；
  同一張也夾到上面的晾紙繩，點它可以回到那一版（牌、種子、挑的那張都回來）。ComfyUI 沒開、印壞了都不會動到卡池裡的牌。
- 撤回（Z）、清版、把這一版放進墨池的合成池；規則和廢字簍跟墨池工作臺共用。
  清版時偏好卡牌先回到手上，其他的收成一疊回字盒；撤回清版是反過來（偏好卡牌從托盤打出去、其他的從字盒飛回來）。
- 晾紙繩：滑鼠停在作品上會浮出一張大的；滑鼠滾輪上下滾就能左右捲，還有作品的那一頭會淡出。
- 成品在畫面上顯示的是 webp 小檔（約原圖的 1/12，伺服器請 ComfyUI 轉好後存在 `data/webp-cache/`），
  「開原圖」才拿原本的 PNG。新印的成品網址帶內容指紋（`&h=`），瀏覽器整年快取、重新整理不必再回伺服器問。
- 鍵盤：`/` 找牌（打字時 Enter 直接放上第一張、↓ 走進字盒）、方向鍵在字盒和卡池裡走、Enter 放上／看選項、Delete 拿掉、
  `1`–`4` 換試印、`R` 換一批、`G` 付印（跟墨池一樣，G 會生圖）。聲音可以關。
- 手機上牌的選單兩邊都放不下時開在牌的下面（或上面），不會蓋住那張牌。
- 手機：卡池在最上面；捲到字盒時角落會留一顆「卡池」，點的牌會飛進去，點它回到卡池，也可以把牌拖到它上面。
- 跟著視窗大小走：寬螢幕上卡池的牌寬是照剩下的空間算的，六列盡量一次放進畫面（1920×1080 約 92px、2560×1440 約 138px，
  太小的視窗才捲）；每列的影子排到那一排放滿為止，其餘收成「+N」。字盒、右欄跟著視窗變寬，成品吃掉右欄剩下的高度。

**牌的動態**：牌飛過去時每一格都重新對準落點（路上版面重排、托盤變寬也剛好落在牌上），飛越畫面用從靜止加速、長長減速的曲線，
時間照距離；兩個房間的曲線和時間只有一套 —— `web6/tokens.css` 的 `--ease-*`／`--dur-*` 和 `web6/motion.js` 的 `CURVE`／`DUR`
一模一樣（契約測試會檢查），其他地方不自己寫曲線或裸的毫秒數。系統設定「減少動態」時全部直接到位。

卡池和試印的種子不存，重新整理就是空白的版；晾紙繩（最近 40 張）存在這台瀏覽器裡，點「回到這一版」能把當時的卡池叫回來。`node scripts/test_fuse.mjs` 用真的 engine 驗版上的規則。

## 3D 工作室（可選）

桅杆上多了一顆 **3D** 的切換鈕。按下去會把畫面換成一個深夜工作室：桌上的螢幕、
字卡盒、模型櫃、牆上的作品、控制台、通訊裝置、分析儀各自對應一個功能，點下去
鏡頭會運到那個東西前面，然後把**原本那個面板**帶出來。

要講清楚的是：**3D 不是另一套介面，是同一套介面的另一種走法。** 面板裡的東西就是
平面工作台上的那些 DOM 節點本身（被搬進面板，關掉再搬回去），不是複製品。所以在
3D 裡釘的字，切回平面立刻就在；生圖生到一半切過去，看到的是同一個任務同一個進度。
切換不會重新整理網頁，也不會重建 Tag 引擎或動到 RNG。

| 想要什麼 | 怎麼做 |
|---|---|
| 這次用平面 | `http://127.0.0.1:8787/?view=2d` |
| 這次用 3D | `http://127.0.0.1:8787/?view=studio` |
| 以後都照上次 | 不帶參數就好，選擇記在 localStorage |

網址指定的優先於記住的選擇。**預設是平面工作台** —— 沒主動選過 3D 就不會自己跑進去。

three.js（MIT，附在 `web/vendor/three/`）是**按需下載**的：不進 3D 就完全不會抓，
所以平面那一側的載入時間一點都沒變。沒有 WebGL、系統要求節省流量、或 3D 連續出錯時，
會自動留在平面工作台並在狀態列說一句，不會卡在載入畫面，資料也不會掉。

場景目前是**程式畫出來的替代房間**，不是完成品 —— 真正的 Blender 模型還沒做。
規範、必要的節點命名與換模型的步驟寫在 `web/studio/scene/README.md`。

## 手機 / 區網

`start*.bat` 會把伺服器綁在 `0.0.0.0`（本機瀏覽器仍開 `127.0.0.1`）。請求只收 loopback 和 Tailscale（`100.64.0.0/10`），家裡 Wi-Fi / 熱點 / WSL 會 403。手機走 Tailscale 時用黑窗印出的 `Tailscale http://100.x.x.x:埠/`。防火牆若跳出，允許存取。只想本機聽可設 `HOST=127.0.0.1`。

## 跑不起來時

**bat 一閃就關 / 打不開**

- 請用英文檔名那四個 `start*.bat`。中文檔名（`啟動.bat` 等）只是呼叫英文檔，有的 Windows 會讀錯。
- 必須已安裝 Python 3，安裝時勾 **Add python.exe to PATH**。也可在終端機先試 `py -3 --version`。
- 不要把 bat 複製到別的資料夾再點；它要跟 `server.py` 同一層。
- 確認不是「用 Python 打開」而是「用命令提示字元」執行。
- 仍不行就在本目錄手動跑 `py -3 server.py`，錯誤訊息會留在畫面上。

**黑窗說「埠已經有程式在用」**

多半是同一個版面已經開著（啟動檔點了兩次）：直接開黑窗印的網址就好。要同時開第二份，先設 `PORT=別的埠`。

**右上角一直顯示「Comfy 未連上」**

ComfyUI 沒開，或不在 `COMFY_API` 指的位置。先用瀏覽器確認 <http://127.0.0.1:8188> 打得開。

**黑窗印出「找不到 checkpoint」**

照它印出來的清單挑一個，設進 `COMFY_CKPT`。

**畫面上寫「詞庫載入失敗」**

`web/lexicon.json` 不見了或壞了。重跑 `python scripts/merge_lexicon.py` 和 `python scripts/add_zh.py` 重建。

## 測試

```bash
node scripts/test_engine.mjs
python scripts/test_server.py
```

Windows 也可以雙擊 `test.bat` 跑完整套件（約 20 分鐘，`test_engine` 一支就 12 分鐘左右）。它會依序驗證抽牌與互斥、衣著可達性、hard rule 雙向性、
沒有人物與人群的規則、猜 tag 遊戲、字鋪、卡面、疊印台、support shadow、r42 gold 對齊，以及伺服器網段白名單與 Comfy 代理；都不需要開 ComfyUI。
只動畫面時跑 `node scripts/test_client_contracts.mjs`（墨池／疊印台的互動契約，包含動態詞彙兩邊一致）就夠快。

## 授權

**GNU GPLv3（僅第 3 版，`GPL-3.0-only`）**，見 [LICENSE](LICENSE) 與 [NOTICE](NOTICE)。允許商用；發布修改版時須保留聲明，並依 GPLv3 提供對應原始碼。先前已用 MIT 公開的程式碼保留原有使用權，原聲明保存在 [LICENSES/MIT-prior-versions.txt](LICENSES/MIT-prior-versions.txt)。GitHub Release 下載的卡牌插畫是 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.zh-hant)：可以自由使用、改作，標示「卡牌插畫出自 danbooru_tag_random（bosen12）」即可。詞庫裡的 tag 名稱來自 Danbooru，生成內容的責任在使用者自己。

---

## 一次抽圖在做什麼

按「抽並生圖」（暗房叫「曝光」，活字樓叫「付印」，抽籤棚叫「抽一籤」，中控室叫「執行」）時，**每一張都重新抽一套 POS**，然後排隊送給 Comfy（一次一張）。「一次幾張」旁邊的開關是「同一個人」：預設關。打開後第 1 張定臉，後面鎖髮／瞳／胸或男體型種族，衣場姿勢照抽。一次只有 1 張時去開，會自動改成 2 張。第 2 張起卡片左上角打「同 #1」。卡片上會先出現這張的中文 POS。抽樣過程顯示進度和 Comfy 的即時預覽，完成後換成成品、進度條拿掉。圖片格子一開始就依寬高鎖定比例，不會先拉很高再跳回來。

抽牌順序固定是：

1. **誰在畫面上**（幾個女、幾個男）
2. **尺度**（這張有多色情：誘惑／走光／性愛）
3. **時代**（現代、古中國、中世紀…）
4. **你釘選的 tag 一定進去**
5. 再依「每段抽幾個」補牌。補的時候會先佔骨架，免得圖裡沒頭髮顏色、沒衣服、性愛卻沒體位：
   - 特徵：髮長、髮色、瞳色、髮型；有女人時再加胸型。有男人時約四成會抽一種種族（哥布林、獸人、貓男…），同類只留一個；也可能抽到醜男、胖男、宅男這類長相
   - 服裝：至少一件衣服（全裸除外）。連身就不再疊長褲／襯衫；上衣可配下身。飾品最後
   - 姿勢：先身體姿勢、鏡頭、視線。誘惑／走光會抽一格活動（購物、煮飯、游泳…）。走光動作要對應身上的衣服（沒有對應就改抽掀衣／脫衣／走光，不亂掀不存在的泳衣）。尺度是性愛：兩人以上補體位，單人補自慰，不抽逛街開車。磨鏡只在沒有男性時抽
   - 場景：室內或室外、白天或晚上、一個地點
   其餘格子才隨機，所以每張仍會不一樣
6. 最後對帳：互斥的只留一個，父子可以一起留

送給 Comfy 的 POS 順序是：人數 → 長相 → 衣服 → 姿勢 → 場 → nsfw → 風格 → 畫質。衣服排在姿勢前面，讓成套服裝落在 CLIP 第一塊。WAI / Illustrious 的品質詞放最後。

規則在左欄（或暗房右邊機盤、抽籤棚櫃檯／棚規）。中間詞庫是「有哪些字可以抽／可以釘死」。

---

## 無限抽

「一次幾張」旁邊那顆開關。打開就一直抽，直到你按停。

- 一輪照「一次幾張」跑，跑完自動接下一輪。**「一次幾張」沒有上限**，想一輪排 50 張也行。
- 按下去變「停」。**停是立刻斷**：正在畫的那張也一起中斷，跟左欄的「取消」同一個動作。鍵盤按 `I` 也可以開關。
- 單張失敗只跳過、繼續下一張；**連續 3 張失敗會自動停**，狀態列會寫原因（Comfy 掛了、報什麼錯）。掛整晚不會空轉。
- 開跑前會先 ping 一次 ComfyUI，連不上就不開（探活本身十秒逾時，不會卡在那裡）。
- **Comfy 靜默 90 秒就放棄那一張**，算一次失敗。伺服器在等 Comfy 的時候每五秒送一則心跳，所以「還在載底模」和「那條連線死了」分得出來，不會出現按鈕一直轉卻什麼都沒發生的狀況。
- 抽圖途中真的丟出沒接住的錯誤時，按鈕會放開、無限抽會停、狀態列直接寫出錯誤內容，不會靜靜凍住。

畫面上**固定八格**。第 9 張直接在第 1 格原地重畫，第 10 張換第 2 格，以此類推——整片牆只有一格在變，不會一直位移、也不會抱著捲軸跑。正在畫的那格有硃砂色亮框。按「抽並生圖」不再清空畫面，就是一面持續輪替的八格牆。**但按過「停」或「取消」之後，下一次抽圖會先把牆清乾淨再重來**，不會跟上一輪的半成品混在一起。

## 必抽某一類

每個小分類（誘惑、走光、髮色、飾品、地點…）標題旁邊有一組 `必抽 − 1 ＋`。設成 1 以上，那一類每張都至少要抽到這麼多個，小分類標題會亮起來。上限 20，設 0 就是關。設定跟釘選一樣存在瀏覽器裡。左欄的「**清除必抽**」可以一次把所有小分類歸零。

規矩，由大到小：

1. **互斥絕不破。** 必抽 2 不會給你兩個互斥的字（髮色只有一個槽，就只會有一個），差幾個算幾個。
2. **權限大於時代。** 現代場必抽「時代服裝」也抽得到古裝；一般抽牌仍然照時代擋。
3. **尺度和女／男是硬牆。** 尺度只開誘惑時必抽「性愛」抽不到；只開女時必抽「體型・男」拿不到任何男性限定的字。必抽也不准靠 `implies` 繞過去。
4. **已關閉、已選的跳過，接著往下抽。**
5. **名額算進「每段抽幾個」。** 服裝段設 5、必抽「上衣」2，就是先抽這 2 個，剩下 3 個照原本邏輯補。

必抽的字在「場景服不服貼」和最後對帳這兩關**比照釘選**——你明講要的東西，場景規則讓路。但身體對不上時仍然讓步（例如性愛體位跟雙手抱胸不能同時成立），這種時候卡片上會寫「必抽沒抽滿：誘惑 2/3」，不會硬湊出手在兩個地方的圖。

## 送到 Telegram 頻道

右上角齒輪。填 bot token 和 chat id，打開「每張成圖自動送」，之後每張成圖都會投到頻道。

| 欄位 | 填什麼 |
|------|--------|
| Bot token | 跟 [@BotFather](https://t.me/BotFather) 要的那串 `123456789:AAE…` |
| Chat ID | 公開頻道填 `@帳號`；私人頻道填 `-100` 開頭的數字 |

bot 要先加進該頻道並給發文權限，否則 Telegram 會回 `chat not found` 或 `not enough rights`。填完按「送一則測試」，面板會當場把 Telegram 的回覆貼給你看。

**token 放哪**：存在 `.secrets/telegram.json`，**由 `server.py` 保管**。`.gitignore` 擋掉整個 `.secrets/`，所以不會進 git。面板重開只看得到末四碼，token 本體不會回傳瀏覽器；token 欄位留空就是沿用已存的。要換機器就把那個檔複製過去，或重填一次。

送圖細節：

- 走 `sendPhoto`，caption 放 `seed · 尺寸 · 中文 POS · 英文 POS`。Telegram 的 caption 上限 1024 字，超過就把英文 POS 拆成緊接在圖下面的一則回覆，不截斷。
- 抽圖**不等**送圖。伺服器收下就回，實際上傳在背景執行緒排隊，每則間隔 1 秒（頻道大約 20 則/分鐘）。遇到 429 會退避 5 秒重試一次。
- 送失敗不會中斷抽圖，也不會吵你，失敗次數和最後一則錯誤都記在面板上。
- 排進佇列的那張，圖右下角會蓋一枚紙飛機。

## 畫面裡有誰（女／男）

這三顆跟時代一樣，一次只亮一種：

| 你點 | 圖裡 | 詞庫 |
|------|------|------|
| **女** | 只有女生，不會抽到 `1boy` | 男生的字收起來（1個男性、鬍鬚、男制服、種族、醜男…） |
| **男** | 只有男生 | 女生的字收起來 |
| **不限** | 有時女、有時男、有時一起 | 兩種都看得到 |

不要去人數裡釘「1個男性」來選性別。若你已經釘了男生的字，會出現橘色提示：釘選仍會進圖。

切女／男、換時代、搜尋只把不合的字藏起來，不會把詞庫拆掉重畫。

**沒有人物（no humans）** 是一種模式，不是普通的字：釘了它，那一張只抽場景（場地、時代、日夜、光、天氣、特效），
在說人的字（卡司、長相、衣服、姿勢、人群）都不會出現，背景不是素色時帶上 `scenery`；已經釘了人物的牌再釘它，人物的牌會拿下來。
**人群（crowd、people）** 歸在背景：只有一個主角時寫 `solo focus` 不寫 `solo`，也不會出現在臥室、浴室這種自己家裡的地方。
no humans、scenery、people 只能自己釘，隨機不會抽到。

### 尺度（有多色情）

可複選，至少留一個。每張從勾著的裡面骰一種。

- **活動**：日常（購物、煮飯、游泳），沒有走光或做愛
- **誘惑**：穿著、氣氛，也會抽一格活動
- **走光**：衣服沒穿好、露出，也會抽一格活動
- **性愛**：插入、體位；不抽逛街開車這類日常活動
- **混合**：誘惑＋走光＋性愛（不含活動）

只要日常：只勾活動。釘選的活動在性愛裡也會留下。

**抽職業**（尺度底下那顆）預設關。打開後每張抽一種職業，並帶配套衣服。

左欄有現成釘選組合（OL 辦公室、溫泉、泳池…）。點一下會換掉目前釘選。「存目前釘選」可自訂，按 × 刪。

### 運動組合

底下自成一組的 13 顆按鈕，寫的是**運動**不是場地：籃球、網球、足球、棒球、排球、羽球、桌球、游泳、拳擊、田徑、高爾夫、自行車、射箭。

點一下，整套一次進「必進這張圖」——場地、器材、服裝一起。旁邊的「動作也必進」預設關閉；打開後，活動也會一起釘選。預設關閉時由抽牌按尺度決定（見下面）：

| 運動 | 必進 POS（場地／器材／服裝） | 抽牌時帶的活動 |
|---|---|---|
| 籃球 | `basketball court` `basketball (object)` `basketball uniform` `sneakers` | `playing sports` |
| 網球 | `tennis court` `tennis racket` `tennis ball` `tennis uniform` `sneakers` | `tennis` |
| 足球 | `soccer field` `soccer ball` `soccer uniform` `cleats` | `soccer` |
| 棒球 | `baseball stadium` `baseball (object)` `baseball bat` `baseball uniform` `baseball cap` `cleats` | `playing sports` |
| 排球 | `school gym` `volleyball (object)` `volleyball uniform` `knee pads` `sneakers` | `playing sports` |
| 羽球 | `school gym` `badminton racket` `shuttlecock` `sportswear` `sneakers` | `badminton` |
| 桌球 | `school gym` `table tennis paddle` `table tennis ball` `sportswear` `sneakers` | `table tennis` |
| 游泳 | `pool` `competition swimsuit` `swim cap` `goggles` | `swimming` |
| 拳擊 | `boxing ring` `boxing gloves` `boxing shorts` | `boxing` |
| 田徑 | `running track` `track uniform` `sneakers` | `track and field` |
| 高爾夫 | `golf course` `golf club` `golf ball` `sportswear` | `golf` |
| 自行車 | `bicycle` `bicycle helmet` `sportswear` `sneakers` | `riding bicycle` |
| 射箭 | `bow (weapon)` `arrow (projectile)` `sportswear` | `archery` |

**「動作也必進」關閉時，活動 tag 不釘死，看那張圖的尺度決定。** `playing sports`／`tennis`／`badminton` 這類動作由抽牌決定：

- 抽到**活動／誘惑／走光**尺度 → 自動帶上這個運動自己的活動（排球場會配「做運動」，不會配「逛街」）。
- 抽到**性愛**尺度 → 讓位給體位。

所以選「活動＋性愛」會**兩種輪流出**：一半是打球的圖、一半是性愛的圖，球衣球場球具兩邊都在。打開「動作也必進」後，活動會釘進 POS；它與性愛動作互斥，因此適合想固定運動畫面的情況。

如果你自己手動把活動釘進必進 POS 又選性愛，左欄會直接告訴你「這種活動跟性愛動作不能並存，所以這張抽不到性愛」，並保留你的釘選不動——不會偷偷幫你刪掉。

**器材本身會限定場地。** 腳踏車、弓、球拍不會出現在浴室或臥室。判斷只看器材不看衣服——穿排球服在廚房是可以的，在浴室騎腳踏車不行。

**每個字都可以單獨拿掉。** 在「必進這張圖」點掉其中一個（例如球鞋），就只有那一個不再必進，其他照舊，而且**不會被自動加回來**——重新整理、存讀檔、preset 同步都不會。preset 不是綁死的包裹。

注意：在必進區點掉一個字**只是取消必進，不等於封鎖**。那個字之後仍然可能被隨機抽到。真的不想看到它，要到下面的詞庫把它封鎖。

按鈕有三種狀態：

| 狀態 | 樣子 | 再點一下會 |
|------|------|-----------|
| 整套都在 | 實心 | 把整套拿掉（你自己另外釘的字留著） |
| 只剩一部分 | 斜線底紋 | 補齊整套 |
| 一個都沒有 | 空心 | 套用整套 |

partial 狀態重新整理之後還在。系統會記住「上一個組合實際新增了哪些 tag」；換到另一個運動時只移除那些 tag，不會誤刪原本手動釘選的戶外、帽子、球鞋或身份。舊版存檔沒有這份來源紀錄時採保守策略，不推測、也不整套刪除。

**抽牌時的運動互斥**靠「運動身分」判斷：每個帶身分的 tag 記著哪些運動用得到它，場上所有這種 tag 的交集空了就擋掉。所以 `tennis racket` + `tennis ball` 本來就共存（兩個都只屬於網球），但籃球場不會混進足球；球鞋、運動服這類通用裝備不帶身分，不會害任何運動互斥。

規則全部寫在 [`web/sports.js`](web/sports.js) 一個檔案裡，`BUILTIN_PRESETS`、互斥判斷、活動場地、測試案例都從它算出來，不會有幾份清單互相失同步的問題。

所有 tag 都經 Danbooru 官方 API 核實（`category=0`、`post_count>0`、非 deprecated）。要重新核實：

```bash
node scripts/verify_danbooru_tags.mjs
# 額外列出 2025 年之後才建立的 tag（只警告，不判無效）
node scripts/verify_danbooru_tags.mjs --max-created 2025
```

刻意不用的：`basketball`／`baseball`（deprecated）、`volleyball`（已 alias）、`volleyball court`／`cycling`／`golf uniform`／`tennis shoes`／`archery range`／`ice rink`（post_count 0）、`baseball glove`（alias，正解 `baseball mitt`）、`arrow`／`yumi`（deprecated），以及不存在的 `ski slope`。`basketball (sport)` 那三個雖然有效，但建立年份較新，這版採用較成熟的舊 tag。Danbooru 的建立年份不等於 WAI Illustrious 的訓練截止日，因此驗證器只提供可調年份警告，不把它當有效性結論。

### 時代

決定這張圖的年代和場景。

- 第一次打開預設**現代**。點**一個**時代，其他會關。例如點中世紀＝城堡、鎧甲，不要現代街景。
- **混合**＝每張隨機擲一個年代。
- 地點會帶室內或室外。客廳不會跟「室外」同時出現。
- 古中國不會抽到洋裝、比基尼；江戶走和服；現代才有襯衫、牛仔褲。

電競椅、客廳、手錶、胸罩這類現代東西，沒釘選時不會進古中國／中世紀／江戶。顏色變體跟著父類走（藍領帶＝領帶的年代）。

你釘的衣服**一定進圖**。若跟年代不合（中世紀＋比基尼／胸罩）：

- 時代仍走你點的那個（中世紀）
- 場景會蓋上鎧甲、城堡
- 比基尼也留著
- 畫面上會出現橘色提示

若要純中世紀、不要比基尼，把比基尼的釘選清掉。

### 抽取不變式稽核

`test.bat` 會跑 `scripts/audit_draw_invariants.mjs`，抽 2000 張檢查輸出有沒有自相矛盾。要更深的稽核自己加張數：

```
node scripts/audit_draw_invariants.mjs 20000
```

規則分兩種：

- **hard**＝畫面上真的矛盾（晝夜同框、看不到臉卻抽了臉部細節、閉眼還在看、泡水動作卻沒有水…）。違反就 **exit 1**，失敗訊息帶 seed、模式、熱度、時代、釘選和完整 POS，可以一行重播。
- **soft**＝罕見但說得過去（黃昏配星空、室內拿著傘）。**只統計，不影響 exit code。**

那份規格是**人工維護**的，寫在檔案最上面，刻意不從 `engine.js` 反射。理由是：從實作反射出來的規格只能驗「實作自不自洽」，驗不了「規則對不對」—— 早期版本就因為繼承了舊的晝夜分類，在規則已經改對之後還在誤報。改 `engine.js` 的語意時，這份規格要一起改，那個 diff 就是要給人看的。

另有不擋版的 tag 可達性探針：

```
node scripts/audit_tag_reachability.mjs
node scripts/audit_tag_reachability.mjs 300
```

它會跨正常／多元／奇葩、全部時代、四種尺度與三種性別組合抽樣，列出從未命中的 tag 與分類。**zero-hit 只是調查清單，不等於 bug**：風格詞本來就只靠釘選，部分詞需要 preset 或使用者先給上下文，罕見詞也可能只是樣本不足。真正要改抽樣前，先用固定 seed 的小型回歸測試證明是結構性餓死。

### 每段目標數

**目標**數量，不是保證值。釘選、骨架（髮長、頭髮顏色、瞳色、衣服、鏡頭、表情、場地／室內外／時間這類）和暗示帶進來的字都先計入，所以**實際數量可能超過目標**。

設成 0 或按「不補」＝**那一段整段不補**：骨架也不補，只留你釘的、釘的字帶上來的（implies／bind）和必抽。
四段都設 0 就只剩人物（1girl／solo）和畫質字。其他段照常補的時候，它們 implies 帶進來的字還是會出現在設 0 的那段
（例如泳衣帶上泳池）—— 那是那個字本身的一部分，不是補牌。所有版面（墨池、疊印台、導影台…）共用這一條。

只有**特徵／姿勢／服裝／場＋光**四段吃這個數字。**主體段沒有**，因為那一段整段就是卡司（人數、solo、adult），由抽卡司的邏輯決定 —— 要改人數請用左欄的男／女開關，或直接把 `1girl`、`2girls` 這類字釘起來。

詞庫每個大類、小分類旁邊的「關閉全部」只把**畫面上看得到的** tag 整批封禁。被時代或性別藏起來的字不會被關掉。

---

## 詞庫怎麼點

每個中文晶片點一下循環三態：

1. **池中**（平常顏色）＝可能被抽到
2. **釘選**（亮底）＝這張圖必進 POS。點下去會閃一下黃圈，位置不變，不會跳到最前面
3. **關掉**（虛線＋劃掉）＝這輪你不要抽

再點一次回到池中。「清除釘選」會把釘選和關掉都清掉。

畫質那一排的固定詞不能點。風格（賽璐璐上色等）預設不進圖，釘了才進。

圖例：

- **紅框**＝跟已釘選的字互斥（系統自動擋，不是你關掉）
- **虛線劃掉**＝你自己關掉

互斥的字若跟目前時代或性別不合，還是會藏起來，不會整排攤開。

服裝會分成：

- **時代服裝**：漢服、鎧甲、和服…只在對應年代出現
- **連身／上衣／下身**：襯衫和白襯衫排在一起；比基尼和微型比基尼排在一起
- **飾品**：耳環、項鍊，不再混進衣服

顏色變體（白襯衫、藍襯衫）跟父類排在同一條，直接看得到，不會收成「N 種」。胸型、髮長這類不是服裝，各自一顆。上面篩選列可跳到人數／長相／姿勢／服裝／場景。搜尋中文或英文即可。只開一個時代時，預設「只看這時代」。

篩選列最右邊的「字條／卡牌」切換字盒的樣子：卡牌模式每個字是一張有插畫的小牌，滑鼠停上去浮出放大牌；字條是原本一格一個字的樣子，最省空間。點法、權重、釘選封鎖兩種模式完全一樣，選了會記住。插畫要先烤過（見〈字鋪〉的 `bake_card_art.py`），沒烤到的字用字形當封面。插畫跟著左欄的尺度分級走：選全年齡時，敏感、色情字的牌蓋起來只露字形（圖不會下載），放大牌也一樣。

上面「必進這張圖」那一排是已釘選的字，出現時下面內容會滑開，不會整頁跳一下。

---

## 為什麼不會自己打架

### 互斥：同類只留一個

同一槽位不能兩個都在，例如：

- 上衣：白襯衫 / 藍襯衫 只能一個
- 連身：比基尼 / 洋裝 / 漢服 只能一個
- 體位：騎乘 / 後入 只能一個
- 髮色、瞳色、胸型、室內或室外、白天或晚上：各只能一個
- 主髮型：馬尾／雙馬尾／髮髻／辮子／鑽髮／姬髮一次一種（瀏海、呆毛可並存）。禿頭不再抽髮色或髮型
- 種族：哥布林 / 獸人 / 貓男 只能一個
- 男體型：瘦、壯、胖男、過胖 只能一個（醜男、宅男可以跟胖一起）

掀衣、撥開泳裝也算同一類動作，一次只抽一種。

### 父子：子類可以帶父類

這不是打架，是「比較細的字包含比較粗的字」，兩個都該在：

- 微型比基尼 → 也帶 `bikini`
- 白襯衫 → 也帶 `shirt`
- 騎乘 → 也帶 `sex`
- 胖男 → 也帶 `fat`
- 書呆 → 也帶 `otaku`

父類本身不佔互斥槽，所以「白襯衫＋襯衫」可以一起出現，但不會順便再塞一件藍襯衫。

### 其他對帳

- 全裸時，一般衣服會拿掉（飾品可留）
- 釘選的一定優先留
- 只有一個人時會帶 `solo`；兩個人以上不會帶 `solo`
- 女用 tag（巨乳、比基尼）只在有女人時抽；男用 tag 只在有男人時抽
- 胸部尺寸與外觀只使用詞庫中已驗證的 Danbooru tag，不額外注入自創胸型詞
- 需要兩人的（接吻、體位）在單人圖不會抽

---

## 詞庫從哪來、怎麼重組

現用詞庫是 `web/lexicon.json`（中文名寫在每個 tag 的 `zh`）。

來源是 `web/lexicon_parts/` 裡的分類 JSON，合併時會套時代、父子、互斥規則，並把體位／性別需求寫進每個 tag 的 `needs`／`mutex`（引擎不再另抄一份清單）。另外會補上男性種族和醜男／胖男／宅男這類長相。

```bash
python scripts/merge_lexicon.py
python scripts/add_zh.py
```

自訂長相 tag（`kokod`、`kkob`）要改名時，互斥／暗示規則不用動，只換字：

```bash
python scripts/rename_custom_tag.py kkob newname
python scripts/rename_custom_tag.py kkob newname --zh 新中文
python scripts/rename_custom_tag.py kkob newname --dry-run
```

`web/lexicon.json` 已經建好放在 repo 裡，clone 下來直接可用。上面兩個腳本只有你想改詞庫規則時才需要跑。

`scripts/harvest_prompts.py` 是選用的：它從一堆外部 prompt 詞包裡挖沒收錄的新 tag（隨機抽 5000 包、打 Danbooru 確認再分類）。那批詞包**不在這個 repo 裡**，要自己準備一個裝 `.json` 詞包的資料夾，用 `PACKS_DIR` 指過去：

```bash
PACKS_DIR=/path/to/prompt-packs python scripts/harvest_prompts.py
python scripts/merge_lexicon.py
python scripts/add_zh.py
```

挖不到東西時它會停下來，不會把既有的 `web/lexicon_parts/05-harvest.json` 洗掉。

## 尺度分級（三段滑桿）

左欄最上方。三段對應 Danbooru 自己的 rating 階梯：

| 檔位 | 正面尾巴 | 內容 |
|---|---|---|
| **色情** | `nsfw, explicit` | 現狀，什麼都抽得到 |
| **敏感** | `sensitive` | 性感但**不露點、不做愛、不穿內衣外出、不走光**。彎腰、張腿、跨坐、乳溝、網襪、極短裙都在這一檔 |
| **全年齡** | `sfw, general` | 連暗示都沒有。網襪、極短洋裝、吊襪帶、露肩也一併收起來 |

非色情檔位會把該檔不該有的字**整批抽不到**（含你先前釘選的），並把對應的字加進**負面**
（全年齡 16 個、敏感 11 個）。釘選沒有被刪掉，切回色情就恢復。

實抽 1440 張／每檔驗證：三檔各 0 漏出，可用字數 1000 / 1088 / 1304，是真的階梯。

`sensitive` / `general` / `explicit` 在 Danbooru 上 post_count 都是 0 ——
它們是 rating metadata 不是 tag，但 Illustrious 系列拿 rating 當 token 訓練，所以模型吃這一套。

## 送到 Discord 頻道

和 Telegram 並存，兩邊可以同時開。桅杆列上那顆 Discord 圖示打開面板，
上方有兩種連接方式，挑一種就好。

### Webhook（建議，不必建機器人）

頻道設定 → **整合** → **建立 Webhook** → 複製 Webhook 網址，貼進面板。就這樣。

不必建 application、不必邀 bot 進伺服器、也不必開開發者模式抓頻道 ID ——
網址本身就含頻道和憑證（官方文件對這個端點的說法是 *does not require authentication*）。
萬一網址外洩，別人能做的也只有「往那一個頻道貼文」，讀不到訊息、動不了其他頻道。

網址就是密碼，所以它跟 bot token 一樣只存在伺服器端，而且會被驗過才收：
只接受 `https`、只接受 Discord 的網域、路徑必須是 `/api/webhooks/<id>/<token>`。
貼錯網域會當場擋下來 —— 這一關擋的不是打字錯誤，是「成圖被 POST 到別人的主機」。

### Bot token

想日後擴充成互動功能（讀 reaction、slash command）才需要走這條，webhook 做不到那些。

1. **Bot token** — Discord Developer Portal → 你的 application → Bot → Reset Token
2. **頻道 ID** — Discord 設定開「開發者模式」後，右鍵頻道 →「複製頻道 ID」

bot 要先邀進那個伺服器，而且在該頻道有 **發送訊息** 和 **附加檔案** 權限。

---

兩種方式都可以按「送一則測試」，會當場告訴你 Discord 回什麼（權限不足、token 錯、
網址錯都看得到）。舊的設定檔沒有連接方式這個欄位，會照舊當成 bot，不用重設。

token 存在伺服器的 `.secrets/discord.json`（已 gitignore），不會回傳瀏覽器，
錯誤訊息裡也會被遮成 `***`。送出的內容和 Telegram 一樣：圖 ＋ seed／尺寸 ＋ 中文說明 ＋ 英文 prompt。
送圖走背景佇列，一張一張送，送失敗不會中斷抽圖。

## 跑到一半自己停

症狀：生圖跑到一半停住，ComfyUI 後台印出

```
[INFO] Global interrupt (no prompt_id specified)
[INFO] Processing interrupted
```

`Global interrupt` 是 ComfyUI 在說「有人叫我停，但沒說停哪一張」，所以它停掉**當下正在跑的
任何東西**。舊版本送中斷時一律不帶 `prompt_id`，於是前一張的收尾（逾時、跳過、瀏覽器斷線）
補送的那個中斷，會落在你已經開始的**下一張**上 —— 畫面就是「跑到一半自己停了」。顯示卡越慢、
一張圖跑越久，這個時間差越容易撞上，所以 AMD ROCm 特別常見。

現在除了使用者自己按「停／取消」以外，中斷都會帶上該張的 `prompt_id`，只停那一張。

如果還是會停，多半是前端的放棄門檻對你的卡太短了（預設 90 秒）。AMD ROCm 在載模型或搬顯存時
可以安靜很久（後台會看到 `Unloaded partially: … MB freed`）。把它調大：

```json
{ "client": { "streamIdleMs": 300000 } }
```

改完重開伺服器，瀏覽器 Ctrl+F5。

Code is distributed under GNU GPLv3 only (`GPL-3.0-only`). Commercial use is allowed; distributed modified versions must preserve notices and provide corresponding source under GPLv3. Earlier MIT-published code retains those permissions. See [NOTICE](NOTICE) for the transition and separately licensed material. New code contributions use GPLv3; see [CONTRIBUTING.md](CONTRIBUTING.md).
