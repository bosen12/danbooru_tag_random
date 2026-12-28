"""V8 S1：補牌的加速（S1-D）跟原版 V7.3 逐張、逐位相同；S1 實驗旗標不給時也一樣。

對照組是 data/v73_baseline_snapshot/ 裡的 tag_completer.py、scene_plan.py（V7.3 凍結版），用別的名字載入，
資料（模型、詞庫、tag_links.json）指回這邊同一份。比整個回傳（牌、機率、步數、refined…，只略過 ms）。
- 跨分級（全年齡／敏感／情色／色情／不限制＋另選分級＋完整分級）、模式、連鎖與否、指定尺度、AI 先、引擎先、
  只補姿勢、暗房、時代，加上連抽（帶 avoid、sceneHistory、handHistory，讓前向記憶真的被重用）。
- 詞庫換一份（重新載入）時，牌名、遮罩的快取要跟著換：用改過的暫存詞庫比一次，再換回來比一次。
- _sim_apply_pin 跟原版逐一相同（隨機池子、keep_mutex、era_mix）。
- 前向記憶的陣列是唯讀的。

python scripts/test_v8_s1_equiv.py -v
"""
from __future__ import annotations

import contextlib
import importlib.util
import inspect
import json
import os
import random
import sys
import tempfile
import unittest
from pathlib import Path

for _blas_var in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_blas_var, str(min(4, os.cpu_count() or 1)))

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import scene_plan  # noqa: E402
import tag_completer  # noqa: E402

SNAP = ROOT / "data" / "v73_baseline_snapshot"
_V5_MODEL = SNAP / "tag_completer.npz"
PATHS = dict(
    model_path=_V5_MODEL if _V5_MODEL.exists() else tag_completer.MODEL_PATH,
    darkroom_path=tag_completer.DARKROOM_MODEL_PATH,
    lex_path=tag_completer.LEXICON_PATH,
)
CAST = ["1girl", "large breasts"]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod  # dataclass 要從 sys.modules 找得到自己
    spec.loader.exec_module(mod)
    return mod


def _here(path):
    try:
        return ROOT / Path(path).resolve().relative_to(SNAP.resolve())
    except ValueError:
        return path


_OLD = {}


def old():
    """凍結的 V7.3 (scene_plan, tag_completer)。路徑（模組變數、函式預設值）全部指回這邊。"""
    if not _OLD:
        _OLD["sp"] = _load("v73snap_scene_plan", SNAP / "scene_plan.py")
        tc = _OLD["tc"] = _load("v73snap_tag_completer", SNAP / "tag_completer.py")
        for name, value in list(vars(tc).items()):
            if isinstance(value, Path):
                setattr(tc, name, _here(value))
        for fn in list(vars(tc).values()):
            if inspect.isfunction(fn) and fn.__module__ == tc.__name__:
                if fn.__defaults__:
                    fn.__defaults__ = tuple(_here(d) if isinstance(d, Path) else d for d in fn.__defaults__)
                if fn.__kwdefaults__:
                    fn.__kwdefaults__ = {k: _here(d) if isinstance(d, Path) else d for k, d in fn.__kwdefaults__.items()}
    return _OLD["sp"], _OLD["tc"]


@contextlib.contextmanager
def _as_old():
    """原版 complete() 在函式裡 import scene_plan：呼叫期間把名字指到原版。"""
    sp, _tc = old()
    saved = sys.modules.get("scene_plan")
    sys.modules["scene_plan"] = sp
    try:
        yield
    finally:
        sys.modules["scene_plan"] = saved


def strip(res):
    return {k: v for k, v in res.items() if k != "ms"}


def run_new(pool, need=None, plan=True, **kw):
    kw = {**PATHS, **kw}
    if plan:
        kw["plan"] = scene_plan.Config()
    return tag_completer.complete_level(pool, need, **kw)


def run_old(pool, need=None, plan=True, **kw):
    sp, tc = old()
    kw = {**PATHS, **kw}
    if plan:
        kw["plan"] = sp.Config()
    with _as_old():
        return tc.complete_level(pool, need, **kw)


def has_model():
    try:
        return bool(tag_completer.status()["available"]) and (SNAP / "tag_completer.py").is_file()
    except Exception:  # noqa: BLE001
        return False


@unittest.skipUnless(has_model(), "沒有補牌模型或 V7.3 快照")
class TestS1Equivalence(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        meta = tag_completer._load_lex_meta()
        cls.by_tag = meta["by_tag"]
        lex = json.loads(tag_completer.LEXICON_PATH.read_text(encoding="utf-8"))["tags"]
        heat = {}
        for it in lex:
            if it.get("section") == "pose":
                h = "sex" if it.get("mutex") == "sex_act" else "flash" if it.get("mutex") == "clothes_action" else None
                if h:
                    heat.setdefault(h, []).append(it["tag"])
        cls.flash, cls.acts = heat["flash"], heat["sex"]

    def same(self, pool, need=None, label="", **kw):
        log_new, log_old = {}, {}
        a = run_new(pool, need, **{**kw, **({"plan_log": log_new} if kw.get("chain") else {})})
        b = run_old(pool, need, **{**kw, **({"plan_log": log_old} if kw.get("chain") else {})})
        self.assertEqual(strip(a), strip(b), label or (pool, kw))
        self.assertEqual(log_new, log_old, label)
        return [tag_completer._norm(i["tag"]) for i in a["items"]]

    def cases(self):
        hist = [["beach", "reading", "smile"], ["bathroom", "towel"], ["forest", "sundress"]]
        avoid = [t for b in hist for t in b]
        base = dict(chain=True, reroll=True, temperature=1.18, mode="context", limit=20)
        for rating, heat, need in (("general", "tease", None), ("sensitive", "flash", self.flash), ("questionable", "flash", self.flash),
                                   ("explicit", "sex", self.acts), ("explicit", "mixed", None), ("free", "flash", self.flash)):
            for seed in (13, 301):
                kw = dict(base, rating=rating, heat=heat, seed=seed)
                yield f"{rating}/{heat}/none/{seed}", CAST, need, dict(kw, scene_history=None, avoid=[])
                yield f"{rating}/{heat}/history/{seed}", CAST, need, dict(kw, scene_history=hist, avoid=avoid, hand_history=hist * 5)
                yield f"{rating}/{heat}/engine/{seed}", [*CAST, "library"], need, dict(kw, scene_history=hist, avoid=avoid, focus_tags=CAST)
                yield f"{rating}/{heat}/ai-first/{seed}", CAST, need, dict(kw, limit=12, scene_history=hist, avoid=avoid, reroll_guard=False)
        yield "manual", CAST, None, dict(base, rating="explicit", heat="mixed", seed=5, chain=False, avoid=avoid)
        yield "pose-only", CAST, None, dict(base, rating="sensitive", heat="flash", seed=7, section="pose", avoid=avoid, scene_history=hist)
        yield "free-picked", CAST, None, dict(base, rating="free", heat="mixed", seed=9, picked_rating="sensitive", scene_history=hist, avoid=avoid)
        yield "free-full", CAST, None, dict(base, rating="free", heat="mixed", seed=9, picked_rating="explicit", picked_full=True, scene_history=hist, avoid=avoid)
        yield "darkroom", [*CAST, "forest"], self.flash, dict(base, rating="free", heat="flash", seed=15, style="darkroom", quality="top", scene_history=hist, avoid=avoid)
        yield "era", ["1girl", "kimono"], None, dict(base, rating="general", heat="tease", seed=21, era="heian")
        yield "balanced-30", ["1girl", "beach"], None, dict(base, rating="sensitive", heat="mixed", seed=33, mode="balanced", limit=30, scene_history=hist, avoid=avoid)
        yield "safe-50", ["1girl", "office"], None, dict(base, rating="general", heat="tease", seed=44, mode="safe", limit=50)
        yield "opening", CAST, None, dict(base, rating="explicit", heat="mixed", seed=0)
        yield "keep-scene", ["1girl", "nurse", "beach"], None, dict(base, rating="sensitive", heat="mixed", seed=55, scene_history=hist, avoid=avoid, hand_history=hist * 3)
        yield "no-plan", CAST, None, dict(base, rating="explicit", heat="mixed", seed=66, plan=False)

    def test_requests_match_v73_card_for_card(self):
        n = 0
        for label, pool, need, kw in self.cases():
            plan = kw.pop("plan", True)
            with self.subTest(label):
                self.same(pool, need, label, plan=plan, **kw)
            n += 1
        self.assertGreaterEqual(n, 30)

    def test_long_runs_match_v73(self):
        """連抽：每批帶著前面幾批（避重、畫面記憶、整手牌記憶），新舊兩邊各自累積，每一批都要相同。"""
        for rating in ("general", "questionable", "explicit", "free"):
            avoid, scenes, hands = [], [], []
            for n in range(8):
                kw = dict(chain=True, reroll=True, temperature=1.18, mode="context", limit=20, rating=rating, heat="mixed",
                          seed=7000 + n * 7, avoid=list(avoid), scene_history=[list(b) for b in scenes] or None,
                          hand_history=[list(b) for b in hands] or None)
                if rating == "free":
                    kw["picked_rating"] = "explicit"
                got = self.same(CAST, None, f"{rating}#{n}", **kw)
                avoid = list(dict.fromkeys([*got, *avoid]))[:60]
                scenes = [got, *scenes][:30]
                hands = [got, *hands][:100]

    def test_empty_s1_flags_are_v73(self):
        sig = inspect.signature(tag_completer.complete).parameters
        if "s1_cfg" not in sig:
            self.skipTest("沒有 s1_cfg")
        hist = [["beach", "reading"], ["bathroom", "towel"]]
        for cfg in (None, {}):
            for rating in ("sensitive", "explicit"):
                kw = dict(chain=True, reroll=True, temperature=1.18, mode="context", limit=24, rating=rating, heat="mixed", seed=91,
                          scene_history=hist, avoid=[t for b in hist for t in b], hand_history=hist)
                a = run_new(CAST, None, s1_cfg=cfg, **kw)
                b = run_old(CAST, None, **kw)
                self.assertEqual(strip(a), strip(b), (cfg, rating))

    def test_lexicon_reload_rebuilds_caches(self):
        """詞庫換一份：快取跟著換，結果跟原版讀同一份詞庫一樣；換回來也一樣。"""
        raw = json.loads(tag_completer.LEXICON_PATH.read_text(encoding="utf-8"))
        changed = 0
        for it in raw["tags"]:
            # 主動作、焦點類、地點都改一點：sex_act 遮罩、Ranking 索引、LookMemory 都會用到。
            if it.get("mutex") == "sex_act" and changed < 40:
                it["mutex"] = "body_pose"; changed += 1
            elif it.get("tag") in ("bathroom", "beach", "bedroom"):
                it["group"] = "other"
        with tempfile.TemporaryDirectory() as d:
            lex2 = Path(d) / "lexicon.json"
            lex2.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
            hist = [["bathroom", "towel", "nipples"], ["bedroom", "lying"]]
            kw = dict(chain=True, reroll=True, temperature=1.18, mode="context", limit=24, rating="explicit", heat="mixed", seed=17,
                      scene_history=hist, avoid=[t for b in hist for t in b], hand_history=hist * 4)
            for lex in (lex2, tag_completer.LEXICON_PATH, lex2):
                a = run_new(CAST, None, **{**kw, "lex_path": lex})
                b = run_old(CAST, None, **{**kw, "lex_path": lex})
                self.assertEqual(strip(a), strip(b), str(lex))

    def test_sim_apply_pin_matches_v73(self):
        _sp, tc_old = old()
        meta_new = tag_completer._load_lex_meta()
        meta_old = tc_old._load_lex_meta()
        tags = sorted(meta_new["by_tag"])
        eras = [t for t in tags if meta_new["by_tag"][t]["era_specific"] is not None]
        rng = random.Random(8)
        for k in range(3000):
            pool = set(rng.sample(tags, rng.randint(0, 30)) + rng.sample(eras, rng.randint(0, 3)))
            tag = rng.choice(eras) if k % 3 == 0 else rng.choice(tags)
            opts = dict(keep_mutex=bool(k % 5 == 0), companions=bool(k % 7), era_mix=bool(k % 11 == 0))
            self.assertEqual(tag_completer._sim_apply_pin(meta_new, pool, tag, **opts), tc_old._sim_apply_pin(meta_old, pool, tag, **opts), (tag, opts))

    def test_forward_memo_is_read_only_and_exact(self):
        import numpy as np

        m = tag_completer._load_model(tag_completer.MODEL_PATH)
        idxs = [m["tag2idx"]["1girl"], m["tag2idx"]["beach"]]
        z1 = tag_completer._forward_v4_memo(m, idxs, 3, 1, 0, 2, 4, [])
        z2 = tag_completer._forward_v4_memo(m, list(idxs), 3, 1, 0, 2, 4, [])
        self.assertIs(z1, z2)
        self.assertFalse(z1.flags.writeable)
        self.assertTrue(np.array_equal(z1, tag_completer._forward_v4(m, idxs, 3, 1, 0, 2, 4, [])))
        # 條件或起手張數差一點就不是同一筆
        self.assertIsNot(tag_completer._forward_v4_memo(m, idxs, 3, 1, 0, 1, 4, []), z1)
        self.assertIsNot(tag_completer._forward_v4_memo(m, idxs, 3, 2, 0, 2, 4, []), z1)
        # _forward_v4 被換掉（測試替身）：不能拿換掉前的結果
        from unittest import mock

        fake = np.zeros_like(z1)
        with mock.patch.object(tag_completer, "_forward_v4", return_value=fake):
            self.assertIs(tag_completer._forward_v4_memo(m, idxs, 3, 1, 0, 2, 4, []), fake)
        self.assertTrue(np.array_equal(tag_completer._forward_v4_memo(m, idxs, 3, 1, 0, 2, 4, []), z1))


if __name__ == "__main__":
    unittest.main()
