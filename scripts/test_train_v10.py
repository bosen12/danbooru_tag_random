#!/usr/bin/env python3
"""墨池 V10 Stage 2 訓練器單元測試（純 CPU，不需 GPU 與完整資料集；沒有 torch 時跳過 torch 那幾組）。

涵蓋：salience 連續性與禁詞／邊框詞、分段 listwise 零正例花色、w_comp Q/E 加權後 50/50 斷言、錨點／草稿分布、
分級允許表對照推論端、禁詞遮罩、詞表對齊 base、--data-dir 真的改到讀檔路徑、init_from_npz 對 tc._forward_v4 < 1e-3、
匯出 version 7 的鍵相容性檢查。
"""
from __future__ import annotations

import argparse
import gc
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

import related_from_dataset as rfd  # noqa: E402
import tag_completer as tc  # noqa: E402
import train_tag_completer as v5  # noqa: E402
import train_tag_completer_v10 as v10  # noqa: E402
import train_tag_completer_v8 as v8  # noqa: E402
import train_tag_completer_v9 as v9  # noqa: E402

try:
    import torch
except ImportError:
    torch = None

LEX_PATH = ROOT / "web" / "lexicon.json"
CPU = "cpu"


def _syn_lex():
    return {
        "beach": {"tag": "beach", "section": "env", "group": "place"},
        "sex": {"tag": "sex", "section": "pose", "group": "sex", "mutex": "sex_act"},
        "cowgirl position": {"tag": "cowgirl position", "section": "pose", "group": "sex"},
        "jogging": {"tag": "jogging", "section": "pose", "group": "activity", "mutex": "activity"},
        "dress": {"tag": "dress", "section": "clothing", "group": "dress", "layer": "garment"},
        "dutch angle": {"tag": "dutch angle", "section": "pose", "group": "camera"},
        "sunset": {"tag": "sunset", "section": "env", "group": "time"},
        "highres": {"tag": "highres", "section": "quality", "group": "boost"},
        "white border": {"tag": "white border", "section": "env", "group": "background"},
        "smile": {"tag": "smile", "section": "feature", "group": "expression"},
        "frills": {"tag": "frills", "section": "clothing", "group": "detail", "layer": "normal"},
    }


SYN_TAGS = ["beach", "sex", "cowgirl position", "jogging", "dress", "dutch angle", "sunset", "highres", "white border",
            "smile", "frills", "mystery tag"]


class TestSalienceV10(unittest.TestCase):
    def test_no_cliff_and_fixed_values(self):
        lex = _syn_lex()
        V = len(SYN_TAGS)
        i = {t: k for k, t in enumerate(SYN_TAGS)}
        worst = 0.0
        for p in np.geomspace(1e-5, 0.85, 600):
            w1 = v10.build_salience_weights_v10(SYN_TAGS, lex, np.full(V, p))
            w2 = v10.build_salience_weights_v10(SYN_TAGS, lex, np.full(V, min(p * 1.02, 1.0 - 1e-6)))
            worst = max(worst, float(np.abs(w2 - w1).max()))
            self.assertTrue(((w1 >= 0.0) & (w1 <= 1.35 + 1e-6)).all())
            self.assertEqual(w1[i["highres"]], 0.0, "quality/boost 要是 0")
            self.assertEqual(w1[i["white border"]], 0.0, "邊框詞要是 0")
            self.assertEqual(w1[i["sex"]], 1.0, "sex_act 要改回 1.0")
            self.assertEqual(w1[i["cowgirl position"]], 1.0)
            self.assertEqual(w1[i["jogging"]], 1.0)
            self.assertAlmostEqual(float(w1[i["beach"]]), 1.35, places=6)
            self.assertAlmostEqual(float(w1[i["smile"]]), 0.65, places=6)
        self.assertLess(worst, 0.01, f"raw_prior ×1.02 的最大權重跳動 {worst:.4f}，代表還有斷崖")

    def test_old_cliffs_are_gone(self):
        lex = _syn_lex()
        V = len(SYN_TAGS)
        for edge in (0.12, 0.15):
            lo = v10.build_salience_weights_v10(SYN_TAGS, lex, np.full(V, edge - 1e-4))
            hi = v10.build_salience_weights_v10(SYN_TAGS, lex, np.full(V, edge + 1e-4))
            self.assertLess(float(np.abs(hi - lo).max()), 1e-3, f"prior {edge} 附近還有斷崖")

    def test_garment_and_second_ramps(self):
        lex = _syn_lex()
        i = {t: k for k, t in enumerate(SYN_TAGS)}
        rare = v10.build_salience_weights_v10(SYN_TAGS, lex, np.full(len(SYN_TAGS), 0.01))
        common = v10.build_salience_weights_v10(SYN_TAGS, lex, np.full(len(SYN_TAGS), 0.6))
        self.assertAlmostEqual(float(rare[i["dress"]]), 1.35, places=5)
        self.assertAlmostEqual(float(common[i["dress"]]), 1.0, places=5)
        self.assertAlmostEqual(float(rare[i["dutch angle"]]), 1.15, places=5)
        self.assertAlmostEqual(float(rare[i["sunset"]]), 1.15, places=5)
        self.assertAlmostEqual(float(common[i["frills"]]), 0.85, places=5)
        self.assertAlmostEqual(float(rare[i["frills"]]), 1.0, places=5)
        self.assertAlmostEqual(float(common[i["mystery tag"]]), 0.85, places=5)

    @unittest.skipUnless(LEX_PATH.is_file(), "web/lexicon.json not present")
    def test_real_lexicon_ranges(self):
        import json
        raw = json.loads(LEX_PATH.read_text(encoding="utf-8"))
        lex = {it["tag"]: it for it in raw["tags"]}
        lex.update({tc._norm(it["tag"]): it for it in raw["tags"]})
        tags = [it["tag"] for it in raw["tags"]]
        prior = np.random.default_rng(3).uniform(1e-5, 0.6, len(tags))
        w = v10.build_salience_weights_v10(tags, lex, prior)
        self.assertTrue(((w >= 0.0) & (w <= 1.35 + 1e-6)).all())
        for t, wi in zip(tags, w):
            it = lex[t]
            nt = tc._norm(t)
            if it.get("section") == "quality" and it.get("group") == "boost":
                self.assertEqual(wi, 0.0, t)
            elif nt in v9.NON_VISUAL_BORDER_TAGS:
                self.assertEqual(wi, 0.0, t)
            elif it.get("section") == "pose" and it.get("mutex") == "sex_act" and nt not in v9.SALIENCE_FILLER:
                self.assertEqual(wi, 1.0, t)


@unittest.skipIf(torch is None, "torch not installed in this Python")
class TestListwise(unittest.TestCase):
    def setUp(self):
        self.tag_sec = np.array([0, 1, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5], dtype=np.int64)
        ts = torch.from_numpy(self.tag_sec)
        self.sec_idx = [torch.nonzero(ts == s, as_tuple=True)[0] for s in range(6)]
        self.sec_a = torch.tensor(v10.DEFAULT_SEG_SEC_W, dtype=torch.float32)

    def test_seg_listwise_zero_positive_sections(self):
        g = torch.Generator().manual_seed(7)
        logits = torch.randn(4, 12, generator=g)
        logits[0, 10] = 50.0                       # 被擋掉（已觀察）的 env 牌：分數再高也不能影響
        logits.requires_grad_(True)
        lw = torch.zeros(4, 12)
        lw[0, 8], lw[0, 9] = 1.0, 1.35             # 只有 env 有正例
        lw[2, 1], lw[2, 6] = 0.65, 1.0             # feature＋pose
        lw[3, 0], lw[3, 11] = 1.0, 1.0             # 只有 subject、quality：四段都沒正例 → 0
        block = torch.zeros(4, 12, dtype=torch.bool)
        block[0, 10] = True
        loss = v10.seg_listwise(logits, lw, block, self.sec_idx, self.sec_a)
        z = logits.detach()

        def ce(row, cols, pos):
            ls = torch.log_softmax(z[row, cols], dim=-1)
            return float(-sum(w * ls[cols.index(c)] for c, w in pos) / sum(w for _, w in pos))

        exp0 = ce(0, [8, 9], [(8, 1.0), (9, 1.35)])
        exp2 = (0.75 * ce(2, [1, 2, 3], [(1, 0.65)]) + 1.0 * ce(2, [6, 7], [(6, 1.0)])) / 1.75
        self.assertAlmostEqual(float(loss[0]), exp0, places=4)
        self.assertEqual(float(loss[1]), 0.0)
        self.assertAlmostEqual(float(loss[2]), exp2, places=4)
        self.assertEqual(float(loss[3]), 0.0)
        loss.sum().backward()
        gr = logits.grad
        self.assertTrue(torch.isfinite(gr).all())
        self.assertEqual(float(gr[1].abs().sum()), 0.0, "沒有正例的列不能有梯度")
        self.assertEqual(float(gr[3].abs().sum()), 0.0)
        self.assertEqual(float(gr[0, 10]), 0.0, "被擋掉的格子不能有梯度")
        self.assertEqual(float(gr[0, :8].abs().sum()), 0.0, "env 以外的花色不在這列的分段 listwise 裡")

    def test_seg_listwise_all_zero(self):
        logits = torch.randn(3, 12, requires_grad=True)
        loss = v10.seg_listwise(logits, torch.zeros(3, 12), torch.zeros(3, 12, dtype=torch.bool), self.sec_idx, self.sec_a)
        self.assertTrue(torch.equal(loss, torch.zeros(3)))
        loss.sum().backward()
        self.assertEqual(float(logits.grad.abs().sum()), 0.0)

    def test_global_listwise_ban_columns_get_no_gradient(self):
        logits = torch.randn(3, 12, requires_grad=True)
        lw = torch.zeros(3, 12)
        lw[:, 2] = 1.0
        lw[1, 7] = 0.5
        ban = torch.zeros(12, dtype=torch.bool)
        ban[5] = True
        obs = torch.zeros(3, 12, dtype=torch.bool)
        obs[0, 9] = True
        block = obs | ban[None, :]
        loss = v10.listwise_global(logits, lw, block)
        loss.sum().backward()
        self.assertEqual(float(logits.grad[:, 5].abs().sum()), 0.0)
        self.assertEqual(float(logits.grad[0, 9]), 0.0)
        z = logits.detach()
        cols = [c for c in range(12) if c != 5]
        ls = torch.log_softmax(z[2, cols], dim=-1)
        self.assertAlmostEqual(float(loss[2].detach()), float(-ls[cols.index(2)].detach()), places=4)


def _syn_dataset(n=400, V=20, seed=0):
    rng = np.random.default_rng(seed)
    toks = [np.sort(rng.choice(V, 12, replace=False)) for _ in range(n)]
    offs = np.zeros(n + 1, dtype=np.int64)
    offs[1:] = np.cumsum([len(t) for t in toks])
    ratings = rng.integers(0, 4, n).astype(np.int8)
    has_flag = rng.random((n, 4)) < 0.3
    max_heat = np.zeros(n, dtype=np.int8)
    for k in range(1, 5):
        max_heat = np.where(has_flag[:, k - 1], k, max_heat).astype(np.int8)
    return {"offs": offs, "tags": np.concatenate(toks).astype(np.uint16), "ratings": ratings, "has_flag": has_flag, "max_heat": max_heat}


def _sampler_args(**kw):
    a = dict(batch_size=128, p_cap=0.25, p_unk=0.30, p_exact=0.45, heat_flag_drop=0.35, heat_cap_drop=0.35)
    a.update(kw)
    return argparse.Namespace(**a)


class TestQESceneBoost(unittest.TestCase):
    def setUp(self):
        self.V = 20
        self.d = _syn_dataset(V=self.V)
        self.tag_sec = np.array([1] * 8 + [2] * 4 + [3] * 3 + [4] * 5, dtype=np.int8)  # 15..19 是 env
        self.tags = [f"syn {i}" for i in range(self.V)]
        self.lex = {"syn 15": {"tag": "syn 15", "section": "env", "group": "place"}}

    def test_boost_mean_one_and_ratio(self):
        train_n = 300
        train_rows = np.arange(280)
        boost, has_scene = v10.build_qe_scene_boost(self.d, train_n, train_rows, self.tags, self.lex, self.tag_sec, 1.25)
        self.assertAlmostEqual(float(boost[train_rows].mean()), 1.0, places=9)
        qe = self.d["ratings"][train_rows] >= 2
        hit = qe & has_scene[train_rows]
        self.assertTrue(hit.any() and (~hit).any())
        ratio = boost[train_rows][hit] / boost[train_rows][~hit][0]
        self.assertTrue(np.allclose(ratio, 1.25))
        self.assertTrue(np.allclose(boost[train_rows][~hit], boost[train_rows][~hit][0]))
        starts, ends = self.d["offs"][:-1], self.d["offs"][1:]
        n_place = np.array([(self.d["tags"][a:b] == 15).sum() for a, b in zip(starts, ends)])
        n_env = np.array([(self.d["tags"][a:b] >= 15).sum() for a, b in zip(starts, ends)])
        self.assertTrue(np.array_equal(has_scene, (n_place >= 1) | (n_env >= 3)))

    def test_weighted_sampler_keeps_50_50(self):
        train_n = 300
        train_rows = np.arange(280)
        boost, _ = v10.build_qe_scene_boost(self.d, train_n, train_rows, self.tags, self.lex, self.tag_sec, 1.25)
        n = len(self.d["ratings"])
        weights = np.random.default_rng(1).uniform(0.75, 2.8, n).astype(np.float32)
        sampler = v8.CondSampler(np.random.default_rng(5), train_rows, self.d, weights * boost, np.zeros(n, np.int8),
                                 np.zeros(n, np.int8), np.ones(n, np.float32), _sampler_args())
        sums = {c: [0.0, 0.0] for c in (1, 2, 3)}
        for _ in range(64):
            bt = sampler.sample()
            for c in (1, 2, 3):
                eqm = (bt["branch"] == 2) & (bt["cap_row"] == c) & bt["is_eq"]
                ltm = (bt["branch"] == 2) & (bt["cap_row"] == c) & (~bt["is_eq"])
                sums[c][0] += float(bt["w"][eqm].sum())
                sums[c][1] += float(bt["w"][ltm].sum())
                if c in bt["share_after"]:
                    self.assertLess(abs(bt["share_after"][c] - 0.5), 1e-3)
        for c in (1, 2, 3):
            self.assertLess(abs(sums[c][0] / (sums[c][0] + sums[c][1]) - 0.5), 1e-3)

    def test_empty_row_rejected(self):
        d = dict(self.d)
        offs = d["offs"].copy()
        offs[5] = offs[4]
        d["offs"] = offs
        with self.assertRaises(AssertionError):
            v10.build_qe_scene_boost(d, 300, np.arange(280), self.tags, self.lex, self.tag_sec, 1.25)


def _ad_args(**kw):
    a = dict(role_p=0.5, empty_pool_p=0.15, anchor_small_p=0.65, anchor_small_max=5, max_anchor=15,
             draft_short_p=0.70, draft_short_max=20, max_draft=45)
    a.update(kw)
    return argparse.Namespace(**a)


class TestAnchorDraftDistribution(unittest.TestCase):
    def test_v10_distribution(self):
        rng = np.random.default_rng(11)
        lens = rng.integers(12, 81, 40000)
        role, k_anc, l_dr = v10.sample_anchor_draft_v10(rng, lens, _ad_args(), 56)
        cap_tot = np.minimum(lens - 1, 56)
        self.assertAlmostEqual(float(role.mean()), 0.5, delta=0.02)
        self.assertTrue((k_anc[~role] == 0).all() and (l_dr[~role] == 0).all())
        ka, ld, ct = k_anc[role], l_dr[role], cap_tot[role]
        self.assertTrue((ka + ld <= ct).all(), "k_anc + L_draft 不能超過 cap_tot")
        self.assertTrue((ld >= 1).all() and (ld <= 45).all() and (ka <= 15).all())
        self.assertAlmostEqual(float((ka == 0).mean()), 0.15, delta=0.015)
        self.assertAlmostEqual(float(((ka >= 1) & (ka <= 5)).mean()), 0.65, delta=0.02)
        self.assertAlmostEqual(float((ka >= 6).mean()), 0.20, delta=0.015)
        self.assertGreaterEqual(float((ld <= 20).mean()), 0.68)

    def test_v8_replica_ranges_and_determinism(self):
        lens = np.random.default_rng(2).integers(12, 81, 5000)
        a = v10.sample_anchor_draft_v8(np.random.default_rng(9), lens, _ad_args(empty_pool_p=0.18), 56)
        b = v10.sample_anchor_draft_v8(np.random.default_rng(9), lens, _ad_args(empty_pool_p=0.18), 56)
        for x, y in zip(a, b):
            self.assertTrue(np.array_equal(x, y))
        role, k_anc, l_dr = a
        cap_tot = np.minimum(lens - 1, 56)
        self.assertTrue((k_anc[role] + l_dr[role] <= cap_tot[role]).all())
        self.assertAlmostEqual(float((k_anc[role] == 0).mean()), 0.18, delta=0.03)

    def test_lr_lambda(self):
        f = v10.make_lr_lambda(1000, 300, 0.1)
        self.assertAlmostEqual(f(0), 1 / 300)
        self.assertAlmostEqual(f(299), 1.0)
        self.assertAlmostEqual(f(300), 1.0)
        self.assertAlmostEqual(f(1000), 0.1)
        self.assertTrue(all(0.0 < f(s) <= 1.0 + 1e-9 for s in range(300)))
        self.assertTrue(all(0.1 - 1e-9 <= f(s) <= 1.0 + 1e-9 for s in range(300, 1200)))


class TestAllowedByRating(unittest.TestCase):
    def test_rows_mirror_inference_table(self):
        for r, rule in enumerate(v10.RATING_ROW_RULE[:4]):
            self.assertEqual(tc._RATING_TO_ID[rule], r)
        for rule, rid in (("sensitive", 5), ("questionable", 6), ("explicit", 7)):
            self.assertEqual(tc._V6_CAP_RATING_TO_ID[rule], rid)
        self.assertEqual(v10.max_heat_allowed_of("general"), 0)
        self.assertEqual(v10.max_heat_allowed_of("sensitive"), 1)
        self.assertEqual(v10.max_heat_allowed_of("questionable"), 1)
        self.assertEqual(v10.max_heat_allowed_of("explicit"), 2)
        self.assertEqual(v10.max_heat_allowed_of("free"), 2)
        self.assertEqual(v10.rating_extra_exclude("free"), frozenset())
        self.assertTrue(tc._EXPLICIT_ONLY_TAGS <= v10.rating_extra_exclude("questionable"))

    def test_synthetic_table(self):
        def info(sec, grp, lv):
            return {"section": sec, "group": grp, "heat_lv": lv}
        by_tag = {"a": info("feature", "hair", 0), "b": info("pose", "flash", 1), "c": info("pose", "sex", 2),
                  "q": info("quality", "boost", 0), "someone": info("subject", "character", 0),
                  "groping": info("pose", "sex", 0), "seikan hikou": info("pose", "sex", 0), "bad": info("feature", "x", 0)}
        tags = ["a", "b", "c", "q", "someone", "groping", "seikan hikou", "bad", "missing"]
        al = v10.build_allowed_by_rating(tags, by_tag, frozenset({"bad"}))
        on = {r: {t for t, ok in zip(tags, al[r]) if ok} for r in range(8)}
        self.assertEqual(on[0], {"a"})
        self.assertEqual(on[1], {"a", "b", "seikan hikou"})
        self.assertEqual(on[2], on[1])
        self.assertEqual(on[3], {"a", "b", "c", "groping", "seikan hikou"})
        for r in range(4, 8):
            self.assertEqual(on[r], on[3], "rating_in 4..7 只在自由分級送出，跟 explicit 同一套")

    @unittest.skipUnless(LEX_PATH.is_file(), "web/lexicon.json not present")
    def test_real_lexicon_nesting(self):
        meta = tc._load_lex_meta(LEX_PATH)
        tags = [v["tag"] for v in list(meta["by_tag"].values())[:3000]]
        al = v10.build_allowed_by_rating(tags, meta["by_tag"], meta["banned"])
        self.assertTrue((al[0] <= al[1]).all() and np.array_equal(al[1], al[2]) and (al[2] <= al[3]).all())
        for r in range(4, 8):
            self.assertTrue(np.array_equal(al[r], al[3]))


class TestBanAndAlignment(unittest.TestCase):
    def test_ban_out_and_token_assert(self):
        tags = ["good tag", "bad tag", "other"]
        ban = v10.build_ban_out(tags, {v10.to_danbooru("bad tag")})
        self.assertEqual(ban.tolist(), [False, True, False])
        v10.assert_no_ban_tokens(np.array([0, 2, 2], np.uint16), ban, "測試")
        with self.assertRaises(AssertionError):
            v10.assert_no_ban_tokens(np.array([0, 1], np.uint16), ban, "測試")

    def test_tighten_ban_vocab(self):
        is_ban = np.array([False, True, False, False, False])
        col = np.array([0, -1, 1, 1, -1], dtype=np.int32)
        ban_out = np.array([False, True])
        tight, extra = v10.tighten_ban_vocab(is_ban, col, ban_out)
        self.assertEqual(tight.tolist(), [False, True, True, True, False])
        self.assertEqual(extra, 2)

    def test_align_mapping_to_base(self):
        names = ["a_tag", "b_tag", "c_tag", "oov_x", "new_lex", "zzz", "banned_oov"]
        mp = {
            "vocab_index": {n: i for i, n in enumerate(names)},
            "mochi_tags": ["a tag", "b tag", "new lex"],
            "col_of_vocab": np.array([0, 1, -1, -1, 2, -1, -1], dtype=np.int32),
            "is_ban_vocab": np.array([False] * 6 + [True]),
        }
        al = v10.align_mapping_to_base(mp, ["b tag", "a tag", "gone tag"], ["oov x", "new lex", "banned oov"])
        self.assertEqual(al["col_of_vocab"].tolist(), [1, 0, -1, -1, -1, -1, -1])
        self.assertEqual(al["oov_of_vocab"].tolist(), [-1, -1, -1, 0, 1, -1, -1])
        rep = al["report"]
        self.assertEqual(rep["base_cols_without_data"], 1)
        self.assertEqual(rep["lexicon_tags_not_in_base"], 1)
        self.assertEqual(rep["lexicon_not_in_base_as_oov_input_vids"], 1)

    def test_era_fields_match_v8_rules(self):
        self.assertEqual(v10.era_fields_of_item(None), (0, 0x7F))
        self.assertEqual(v10.era_fields_of_item({"era": ["any"], "section": "env"}), (0, 0x7F))
        self.assertEqual(v10.era_fields_of_item({"era": ["any"], "section": "clothing", "layer": "garment", "mutex": "top"}), (0, 0x01))
        e = v5.ERA_TO_ID["edo"]
        self.assertEqual(v10.era_fields_of_item({"era": "edo"}), (e, 1 << (e - 1)))
        e2 = v5.ERA_TO_ID["medieval"]
        self.assertEqual(v10.era_fields_of_item({"era": ["edo", "medieval"]}), (0, (1 << (e - 1)) | (1 << (e2 - 1))))


class TestDataDirOverride(unittest.TestCase):
    """--data-dir 要真的讓 v8.load_full_csr_v8 和 related_from_dataset.load_vocab（v8 import 進去的同一支）改讀新資料夾。"""

    def setUp(self):
        self.saved = (v5.DATA_DIR, v5.META_PATH, v8.DATA_DIR, v8.META_PATH, rfd.DATA_DIR)

    def tearDown(self):
        v5.DATA_DIR, v5.META_PATH, v8.DATA_DIR, v8.META_PATH, rfd.DATA_DIR = self.saved

    def test_missing_files_rejected(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            with self.assertRaises(SystemExit):
                v10.apply_data_dir(Path(td))
        self.assertEqual(v8.DATA_DIR, self.saved[2], "失敗時不能改到全域路徑")

    def test_override_reaches_loaders(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            dd = Path(td)
            n_vocab = 30
            names = [f"x{i}" for i in range(n_vocab)]
            names[25] = "highres"
            lines = ["tag_id\ttag\tcategory\tcount"] + [f"{i}\t{nm}\tgeneral\t{1000 + i}" for i, nm in enumerate(names)]
            (dd / "vocab.tsv").write_bytes(("\n".join(lines) + "\n").encode("utf-8"))
            rows = []
            for k in range(5):
                lex = list(range(k, k + 15))                        # 15 個詞庫字
                rest = [25, 20, 21, 22, 23, 24, 26, 27, 28, 29]      # highres ＋ 9 個非詞庫字 → 原始 25 字
                rows.append(np.array(lex + rest, dtype=np.uint32))
            offsets = np.zeros(6, dtype=np.int64)
            offsets[1:] = np.cumsum([len(r) for r in rows])
            np.save(dd / "offsets.npy", offsets)
            np.save(dd / "tag_ids.npy", np.concatenate(rows))
            np.save(dd / "image_ids.npy", np.arange(5, dtype=np.int64) + 5_000_000)
            info = v10.apply_data_dir(dd)
            self.assertFalse(info["has_meta"])
            self.assertEqual(v8.DATA_DIR, dd.resolve())
            self.assertEqual(v8.META_PATH, dd.resolve() / "post_meta.npz")
            self.assertEqual(v5.META_PATH, dd.resolve() / "post_meta.npz")
            self.assertEqual(rfd.DATA_DIR, dd.resolve())
            got_names, _cats, counts = rfd.load_vocab()
            self.assertEqual(got_names, names)
            self.assertEqual(int(counts[3]), 1003)
            self.assertEqual(v8.load_vocab()[0], names, "build_mapping_v8 用的 load_vocab 也要讀到新資料夾")
            col = np.full(n_vocab, -1, dtype=np.int32)
            col[:20] = np.arange(20)
            mp = {"col_of_vocab": col, "is_ban_vocab": np.zeros(n_vocab, bool), "vocab_index": {n: i for i, n in enumerate(names)},
                  "oov_of_vocab": np.full(n_vocab, -1, np.int32), "tag_heat": np.zeros(20, np.int8), "tag_shown_heat": np.zeros(20, np.int8)}
            d = v8.load_full_csr_v8(mp)
            self.assertEqual(len(d["lens"]), 5)
            self.assertTrue(np.array_equal(d["image_ids"], np.arange(5) + 5_000_000))
            self.assertEqual(d["lens"].tolist(), [15] * 5)
            del d
            gc.collect()


class TestParseArgs(unittest.TestCase):
    def test_defaults_and_guards(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            base = Path(td) / "base.npz"
            base.write_bytes(b"x")
            ex = Path(td) / "exam.npz"
            a = v10.parse_args(["--base-model", str(base), "--exam-file", str(ex)])
            self.assertEqual(a.empty_pool_p, 0.15)
            self.assertEqual(a.seg_sec_w, (0.75, 1.0, 1.0, 1.25))
            self.assertEqual(a.out.name, "tag_completer_v10_e1.npz")
            self.assertEqual((a.lr, a.warmup, a.lr_floor, a.ema_decay, a.clip_grad), (2e-4, 300, 0.1, 0.999, 1.0))
            self.assertEqual((a.self_p_g, a.self_p_sqe, a.self_topk, a.corrupt_p_self, a.qe_scene_boost), (0.30, 0.50, 24, 0.15, 1.25))
            e0 = v10.parse_args(["--base-model", str(base), "--exam-file", str(ex), "--null-finetune"])
            self.assertEqual(e0.empty_pool_p, 0.18)
            self.assertEqual(e0.out.name, "tag_completer_v10_e0.npz")
            with self.assertRaises(SystemExit):
                v10.parse_args(["--base-model", str(base), "--exam-file", str(ex), "--out", str(v10.WEB_NPZ)])
            with self.assertRaises(SystemExit):
                v10.parse_args(["--base-model", str(base), "--exam-file", str(ex), "--asl-gamma-neg", "0.5"])
            with self.assertRaises(SystemExit):
                v10.parse_args(["--base-model", str(base), "--exam-file", str(ex), "--seg-sec-w", "1,1,1"])


# ---------------------------------------------------------------- torch：init_from_npz 對位與匯出相容

def _rand_model(V, O, D, H, L, F_, tag_sec, oov_sec, seed):
    torch.manual_seed(seed)
    model, sec_idx = v10.make_set_completer(torch, V, O, D, H, L, F_, tag_sec, oov_sec, torch.device(CPU))
    with torch.no_grad():
        for n, p in model.named_parameters():
            if n.endswith(("ln1.weight", "ln2.weight")) or n == "out_ln.weight":
                p.copy_(1.0 + 0.1 * torch.randn_like(p))
            elif n == "q_cond_gate":
                p.copy_(1.0 + 0.2 * torch.randn_like(p))
            else:
                p.copy_(0.15 * torch.randn_like(p))
        model.emb.weight[V + O].zero_()
        model.heat_cap_emb.weight[4].zero_()
        model.sec_emb.weight[6].zero_()
        model.role_emb.weight[2].zero_()
    return model, sec_idx


def _base_np(V, O, D, H, L, F_, tag_sec, oov_sec, rng):
    return {
        "tags": np.asarray([f"syn tag {i}" for i in range(V)], dtype="U"), "tag_sec": tag_sec.astype(np.int8),
        "tag_shown_heat": rng.integers(0, 5, V).astype(np.int8),
        "log_prior": np.log(rng.uniform(1e-4, 0.3, V)).astype(np.float16),
        "raw_log_prior": np.log(rng.uniform(1e-4, 0.3, V)).astype(np.float16),
        "era_log_prior": np.log(rng.uniform(1e-4, 0.3, (7, V))).astype(np.float16),
        "oov_tags": np.asarray([f"syn oov {i}" for i in range(O)], dtype="U"), "oov_sec": oov_sec.astype(np.int8),
        "rating_rows": np.asarray(v8.RATING_ROWS, dtype="U"), "heat_flag_rows": np.asarray(v8.HEAT_FLAGS, dtype="U"),
        "heat_cap_rows": np.asarray(v8.HEAT_CAP_ROWS, dtype="U"), "q_cond_cols": np.asarray(v8.COND_NAMES, dtype="U"),
        "cal_tier_edges": np.asarray([3, 15], dtype=np.int32), "dim": np.int32(D), "heads": np.int32(H),
        "n_layers": np.int32(L), "ffn": np.int32(F_), "asl_gamma_neg": np.float32(0.0),
    }


def _add_cal_meta(out, V, rng):
    for tn in v10.CAL_TIER_NAMES:
        out[f"cal_scale_{tn}"] = (1.0 + 0.1 * rng.standard_normal(V)).astype(np.float16)
        out[f"cal_bias_{tn}"] = (0.2 * rng.standard_normal(V)).astype(np.float16)
    out["meta_json"] = np.asarray("{}")
    out["rare_fallback_json"] = np.asarray("{}")
    return out


@unittest.skipIf(torch is None, "torch not installed in this Python")
class TestInitParityAndExport(unittest.TestCase):
    V, O, D, H, L, F_ = 40, 5, 32, 4, 2, 48

    def setUp(self):
        self.td = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.dir = Path(self.td.name)
        rng = np.random.default_rng(21)
        self.tag_sec = np.array([s % 6 for s in range(self.V)], dtype=np.int8)
        self.oov_sec = np.array([0, 1, 1, 0, 1], dtype=np.int8)
        self.ban_out = np.zeros(self.V, dtype=np.bool_)
        self.ban_out[3] = True
        base_np = _base_np(self.V, self.O, self.D, self.H, self.L, self.F_, self.tag_sec, self.oov_sec, rng)
        self.src, _ = _rand_model(self.V, self.O, self.D, self.H, self.L, self.F_, self.tag_sec, self.oov_sec, seed=3)
        sd = {k: v.detach().float().cpu().numpy() for k, v in self.src.state_dict().items()}
        out, wb = v10.build_v6_out(sd, base_np, self.V, self.O, self.L, self.ban_out)
        v10.write_back(torch, self.src, wb)
        _add_cal_meta(out, self.V, rng)
        self.base_path = self.dir / "base_v6.npz"
        np.savez(self.base_path, **out)
        self.out6 = out

    def tearDown(self):
        gc.collect()
        self.td.cleanup()

    def test_v6_out_dtypes_and_ban_bias(self):
        o = self.out6
        self.assertEqual(o["emb_q"].dtype, np.int8)
        self.assertEqual(o["emb_scale"].dtype, np.float16)
        self.assertEqual(o["heat_cap_emb"].shape, (4, self.D))
        self.assertEqual(o["role_emb"].shape, (3, self.D))
        self.assertEqual(o["query_embs"].shape, (6, self.D))
        self.assertEqual(float(o["out_bias"][3]), v10.BAN_OUT_BIAS)
        self.assertEqual(int(o["version"]), 6)
        for k in v10.BASE_COPY_KEYS:
            self.assertIn(k, o)
        bad = _base_np(self.V, self.O, self.D, self.H, self.L, self.F_, self.tag_sec, self.oov_sec, np.random.default_rng(1))
        bad["asl_gamma_neg"] = np.float32(0.5)
        sd = {k: v.detach().float().cpu().numpy() for k, v in self.src.state_dict().items()}
        with self.assertRaises(SystemExit):
            v10.build_v6_out(sd, bad, self.V, self.O, self.L, self.ban_out)

    def test_init_from_npz_parity_under_1e3(self):
        m = tc._load_model(self.base_path)
        self.assertIsNotNone(m, "tc._load_model 讀不了合成的 v6")
        frozen, m2 = v9.load_frozen_backbone_torch(self.base_path, torch, torch.device(CPU))
        self.assertLess(v9.verify_teacher_parity(frozen, m2, torch, torch.device(CPU)), 1e-3)
        err_src = v10.nn_parity_vs_numpy(self.src, m, torch, torch.device(CPU), apply_c0=frozen.apply_c0)
        self.assertLess(err_src, 1e-3, "寫回出貨值的模型要跟 NumPy 推論對得上")

        fresh, _ = _rand_model(self.V, self.O, self.D, self.H, self.L, self.F_, self.tag_sec, self.oov_sec, seed=99)
        self.assertGreater(v10.nn_parity_vs_numpy(fresh, m, torch, torch.device(CPU), apply_c0=frozen.apply_c0), 1e-2,
                           "還沒載入的隨機模型應該對不上（測試本身的健全性）")
        v10.init_from_npz(fresh, m, self.V, self.O, torch)
        err = v10.nn_parity_vs_numpy(fresh, m, torch, torch.device(CPU), apply_c0=frozen.apply_c0)
        self.assertLess(err, 1e-3)
        a, b = fresh.state_dict(), self.src.state_dict()
        self.assertEqual(set(a), set(b))
        for k in a:
            self.assertTrue(torch.allclose(a[k].float(), b[k].float(), atol=1e-7), k)
        self.assertEqual(float(fresh.out_bias[3].detach()), v10.BAN_OUT_BIAS)

    def test_param_groups(self):
        groups, names = v10.param_groups(self.src, 1e-2)
        self.assertIn("emb.weight", names["decay"])
        self.assertIn("blocks.0.qkv.weight", names["decay"])
        self.assertIn("blocks.1.w3.weight", names["decay"])
        for n in ("out_bias", "q_cond_gate", "query_embs", "blocks.0.ln1.weight", "out_ln.bias", "rating_emb.weight", "heat_flag_emb"):
            self.assertIn(n, names["no_decay"])
        self.assertEqual(groups[0]["weight_decay"], 1e-2)
        self.assertEqual(groups[1]["weight_decay"], 0.0)
        self.assertEqual(len(names["decay"]) + len(names["no_decay"]), len(list(self.src.parameters())))

    def _export_v7(self, dst: Path) -> Path:
        m = tc._load_model(self.base_path)
        model, _ = _rand_model(self.V, self.O, self.D, self.H, self.L, self.F_, self.tag_sec, self.oov_sec, seed=5)
        v10.init_from_npz(model, m, self.V, self.O, torch)
        with torch.no_grad():
            model.out_bias.add_(0.01)          # 假裝訓練過
        with np.load(self.base_path, allow_pickle=False) as z:
            base_np = {k: z[k] for k in z.files}
        sd = {k: v.detach().float().cpu().numpy() for k, v in model.state_dict().items()}
        out, wb = v10.build_v6_out(sd, base_np, self.V, self.O, self.L, self.ban_out)
        v10.write_back(torch, model, wb)
        for tn in v10.CAL_TIER_NAMES:
            out[f"cal_scale_{tn}"] = base_np[f"cal_scale_{tn}"]
            out[f"cal_bias_{tn}"] = base_np[f"cal_bias_{tn}"]
        out["meta_json"] = np.asarray('{"v10": true}')
        out["rare_fallback_json"] = np.asarray("{}")
        out["v10_meta_json"] = np.asarray('{"run_id": "test"}')
        tmp = dst.with_name(dst.stem + "_v6tmp.npz")
        np.savez(tmp, **out)
        group = (self.tag_sec.astype(np.int64) * 6 + v5.make_freq_buckets(np.full(self.V, 0.01), 6)).astype(np.int64)
        v9.export_v7_npz(tmp, dst, {"chosen": "c0", "wa": np.zeros((36, 4), np.float32), "wb": np.zeros((36, 4), np.float32)},
                         group, None, None, {"test": True})
        tmp.unlink()
        return dst

    def test_export_v7_compat_passes(self):
        dst = self._export_v7(self.dir / "v10_e1.npz")
        res = v10.check_export_compat(dst, self.base_path, torch, torch.device(CPU), smoke=False)
        self.assertTrue(res["ok"], res["problems"])
        self.assertEqual(res["version"], 7)
        self.assertEqual(res["cal_cont_mode"], "c0")
        self.assertLess(res["teacher_parity_err"], 1e-3)
        self.assertTrue(set(res["extra_keys"]) <= v10.EXTRA_KEYS_OK)
        self.assertIn("v10_meta_json", res["extra_keys"])
        m7 = tc._load_model(dst)
        self.assertEqual(float(m7["out_bias"][3]), v10.BAN_OUT_BIAS)
        self.assertNotIn("rank_wg", m7, "舊的排序頭不能被帶進來")

    def test_export_compat_catches_problems(self):
        dst = self._export_v7(self.dir / "v10_bad.npz")
        with np.load(dst, allow_pickle=False) as z:
            d = {k: z[k] for k in z.files}
        d["emb_scale"] = d["emb_scale"].astype(np.float32)       # dtype 變了
        d["foo_extra"] = np.zeros(3, np.float32)                 # 不該有的鍵
        del d["meta_json"]                                        # 少了 base 的鍵
        d["tag_sec"] = np.roll(d["tag_sec"], 1)                   # 內容變了
        bad = self.dir / "v10_bad2.npz"
        np.savez(bad, **d)
        res = v10.check_export_compat(bad, self.base_path, torch, torch.device(CPU), smoke=False)
        self.assertFalse(res["ok"])
        txt = " | ".join(res["problems"])
        self.assertIn("emb_scale", txt)
        self.assertIn("foo_extra", txt)
        self.assertIn("meta_json", txt)
        self.assertIn("tag_sec", txt)

    def test_rank_keys_may_be_dropped_from_v7_base(self):
        with np.load(self.base_path, allow_pickle=False) as z:
            d = {k: z[k] for k in z.files}
        d["version"] = np.int32(7)
        d["cal_cont_mode"] = np.asarray("c0", dtype="U")
        d["cal_cont_wa"] = np.zeros((36, 4), np.float32)
        d["cal_cont_wb"] = np.zeros((36, 4), np.float32)
        d["cal_tag_group"] = np.zeros(self.V, np.int8)
        d["rank_wg"] = np.zeros((self.D, 16), np.float16)
        d["rank_bg"] = np.zeros(16, np.float16)
        d["rank_wv"] = np.zeros((self.D, 16), np.float16)
        d["rank_c"] = np.float32(0.3)
        d["v9_meta_json"] = np.asarray("{}")
        base7 = self.dir / "base_v7.npz"
        np.savez(base7, **d)
        dst = self._export_v7(self.dir / "v10_from7.npz")
        res = v10.check_export_compat(dst, base7, torch, torch.device(CPU), smoke=False)
        self.assertTrue(res["ok"], res["problems"])
        self.assertTrue({"rank_wg", "rank_bg", "rank_wv", "rank_c"} <= set(res["dropped_keys"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
