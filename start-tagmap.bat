@echo off
setlocal EnableExtensions
cd /d "%~dp0"
rem tag relation map (tagmap/): read-only, needs web/cards and tagmap/tag_links.json
rem rebuild the numbers with: python scripts\build_tag_map.py
set "WEB_DIR=tagmap"
set "PORT=8802"
set "HOST=127.0.0.1"
set "PYTHONUTF8=1"
set "NO_SETUP=1"
set "NO_CARD_BAKE=1"
set "NO_CARD_FETCH=1"
set "NO_LORA_MANAGER_FETCH=1"
set "NO_UPSCALE_FETCH=1"
set "NO_POSE_FETCH=1"
set "NO_FACE_FETCH=1"
set "NO_OUTPUT_PRUNE=1"
set "NO_HIRES_PRUNE=1"
set "OPEN_BROWSER=1"
echo tag map  http://127.0.0.1:%PORT%/
python server.py
pause
