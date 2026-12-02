#!/usr/bin/env python3
"""civitai_meta.py：缺 metadata 的 LoRA、雜湊快取、Civitai 結果寫成 LoRA Manager 同格式。

全部用假的 http_get，不連 Civitai，也不碰使用者的 LoRA 資料夾。
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

_tmp = Path(tempfile.mkdtemp(prefix="civitai-meta-"))
os.environ["MOCHI_CIVITAI_HASH_CACHE"] = str(_tmp / "hashes.json")

import civitai_meta as cm  # noqa: E402
import lora_scan  # noqa: E402

failed = 0


def ok(name: str, cond: bool, detail: str = "") -> None:
    global failed
    if cond:
        print(f"ok   {name}")
    else:
        failed += 1
        print(f"FAIL {name}" + (f"\n  {detail}" if detail else ""))


def dump(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def version_payload() -> dict:
    return {
        "id": 630405,
        "modelId": 556932,
        "name": "v1",
        "baseModel": "Illustrious",
        "trainedWords": ["hatsune_miku", "<lora:foo:1>, extra tag"],
        "model": {
            "name": "星空角色",
            "type": "LORA",
            "tags": ["portrait"],
            "description": "說明",
        },
        "images": [
            {
                "url": "https://image.civitai.com/x/abc/original=true/1.mp4",
                "type": "video",
                "nsfwLevel": 1,
            },
            {
                "url": "https://image.civitai.com/x/abc/original=true/2.jpeg",
                "type": "image",
                "nsfwLevel": 4,
            },
        ],
    }


def fake_hit(urls: list):
    body = dump(version_payload())
    image = b"\xff\xd8\xff\xd9"

    def http_get(url: str):
        urls.append(url)
        if "/model-versions/by-hash/" in url:
            return (200, body)
        if url.endswith(".mp4") or ".mp4" in url:
            return (500, b"video")
        return (200, image)

    return http_get


def read_like_mochi(folder: Path, stem: str) -> dict:
    """跟 lora_scan.build_lora_list 掃本機檔的那段一樣，只是範圍限在這個暫存資料夾。"""
    orig_scan = lora_scan.scan_roots
    orig_lm = lora_scan.lora_manager_list
    try:
        lora_scan.lora_manager_list = lambda *a, **k: None
        lora_scan.scan_roots = lambda: (folder, folder, [])
        lora_scan.reset_cache()
        data = lora_scan.build_lora_list()
    finally:
        lora_scan.scan_roots = orig_scan
        lora_scan.lora_manager_list = orig_lm
        lora_scan.reset_cache()
    items = [it for it in data.get("items") or [] if it.get("file") == stem + ".safetensors"]
    return items[0] if items else {}


def reset_backoff() -> None:
    cm._next_request_at = 0.0
    cm._backoff_step = 2.0


# ---------- missing ----------
miss_root = _tmp / "missing"
write(miss_root / "has.safetensors", b"has")
write(miss_root / "has.metadata.json", b"{}")
write(miss_root / "sub" / "need.safetensors", b"need")
write(miss_root / "note.txt", b"nope")
write(miss_root / "pic.png", b"png")
other = _tmp / "missing-b"
write(other / "also.safetensors", b"also")
found = [p.name for p in cm.missing([miss_root, other])]
ok("缺 metadata 的才列出（含子資料夾）", found == ["also.safetensors", "need.safetensors"], str(found))
ok("已經有 metadata.json 的跳過", "has.safetensors" not in found)
ok("不是 safetensors 的不列", "note.txt" not in found and "pic.png" not in found)

# ---------- sha256 ----------
reset_backoff()
blob = b"abcdefghijklmnopqrstuvwxyz" * 20
hashed = _tmp / "hash" / "model.safetensors"
write(hashed, blob)
cm.HASH_CHUNK = 3
try:
    digest = cm.sha256_of(hashed)
finally:
    cm.HASH_CHUNK = 4 * 1024 * 1024
expect = hashlib.sha256(blob).hexdigest()
ok("雜湊跟已知內容一致（分塊讀完）", digest == expect, digest)
cm._hash_mem = None
ok("快取寫進檔、清掉記憶後仍對", cm.sha256_of(hashed) == expect)
cache_raw = Path(os.environ["MOCHI_CIVITAI_HASH_CACHE"]).read_bytes()
ok("快取檔裡有這份雜湊", expect.encode("ascii") in cache_raw)
ok("快取檔不是 CRLF", b"\r" not in cache_raw)

st = hashed.stat()
same_len = b"X" * len(blob)
write(hashed, same_len)
os.utime(hashed, ns=(st.st_atime_ns, st.st_mtime_ns))
ok("大小和修改時間沒變就用快取", cm.sha256_of(hashed) == expect, cm.sha256_of(hashed))
os.utime(hashed, ns=(st.st_atime_ns, st.st_mtime_ns + 10_000_000_000))
changed = hashlib.sha256(same_len).hexdigest()
ok("檔案改了（修改時間變了）會重算", cm.sha256_of(hashed) == changed, cm.sha256_of(hashed))

# ---------- 查到：metadata + 靜態預覽，墨池讀得到 ----------
reset_backoff()
scan_dir = _tmp / "scan"
lora = scan_dir / "star.safetensors"
write(lora, b"star-lora-bytes")
urls: list[str] = []
result = cm.fetch(lora, http_get=fake_hit(urls))
meta_path = scan_dir / "star.metadata.json"
raw = meta_path.read_bytes() if meta_path.is_file() else b""
ok("查到會寫 metadata.json", result.get("status") == "ok" and meta_path.is_file(), str(result))
ok("metadata 用 LF", b"\r" not in raw)
ok("沒留下寫一半的暫存檔", list(scan_dir.glob("*.tmp")) == [], str(list(scan_dir.glob("*.tmp"))))
preview = scan_dir / "star.jpeg"
ok("預覽圖是靜態 jpeg、內容是下載的位元組", preview.is_file() and preview.read_bytes() == b"\xff\xd8\xff\xd9")
ok(
    "預覽檔名對得上 LORA_PREVIEW_EXTS",
    any((scan_dir / ("star" + ext)).is_file() for ext in lora_scan.LORA_PREVIEW_EXTS),
)
image_urls = [u for u in urls if "by-hash" not in u]
ok("預覽網址縮到寬度 450、不是原圖", len(image_urls) == 1 and "width=450" in image_urls[0] and "original=true" not in image_urls[0], str(image_urls))
ok("影片預覽不會去抓", all(".mp4" not in u for u in urls), str(urls))
item = read_like_mochi(scan_dir, "star")
ok("墨池讀得到 title", item.get("title") == "星空角色", str(item.get("title")))
ok("墨池讀得到 trainedWords（角括號會剝掉）", item.get("trainedWords") == ["hatsune_miku", "extra tag"], str(item.get("trainedWords")))
ok("墨池讀得到 base_model", item.get("base_model") == "Illustrious", str(item.get("base_model")))
ok("墨池讀得到預覽檔名", item.get("preview") == "star.jpeg", str(item.get("preview")))
meta = json.loads(raw.decode("utf-8")) if raw else {}
civ = meta.get("civitai") or {}
ok("civitai.id / modelId 照 API 留下", civ.get("id") == 630405 and civ.get("modelId") == 556932, str(civ.get("id")))

# ---------- 404：查不到的紀錄，7 天內不重查 ----------
reset_backoff()
missing_lora = _tmp / "nf" / "gone.safetensors"
write(missing_lora, b"gone")
calls = []


def http_404(url: str):
    calls.append(url)
    return (404, b'{"error":"Not Found"}')


first = cm.fetch(missing_lora, http_get=http_404)
nf_path = missing_lora.with_suffix(".metadata.json")
nf = json.loads(nf_path.read_bytes().decode("utf-8")) if nf_path.is_file() else {}
ok("404 會寫查不到的紀錄", first.get("status") == "not_found" and nf.get("civitai_deleted") is True and nf.get("from_civitai") is False, str(nf)[:300])
ok("查不到的紀錄有時間", isinstance(nf.get("last_checked_at"), (int, float)) and nf["last_checked_at"] > 0)
again = []
second = cm.fetch(missing_lora, http_get=lambda url: again.append(url) or (200, dump(version_payload())))
ok("7 天內不重查", again == [] and second.get("status") == "not_found", str(again))
stale = dict(nf)
stale["last_checked_at"] = float(nf["last_checked_at"]) - 8 * 24 * 60 * 60
write(nf_path, dump(stale))
later = []
third = cm.fetch(missing_lora, http_get=fake_hit(later))
refreshed = json.loads(nf_path.read_bytes().decode("utf-8"))
ok("7 天後會再查，查到就換成正式資料", third.get("status") == "ok" and refreshed.get("model_name") == "星空角色" and later, str(third))

# ---------- 429 / 5xx / 網路錯誤：不寫檔 ----------
reset_backoff()


def expect_no_file(label: str, http_get) -> None:
    folder = _tmp / "err" / label
    path = folder / "x.safetensors"
    write(path, b"x")
    try:
        got = cm.fetch(path, http_get=http_get)
    except Exception as exc:  # 網路錯誤要吃掉，不能炸
        ok(label + " 不丟例外", False, repr(exc))
        return
    meta = path.with_suffix(".metadata.json")
    ok(label + " 不寫檔", got.get("status") == "error" and not meta.is_file() and list(folder.glob("*.tmp")) == [], str(got))


expect_no_file("429", lambda url: (429, b"slow down"))
expect_no_file("5xx", lambda url: (503, b"unavailable"))
expect_no_file("網路錯誤", lambda url: (_ for _ in ()).throw(OSError("offline")))

# ---------- 已有的 metadata 不覆蓋 ----------
reset_backoff()
kept = _tmp / "keep" / "keep.safetensors"
write(kept, b"keep")
original = dump({"model_name": "KEEP", "from_civitai": True, "civitai": {"id": 9, "modelId": 8, "trainedWords": ["old"], "baseModel": "Pony"}, "base_model": "Pony", "last_checked_at": 1})
write(kept.with_suffix(".metadata.json"), original)
kept_calls = []
skipped = cm.fetch(kept, http_get=lambda url: kept_calls.append(url) or (200, dump(version_payload())))
ok("已經有的 metadata.json 不被覆蓋", kept.with_suffix(".metadata.json").read_bytes() == original and kept_calls == [] and skipped.get("status") == "skipped", str(skipped))

# ---------- 已經有預覽圖（使用者自己放的）：沿用，不下載、不蓋掉 ----------
reset_backoff()
own = _tmp / "own" / "own.safetensors"
write(own, b"own-lora")
write(own.with_suffix(".jpeg"), b"MINE")
own_urls: list[str] = []
own_res = cm.fetch(own, http_get=fake_hit(own_urls))
own_meta = json.loads(own.with_suffix(".metadata.json").read_bytes().decode("utf-8"))
ok("已有的預覽圖不被蓋掉", own.with_suffix(".jpeg").read_bytes() == b"MINE" and own_res.get("status") == "ok", str(own_res))
ok("已有預覽圖時不去下載圖", [u for u in own_urls if "by-hash" not in u] == [], str(own_urls))
ok("metadata 的 preview_url 指向已有的那張", own_meta.get("preview_url", "").endswith("own.jpeg"), own_meta.get("preview_url"))

# ---------- run：間隔、停止、過期的查不到 ----------
reset_backoff()
slept: list[float] = []
_real_sleep = cm.time.sleep
cm.time.sleep = lambda s: slept.append(float(s))
try:
    run_dir = _tmp / "run"
    write(run_dir / "a.safetensors", b"a")
    write(run_dir / "b.safetensors", b"b")

    def http_404_quiet(url: str):
        return (404, b"")

    slept.clear()
    summary = cm.run([run_dir], http_get=http_404_quiet)
    ok("run 處理缺資料的", summary.get("done") == 2 and (run_dir / "a.metadata.json").is_file() and (run_dir / "b.metadata.json").is_file(), str(summary))
    ok("每個之間至少間隔 1 秒", len(slept) == 1 and slept[0] >= 1, str(slept))

    stop_dir = _tmp / "stop"
    write(stop_dir / "c.safetensors", b"c")
    write(stop_dir / "d.safetensors", b"d")
    seen = []

    def on_progress(ev):
        seen.append(ev.get("path"))

    def stop():
        return len(seen) >= 1

    stopped = cm.run([stop_dir], stop=stop, on_progress=on_progress, http_get=http_404_quiet)
    made = [p.name for p in stop_dir.glob("*.metadata.json")]
    ok("可以中途停止", stopped.get("stopped") is True and made == ["c.metadata.json"] and len(seen) == 1, str(made))

    aged = _tmp / "aged"
    write(aged / "e.safetensors", b"e")
    cm.fetch(aged / "e.safetensors", http_get=http_404_quiet)
    nf = json.loads((aged / "e.metadata.json").read_bytes().decode("utf-8"))
    nf["last_checked_at"] = float(nf["last_checked_at"]) - 8 * 24 * 60 * 60
    write(aged / "e.metadata.json", dump(nf))
    aged_urls = []
    cm.run([aged], http_get=fake_hit(aged_urls))
    aged_meta = json.loads((aged / "e.metadata.json").read_bytes().decode("utf-8"))
    ok("run 會重查超過 7 天的查不到紀錄", aged_meta.get("model_name") == "星空角色" and aged_urls, aged_meta.get("model_name"))
finally:
    cm.time.sleep = _real_sleep

print()
print("ok" if not failed else f"{failed} failed")
sys.exit(1 if failed else 0)
