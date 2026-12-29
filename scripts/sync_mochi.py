#!/usr/bin/env python3
"""把墨池（web6）同步到獨立開源的 danbooru_tag_mochi。

    python scripts/sync_mochi.py              # 同步到 ../danbooru_tag_mochi
    python scripts/sync_mochi.py --check      # 只列出會變的檔，不寫
    python scripts/sync_mochi.py --check --strict   # 同上，有差異就回 1（CI 用）
    python scripts/sync_mochi.py --to D:\\x    # 別的位置

開源版的結構：本專案的 web6/ 和它用到的 web/ 共用檔合成一個 web/（伺服器本來就是先找
WEB_DIR、找不到再找 web，所以路徑一個都不用改）。用到哪些 web/ 檔不是寫死的清單：每次從
web6/*.html 沿著 <script>/<link>、import、CSS url() 和字串裡的本機檔名一路追。

搬過去之後再換掉開源版不一樣的幾處（啟動檔叫 start.bat、預設埠 8796、卡面從自己的 Release
下載、影片裡的 clone 網址）。換不到的會印 WARN：多半是這邊改了那幾行，要來改 REWRITES。

不碰開源版自己的檔：README.md、CLAUDE.md、start.bat、start.sh、.gitignore、.gitattributes、
LICENSE。也不 commit：同步完到那邊跑測試、看 git diff 再自己 commit。
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
W6 = ROOT / "web6"
WEB = ROOT / "web"

# 伺服器與它 import 的模組（根目錄）。
ROOT_FILES = ["server.py", "assistant.py", "card_usage.py", "card_decks.py", "card_groups.py", "card_art_custom.py", "custom_cards.py", "discord_routes.py", "negative_prompts.py", "file_lock.py", "gen_log.py", "lora_scan.py", "recipes.py", "image_parse.py", "pixai_tagger.py", "setup_tasks.py", "data_import.py", "workflows.py", "prompt_formats.py", "hardban.py", "engine_host.py", "civitai_meta.py", "era_policy.py", "reroll_policy.py", "scene_plan.py", "tag_completer.py", "config.example.json"]
# 啟動檔與伺服器會叫到的腳本（卡面下載與烘焙、放大模型、姿勢參考、修臉節點、ComfyUI 的 LoRA Manager）。
SCRIPT_FILES = [
    "fill_replay.py", "replay_series.py", "replay_odds.py", "odds_batch.py", "odds_gpu.py", "tag_stats.py", "fetch_tag_stats.py", "pack_tag_stats.py",
    "app_config.py", "fetch_engine_runtime.py", "fetch_engine_model.py", "fetch_tagger_runtime.py", "bake_card_art.py", "card_thumbnails.py", "fetch_card_art.py", "card_art_pack.json", "fetch_pose_assets.py", "fetch_face_detailer.py", "fetch_tagger.py",
    "fetch_upscale_model.py", "card_art.mjs", "card_jobs.json", "card-art-check.bat", "bake-cards-window.bat",
    "fetch-cards-window.bat", "upscale-model-check.bat", "fetch-upscale-window.bat", "pose-assets-check.bat",
    "fetch-pose-window.bat", "fetch_lora_manager.py", "lora-manager-check.bat", "fetch-lora-manager-window.bat",
    "build_portable.py", "build_desktop.py",
    # 「相關的牌」與 wiki 說明的重產腳本（related_from_dataset.py 用 fetch_related_tags.py 的共用函式）。
    "fetch_related_tags.py", "related_from_dataset.py", "fetch_tag_wiki.py", "fetch_danbooru_meta.py", "train_tag_completer.py", "train-completer.bat",
    "train_tag_completer_v8.py", "v8_exams.py", "v8_train_monitor.py", "train-completer-v8.bat", "train-completer-v8.md",
    "train_tag_completer_v9.py", "v9_train_monitor.py", "train-completer-v9.bat",
    # 詞庫重做之後的兩步：卡冊的加入日（tag_dates.py：開源版只補新牌的日期，舊的不動）、
    # 每個字的 CLIP token 數（token_counts.py：要 transformers，用 ComfyUI 內嵌的 python 跑）。
    "tag_dates.py", "token_counts.py",
]
# 詞庫的原料與重做的腳本：web/lexicon_parts（另外整個帶）＋這些 → merge_lexicon.py、add_zh.py 重產 web/lexicon.json。
# characters.json 是角色的完整資料（作品、禁用與原因、貼文數）。tests/test_lexicon_rebuild.py 會在暫存資料夾只拿這些重做一次，
# 對得上 web/lexicon.json 才算帶齊（那支測試裡有同一份清單）。
LEXICON_FILES = [
    "merge_lexicon.py", "groups.py", "subgroups.py", "suggestion_tags.py", "more_tags.py", "focus_tags.py", "add_zh.py",
    "clothing_tags.py", "env_tags.py", "pose_tags.py", "quality_tags.py", "sync_20261101_tags.py", "sync_20261126_tags.py", "sync_20261127_tags.py",
    "characters.json", "character_series.json", "alt_names.json", "implies_review.json",
    "export_lexicon_xlsx.py", "verify_danbooru_tags.mjs",
]
TEST_FILES = {
    "test_assistant.py": "test_assistant.py",
    "test_assistant_tools.mjs": "test_assistant_tools.mjs",
    "test_assistant_browser.mjs": "test_web6_assistant_browser.mjs",
    "test_round6_storage.py": "test_round6_storage.py",
    "test_round6_mcp.mjs": "test_round6_mcp.mjs",
    "test_round6_album.mjs": "test_round6_album.mjs",
    "test_round6_ui.mjs": "test_web6_round6_ui.mjs",
    "test_go_float_scroll_browser.mjs": "test_go_float_scroll_browser.mjs",
    "test_ai_polish_chat.mjs": "test_ai_polish_chat.mjs",
    "test_ai_sol_ui.mjs": "test_ai_sol_ui.mjs",
    "test_ai_found_float.mjs": "test_ai_found_float.mjs",
    "test_ai_polish_grok.mjs": "test_ai_polish_grok.mjs",
    "test_perf_browser.mjs": "test_web6_perf_browser.mjs",
    "test_discord_routes.py": "test_discord_routes.py",
    "test_negative_prompts.py": "test_negative_prompts.py",
    "test_card_groups.py": "test_card_groups.py",
    "test_data_import.py": "test_data_import.py",
    "test_card_groups_engine.mjs": "test_card_groups_engine.mjs",
    "test_slot_subs.mjs": "test_slot_subs.mjs",
    "test_slot_subs_browser.mjs": "test_slot_subs_browser.mjs",
    "test_character_groups.mjs": "test_character_groups.mjs",
    "test_motion_runtime.mjs": "test_motion_runtime.mjs",
    "test_batch.mjs": "test_web6_batch.mjs",
    "test_wall_trim.mjs": "test_wall_trim.mjs",
    "test_card_groups_client.mjs": "test_card_groups_client.mjs",
    "test_copy_text.mjs": "test_copy_text.mjs",
    "test_draw_pool_ready.mjs": "test_draw_pool_ready.mjs",
    "test_parse_race.mjs": "test_parse_race.mjs",
    "test_prerender_handoff.mjs": "test_prerender_handoff.mjs",
    "test_era_mix_rating_free.mjs": "test_era_mix_rating_free.mjs",
    "test_tab_sync.mjs": "test_tab_sync.mjs",
    "test_card_search.mjs": "test_card_search.mjs",
    "test_tagmap_view.mjs": "test_tagmap_view.mjs",
    "test_skel_random.mjs": "test_skel_random.mjs",
    "test_hires_stop_browser.mjs": "test_hires_stop_browser.mjs",
    "test_ai_reference.mjs": "test_ai_reference.mjs",
    "test_grok_polish_browser.mjs": "test_grok_polish_browser.mjs",
    "test_astra5_a_browser.mjs": "test_astra5_a_browser.mjs",
    "test_astra5_b_browser.mjs": "test_astra5_b_browser.mjs",
    "test_astra6_a_browser.mjs": "test_astra6_a_browser.mjs",
    "test_astra6_b_browser.mjs": "test_astra6_b_browser.mjs",
    "test_astra6_c.py": "test_astra6_c.py",
    "test_motion_transitions_browser.mjs": "test_motion_transitions_browser.mjs",
    "test_hand_reflow_browser.mjs": "test_hand_reflow_browser.mjs",
    "test_pool_state_browser.mjs": "test_web6_pool_state_browser.mjs",
    "test_replay_browser.mjs": "test_replay_browser.mjs",
    "test_fav_chars_browser.mjs": "test_fav_chars_browser.mjs",
    "test_mcp.mjs": "test_mochi_mcp.mjs",
    "test_mobile_bridge.mjs": "test_mobile_bridge.mjs",
    "test_fav_chars_sync.mjs": "test_fav_chars_sync.mjs",
    "test_gen_log_cap.py": "test_gen_log_cap.py",
    "test_gen_log_bytag_rating.py": "test_gen_log_bytag_rating.py",
    "test_discord_routes_browser.mjs": "test_web6_discord_routes_browser.mjs",
    "test_custom_cards.py": "test_custom_cards.py",
    "test_custom_cards_browser.mjs": "test_web6_custom_cards_browser.mjs",
    "test_pwa_browser.mjs": "test_web6_pwa_browser.mjs",
    "test_theme_browser.mjs": "test_web6_theme_browser.mjs",
    "test_i18n.mjs": "test_web6_i18n.mjs",
    "test_i18n_browser.mjs": "test_web6_i18n_browser.mjs",
    "test_setup_browser.mjs": "test_mochi_setup_browser.mjs",
    "test_warm_browser.mjs": "test_mochi_warm_browser.mjs",
    "test_ux.mjs": "test_web6_ux.mjs",
    "test_supplement.mjs": "test_supplement.mjs",
    "supplement_baseline.json": "supplement_baseline.json",
    "test_ux_browser.mjs": "test_web6_ux_browser.mjs",
    "test_flight_browser.mjs": "test_web6_flight_browser.mjs",
    "test_motion_details_browser.mjs": "test_web6_motion_details_browser.mjs",
    "test_shared_interactions_browser.mjs": "test_web6_shared_interactions_browser.mjs",
    "test_collection_interactions_browser.mjs": "test_web6_collection_interactions_browser.mjs",
    "test_deep_ux_browser.mjs": "test_web6_deep_ux_browser.mjs",
    "test_gen_completion.py": "test_gen_completion.py",
    "test_engine.mjs": "test_engine.mjs",
    "test_engine_shards.mjs": "test_engine_shards.mjs",
    "test_engine_release.mjs": "test_mochi_engine.mjs",
    "test_setup_tasks.py": "test_setup_tasks.py",
    "test_fill_replay.py": "test_fill_replay.py",
    "test_odds_gpu.py": "test_odds_gpu.py",
    "test_small_fixes_browser.mjs": "test_web6_small_fixes_browser.mjs",
    "test_tag_stats.py": "test_tag_stats.py",
    "test_engine_runtime.py": "test_engine_runtime.py",
    "test_engine_host.py": "test_engine_host.py",
    "test_image_parse.py": "test_image_parse.py",
    "test_fetch_lora_manager.py": "test_fetch_lora_manager.py",
    "test_fetch_card_art.py": "test_fetch_card_art.py",
    "test_fetch_upscale.py": "test_fetch_upscale.py",
    "test_fetch_pose.py": "test_fetch_pose.py",
    "test_fetch_face.py": "test_fetch_face.py",
    "test_fetch_tagger.py": "test_fetch_tagger.py",
    "test_server.py": "test_server.py",
    "test_launchers.py": "test_mochi_launchers.py",
    "test_smoke.py": "test_mochi_smoke.py",
    "test_lexicon_rebuild.py": "test_lexicon_rebuild.py",
    "run.py": "run_mochi_tests.py",
    "test_ink_intro_browser.mjs": "test_ink_intro_browser.mjs",
    "test_build_desktop.py": "test_build_desktop.py",
    "test_tag_completer.py": "test_tag_completer.py",
    "test_v72_variety.py": "test_v72_variety.py",
    # V7.3 避開重複：核心扣分（Python）、hand-memory.js 單元、跨分頁與重開的瀏覽器測試。
    # web6/hand-memory.js 本身不用列：tracked("web6") 連還沒 commit 的新檔都會搬。
    "test_v73_variety.py": "test_v73_variety.py",
    "test_v8_inference.py": "test_v8_inference.py",
    "test_v9_training.py": "test_v9_training.py",
    "test_hand_memory.mjs": "test_hand_memory.mjs",
    "test_v73_browser.mjs": "test_v73_browser.mjs",
    "test_pixai_tagger.py": "test_pixai_tagger.py",
}
# 開源版自己的檔：不覆蓋、也不當成「上游已刪」清掉。
MOCHI_OWN = {"README.md", "CLAUDE.md", "start.bat", "start.sh", ".gitignore", ".gitattributes", "LICENSE"}
# three.js 的授權跟著 build 一起帶。
EXTRA_WEB = ["vendor/three/LICENSE", "vendor/opencc/LICENSE", "vendor/opencc/NOTICE"]
# 墨池的 MCP（mcp/mochi-mcp.mjs）載入的共用檔：網頁本身不載入，爬不到。
EXTRA_WEB += ["trace-copy.js"]
# 伺服器讀的資料（網頁不直接載，爬不到）：卡片詳情的「相關的牌」、Danbooru wiki 說明。
EXTRA_WEB += ["related_tags.json", "tag_wiki.json"]
# 牌系（tagmap-view.js）的 Danbooru 數字：伺服器 /api/tag-links 讀，網頁不直接載入，爬不到。
EXTRA_WEB += ["tag_links.json"]
# AI 補牌小模型（tag_completer.py）：伺服器 /api/complete 讀，網頁不直接載入，爬不到。
EXTRA_WEB += ["tag_completer.npz"]
# 規則體檢審過的決定：merge_lexicon.py 重做詞庫要讀（親戚、附帶），網頁不載入，爬不到。
EXTRA_WEB += ["rule_audit_review.json"]

# (開源版的路徑, 原字串, 換成) —— 原字串找不到就印 WARN。
REWRITES = [
    *[(f"web/{f}", "start-web6.bat", "start.bat") for f in ("about.html", "album.js", "app.js", "arch.html", "arch.js", "book.js", "fuse.js", "film.js", "locales/en.js")],
    ("web/locales/en.js", "Start or restart the web6 server.", "Start or restart the server."),
    ("web/i18n.js", "Changes apply to all web6 pages.", "Changes apply to every page."),
    ("web/i18n.js", "切換會套用到 web6 所有頁面。", "切換會套用到所有頁面。"),
    ("web/language.js", "every web6 route", "every page"),
    ("web/locale.css", "UI changes are scoped to web6 and to the active document language.", "UI changes are scoped to the active document language."),
    ("web/film.js", '"git clone https://github.com/bosen12/danbooru_tag_random"', '"git clone https://github.com/bosen12/danbooru_tag_mochi"'),
    ("web/film.js", '"GitHub · danbooru_tag_random"', '"GitHub · danbooru_tag_mochi"'),
    ("server.py", 'port = int(cfg("server.port", "PORT", 8787))', 'port = int(cfg("server.port", "PORT", 8796))'),
    ("server.py", '"DanbooruTagRandom (https://github.com/bosen12/danbooru_tag_random, 1.0)"', '"DanbooruTagMochi (https://github.com/bosen12/danbooru_tag_mochi, 1.0)"'),
    ("config.example.json", '"port": 8787,', '"port": 8796,'),
    # 範例路徑換成開源版的資料夾名（每一處都換）。
    ("mcp/README.md", "danbooru_tag_random", "danbooru_tag_mochi"),
    ("scripts/fetch_card_art.py", "github.com/bosen12/danbooru_tag_random/releases/download/", "github.com/bosen12/danbooru_tag_mochi/releases/download/"),
    ("scripts/card-art-check.bat", "(start.bat, start-web6.bat, start-zipu.bat)", "(start.bat)"),
    ("scripts/pose-assets-check.bat", "called by start-web6.bat and start-web7.bat.", "called by start.bat."),
    ("scripts/upscale-model-check.bat", "called by start-web6.bat and start-test.bat.", "called by start.bat."),
    ("tests/test_i18n.mjs", "'web6/language.js'", "'web/language.js'"),
    ("tests/test_i18n.mjs", "'web6 must provide", "'web must provide"),
    ("tests/test_i18n.mjs", "'web6/i18n.js'", "'web/i18n.js'"),
    ("tests/test_i18n.mjs", "console.log('web6 language", "console.log('language"),
]

LOCAL_EXT = r"js|mjs|css|json|html|svg|png|webp|woff2|wasm|bin|glb|jpg|mp3|ogg|wav"
TEXT_EXT = {".js", ".mjs", ".css", ".json", ".html", ".svg", ".py", ".bat", ".md", ".txt"}


def tracked(prefix: str) -> list[str]:
    """進版控的檔，加上新增還沒 commit、也沒被 .gitignore 擋掉的（同步常在 commit 之前跑）。"""
    out = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", prefix], cwd=ROOT, capture_output=True, check=True).stdout
    return sorted({p for p in out.decode("utf-8").split("\0") if p and (ROOT / p).is_file()})


def shared_web_files() -> list[str]:
    """web6 頁面實際載入、web6 裡沒有而由 web/ 補上的檔（相對 web/ 的路徑）。"""
    def locate(served: str) -> Path | None:
        served = served.lstrip("/").split("?")[0].split("#")[0]
        for base in (W6, WEB):
            p = (base / served).resolve()
            if served and p.is_file() and (p.is_relative_to(W6) or p.is_relative_to(WEB)):
                return p
        return None

    def served_of(p: Path) -> str:
        return (p.relative_to(W6) if p.is_relative_to(W6) else p.relative_to(WEB)).as_posix()

    queue = sorted(W6.glob("*.html"))
    seen = set(queue)
    while queue:
        f = queue.pop()
        if f.suffix not in (".html", ".js", ".mjs", ".css"):
            continue
        src = f.read_text(encoding="utf-8", errors="replace")
        specs = set()
        if f.suffix == ".html":
            specs |= set(re.findall(r"""(?:src|href)=["']([^"']+)["']""", src))
        if f.suffix in (".html", ".js", ".mjs"):
            specs |= set(re.findall(r"""(?:import|export)[^"'`;]*?from\s*["']([^"']+)["']""", src))
            specs |= set(re.findall(r"""import\s*\(\s*["']([^"']+)["']\s*\)""", src))
            specs |= set(re.findall(r"""import\s+["']([^"']+)["']""", src))
            specs |= set(re.findall(rf"""["'`](\.{{0,2}}/?[\w./-]+\.(?:{LOCAL_EXT}))["'`]""", src))
        if f.suffix == ".css":
            specs |= set(re.findall(r"""url\(\s*["']?([^"')]+)["']?\s*\)""", src))
        base = Path(served_of(f)).parent.as_posix()
        for spec in specs:
            if re.match(r"(https?:|data:|blob:|#|mailto:|javascript:)", spec) or spec.startswith("/api/") or re.search(r"[${}]", spec):
                continue
            served = spec if spec.startswith("/") else str(Path(base, spec).as_posix())
            served = re.sub(r"(^|/)\./", r"\1", served)
            while "/../" in served or served.startswith("../"):
                served = re.sub(r"[^/]+/\.\./", "", served, count=1) if "/../" in served else served[3:]
            p = locate(served)
            if p and p not in seen:
                seen.add(p)
                queue.append(p)
    # web/cards/ 是下載或自己烘的卡面（不進版控），不同步。
    return sorted({r for p in seen if p.is_relative_to(WEB) for r in [p.relative_to(WEB).as_posix()] if not r.startswith("cards/")} | set(EXTRA_WEB))


def plan() -> dict[str, Path]:
    """開源版路徑 → 這邊的來源檔。"""
    files: dict[str, Path] = {}
    for rel in tracked("web6"):
        files["web/" + rel[len("web6/"):]] = ROOT / rel
    for rel in shared_web_files():
        files.setdefault("web/" + rel, WEB / rel)
    for f in ROOT_FILES:
        files[f] = ROOT / f
    for f in SCRIPT_FILES + LEXICON_FILES:
        files["scripts/" + f] = ROOT / "scripts" / f
    # 給 AI 用的 MCP 伺服器（Claude、Codex、Grok Build）：整個資料夾照搬。
    for rel in tracked("mcp"):
        files[rel] = ROOT / rel
    for rel in tracked("web/lexicon_parts"):
        files[rel] = ROOT / rel
    # 小工具（合併舊版烤好的卡面 card_tool/merge-cards.bat）：整個資料夾照搬。
    for rel in tracked("card_tool"):
        files[rel] = ROOT / rel
    # 內建生圖引擎（engine_host.py 開的，engine/vendor 是 ComfyUI 的推論核心）：整個資料夾照搬。
    for rel in tracked("engine"):
        files[rel] = ROOT / rel
    # 桌面版的殼（Tauri）和安裝檔設定：整個資料夾照搬（target/、build.rs 複製出來的檔由 desktop/.gitignore 擋掉）。
    for rel in tracked("desktop"):
        files[rel] = ROOT / rel
    for target, source in TEST_FILES.items():
        files["tests/" + target] = ROOT / "scripts" / source
    return files


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--to", default=str(ROOT.parent / "danbooru_tag_mochi"))
    ap.add_argument("--check", action="store_true", help="只列出會變的檔，不寫")
    ap.add_argument("--strict", action="store_true", help="跟 --check 一起用：有任何要更新、要刪的檔就回 1（給 CI 擋忘了同步）")
    args = ap.parse_args()
    dest = Path(args.to)
    if not (dest / ".git").is_dir():
        print(f"{dest} 不是 git repo（先 clone https://github.com/bosen12/danbooru_tag_mochi）")
        return 2

    files = plan()
    rewrites: dict[str, list[tuple[str, str]]] = {}
    for path, old, new in REWRITES:
        rewrites.setdefault(path, []).append((old, new))

    changed, warns, pending = [], [], []
    for rel, src in sorted(files.items()):
        if rel in MOCHI_OWN:
            continue
        data = src.read_bytes()
        if Path(rel).suffix in TEXT_EXT:
            # 開源版的 .gitattributes：.bat 是 CRLF（cmd 的 goto 才不會出錯），其他文字檔 LF。
            data = data.replace(b"\r\n", b"\n")
            if rel.endswith(".bat"):
                data = data.replace(b"\n", b"\r\n")
        if rel in rewrites:
            text = data.decode("utf-8")
            for old, new in rewrites[rel]:
                if old in text:
                    text = text.replace(old, new)
                elif new not in text:
                    warns.append(f"WARN {rel}: 找不到要換的「{old}」")
            data = text.encode("utf-8")
        out = dest / rel
        have = out.read_bytes() if out.is_file() else None
        if have is not None and Path(rel).suffix in TEXT_EXT and not rel.endswith(".bat"):
            have = have.replace(b"\r\n", b"\n")  # 工作目錄可能是 CRLF：git 看起來一樣就不算變
        if have != data:
            changed.append(rel)
            pending.append((out, data))

    # 上游刪掉的：開源版 web/ 底下有、這次計畫裡沒有的（卡面圖不算）。
    stale = sorted(
        p.relative_to(dest).as_posix()
        for p in (dest / "web").rglob("*")
        if p.is_file() and not p.relative_to(dest / "web").as_posix().startswith("cards/") and p.relative_to(dest).as_posix() not in files
    )
    # 有 WARN（REWRITES 對不上）就一個檔都不寫：以前先寫完才印 WARN，開源版那幾行已經被換成這邊的字樣。
    if warns and not args.check:
        for w in warns:
            print(w)
        print("REWRITES 有對不上的：一個檔都沒寫。先改 sync_mochi.py 的 REWRITES 再同步。")
        return 1
    if not args.check:
        for out, data in pending:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(data)
        for rel in stale:
            (dest / rel).unlink()

    verb = "會更新" if args.check else "更新"
    print(f"{verb} {len(changed)} 個檔" + ("：" if changed else ""))
    for rel in changed:
        print("  " + rel)
    if stale:
        print(f"{'會刪掉' if args.check else '刪掉'}上游已經沒有的 {len(stale)} 個檔：")
        for rel in stale:
            print("  " + rel)
    for w in warns:
        print(w)
    if changed or stale:
        print(f"\n下一步：cd {dest} → python tests/run.py → git diff → commit、push")
    if warns:
        return 1
    return 1 if args.check and args.strict and (changed or stale) else 0


if __name__ == "__main__":
    sys.exit(main())
