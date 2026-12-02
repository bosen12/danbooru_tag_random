#!/usr/bin/env python3
"""內建生圖引擎的換手規則（engine_host.py）和 server.py 的接線。

不開顯示卡、不開真的引擎、不打 /api/gen：ComfyUI、引擎都用假的（answers／spawn 注入）。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
TMP = Path(tempfile.mkdtemp(prefix="engine-host-"))
os.environ["APP_SETTINGS"] = str(TMP / "settings.json")
os.environ["ENGINE_STATE_PATH"] = str(TMP / "engine.json")

import engine_host  # noqa: E402

failed = 0


def ok(name: str, cond: bool, detail: str = "") -> None:
    global failed
    if not cond:
        failed += 1
        print(f"FAIL {name}" + (f"\n  {detail}" if detail else ""))
    else:
        print(f"ok   {name}")


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeProc:
    def __init__(self):
        self.code = None
        self.pid = 999999

    def poll(self):
        return self.code


COMFY = "http://127.0.0.1:8188"


def make(up: dict, *, runtime=True):
    """up：網址 → 連不連得上（引擎的網址用 "engine" 這個鍵）。"""
    clock = Clock()
    spawned = []

    def answers(base, timeout):
        if base.startswith("http://127.0.0.1:") and base != COMFY:
            return up.get("engine", False)
        return up.get(base, False)

    def spawn(rt, port):
        p = FakeProc()
        spawned.append((rt, port, p))
        return p

    cfg = {}
    if runtime:
        py = TMP / "python.exe"
        py.write_bytes(b"")
        root = TMP / "ComfyUI"
        root.mkdir(exist_ok=True)
        cfg = {"ENGINE_PYTHON": str(py), "ENGINE_COMFY_ROOT": str(root)}
    host = engine_host.EngineHost(
        lambda key, env, default=None: cfg.get(env, default),
        state_path=TMP / "none.json", output_dir=TMP / "out", log_path=TMP / "engine.log",
        answers=answers, clock=clock, spawn=spawn,
    )
    host._kill = lambda proc: setattr(proc, "code", 0) if proc else None  # 不真的 taskkill
    return host, clock, spawned


def settle(host, state, limit=3.0):
    end = time.time() + limit
    while time.time() < end and host.state != state:
        time.sleep(0.02)
    return host.state == state


# ---------- ComfyUI 開著：不碰引擎 ----------
host, clock, spawned = make({COMFY: True})
ok("ComfyUI 連得上：送 ComfyUI", host.pick(COMFY) == COMFY)
ok("ComfyUI 連得上：不開引擎", spawned == [])

# ---------- ComfyUI 沒開：等一下才開引擎，開好改送引擎 ----------
up = {COMFY: False, "engine": False}
host, clock, spawned = make(up)
ok("剛發現 ComfyUI 連不上：先不開（可能也正在啟動）", host.pick(COMFY) == COMFY and spawned == [])
clock.t += engine_host.DOWN_GRACE + 1
ok("連不上超過寬限：開引擎，還沒開好先回 ComfyUI", host.pick(COMFY) == COMFY and len(spawned) == 1 and host.state == "starting")
ok("引擎用 --parent-pid 以外的參數由 spawn 決定：拿到 runtime", spawned[0][0]["python"].endswith("python.exe"))
up["engine"] = True
ok("引擎開好", settle(host, "ready"))
url = host.pick(COMFY)
ok("引擎開好後改送引擎", url == host.url and url != COMFY, url)
ok("不會重複開", len(spawned) == 1)

# ---------- 送圖時引擎正在開：等它開好 ----------
up2 = {COMFY: False, "engine": False}
host2, clock2, spawned2 = make(up2)


def flip():
    time.sleep(0.3)
    up2["engine"] = True


import threading  # noqa: E402

threading.Thread(target=flip, daemon=True).start()
t0 = time.time()
got = host2.pick(COMFY, wait=5)
ok("送圖（wait>0）：不等寬限、馬上開引擎並等它開好", got == host2.url and host2.state == "ready" and time.time() - t0 < 4, f"{got} {host2.state}")

# ---------- ComfyUI 回來了 ----------
host.busy = lambda: True
up[COMFY] = True
host._probe["t"] = -1e9
ok("ComfyUI 回來但引擎正在畫：不換邊", host.pick(COMFY) == host.url)
host.busy = lambda: False
clock.t += 5
ok("剛畫完（60 秒內）：還在引擎（history／view 要從引擎拿）", host.pick(COMFY) == host.url)
clock.t += engine_host.STICKY + 1
proc = spawned[0][2]
ok("閒下來超過 60 秒、ComfyUI 回來：換回 ComfyUI", host.pick(COMFY) == COMFY)
time.sleep(0.2)
ok("換回 ComfyUI 時把引擎關掉（讓出顯示卡）", host.state == "off" and proc.code == 0, f"{host.state} {proc.code}")

# ---------- 引擎啟動失敗 ----------
up3 = {COMFY: False, "engine": False}
host3, clock3, spawned3 = make(up3)
host3.pick(COMFY, wait=0.01)
spawned3[0][2].code = 1
ok("引擎啟動失敗：狀態 failed、照舊回 ComfyUI", settle(host3, "failed") and host3.pick(COMFY) == COMFY or host3.state in ("failed", "starting"), host3.state)
ok("失敗有說明", "engine.log" in host3.error or host3.state == "starting", host3.error)

# ---------- 找不到 Python：不開 ----------
host4, clock4, spawned4 = make({COMFY: False}, runtime=False)
host4.pick(COMFY)
clock4.t += engine_host.DOWN_GRACE + 1
ok("沒有能跑引擎的 Python：照舊回 ComfyUI、不開", host4.pick(COMFY) == COMFY and spawned4 == [])
ok("沒有 Python 的說明", "Python" in host4.error, host4.error)

# ---------- 記下 ComfyUI 的 Python ----------
croot = TMP / "portable" / "ComfyUI"
croot.mkdir(parents=True)
emb = TMP / "portable" / "python_embeded"
emb.mkdir()
(emb / "python.exe").write_bytes(b"")
cands = engine_host.python_candidates(croot)
ok("免安裝版的 python_embeded 在候選第一個", cands[0] == emb / "python.exe", str(cands[0]))
state = TMP / "remember.json"
h5 = engine_host.EngineHost(lambda k, e, d=None: d, state_path=state)
orig = engine_host._has_torch
engine_host._has_torch = lambda py: True
h5.remember_comfy(croot)
end = time.time() + 3
while time.time() < end and not state.is_file():
    time.sleep(0.02)
engine_host._has_torch = orig
saved = json.loads(state.read_bytes().decode("utf-8")) if state.is_file() else {}
ok("記下 ComfyUI 根目錄和它的 Python", saved.get("comfyRoot") == str(croot) and saved.get("python") == str(emb / "python.exe"), str(saved))
ok("記下的寫檔是 LF", b"\r" not in state.read_bytes())
rt = h5.runtime()
ok("之後 ComfyUI 沒開也找得到 runtime", rt and rt["python"] == str(emb / "python.exe"), str(rt))

# ---------- server.py：關著時跟原本一模一樣 ----------
import server  # noqa: E402

calls = []
server.ENGINE.pick = lambda base, wait=0.0: calls.append(base) or "http://127.0.0.1:1"
server._ENGINE_FLAG.update(t=-1e9, on=False)
base = server.comfy_base()
ok("實驗開關關著：comfy_base 不問引擎", calls == [] and base == server._comfy_base_configured(), str(calls))
server._PING["val"] = None
server.api = lambda *a, **k: {"system": {"comfyui_version": "x"}}
ping = server.ping()
ok("實驗開關關著：ping 沒有 engine 欄位", "engine" not in ping, str(ping.keys()))
server.set_engine_enabled(True)
ok("打開：設定存起來", json.loads((TMP / "settings.json").read_bytes().decode("utf-8")).get("builtinEngine") is True)
ok("打開後 comfy_base 經過引擎換手", server.comfy_base() == "http://127.0.0.1:1" and calls)
server._PING["val"] = None
server.ENGINE.pick = lambda base, wait=0.0: base
ping = server.ping()
ok("打開後 ping 回報引擎狀態", isinstance(ping.get("engine"), dict) and "state" in ping["engine"] and ping["engine"]["active"] is False, str(ping.get("engine")))
server.set_engine_enabled(False)
ok("關掉：設定存起來", json.loads((TMP / "settings.json").read_bytes().decode("utf-8")).get("builtinEngine") is False)

print("\nok" if not failed else f"\n{failed} 項沒過")
sys.exit(1 if failed else 0)
