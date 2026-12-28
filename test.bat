@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "PY="
python -c "import sys; raise SystemExit(sys.version_info.major != 3)" >nul 2>&1
if not errorlevel 1 set "PY=python"
if not defined PY (
  py -3 -c "import sys; raise SystemExit(sys.version_info.major != 3)" >nul 2>&1
  if not errorlevel 1 set "PY=py -3"
)
if not defined PY (
  echo Python 3 not found.
  echo Opening the download page. Install Python 3.9 or newer and tick
  echo "Add python.exe to PATH" in the installer, then run this file again.
  start "" "https://www.python.org/downloads/windows/"
  pause
  exit /b 1
)
where node >nul 2>&1
if errorlevel 1 (
  echo node not found.
  echo Install Node.js and tick "Add to PATH".
  pause
  exit /b 1
)
rem Default: run every stage below at once (scripts\test_parallel.mjs reads this list),
rem keep going on failure and list all failures at the end. "test.bat serial" = old one-by-one run.
rem goto, not a nested if-block: cmd /c drops exit /b codes set inside nested blocks.
if /i "%~1"=="serial" goto serial
set "TEST_PY=%PY%"
call node scripts\test_parallel.mjs %*
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
:serial
echo == engine (split, runs in parallel) ==
call node scripts\test_engine_shards.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == draw baselines ==
call node scripts\test_draw_baseline.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == draw trace ==
call node scripts\test_trace.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == scene/place merge contracts ==
call node scripts\test_scene_place_contracts.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == draw optimization contracts ==
call node scripts\test_draw_optimization.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == panel and pin matrix ==
call node scripts\test_loop_shards.mjs panel
if errorlevel 1 (
  pause
  exit /b 1
)
echo == Danbooru verifier ==
call node scripts\test_verify_danbooru_tags.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == related cards and wiki ==
call node scripts\test_related_cards.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == tag map view ==
call node scripts\test_tagmap_view.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_tagmap_audit.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == implies review ==
call node scripts\test_implies_review.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == draw invariants ==
call node scripts\test_block_shards.mjs scripts\audit_draw_invariants.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == clothing reachability ==
call node scripts\test_loop_shards.mjs clothing
if errorlevel 1 (
  pause
  exit /b 1
)
echo == lexicon integrity ==
call node scripts\test_lexicon_integrity.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == draw contracts ==
call node scripts\test_loop_shards.mjs contracts
if errorlevel 1 (
  pause
  exit /b 1
)
echo == client contracts ==
call node scripts\test_client_contracts.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_heat_cells_ui.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_slot_subs.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_slot_subs_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_heat_subs_data.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == web6 language (English edition) ==
call node scripts\test_web6_i18n.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == web6 composition UX ==
call node scripts\test_supplement.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_ux.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == era mix / rating free ==
call node scripts\test_era_mix_rating_free.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_heat_rating.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_heat_cells.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == tab sync ==
call node scripts\test_tab_sync.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card search ==
call node scripts\test_card_search.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_skel_random.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_hires_stop_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_ai_reference.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_grok_polish_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_astra5_a_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_astra5_b_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_astra6_a_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_astra6_b_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_motion_transitions_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_hand_reflow_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_fav_chars_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_pool_state_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_replay_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == mochi MCP ==
call node scripts\test_mochi_mcp.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == mochi iPhone bridge ==
call node scripts\test_mobile_bridge.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == favorite characters sync ==
call node scripts\test_fav_chars_sync.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == fuse trial scheduling ==
call node scripts\test_fuse_scheduling.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == mochi draw batches ==
call node scripts\test_web6_batch.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == motion runtime ==
call node scripts\test_motion_runtime.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == opening animation (web6, ink-intro.js) ==
call node scripts\test_ink_intro_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == desktop build (installer, updater config) ==
call %PY% scripts\test_build_desktop.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == first-time setup (web6) ==
call %PY% scripts\test_setup_tasks.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == how common in images (web6) ==
call %PY% scripts\test_tag_stats.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == image parse (web6) ==
call %PY% scripts\test_image_parse.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == ComfyUI LoRA Manager install ==
call %PY% scripts\test_fetch_lora_manager.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == LoRA Civitai metadata ==
call %PY% scripts\test_civitai_meta.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == built-in engine switching ==
call %PY% scripts\test_engine_host.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == built-in engine runtime download ==
call %PY% scripts\test_engine_runtime.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == built-in engine API ==
call %PY% scripts\test_engine_api.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == FaceDetailer install ==
call %PY% scripts\test_fetch_face.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_fetch_tagger.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card art / upscale / pose install ==
call %PY% scripts\test_fetch_card_art.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_fetch_upscale.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_fetch_pose.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == generation completion, jobs, usage sync (web6) ==
call %PY% scripts\test_gen_completion.py
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_jobs.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == Mochi release: engine, launchers, clean-copy smoke ==
call node scripts\test_mochi_engine.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_mochi_launchers.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_mochi_smoke.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == lexicon rebuilds from its sources ==
call %PY% scripts\test_lexicon_rebuild.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == 3D studio ==
call node scripts\test_studio.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_studio_scene.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == scene x rating matrix ==
call node scripts\test_scene_rating_matrix.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == directional hard rules ==
call node scripts\test_directional_rules.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == no humans / crowd ==
call node scripts\test_no_humans.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_no_humans_pool.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_cast_counts.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == quiz ==
call node scripts\test_quiz.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == zipu (type shop game) ==
call node scripts\test_zipu.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card art (shared card faces) ==
call node scripts\test_card_art.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card thumbnails (temp folder, needs ffmpeg) ==
%PY% scripts\test_card_thumbnails.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == web6 page state (no broad :has) ==
call node scripts\test_web6_style_state.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == fuse (mochi overprint table) ==
call node scripts\test_fuse.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == prompt audit ==
call node scripts\test_shadow_generation.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_validate_gold.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_eval_shadow.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\prompt_audit\validate_gold.mjs scripts\prompt_audit\r42.json scripts\prompt_audit\r42_gold.json
if errorlevel 1 (
  pause
  exit /b 1
)
echo == recipes ==
%PY% scripts\test_recipes.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card usage ==
%PY% scripts\test_card_usage.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI assistant backend ==
%PY% scripts\test_assistant.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI assistant tools ==
call node scripts\test_assistant_tools.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI assistant chat (web6 browser) ==
call node scripts\test_web6_assistant_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == round 6 regressions (storage, MCP errors, album, UI) ==
%PY% scripts\test_round6_storage.py
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_round6_mcp.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_round6_album.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_round6_ui.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_go_float_scroll_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_ai_polish_chat.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_ai_sol_ui.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_ai_found_float.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_ai_polish_grok.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_perf_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_loop_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI fill: avoid repeats (V7.3 hand memory) ==
call node scripts\test_hand_memory.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_v73_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI fill: V7.3 variety ==
call %PY% scripts\test_v73_variety.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI fill: core ==
call %PY% scripts\test_tag_completer.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == AI fill: V7.2 variety, replay page ==
call %PY% scripts\test_v72_variety.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_odds_gpu.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_fill_replay.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == PixAI tagger ==
call %PY% scripts\test_pixai_tagger.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card decks ==
%PY% scripts\test_card_decks.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == astra6 stores ==
%PY% scripts\test_astra6_c.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == card groups ==
%PY% scripts\test_card_groups.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == data import ==
%PY% scripts\test_data_import.py
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_card_groups_engine.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_character_groups.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_wall_trim.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_card_groups_client.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_copy_text.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_draw_pool_ready.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_parse_race.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_prerender_handoff.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == custom cards ==
%PY% scripts\test_custom_cards.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == server ==
%PY% scripts\test_server.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == gen log cap ==
%PY% scripts\test_gen_log_cap.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == gen log by tag rating ==
%PY% scripts\test_gen_log_bytag_rating.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == discord routes ==
%PY% scripts\test_discord_routes.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == negative prompts ==
%PY% scripts\test_negative_prompts.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == workflow profiles ==
%PY% scripts\test_workflows.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == tag rules ==
call node scripts\test_characters.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_clothing_dependencies.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_kink_tags.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_selected_slots.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_rename_custom_tag.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == round 6 tags ==
call node scripts\test_round6_tags.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == mutex index and prefilter ==
call node scripts\test_m_mutex_index.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_m_prefilter_draft.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_m_prefilter_wired.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_draw_stage_hooks.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == web6 hand dock, page entrance ==
call node scripts\test_hand_dock_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_hand_morph_cleanup.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_page_entrance.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_page_entrance_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == web6 card images, fonts ==
call node scripts\test_web6_card_images.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call node scripts\test_web6_fonts.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_web6_font_coverage.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == web6 small fixes ==
call node scripts\test_web6_small_fixes_browser.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == image revalidation, Hires cleanup ==
call %PY% scripts\test_image_revalidation.py
if errorlevel 1 (
  pause
  exit /b 1
)
call %PY% scripts\test_hires_prune.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo == every test has a runner ==
call node scripts\test_inventory.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
echo == server live (fake comfy) ==
%PY% scripts\test_server_live.py
if errorlevel 1 (
  pause
  exit /b 1
)
echo.
echo all ok
