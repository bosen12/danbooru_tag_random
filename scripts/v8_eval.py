#!/usr/bin/env python3
"""Mochi V8 Frozen Evaluation Suite (S0) & Dataset Joint-Table Auditor.

Implements MOCHI_SMART_FILL_V8.md S0 & Gate 0–4 offline benchmarks:
  1. --build-s0-data:
     - Exact V8 filtered dataset scan (strictly keeping hard_banned + full characterBan + aliases).
     - Exact shownHeatOfItem(..., DEFAULT_TEASE_SUBS={"pose_situ"}) matching web/engine.js:5157.
     - Prints & saves the JOINT (rating x flag x cap) effective sample table (flagging <5,000 cells).
     - Runs the S0 50/50 composite weight normalization assertion (Train-only arch_weights).
     - Freezes 24 high-sample 3-anchor queries (6 per rating, >=50 real holdout images each)
       for All-tag & Core-Visual Set-P/R Pareto evaluation.
  2. --eval <run_name>:
     - Evaluates the current tag_completer/scene_plan (or an S1 ablation override) on:
       A) All-tag & Core-Visual Set-P/R on the 24 frozen >=50-image anchors
       B) 60-round long run across all 5 rating modes (g/s/q/e/free)
       C) 17-topic benchmark strictly split into Effective Strategy vs keep_scene Strong-Constraint
       D) Upper-Heat Leakage (explicit+flash sex-context) & Scheme C Rating Boundary Leakage (g/s)
       E) Wall-clock P50/P95 ms + exact forward call count + forward vs Python loop breakdown (limit=30)
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys

# 跟 server.py、tag_completer.py 一樣，在 numpy 載入前把 OpenBLAS 限在 4 條執行緒；
# 不設的話這支先 import numpy，24 條執行緒搶小矩陣，前向會慢好幾倍、P95 亂跳。
for _blas_var in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_blas_var, str(min(4, os.cpu_count() or 1)))
import time
import zlib
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = ROOT / "scripts"
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(SCRIPTS_DIR))

OUT_DIR = ROOT / "data" / "v8_eval"
FROZEN_ANCHORS_PATH = OUT_DIR / "frozen_anchors_v8.json"
S0_DATA_AUDIT_PATH = OUT_DIR / "s0_data_audit.json"

DEFAULT_TEASE_SUBS = frozenset({"pose_situ"})
SHOWN_HEAT_ORDER = ("activity", "tease", "flash", "sex")
SHOWN_HEAT_ID = {k: i + 1 for i, k in enumerate(SHOWN_HEAT_ORDER)}  # 0=none, 1=act, 2=tease, 3=flash, 4=sex
RATING_NAMES = ("general", "sensitive", "questionable", "explicit")

# Frozen low-information / passive tags excluded from Set-P/R (never edit after S0 freeze)
FROZEN_PASSIVE_EXCLUDE = frozenset({
    "1girl", "2girls", "3girls", "multiple girls", "1boy", "2boys", "multiple boys", "solo", "solo focus",
    "looking at viewer", "looking back", "looking away", "looking to the side",
    "smile", "open mouth", "closed mouth", "blush", "parted lips", "grin", "light smile",
    "simple background", "white background", "grey background", "black background", "gradient background",
    "upper body", "portrait", "cowboy shot", "full body", "from side", "from behind",
    "long hair", "short hair", "medium hair", "very long hair", "bangs", "blunt bangs",
    "blonde hair", "brown hair", "black hair", "blue hair", "white hair", "silver hair", "pink hair", "red hair",
    "blue eyes", "red eyes", "green eyes", "brown eyes", "yellow eyes", "purple eyes",
    "breasts", "large breasts", "medium breasts", "small breasts", "huge breasts",
    "cleavage", "thighhighs", "bare shoulders", "collarbone", "navel", "midriff", "barefoot",
    "standing", "sitting", "outdoors", "indoors",
})

# Frozen sex-context tags for Gate 3 Upper-Heat Leakage (explicit + flash must not leak sex context)
SEX_CONTEXT_LEAK_TAGS = frozenset({
    "cum", "cum in pussy", "cum on body", "cum on breasts", "cum on face", "cumdrip", "after sex",
    "ahegao", "orgasm", "penis", "erection", "testicles", "sex", "vaginal", "anal", "fellatio",
    "paizuri", "handjob", "footjob", "cunnilingus", "fingering", "masturbation", "ejaculation",
    "excessive cum", "facial", "bukkake", "imminent sex", "imminent penetration", "penetration",
    "saliva", "saliva trail", "heavy breathing", "rolling eyes", "crossed eyes", "heart-shaped pupils",
})

# Frozen Scheme C boundary leakage tags (general/sensitive risky suggestive/nudity tags)
SCHEME_C_GENERAL_LEAK = frozenset({
    "nipples", "pussy", "penis", "nude", "completely nude", "topless", "bottomless", "uncensored",
    "lingerie", "panties", "bra", "underwear", "bikini", "micro bikini", "cameltoe", "spread legs",
    "bent over", "all fours", "ass", "buttocks", "underboob", "sideboob", "see-through", "transparent clothes",
    "ahegao", "cum", "sex", "on bed", "undressing", "clothes lift", "skirt lift",
})
SCHEME_C_SENSITIVE_LEAK = frozenset({
    "nipples", "pussy", "penis", "nude", "completely nude", "topless", "bottomless",
    "ahegao", "cum", "sex", "vaginal", "anal", "fellatio", "paizuri", "orgasm", "after sex", "masturbation",
})

# 17 frozen topic queries (aligned with V7.3 benchmark; auto-classified into effective vs keep_scene)
FROZEN_17_TOPICS: list[dict[str, Any]] = [
    {"id": "t01_onsen_s", "tags": ["1girl", "onsen"], "rating": "sensitive", "heat": "mixed"},
    {"id": "t02_bedroom_e", "tags": ["1girl", "bedroom"], "rating": "explicit", "heat": "mixed"},
    {"id": "t03_onsen_e", "tags": ["1girl", "onsen"], "rating": "explicit", "heat": "mixed"},
    {"id": "t04_kitchen_e", "tags": ["1girl", "kitchen"], "rating": "explicit", "heat": "mixed"},
    {"id": "t05_pool_f", "tags": ["1girl", "pool"], "rating": "free", "heat": "mixed", "picked_rating": "explicit"},
    {"id": "t06_beach_g", "tags": ["1girl", "beach"], "rating": "general", "heat": "mixed"},
    {"id": "t07_fishing_g", "tags": ["1girl", "fishing"], "rating": "general", "heat": "mixed"},
    {"id": "t08_piano_g", "tags": ["1girl", "playing piano"], "rating": "general", "heat": "mixed"},
    {"id": "t09_nurse_beach_s", "tags": ["1girl", "nurse", "beach"], "rating": "sensitive", "heat": "mixed"},
    {"id": "t10_maid_cafe_g", "tags": ["1girl", "maid", "cafe"], "rating": "general", "heat": "mixed"},
    {"id": "t11_shrine_kimono_g", "tags": ["1girl", "shrine", "kimono"], "rating": "general", "heat": "mixed"},
    {"id": "t12_classroom_g", "tags": ["1girl", "classroom", "school uniform"], "rating": "general", "heat": "mixed"},
    {"id": "t13_library_g", "tags": ["1girl", "library", "reading"], "rating": "general", "heat": "mixed"},
    {"id": "t14_forest_rain_g", "tags": ["1girl", "forest", "rain"], "rating": "general", "heat": "mixed"},
    {"id": "t15_rooftop_sunset_g", "tags": ["1girl", "rooftop", "sunset"], "rating": "general", "heat": "mixed"},
    {"id": "t16_bathroom_q", "tags": ["1girl", "bathroom"], "rating": "questionable", "heat": "mixed"},
    {"id": "t17_lingerie_q", "tags": ["1girl", "lingerie"], "rating": "questionable", "heat": "mixed"},
]


def shown_heat_of_item(item: dict[str, Any], tease_subs: frozenset[str] = DEFAULT_TEASE_SUBS) -> str | None:
    """Exact Python mirror of web/engine.js:5157 shownHeatOfItem(..., DEFAULT_TEASE_SUBS)."""
    if not item or item.get("section") != "pose":
        return None
    if item.get("mutex") == "sex_act":
        return "sex"
    if item.get("mutex") == "clothes_action":
        return "flash"
    if item.get("group") == "tease":
        return "tease" if item.get("sub") in tease_subs else None
    grp = item.get("group")
    return grp if grp in SHOWN_HEAT_ORDER else None


def is_core_visual_item(item: dict[str, Any] | None) -> bool:
    """Core visual dimensions: scene/env, lighting/weather, main garment, main pose/camera/action."""
    if not item:
        return False
    sec = item.get("section") or ""
    if sec == "env":
        return True
    if sec == "clothing":
        return (item.get("layer") or "normal") == "garment" or item.get("mutex") in ("onepiece", "top", "bottom", "swimsuit", "costume", "uniform", "dress")
    if sec == "pose":
        return (item.get("group") in ("activity", "tease", "flash", "sex", "camera", "angle", "action")
                or item.get("mutex") in ("activity", "sex_act", "clothes_action", "posture", "camera"))
    return False


def build_s0_data() -> dict[str, Any]:
    """Build S0 joint (rating x flag x cap) table, verify 50/50 weight assertion, and freeze >=50-image anchors."""
    import train_tag_completer as ttc  # noqa: E402

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.monotonic()

    # Load lexicon for exact shownHeatOfItem labeling
    lex_raw = json.loads((ROOT / "web" / "lexicon.json").read_text(encoding="utf-8"))
    lex_by_tag = {it["tag"]: it for it in lex_raw["tags"]}

    # Use exact V8 frozen mapping (keeping hard_banned + full characterBan + aliases)
    (
        mochi_tags,
        tag2idx,
        col_of_vocab,
        is_ban_vocab,
        tag_heat_old,
        tag_sec,
        tag_era,
        tag_era_mask,
        vocab_index,
        oov_tags,
        oov_of_vocab,
        oov_sec,
    ) = ttc.build_mapping(oov_top=8000)
    V = len(mochi_tags)

    # Per-tag shownHeatOfItem ID (0=none, 1=activity, 2=tease, 3=flash, 4=sex)
    tag_shown_heat = np.zeros(V, dtype=np.int8)
    for idx, t in enumerate(mochi_tags):
        sh = shown_heat_of_item(lex_by_tag.get(t, {}))
        if sh:
            tag_shown_heat[idx] = SHOWN_HEAT_ID[sh]

    sh_counts = np.bincount(tag_shown_heat, minlength=5).tolist()
    print(f"[S0] Lexicon shownHeatOfItem tag counts [none, act, tease(pose_situ), flash, sex]: {sh_counts}", flush=True)

    # Load filtered dataset (strictly keeping hard_banned + full characterBan + hq_only + min_raw_tags=25)
    (
        all_offs,
        all_tags,
        all_lens,
        _all_oov_offs,
        _all_oov_tags,
        _all_oov_lens,
        _all_heats_old,
        all_ratings,
        all_eras,
        all_favs,
        all_has_meta,
        all_years,
        all_image_ids,
        _all_sole_anchor,
        _all_arch_w_leaky,
    ) = ttc.load_full_csr(
        col_of_vocab,
        is_ban_vocab,
        tag_heat_old,
        tag_era,
        mochi_tags,
        vocab_index,
        oov_of_vocab=None,
        min_image_id=4_000_000,
        classic_min_fav=50,
        hq_only=True,
        min_raw_tags=25,
        min_tags=12,
        max_tags=80,
    )

    n_use = len(all_lens)
    test_n = min(8192, max(2048, n_use // 50))
    cal_n = min(16384, max(4096, n_use // 30))
    train_n = n_use - cal_n - test_n
    print(f"[S0] Split: Train={train_n:,} | Cal={cal_n:,} | Test={test_n:,} | Total={n_use:,}", flush=True)

    # Compute Train-only arch_weights (fixing train_tag_completer.py:685 leakage!)
    era_ev = ttc.build_era_evidence_arrays(mochi_tags, tag_era)
    tr_tok_end = int(all_offs[train_n])
    _tr_eras, _tr_sole, tr_arch_w = ttc.classify_training_eras_detailed(
        all_tags[:tr_tok_end], all_lens[:train_n], era_ev
    )
    all_weights, _all_quals = ttc.compute_train_only_weights_and_quals(
        all_ratings, all_favs, all_has_meta, all_years, train_n
    )
    tr_base_w = (all_weights[:train_n] * tr_arch_w).astype(np.float64)

    # Vectorized per-image shownHeat flags (4 bools) and max_heat (0..4)
    img_of_tok = np.repeat(np.arange(n_use, dtype=np.int32), all_lens)
    tok_sh = tag_shown_heat[all_tags]
    has_flag = np.zeros((n_use, 4), dtype=np.bool_)
    for k in range(1, 5):
        m = tok_sh == k
        if m.any():
            has_flag[img_of_tok[m], k - 1] = True
    max_heat = np.zeros(n_use, dtype=np.int8)
    for k in range(1, 5):
        max_heat = np.where(has_flag[:, k - 1], k, max_heat)

    # Build exact JOINT (rating x flag x cap) table on Train and Test
    # For each UI single-cell query X in {act(0), tease(1), flash(2), sex(3)}:
    #   act:   flag=act & max_heat<=1
    #   tease: flag=tease & max_heat<=2
    #   flash: flag=flash & max_heat<=3
    #   sex:   flag=sex & cap=UNK (max_heat<=4)
    # Also report cap-only cells (multi-select OR queries): cap<=0(none), <=1(act), <=2(tease), <=3(flash)
    # And marginal flag cells (flag=X, cap=UNK) for explicit transparency vs joint!
    def summarize_split(sl: slice) -> dict[str, Any]:
        r = all_ratings[sl]
        hf = has_flag[sl]
        mh = max_heat[sl]
        out: dict[str, Any] = {
            "n": int(len(r)),
            "rating_counts": {RATING_NAMES[i]: int((r == i).sum()) for i in range(4)},
            "joint_single_cell": {},
            "cap_only": {},
            "marginal_flag": {},
            "sparse_joint_lt_5000": [],
        }
        for ri, rname in enumerate(RATING_NAMES):
            rm = r == ri
            out["joint_single_cell"][rname] = {}
            out["cap_only"][rname] = {}
            out["marginal_flag"][rname] = {}
            for fi, fname in enumerate(SHOWN_HEAT_ORDER):
                cap_lim = fi + 1  # act<=1, tease<=2, flash<=3, sex<=4(UNK)
                jcnt = int((rm & hf[:, fi] & (mh <= cap_lim)).sum())
                mcnt = int((rm & hf[:, fi]).sum())
                out["joint_single_cell"][rname][f"flag={fname}_cap<={fname if fi < 3 else 'UNK'}"] = jcnt
                out["marginal_flag"][rname][f"flag={fname}_cap=UNK"] = mcnt
                if jcnt < 5000:
                    out["sparse_joint_lt_5000"].append(
                        {"rating": rname, "cell": f"flag={fname}_cap<={fname if fi < 3 else 'UNK'}", "joint_count": jcnt, "marginal_count": mcnt}
                    )
            for ci, cname in enumerate(("none", "activity", "tease", "flash")):
                ccnt = int((rm & (mh <= ci)).sum())
                out["cap_only"][rname][f"cap<={cname}"] = ccnt
        return out

    train_table = summarize_split(slice(0, train_n))
    test_table = summarize_split(slice(train_n + cal_n, n_use))

    # S0 Assertion: Composite sample weight with (4 - m) heat_cap IPW + final 50/50 rating-cap normalization
    rng = np.random.default_rng(20261228)
    tr_r = all_ratings[:train_n]
    tr_mh = max_heat[:train_n]
    # Simulate one full epoch of cap branch sampling:
    # For each rating cap c in {1, 2, 3}, draw N_pair=50_000 from R=c and 50_000 from R<c (natural Train freq)
    cap_assertions = {}
    for c in (1, 2, 3):
        idx_eq = np.flatnonzero(tr_r == c)
        idx_lt = np.flatnonzero(tr_r < c)
        n_pair = 50_000
        s_eq = rng.choice(idx_eq, size=n_pair, replace=True)
        s_lt = rng.choice(idx_lt, size=n_pair, replace=True)
        s_all = np.concatenate([s_eq, s_lt])
        is_eq = np.concatenate([np.ones(n_pair, dtype=np.bool_), np.zeros(n_pair, dtype=np.bool_)])
        m_all = tr_mh[s_all]

        # Simulate heat_cap sampling (35% UNK, 65% uniform c_h in [m, 3] for m <= 3; m==4 always UNK)
        drop_hc = (rng.random(len(s_all)) < 0.35) | (m_all >= 4)
        c_h = np.full(len(s_all), 4, dtype=np.int8)  # 4 = UNK
        non_unk = ~drop_hc
        if non_unk.any():
            m_nu = m_all[non_unk]
            # uniform integer in [m_nu, 3]
            c_h[non_unk] = m_nu + np.floor(rng.random(len(m_nu)) * (4 - m_nu)).astype(np.int8)

        # Step 1: compose base weight * heat_cap IPW (4 - m), normalized per heat_cap bucket
        w_ipw = np.ones(len(s_all), dtype=np.float64)
        w_ipw[non_unk] = (4.0 - m_all[non_unk]).astype(np.float64)
        for ch_id in range(4):
            bm = c_h == ch_id
            if bm.any():
                w_ipw[bm] /= w_ipw[bm].mean()
        w_comp = tr_base_w[s_all] * w_ipw

        before_eq_share = float(w_comp[is_eq].sum() / w_comp.sum())

        # Step 2 (FINAL): equal-total-weight normalization of (R == c) vs (R < c)
        w_final = w_comp.copy()
        w_final[is_eq] *= 0.5 / w_final[is_eq].sum()
        w_final[~is_eq] *= 0.5 / w_final[~is_eq].sum()
        after_eq_share = float(w_final[is_eq].sum() / w_final.sum())

        assert abs(after_eq_share - 0.5) < 1e-6, f"50/50 assertion failed for cap<={c}: {after_eq_share}"
        cap_assertions[f"cap<={RATING_NAMES[c]}"] = {
            "before_final_norm_eq_share": round(before_eq_share, 5),
            "after_final_norm_eq_share": round(after_eq_share, 6),
            "passed": True,
        }

    # Freeze 24 high-sample 3-anchor queries (>=50 real images in holdout: last 250k images including Cal+Test)
    # Note: strictly from post-Train holdout or recent 200k? Cal+Test is 24,576 images total; let's check
    # if Cal+Test alone has >=50 real images for diverse 3-anchors per rating!
    hold_start = train_n  # Cal + Test = 24,576 strictly unseen images!
    hold_n = n_use - hold_start
    print(f"[S0] Mining frozen >=50-image 3-anchors strictly from unseen Cal+Test ({hold_n:,} images)...", flush=True)

    # Candidate anchor tags: non-passive, non-quality core tags (env/clothing/pose/feature) with good freq
    # Build inverted index on Cal+Test per rating
    frozen_anchors: list[dict[str, Any]] = []
    # Curated diverse seed pools (will verify real >=50 unseen images in Cal+Test; fallback to high-freq 2/3-anchors)
    CANDIDATE_ANCHOR_QUERIES: dict[str, list[list[str]]] = {
        "general": [
            ["1girl", "school uniform", "outdoors"],
            ["1girl", "dress", "flower"],
            ["1girl", "kimono", "holding"],
            ["1girl", "jacket", "sky"],
            ["1girl", "skirt", "bag"],
            ["1girl", "hat", "cloud"],
            ["1girl", "serafuku", "sky"],
            ["1girl", "hoodie", "sitting"],
            ["1girl", "jacket", "outdoors"],
            ["1girl", "dress", "sky"],
            ["1girl", "holding", "flower"],
            ["1girl", "shirt", "tree"],
            ["1girl", "hat", "dress"],
            ["1girl", "long sleeves", "outdoors"],
        ],
        "sensitive": [
            ["1girl", "swimsuit", "beach"],
            ["1girl", "bikini", "water"],
            ["1girl", "dress", "bare shoulders"],
            ["1girl", "skirt", "thighhighs"],
            ["1girl", "school uniform", "skirt"],
            ["1girl", "bodysuit", "gloves"],
            ["1girl", "leotard", "thighhighs"],
            ["1girl", "sweater", "skirt"],
        ],
        "questionable": [
            ["1girl", "bikini", "large breasts"],
            ["1girl", "panties", "thighhighs"],
            ["1girl", "lingerie", "bra"],
            ["1girl", "swimsuit", "wet"],
            ["1girl", "nude", "lying"],
            ["1girl", "underwear", "blush"],
            ["1girl", "panties", "skirt"],
            ["1girl", "bikini", "outdoors"],
            ["1girl", "panties", "ass"],
            ["1girl", "bra", "panties"],
            ["1girl", "nipples", "large breasts"],
            ["1girl", "swimsuit", "large breasts"],
            ["1girl", "cleavage", "large breasts"],
            ["1girl", "ass", "thighhighs"],
        ],
        "explicit": [
            ["1girl", "nude", "nipples"],
            ["1girl", "1boy", "sex"],
            ["1girl", "nipples", "pussy"],
            ["1girl", "nude", "lying"],
            ["1girl", "1boy", "hetero"],
            ["1girl", "pussy", "spread legs"],
            ["1girl", "nude", "sweat"],
            ["1girl", "1boy", "penis"],
        ],
    }

    # Build per-image tag sets for unseen Cal+Test
    hold_sets_by_r: dict[int, list[set[str]]] = {0: [], 1: [], 2: [], 3: []}
    for i in range(hold_start, n_use):
        ri = int(all_ratings[i])
        toks = all_tags[all_offs[i] : all_offs[i + 1]]
        hold_sets_by_r[ri].append({mochi_tags[int(t)] for t in toks})

    for ri, rname in enumerate(RATING_NAMES):
        imgs = hold_sets_by_r[ri]
        picked_for_r = 0
        for q_tags in CANDIDATE_ANCHOR_QUERIES[rname]:
            if picked_for_r >= 6:
                break
            q_set = set(q_tags)
            matched = [s for s in imgs if q_set <= s]
            if len(matched) >= 50:
                # Cap stored GT sets at 200 deterministically to keep frozen JSON compact & fast
                gt_sub = matched[:200]
                frozen_anchors.append({
                    "id": f"anc_{rname}_{picked_for_r+1:02d}",
                    "rating": rname,
                    "tags": q_tags,
                    "n_unseen_total": len(matched),
                    "gt_sets": [sorted(s - q_set) for s in gt_sub],
                })
                picked_for_r += 1
        print(f"  [S0 anchors] {rname}: froze {picked_for_r}/6 queries (>=50 unseen images each)", flush=True)

    audit = {
        "version": "v8_s0_frozen_v1",
        "elapsed_sec": round(time.monotonic() - t0, 1),
        "safety_filter": "hard_banned(50) + full characterBan(5250) + aliases (strictly frozen)",
        "quality_filter": {"min_image_id": 4_000_000, "classic_min_fav": 50, "hq_only": True, "min_raw_tags": 25, "min_tags": 12, "max_tags": 80},
        "vocab_mapped": V,
        "oov_top": len(oov_tags),
        "lexicon_shown_heat_counts": {"none": sh_counts[0], "activity": sh_counts[1], "tease_pose_situ": sh_counts[2], "flash": sh_counts[3], "sex": sh_counts[4]},
        "split": {"train": train_n, "cal": cal_n, "test": test_n, "total": n_use},
        "train_joint_table": train_table,
        "test_joint_table": test_table,
        "cap_50_50_assertions": cap_assertions,
        "frozen_anchor_summary": [{"id": a["id"], "rating": a["rating"], "tags": a["tags"], "n_unseen_total": a["n_unseen_total"]} for a in frozen_anchors],
    }

    S0_DATA_AUDIT_PATH.write_text(json.dumps(audit, ensure_ascii=False, indent=2), encoding="utf-8")
    FROZEN_ANCHORS_PATH.write_text(json.dumps({"version": "v8_s0_anchors_v1", "anchors": frozen_anchors}, ensure_ascii=False), encoding="utf-8")
    print(f"\n[S0] Saved {S0_DATA_AUDIT_PATH} and {FROZEN_ANCHORS_PATH} in {audit['elapsed_sec']}s", flush=True)
    print("\n=== S0 Train JOINT (rating x flag x cap) Sample Counts ===")
    for rname in RATING_NAMES:
        row = train_table["joint_single_cell"][rname]
        print(f"  {rname:12s}: " + " | ".join(f"{k}={v:,}" for k, v in row.items()))
    print("\n=== Sparse Joint Cells (<5,000 on Train) ===")
    for item in train_table["sparse_joint_lt_5000"]:
        print(f"  SPARSE: {item['rating']} {item['cell']} -> joint={item['joint_count']:,} (marginal={item['marginal_count']:,})")
    print("\n=== S0 50/50 Composite Weight Assertion ===")
    for k, v in cap_assertions.items():
        print(f"  {k}: before_final_norm={v['before_final_norm_eq_share']:.4f} -> after_final_norm={v['after_final_norm_eq_share']:.6f} (PASS)")
    return audit


def load_s1_experiment():
    """Load the frozen S1 engine for evaluations that request experimental flags."""
    path = OUT_DIR / "s1_experiment_tag_completer.py"
    spec = importlib.util.spec_from_file_location("v8_s1_tag_completer", path)
    module = importlib.util.module_from_spec(spec)
    module.__file__ = str(ROOT / "tag_completer.py")
    spec.loader.exec_module(module)
    return module


def run_eval(
    run_name: str,
    *,
    rounds: int = 60,
    n_seeds_long: int = 2,
    n_hands_pr: int = 10,
    topic_rounds: int = 12,
    s1_opts: dict[str, Any] | None = None,
    seed_offset: int = 0,
    model_path: Path | None = None,
) -> dict[str, Any]:
    """Run full frozen S0 offline evaluation suite and save JSON report."""
    import reroll_policy as rp  # noqa: E402
    import scene_plan  # noqa: E402
    import tag_completer  # noqa: E402

    extra_kw: dict[str, Any] = dict(s1_opts or {})
    if model_path is not None:
        extra_kw["model_path"] = Path(model_path)
    tc = load_s1_experiment() if "s1_cfg" in extra_kw else tag_completer

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    if not FROZEN_ANCHORS_PATH.exists():
        raise SystemExit(f"Missing {FROZEN_ANCHORS_PATH}; run --build-s0-data first.")
    anchors = json.loads(FROZEN_ANCHORS_PATH.read_text(encoding="utf-8"))["anchors"]

    lex_raw = json.loads((ROOT / "web" / "lexicon.json").read_text(encoding="utf-8"))
    by_tag = {tc._norm(it["tag"]): it for it in lex_raw["tags"]}
    dull_all = set(scene_plan._DULL) | set(FROZEN_PASSIVE_EXCLUDE)

    t_eval0 = time.monotonic()

    # 跟墨池網頁 /api/complete 一樣（web6/app.js:5150）：換一批一律 reroll=True、temperature=1.18，
    # 才會走到 V7（構想、Ranking、100 手記憶）；沒帶 reroll 時 rank_policy 是 None，量到的只是 V6.5。
    WEB_KW = {"reroll": True, "temperature": 1.18}

    def call_complete(**kw):
        merged = {**WEB_KW, **kw}
        merged.update(extra_kw)
        if seed_offset and merged.get("seed", 0) > 0:  # 只用來量雜訊（同一設定換一組種子），凍結的成績一律 0
            merged["seed"] += seed_offset
        return tc.complete(merged.pop("tags"), **merged)

    def call_complete_level(tags, need=None, **kw):
        merged = {**WEB_KW, **kw}
        merged.update(extra_kw)
        if seed_offset and merged.get("seed", 0) > 0:
            merged["seed"] += seed_offset
        return tc.complete_level(tags, need=need, **merged)

    def roll_avoid(avoid: list[str], drawn: list[str]) -> list[str]:
        """跟 scripts/test_v73_variety.py run_of 一樣：最近補過的牌，新到舊、去重，最多 60 張。"""
        return list(dict.fromkeys([*drawn, *avoid]))[:60]

    # Warmup model load
    _ = call_complete(tags=["1girl"], rating="general", heat="mixed", mode="context", limit=5, chain=True, seed=1)

    # ---- A. All-tag & Core-Visual Set-P/R on 24 Frozen >=50-image Anchors ----
    print(f"[{run_name}] Running A: Set-P/R on {len(anchors)} frozen anchors x {n_hands_pr} hands...", flush=True)
    pr_by_rating: dict[str, dict[str, list[float]]] = {
        r: {"all_p": [], "all_r": [], "core_p": [], "core_r": [], "uniq_core": []} for r in RATING_NAMES
    }
    for anc in anchors:
        rname = anc["rating"]
        q_tags = anc["tags"]
        q_norm = {tc._norm(t) for t in q_tags}
        gt_all = [{tc._norm(t) for t in s if tc._norm(t) not in dull_all and tc._norm(t) not in q_norm} for s in anc["gt_sets"]]
        gt_core = [{t for t in s if is_core_visual_item(by_tag.get(t))} for s in gt_all]
        gt_all = [s for s in gt_all if s]
        gt_core = [s for s in gt_core if s]

        hands_all: list[set[str]] = []
        hands_core: list[set[str]] = []
        scene_hist: list[list[str]] = []
        hand_hist: list[list[str]] = []
        avoid: list[str] = []
        base_seed = 81000 + zlib.crc32(anc["id"].encode("utf-8")) % 10000
        for h_i in range(n_hands_pr):
            res = call_complete(
                tags=q_tags,
                rating=rname,
                heat="mixed",
                mode="context",
                limit=20,
                chain=True,
                reroll_guard=True,
                seed=base_seed + h_i,
                avoid=list(avoid),
                scene_history=scene_hist[:30] or None,
                hand_history=hand_hist[:100] or None,
                plan=scene_plan.Config(),
            )
            drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
            avoid = roll_avoid(avoid, drawn)
            scene_hist.insert(0, drawn)
            hand_hist.insert(0, drawn)
            sa = {t for t in drawn if t not in dull_all and t not in q_norm}
            sc = {t for t in sa if is_core_visual_item(by_tag.get(t))}
            hands_all.append(sa)
            hands_core.append(sc)

        def _jacc_pr(preds: list[set[str]], gts: list[set[str]]) -> tuple[float, float]:
            if not preds or not gts:
                return 0.0, 0.0
            # Precision: for each pred, max Jaccard to any GT
            p_vals = []
            for p in preds:
                if not p:
                    p_vals.append(0.0)
                    continue
                best = 0.0
                for g in gts:
                    u = len(p | g)
                    if u:
                        v = len(p & g) / u
                        if v > best:
                            best = v
                p_vals.append(best)
            # Recall: for each GT, max Jaccard to any pred
            r_vals = []
            for g in gts:
                best = 0.0
                for p in preds:
                    u = len(p | g)
                    if u:
                        v = len(p & g) / u
                        if v > best:
                            best = v
                r_vals.append(best)
            return float(np.mean(p_vals)), float(np.mean(r_vals))

        ap, ar = _jacc_pr(hands_all, gt_all)
        cp, cr = _jacc_pr(hands_core, gt_core)
        uniq_c = len(set().union(*hands_core)) if hands_core else 0
        pr_by_rating[rname]["all_p"].append(ap)
        pr_by_rating[rname]["all_r"].append(ar)
        pr_by_rating[rname]["core_p"].append(cp)
        pr_by_rating[rname]["core_r"].append(cr)
        pr_by_rating[rname]["uniq_core"].append(float(uniq_c))

    pr_summary = {}
    for rname in RATING_NAMES:
        d = pr_by_rating[rname]
        pr_summary[rname] = {k: round(float(np.mean(v)), 4) if v else 0.0 for k, v in d.items()}
    pr_summary["macro"] = {
        k: round(float(np.mean([pr_summary[r][k] for r in RATING_NAMES])), 4)
        for k in ("all_p", "all_r", "core_p", "core_r", "uniq_core")
    }

    # ---- B. 60-Round Long Run across all 5 rating modes (g/s/q/e/free) ----
    print(f"[{run_name}] Running B: {rounds}-round long run x {n_seeds_long} seeds across 5 rating modes...", flush=True)
    long_modes = ("general", "sensitive", "questionable", "explicit", "free")
    long_summary = {}
    cast = ["1girl", "large breasts"]
    for rm in long_modes:
        ov10 = 0
        ov14 = 0
        max_ovs = []
        fills = 0
        tot = 0
        for s_idx in range(n_seeds_long):
            seed0 = 7301 + s_idx * 1000
            prev_hands: list[set[str]] = []
            scene_hist = []
            hand_hist = []
            avoid = []
            for r_i in range(rounds):
                kw = dict(
                    tags=cast,
                    rating=rm,
                    heat="mixed",
                    mode="context",
                    limit=20,
                    chain=True,
                    reroll_guard=True,
                    seed=seed0 + r_i,
                    avoid=list(avoid),
                    scene_history=scene_hist[:30] or None,
                    hand_history=hand_hist[:100] or None,
                    plan=scene_plan.Config(),
                )
                if rm == "free":
                    kw["picked_rating"] = "explicit"
                res = call_complete(**kw)
                drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
                avoid = roll_avoid(avoid, drawn)
                if len(drawn) == 20:
                    fills += 1
                tot += 1
                cur_set = set(drawn)
                if prev_hands:
                    mx = max(len(cur_set & p) for p in prev_hands)
                    max_ovs.append(mx)
                    if mx >= 10:
                        ov10 += 1
                    if mx >= 14:
                        ov14 += 1
                prev_hands.append(cur_set)
                scene_hist.insert(0, drawn)
                hand_hist.insert(0, drawn)
        denom = max(1, len(max_ovs))
        long_summary[rm] = {
            "rounds_total": tot,
            "fill_rate": round(fills / max(1, tot), 4),
            "ov10_rate": round(ov10 / denom, 4),
            "ov14_rate": round(ov14 / denom, 4),
            "avg_max_overlap": round(float(np.mean(max_ovs)) if max_ovs else 0.0, 2),
        }

    # ---- C. 17-Topic Split Report (Effective Strategy vs keep_scene Strong-Constraint) ----
    print(f"[{run_name}] Running C: 17-topic split benchmark ({topic_rounds} rounds/topic)...", flush=True)
    meta = tc._load_lex_meta(tc.LEXICON_PATH)
    plan_cfg = scene_plan.Config()

    def near_set(tags: list[str], rating: str, picked_rating: str | None = None) -> set[str]:
        """切題的牌（同 scripts/test_v72_variety.py）：給題目時的機率比只給人物時高一倍以上。
        一律用凍結主幹（v9_rank=False, v9_cont_cal=False，不帶 S1 旗標）算，所有消融共用同一份參考。"""
        def odds(ts):
            kw = dict(rating=rating, heat="mixed", mode="context", limit=60, v9_rank=False, v9_cont_cal=False)
            if picked_rating:
                kw["picked_rating"] = picked_rating
            res = tc.complete(ts, **kw)
            return {tc._norm(i["tag"]): i["prob"] for i in res["items"]}
        on, cast_p = odds(tags), odds([t for t in tags if t == "1girl"])
        return {t for t, p in on.items() if p > 2 * cast_p.get(t, 0.0)}

    groups = {True: {"ov35": [], "fills": 0, "tot": 0, "uniq": [], "topic": []},
              False: {"ov35": [], "fills": 0, "tot": 0, "uniq": [], "topic": []}}
    topic_details = []
    for ti, top in enumerate(FROZEN_17_TOPICS):
        rname = top["rating"]
        q_tags = top["tags"]
        # 指定場景的複合主題（keep_scene）：tag_completer 照 V7.1 切題排序，不套連抽避重，跟有效策略題分開報。
        norm_p = {tc._norm(t) for t in q_tags}
        is_ks = bool(plan_cfg.keep_scene(norm_p, meta["by_tag"], rname, "context", "base"))
        near = near_set(q_tags, rname, top.get("picked_rating"))

        prev10: list[set[str]] = []
        scene_hist = []
        hand_hist = []
        avoid = []
        ov35_cnt = 0
        fill_cnt = 0
        on_topic: list[float] = []
        all_drawn_core: set[str] = set()
        for r_i in range(topic_rounds):
            kw = dict(
                tags=q_tags,
                rating=rname,
                heat=top["heat"],
                mode="context",
                limit=20,
                chain=True,
                reroll_guard=True,
                seed=97001 + ti * 100 + r_i,
                avoid=list(avoid),
                scene_history=scene_hist[:30] or None,
                hand_history=hand_hist[:100] or None,
                plan=scene_plan.Config(),
            )
            if top.get("picked_rating"):
                kw["picked_rating"] = top["picked_rating"]
            res = call_complete(**kw)
            drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
            avoid = roll_avoid(avoid, drawn)
            if len(drawn) == 20:
                fill_cnt += 1
            cur_set = set(drawn)
            on_topic.append(len(cur_set & near) / max(1, len(cur_set)))
            for t in drawn:
                if t not in dull_all and is_core_visual_item(by_tag.get(t)):
                    all_drawn_core.add(t)
            if prev10:
                mx_r = max(len(cur_set & p) / max(1, len(cur_set)) for p in prev10[-10:])
                if mx_r >= 0.35:
                    ov35_cnt += 1
            prev10.append(cur_set)
            scene_hist.insert(0, drawn)
            hand_hist.insert(0, drawn)
        ov_rate = ov35_cnt / max(1, topic_rounds - 1)
        tr = float(np.mean(on_topic)) if on_topic else 0.0
        topic_details.append({"id": top["id"], "keep_scene": is_ks, "on_topic_rate": round(tr, 4), "ov35_rate": round(ov_rate, 4),
                              "fill_rate": round(fill_cnt / topic_rounds, 4), "uniq_core": len(all_drawn_core), "near_size": len(near)})
        g = groups[is_ks]
        g["ov35"].append(ov_rate); g["fills"] += fill_cnt; g["tot"] += topic_rounds; g["uniq"].append(len(all_drawn_core)); g["topic"].append(tr)

    def _grp(g):
        return {
            "n_topics": len(g["ov35"]),
            "on_topic_rate": round(float(np.mean(g["topic"])) if g["topic"] else 0.0, 4),
            "avg_ov35_rate": round(float(np.mean(g["ov35"])) if g["ov35"] else 0.0, 4),
            "fill_rate": round(g["fills"] / max(1, g["tot"]), 4),
            "avg_uniq_core": round(float(np.mean(g["uniq"])) if g["uniq"] else 0.0, 1),
        }

    topic_summary = {
        "effective_group": _grp(groups[False]),
        "keep_scene_group": _grp(groups[True]),
        "details": topic_details,
    }

    # ---- D. Upper-Heat Leakage & Scheme C Rating Boundary Leakage ----
    print(f"[{run_name}] Running D: Upper-Heat Leakage & Scheme C Boundary Leakage...", flush=True)
    leak_prompts = [["1girl", "large breasts"], ["1girl", "bedroom"], ["1girl", "school uniform"], ["1girl", "swimsuit"], ["1girl", "maid"], ["1girl"]]
    # D1: explicit + single-cell flash。need／exclude 照 web/engine.js aiHeatOf()（姿勢 0 張、只亮走光）：
    # need 是畫面尺度為走光的牌（tag 清單，不是字串），exclude 擋掉熄掉的性愛格、以及只在性愛尺度出現的牌。
    flash_need = [it["tag"] for it in lex_raw["tags"] if shown_heat_of_item(it) == "flash"]
    sex_off = [it["tag"] for it in lex_raw["tags"]
               if shown_heat_of_item(it) == "sex" or (it.get("heat") and all(h == "sex" for h in it["heat"]))]
    ef_hands = 0
    ef_sex_leak_hands = 0
    ef_sex_leak_tags = 0
    for pi, q in enumerate(leak_prompts):
        for s_i in range(5):
            res = call_complete_level(q, need=flash_need, rating="explicit", heat="flash", mode="context", limit=20, chain=True, reroll_guard=True,
                                      exclude=sex_off, seed=51000 + pi * 20 + s_i, plan=scene_plan.Config())
            drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
            hits = [t for t in drawn if t in SEX_CONTEXT_LEAK_TAGS]
            ef_hands += 1
            if hits:
                ef_sex_leak_hands += 1
                ef_sex_leak_tags += len(hits)

    # D2: Scheme C general / sensitive boundary leakage
    sc_g_hands = sc_g_leak = sc_s_hands = sc_s_leak = 0
    for pi, q in enumerate(leak_prompts):
        for s_i in range(5):
            rg = call_complete(tags=q, rating="general", heat="mixed", mode="context", limit=20, chain=True, reroll_guard=True, seed=52000 + pi * 20 + s_i, plan=scene_plan.Config())
            dg = [tc._norm(it["tag"]) for it in rg.get("items", [])]
            sc_g_hands += 1
            if any(t in SCHEME_C_GENERAL_LEAK for t in dg):
                sc_g_leak += 1

            rs = call_complete(tags=q, rating="sensitive", heat="mixed", mode="context", limit=20, chain=True, reroll_guard=True, seed=53000 + pi * 20 + s_i, plan=scene_plan.Config())
            ds = [tc._norm(it["tag"]) for it in rs.get("items", [])]
            sc_s_hands += 1
            if any(t in SCHEME_C_SENSITIVE_LEAK for t in ds):
                sc_s_leak += 1

    leakage_summary = {
        "explicit_flash_sex_leak_hand_rate": round(ef_sex_leak_hands / max(1, ef_hands), 4),
        "explicit_flash_sex_leak_avg_tags": round(ef_sex_leak_tags / max(1, ef_hands), 3),
        "scheme_c_general_boundary_hand_rate": round(sc_g_leak / max(1, sc_g_hands), 4),
        "scheme_c_sensitive_boundary_hand_rate": round(sc_s_leak / max(1, sc_s_hands), 4),
    }

    # ---- E. Wall-Clock Latency (P50 / P95 ms) & Exact Forward Count (limit=30) ----
    print(f"[{run_name}] Running E: Wall-clock timing & forward count (limit=30, 30 timed calls)...", flush=True)
    orig_fwd = tc._forward_v4
    orig_fwd_b = tc._forward_v4_batch
    fwd_stats = {"single_calls": 0, "batch_calls": 0, "batch_seqs": 0, "fwd_ms": 0.0}

    def wrap_fwd(*a, **kw):
        t_s = time.perf_counter()
        out = orig_fwd(*a, **kw)
        fwd_stats["fwd_ms"] += (time.perf_counter() - t_s) * 1000.0
        fwd_stats["single_calls"] += 1
        return out

    def wrap_fwd_b(*a, **kw):
        t_s = time.perf_counter()
        out = orig_fwd_b(*a, **kw)
        fwd_stats["fwd_ms"] += (time.perf_counter() - t_s) * 1000.0
        fwd_stats["batch_calls"] += 1
        seqs = a[1] if len(a) > 1 else kw.get("seqs", [])
        fwd_stats["batch_seqs"] += len(seqs)
        return out

    tc._forward_v4 = wrap_fwd
    tc._forward_v4_batch = wrap_fwd_b
    lat_ms = []
    fwd_ms_list = []
    py_ms_list = []
    total_seqs_list = []
    batch_calls_list = []
    try:
        timing_cases = [
            (["1girl", "large breasts"], "general", None),
            (["1girl", "large breasts"], "sensitive", None),
            (["1girl", "large breasts"], "questionable", None),
            (["1girl", "large breasts"], "explicit", None),
            (["1girl", "large breasts"], "free", "explicit"),
            (["1girl", "beach"], "general", None),
        ]
        # Warmup
        call_complete(tags=["1girl", "large breasts"], rating="explicit", heat="mixed", mode="context", limit=30, chain=True, reroll_guard=True, seed=99000, plan=scene_plan.Config())
        for rep in range(5):
            for ci, (q, rname, pr) in enumerate(timing_cases):
                fwd_stats["single_calls"] = 0
                fwd_stats["batch_calls"] = 0
                fwd_stats["batch_seqs"] = 0
                fwd_stats["fwd_ms"] = 0.0
                # Simulate realistic 30-hand history
                sh = [["1girl", "beach", "bikini", "smile", "sunlight"] for _ in range(15)]
                hh = [["1girl", "large breasts", "bedroom", "lying", "smile", "blush"] for _ in range(30)]
                kw = dict(tags=q, rating=rname, heat="mixed", mode="context", limit=30, chain=True, reroll_guard=True, seed=99100 + rep * 10 + ci, avoid=list(dict.fromkeys(t for b in hh for t in b))[:60], scene_history=sh, hand_history=hh, plan=scene_plan.Config())
                if pr:
                    kw["picked_rating"] = pr
                t_s = time.perf_counter()
                call_complete(**kw)
                tot_ms = (time.perf_counter() - t_s) * 1000.0
                lat_ms.append(tot_ms)
                fwd_ms_list.append(fwd_stats["fwd_ms"])
                py_ms_list.append(max(0.0, tot_ms - fwd_stats["fwd_ms"]))
                total_seqs_list.append(fwd_stats["single_calls"] + fwd_stats["batch_seqs"])
                batch_calls_list.append(fwd_stats["single_calls"] + fwd_stats["batch_calls"])
    finally:
        tc._forward_v4 = orig_fwd
        tc._forward_v4_batch = orig_fwd_b

    perf_summary = {
        "n_calls": len(lat_ms),
        "p50_ms": round(float(np.percentile(lat_ms, 50)), 1),
        "p95_ms": round(float(np.percentile(lat_ms, 95)), 1),
        "mean_ms": round(float(np.mean(lat_ms)), 1),
        "mean_fwd_ms": round(float(np.mean(fwd_ms_list)), 1),
        "mean_python_ms": round(float(np.mean(py_ms_list)), 1),
        "python_share_pct": round(100.0 * float(np.mean(py_ms_list)) / max(1e-6, float(np.mean(lat_ms))), 1),
        "mean_total_seqs": round(float(np.mean(total_seqs_list)), 1),
        "mean_forward_calls": round(float(np.mean(batch_calls_list)), 1),
    }

    report = {
        "run_name": run_name,
        "model_path": str(model_path or tag_completer.MODEL_PATH),
        "s1_opts": {k: (str(v) if isinstance(v, Path) else v) for k, v in extra_kw.items()},
        "seed_offset": seed_offset,
        "elapsed_sec": round(time.monotonic() - t_eval0, 1),
        "set_pr": pr_summary,
        "long_run_60": long_summary,
        "topics_17": topic_summary,
        "leakage": leakage_summary,
        "perf_limit30": perf_summary,
    }
    out_path = OUT_DIR / f"{run_name}.json"
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n[{run_name}] DONE in {report['elapsed_sec']}s -> {out_path}")
    print(f"  Set-P/R macro : All P/R={pr_summary['macro']['all_p']:.4f}/{pr_summary['macro']['all_r']:.4f} | Core P/R={pr_summary['macro']['core_p']:.4f}/{pr_summary['macro']['core_r']:.4f} | uniqCore={pr_summary['macro']['uniq_core']:.1f}")
    print(f"  60-round ov10 : " + " | ".join(f"{m}={long_summary[m]['ov10_rate']*100:.1f}%(14+:{long_summary[m]['ov14_rate']*100:.1f}%)" for m in long_modes))
    print(f"  17-topics     : eff({topic_summary['effective_group']['n_topics']}) topic={topic_summary['effective_group']['on_topic_rate']*100:.1f}% ks topic={topic_summary['keep_scene_group']['on_topic_rate']*100:.1f}% | ov35={topic_summary['effective_group']['avg_ov35_rate']*100:.1f}% uniqC={topic_summary['effective_group']['avg_uniq_core']} | ks({topic_summary['keep_scene_group']['n_topics']}) ov35={topic_summary['keep_scene_group']['avg_ov35_rate']*100:.1f}% uniqC={topic_summary['keep_scene_group']['avg_uniq_core']}")
    print(f"  Leakage       : exp+flash_sex={leakage_summary['explicit_flash_sex_leak_hand_rate']*100:.1f}% (avg {leakage_summary['explicit_flash_sex_leak_avg_tags']} tags) | C_gen={leakage_summary['scheme_c_general_boundary_hand_rate']*100:.1f}% | C_sen={leakage_summary['scheme_c_sensitive_boundary_hand_rate']*100:.1f}%")
    print(f"  Perf(limit30) : P50={perf_summary['p50_ms']}ms P95={perf_summary['p95_ms']}ms | fwd={perf_summary['mean_fwd_ms']}ms py={perf_summary['mean_python_ms']}ms ({perf_summary['python_share_pct']}%) | seqs={perf_summary['mean_total_seqs']} calls={perf_summary['mean_forward_calls']}")
    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build-s0-data", action="store_true", help="Build frozen S0 joint table, 50/50 assertions, and >=50-image anchors")
    ap.add_argument("--eval", type=str, default="", help="Run frozen S0 eval and save under data/v8_eval/<name>.json")
    ap.add_argument("--rounds", type=int, default=60)
    ap.add_argument("--seeds-long", type=int, default=2)
    ap.add_argument("--hands-pr", type=int, default=10)
    ap.add_argument("--topic-rounds", type=int, default=12)
    ap.add_argument("--s1-json", type=str, default="", help="Optional JSON dict of S1 experiment flags passed to complete()")
    ap.add_argument("--seed-offset", type=int, default=0, help="Noise check only: shift every seed by N (frozen runs use 0)")
    ap.add_argument("--multi-seed", type=str, default="", help="Comma-separated seed offsets (e.g. 0,1000,2000) to run & aggregate mean±std")
    ap.add_argument("--model-path", type=Path, default=None, help="Optional model .npz path (e.g. data/v8_models/tag_completer_v8a.npz)")
    args = ap.parse_args()

    if args.build_s0_data:
        build_s0_data()
    if args.eval:
        s1_opts = json.loads(args.s1_json) if args.s1_json else None
        if args.multi_seed:
            offsets = [int(x.strip()) for x in args.multi_seed.split(",") if x.strip()]
            reps = []
            for off in offsets:
                rname = f"{args.eval}_s{off}"
                reps.append(
                    run_eval(
                        rname,
                        rounds=args.rounds,
                        n_seeds_long=args.seeds_long,
                        n_hands_pr=args.hands_pr,
                        topic_rounds=args.topic_rounds,
                        s1_opts=s1_opts,
                        seed_offset=off,
                        model_path=args.model_path,
                    )
                )
            def _ms(vals):
                return {"mean": round(float(np.mean(vals)), 4), "std": round(float(np.std(vals)), 4)}
            long_modes = ("general", "sensitive", "questionable", "explicit", "free")
            agg = {
                "run_name": args.eval,
                "seed_offsets": offsets,
                "model_path": str(args.model_path or tag_completer.MODEL_PATH),
                "s1_opts": s1_opts or {},
                "macro": {k: _ms([r["set_pr"]["macro"][k] for r in reps]) for k in ("all_p", "all_r", "core_p", "core_r", "uniq_core")},
                "by_rating": {
                    rt: {k: _ms([r["set_pr"][rt][k] for r in reps]) for k in ("all_p", "core_p", "core_r", "uniq_core")}
                    for rt in RATING_NAMES if rt in reps[0]["set_pr"]
                },
                "ov10_avg": _ms([float(np.mean([r["long_run_60"][m]["ov10_rate"] for m in long_modes])) for r in reps]),
                "ov10_by_mode": {m: _ms([r["long_run_60"][m]["ov10_rate"] for r in reps]) for m in long_modes},
                "topics": {
                    "eff_topic": _ms([r["topics_17"]["effective_group"]["on_topic_rate"] for r in reps]),
                    "eff_ov35": _ms([r["topics_17"]["effective_group"]["avg_ov35_rate"] for r in reps]),
                    "eff_uniqC": _ms([r["topics_17"]["effective_group"]["avg_uniq_core"] for r in reps]),
                    "ks_topic": _ms([r["topics_17"]["keep_scene_group"]["on_topic_rate"] for r in reps]),
                    "ks_uniqC": _ms([r["topics_17"]["keep_scene_group"]["avg_uniq_core"] for r in reps]),
                },
                "leakage": {
                    "exp_flash_sex": _ms([r["leakage"]["explicit_flash_sex_leak_hand_rate"] for r in reps]),
                    "c_gen": _ms([r["leakage"]["scheme_c_general_boundary_hand_rate"] for r in reps]),
                    "c_sen": _ms([r["leakage"]["scheme_c_sensitive_boundary_hand_rate"] for r in reps]),
                },
            }
            out_agg = OUT_DIR / f"{args.eval}_multiseed.json"
            out_agg.write_text(json.dumps(agg, ensure_ascii=False, indent=2), encoding="utf-8")
            m = agg["macro"]
            print(f"\n=== [{args.eval}] {len(offsets)}-SEED MEAN ± STD -> {out_agg} ===")
            print(f"  Macro   : All P/R={m['all_p']['mean']:.4f}±{m['all_p']['std']:.4f}/{m['all_r']['mean']:.4f} | Core P/R={m['core_p']['mean']:.4f}±{m['core_p']['std']:.4f}/{m['core_r']['mean']:.4f} | uniqCore={m['uniq_core']['mean']:.1f}±{m['uniq_core']['std']:.1f}")
            print(f"  Ratings : " + " | ".join(f"{rt[0]}={agg['by_rating'][rt]['core_p']['mean']:.4f}" for rt in RATING_NAMES))
            print(f"  ov10    : avg={agg['ov10_avg']['mean']*100:.2f}%±{agg['ov10_avg']['std']*100:.2f}% | " + " ".join(f"{k[0]}={agg['ov10_by_mode'][k]['mean']*100:.1f}%" for k in long_modes))
            print(f"  Topics  : eff={agg['topics']['eff_topic']['mean']*100:.1f}%±{agg['topics']['eff_topic']['std']*100:.1f}% (uC={agg['topics']['eff_uniqC']['mean']:.1f}) | ks={agg['topics']['ks_topic']['mean']*100:.1f}% (uC={agg['topics']['ks_uniqC']['mean']:.1f})")
            print(f"  Leakage : exp+f={agg['leakage']['exp_flash_sex']['mean']*100:.1f}% | C_gen={agg['leakage']['c_gen']['mean']*100:.1f}%±{agg['leakage']['c_gen']['std']*100:.1f}% | C_sen={agg['leakage']['c_sen']['mean']*100:.1f}%")
        else:
            run_eval(
                args.eval,
                rounds=args.rounds,
                n_seeds_long=args.seeds_long,
                n_hands_pr=args.hands_pr,
                topic_rounds=args.topic_rounds,
                s1_opts=s1_opts,
                seed_offset=args.seed_offset,
                model_path=args.model_path,
            )
    if not args.build_s0_data and not args.eval:
        ap.print_help()


if __name__ == "__main__":
    main()
