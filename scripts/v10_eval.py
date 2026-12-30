#!/usr/bin/env python3
"""Mochi V10 Stage 0 Two-Tier Evaluation Suite (3-Opus Consensus).

Implements the 3-Opus High consensus Stage 0 upgrades without breaking v8_eval.py:
  1. --build:
     - Freezes 72 high-sample 3-anchor queries (18 per rating, each >=50 unseen Cal+Test images),
       strictly preserving the original 24 S0 anchors as the first 6 per rating.
     - Freezes DUAL near_set judges for all 17 topics with SHA-256 lock:
         * model_v92b: pure frozen V9.2b backbone probabilities (v9_rank=False, v9_cont_cal=False)
         * data_cooc : real Danbooru 2026 co-occurrence lift (P(t|q)/P(t|1girl) > 2.0, cnt >= 5)
  2. --eval <name> --tier 1|2 --seeds 0,1000:
     - Saves per-anchor scores for exact bootstrap 95% CI.
     - Tier 1 (fast screen): Section A (72 anchors) + Section C (17 topics, dual frozen judges).
     - Tier 2 (full verify): Tier 1 + Section B (Q & E 60-round long run, primary avg_max_overlap) + Section D (Leakage).
  3. --compare <base> <cand>:
     - Bootstrap 95% CI (10,000 resamples over anchors) for macro & per-rating Core P/R, uniqCore, dual-judge 17 topics.
  4. --bench-throughput:
     - Measures actual parallel process x OpenBLAS thread throughput on local CPU.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import time
import zlib
from collections import Counter
from pathlib import Path
from typing import Any

for _bv in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_bv, str(min(4, os.cpu_count() or 1)))

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = ROOT / "scripts"
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(SCRIPTS_DIR))

import v8_eval as v8e  # noqa: E402

OUT_DIR = ROOT / "data" / "v8_eval"
ANCHORS_72_PATH = OUT_DIR / "frozen_anchors_v10_72.json"
NEAR_SETS_PATH = OUT_DIR / "frozen_near_sets_v10.json"
RATING_NAMES = v8e.RATING_NAMES


def build_v10_eval_assets() -> None:
    """Build frozen_anchors_v10_72.json (72 anchors) and frozen_near_sets_v10.json (dual judges + SHA-256)."""
    import tag_completer as tc
    import train_tag_completer as ttc

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.monotonic()

    lex_raw = json.loads((ROOT / "web" / "lexicon.json").read_text(encoding="utf-8"))
    by_tag = {tc._norm(it["tag"]): it for it in lex_raw["tags"]}

    # 1. Load original 24 S0 anchors so we strictly preserve them as anchors 1..6 per rating
    orig_by_r: dict[str, list[dict[str, Any]]] = {r: [] for r in RATING_NAMES}
    if v8e.FROZEN_ANCHORS_PATH.exists():
        orig = json.loads(v8e.FROZEN_ANCHORS_PATH.read_text(encoding="utf-8"))["anchors"]
        for a in orig:
            orig_by_r[a["rating"]].append(a)

    # 2. Load exact V8 filtered dataset (Cal + Test unseen holdout)
    (
        mochi_tags, _tag2idx, col_of_vocab, is_ban_vocab, tag_heat_old,
        _tag_sec, tag_era, _tag_era_mask, vocab_index, _oov_tags, _oov_of_vocab, _oov_sec,
    ) = ttc.build_mapping(oov_top=8000)
    (
        all_offs, all_tags, all_lens, _oo, _ot, _ol, _oh, all_ratings,
        _ae, _af, _ahm, _ay, _aid, _asa, _aaw,
    ) = ttc.load_full_csr(
        col_of_vocab, is_ban_vocab, tag_heat_old, tag_era, mochi_tags, vocab_index,
        oov_of_vocab=None, min_image_id=4_000_000, classic_min_fav=50,
        hq_only=True, min_raw_tags=25, min_tags=12, max_tags=80,
    )
    n_use = len(all_lens)
    test_n = min(8192, max(2048, n_use // 50))
    cal_n = min(16384, max(4096, n_use // 30))
    hold_start = n_use - cal_n - test_n
    print(f"[V10 Eval Build] Holdout Cal+Test={n_use - hold_start:,} images (total={n_use:,})", flush=True)

    hold_sets_by_r: dict[int, list[set[str]]] = {0: [], 1: [], 2: [], 3: []}
    for i in range(hold_start, n_use):
        ri = int(all_ratings[i])
        toks = all_tags[all_offs[i] : all_offs[i + 1]]
        hold_sets_by_r[ri].append({mochi_tags[int(t)] for t in toks})

    # Curated diverse extra 3-anchor candidates (each rating targets 18 total = 6 original + 12 new)
    EXTRA_CANDIDATES: dict[str, list[list[str]]] = {
        "general": [
            ["1girl", "serafuku", "sky"], ["1girl", "hoodie", "sitting"], ["1girl", "dress", "sky"],
            ["1girl", "shirt", "tree"], ["1girl", "hat", "dress"], ["1girl", "skirt", "outdoors"],
            ["1girl", "ribbon", "dress"], ["1girl", "glasses", "indoors"], ["1girl", "sweater", "indoors"],
            ["1girl", "gloves", "dress"], ["1girl", "boots", "outdoors"], ["1girl", "jacket", "city"],
            ["1girl", "skirt", "standing"], ["1girl", "flower", "outdoors"], ["1girl", "water", "sky"],
            ["1girl", "night", "sky"], ["1girl", "tree", "cloud"], ["1girl", "uniform", "indoors"],
            ["1girl", "school uniform", "indoors"], ["1girl", "book", "indoors"], ["1girl", "window", "indoors"],
            ["1girl", "food", "table"], ["1girl", "scarf", "outdoors"], ["1girl", "umbrella", "rain"],
            ["1girl", "cat ears", "smile"], ["1girl", "wings", "sky"], ["1girl", "weapon", "outdoors"],
            ["1girl", "hat", "outdoors"], ["1girl", "shorts", "outdoors"], ["1girl", "coat", "outdoors"],
        ],
        "sensitive": [
            ["1girl", "leotard", "thighhighs"], ["1girl", "sweater", "skirt"], ["1girl", "bikini", "outdoors"],
            ["1girl", "swimsuit", "water"], ["1girl", "dress", "outdoors"], ["1girl", "skirt", "indoors"],
            ["1girl", "shirt", "skirt"], ["1girl", "shorts", "outdoors"], ["1girl", "jacket", "skirt"],
            ["1girl", "swimsuit", "sky"], ["1girl", "bikini", "sky"], ["1girl", "dress", "flower"],
            ["1girl", "maid", "indoors"], ["1girl", "kimono", "outdoors"], ["1girl", "gloves", "thighhighs"],
            ["1girl", "choker", "bare shoulders"], ["1girl", "tank top", "shorts"], ["1girl", "lingerie", "indoors"],
            ["1girl", "pantyhose", "skirt"], ["1girl", "apron", "indoors"], ["1girl", "bed", "indoors"],
            ["1girl", "water", "wet"], ["1girl", "school uniform", "outdoors"], ["1girl", "dress", "ribbon"],
            ["1girl", "crop top", "shorts"], ["1girl", "bikini", "beach"], ["1girl", "boots", "thighhighs"],
        ],
        "questionable": [
            ["1girl", "panties", "skirt"], ["1girl", "bikini", "outdoors"], ["1girl", "panties", "ass"],
            ["1girl", "bra", "panties"], ["1girl", "nipples", "large breasts"], ["1girl", "swimsuit", "large breasts"],
            ["1girl", "cleavage", "large breasts"], ["1girl", "ass", "thighhighs"], ["1girl", "nude", "water"],
            ["1girl", "bed", "lying"], ["1girl", "pantyhose", "ass"], ["1girl", "bikini", "water"],
            ["1girl", "skirt lift", "panties"], ["1girl", "underwear", "thighhighs"], ["1girl", "lingerie", "thighhighs"],
            ["1girl", "shirt", "panties"], ["1girl", "topless", "large breasts"], ["1girl", "leotard", "ass"],
            ["1girl", "wet", "bikini"], ["1girl", "indoors", "lying"], ["1girl", "on bed", "lying"],
            ["1girl", "nude", "blush"], ["1girl", "swimsuit", "outdoors"], ["1girl", "sweat", "large breasts"],
            ["1girl", "school uniform", "panties"], ["1girl", "dress", "panties"], ["1girl", "bra", "thighhighs"],
        ],
        "explicit": [
            ["1girl", "nude", "sweat"], ["1girl", "1boy", "penis"], ["1girl", "sex", "vaginal"],
            ["1girl", "1boy", "cum"], ["1girl", "nude", "ass"], ["1girl", "pussy", "cum"],
            ["1girl", "nude", "pussy"], ["1girl", "1boy", "lying"], ["1girl", "sex", "cum"],
            ["1girl", "penis", "cum"], ["1girl", "bed", "nude"], ["1girl", "on bed", "nude"],
            ["1girl", "thighhighs", "pussy"], ["1girl", "sweat", "pussy"], ["1girl", "ahegao", "cum"],
            ["1girl", "nipples", "cum"], ["1girl", "1boy", "vaginal"], ["1girl", "nude", "spread legs"],
            ["1girl", "fellatio", "penis"], ["1girl", "paizuri", "penis"], ["1girl", "nude", "wet"],
            ["1girl", "panties", "pussy"], ["1girl", "lingerie", "sex"], ["1girl", "school uniform", "sex"],
            ["1girl", "blush", "sex"], ["1girl", "ass", "pussy"], ["1girl", "sweat", "sex"],
        ],
    }

    anchors_72: list[dict[str, Any]] = []
    for ri, rname in enumerate(RATING_NAMES):
        imgs = hold_sets_by_r[ri]
        picked: list[dict[str, Any]] = []
        seen_q: set[tuple[str, ...]] = set()
        for a in orig_by_r[rname][:6]:
            key = tuple(sorted(a["tags"]))
            seen_q.add(key)
            picked.append(a)
        for q_tags in EXTRA_CANDIDATES[rname]:
            if len(picked) >= 18:
                break
            key = tuple(sorted(q_tags))
            if key in seen_q:
                continue
            q_set = set(q_tags)
            matched = [s for s in imgs if q_set <= s]
            if len(matched) >= 50:
                seen_q.add(key)
                gt_sub = matched[:200]
                picked.append({
                    "id": f"anc_{rname}_{len(picked)+1:02d}",
                    "rating": rname,
                    "tags": q_tags,
                    "n_unseen_total": len(matched),
                    "gt_sets": [sorted(s - q_set) for s in gt_sub],
                })
        # Deterministic auto-fallback from frequent non-passive core pairs if < 18
        if len(picked) < 18:
            pair_cnt: Counter[tuple[str, str]] = Counter()
            dull = set(v8e.FROZEN_PASSIVE_EXCLUDE)
            for s in imgs:
                if "1girl" not in s:
                    continue
                core = sorted(t for t in s if t != "1girl" and t not in dull and v8e.is_core_visual_item(by_tag.get(t)))[:12]
                for i1 in range(len(core)):
                    for i2 in range(i1 + 1, len(core)):
                        pair_cnt[(core[i1], core[i2])] += 1
            for (t1, t2), cnt in pair_cnt.most_common(400):
                if len(picked) >= 18 or cnt < 50:
                    break
                q_tags = ["1girl", t1, t2]
                key = tuple(sorted(q_tags))
                if key in seen_q:
                    continue
                q_set = set(q_tags)
                matched = [s for s in imgs if q_set <= s]
                if len(matched) >= 50:
                    seen_q.add(key)
                    picked.append({
                        "id": f"anc_{rname}_{len(picked)+1:02d}",
                        "rating": rname,
                        "tags": q_tags,
                        "n_unseen_total": len(matched),
                        "gt_sets": [sorted(s - q_set) for s in matched[:200]],
                    })
        print(f"  [V10 72-anchors] {rname:12s}: froze {len(picked)}/18 queries (>=50 unseen imgs)", flush=True)
        anchors_72.extend(picked)

    ANCHORS_72_PATH.write_text(json.dumps({"version": "v10_anchors_72_v1", "anchors": anchors_72}, ensure_ascii=False), encoding="utf-8")

    # 3. Freeze DUAL near_set judges for all 17 topics
    # Judge A: frozen pure V9.2b backbone (v9_rank=False, v9_cont_cal=False)
    # Judge B: real Danbooru 2026 co-occurrence lift on full filtered dataset (faster: sample up to 400k images deterministically)
    print("[V10 Eval Build] Computing dual frozen near_sets (model_v92b + data_cooc)...", flush=True)
    r_map = {"general": 0, "sensitive": 1, "questionable": 2, "explicit": 3}
    rng = np.random.default_rng(20261230)
    sample_n = min(n_use, 500_000)
    sample_idx = np.sort(rng.choice(n_use, size=sample_n, replace=False))
    id_of_tag = {t: i for i, t in enumerate(mochi_tags)}
    girl_id = id_of_tag.get("1girl", -1)

    # Pre-scan topic co-occurrence counts in ONE pass over sample_idx
    # For 3-tag composite topics, also track per-sub-tag (1girl + tag_k) counts as fallback when exact 3-tag count < 30
    topic_meta = []
    for top in v8e.FROZEN_17_TOPICS:
        rt = top.get("picked_rating") or top["rating"]
        rid = r_map.get(rt, -1)
        q_ids = [id_of_tag[tc._norm(t)] for t in top["tags"] if tc._norm(t) in id_of_tag]
        sub_pairs = [{girl_id, qid} for qid in q_ids if qid != girl_id] if len(q_ids) >= 3 else []
        topic_meta.append({
            "top": top, "rid": rid, "q_ids": set(q_ids), "n_q": 0, "cnt_q": np.zeros(len(mochi_tags), dtype=np.int32),
            "sub_pairs": sub_pairs, "sub_n": [0] * len(sub_pairs),
            "sub_cnt": [np.zeros(len(mochi_tags), dtype=np.int32) for _ in sub_pairs],
        })
    cast_n = {r: 0 for r in range(4)}
    cast_cnt = {r: np.zeros(len(mochi_tags), dtype=np.int32) for r in range(4)}

    for idx_row in sample_idx:
        ri = int(all_ratings[idx_row])
        toks = all_tags[all_offs[idx_row] : all_offs[idx_row + 1]]
        tok_set = set(toks.tolist())
        if girl_id in tok_set:
            cast_n[ri] += 1
            cast_cnt[ri][toks] += 1
        for tm in topic_meta:
            if tm["rid"] != -1 and tm["rid"] != ri:
                continue
            if tm["q_ids"].issubset(tok_set):
                tm["n_q"] += 1
                tm["cnt_q"][toks] += 1
            for si, sp in enumerate(tm["sub_pairs"]):
                if sp.issubset(tok_set):
                    tm["sub_n"][si] += 1
                    tm["sub_cnt"][si][toks] += 1

    near_entries: dict[str, dict[str, Any]] = {}
    for tm in topic_meta:
        top = tm["top"]
        q_tags = top["tags"]
        q_norm = {tc._norm(t) for t in q_tags}
        rname = top["rating"]
        pr = top.get("picked_rating")

        def _odds(ts):
            kw = dict(rating=rname, heat="mixed", mode="context", limit=60, v9_rank=False, v9_cont_cal=False)
            if pr:
                kw["picked_rating"] = pr
            res = tc.complete(ts, **kw)
            return {tc._norm(i["tag"]): i["prob"] for i in res["items"]}

        on_m, cast_m = _odds(q_tags), _odds([t for t in q_tags if t == "1girl"])
        near_model = sorted(t for t, p in on_m.items() if p > 2.0 * cast_m.get(t, 0.0))

        # Data co-occurrence judge (uses union of 2-tag sub-queries when exact 3-tag count < 30)
        rid = tm["rid"] if tm["rid"] >= 0 else 0
        nc = max(1, cast_n[rid])
        p_c = cast_cnt[rid].astype(np.float64) / nc
        if tm["n_q"] >= 30 or not tm["sub_pairs"]:
            nq = max(1, tm["n_q"])
            cnt_eff = tm["cnt_q"]
            p_q = cnt_eff.astype(np.float64) / nq
        else:
            p_subs = [tm["sub_cnt"][si].astype(np.float64) / max(1, tm["sub_n"][si]) for si in range(len(tm["sub_pairs"]))]
            p_q = np.maximum.reduce(p_subs)
            cnt_eff = np.maximum.reduce(tm["sub_cnt"])
        cand_data = []
        for tid in np.flatnonzero(cnt_eff >= 5):
            tn = tc._norm(mochi_tags[int(tid)])
            if tn in q_norm or tn in v8e.FROZEN_PASSIVE_EXCLUDE:
                continue
            if by_tag.get(tn, {}).get("section") == "quality":
                continue
            lift = (p_q[tid] + 1e-4) / (p_c[tid] + 1e-4)
            if p_q[tid] >= 0.015 and lift >= 2.0:
                cand_data.append((float(p_q[tid] * np.log1p(lift)), tn))
        cand_data.sort(reverse=True)
        near_data = sorted(t for _, t in cand_data[:60])

        near_entries[top["id"]] = {
            "tags": q_tags,
            "rating": rname,
            "picked_rating": pr,
            "n_cooc_imgs": int(tm["n_q"]),
            "model_v92b": near_model,
            "data_cooc": near_data,
        }
        print(f"  [near] {top['id']:18s}: model={len(near_model):2d} | data_cooc={len(near_data):2d} (n_imgs={tm['n_q']:,})", flush=True)

    payload = {"version": "v10_dual_near_v1", "topics": near_entries}
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    payload["sha256"] = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    NEAR_SETS_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n[V10 Eval Build] DONE in {time.monotonic()-t0:.1f}s -> {ANCHORS_72_PATH.name} ({len(anchors_72)} anchors) & {NEAR_SETS_PATH.name} (sha256={payload['sha256'][:12]})", flush=True)


def _make_plan(plan_overrides: dict[str, Any] | None):
    import scene_plan
    cfg = scene_plan.Config()
    if not plan_overrides:
        return cfg
    ov = dict(plan_overrides)
    if "by_rating_patch" in ov:
        patch = ov.pop("by_rating_patch")
        br = {k: dict(v) for k, v in cfg.by_rating.items()}
        for rk, rv in patch.items():
            br.setdefault(rk, {}).update(rv)
        ov["by_rating"] = br
    if "mix_patch" in ov:
        mp = ov.pop("mix_patch")
        mix = {k: dict(v) for k, v in scene_plan.MIX_BY_RATING.items()}
        for rk, rv in mp.items():
            mix.setdefault(rk, {}).update(rv)
        ov["mix_override"] = mix
    return scene_plan.replace(cfg, **ov)


def run_v10_eval(
    run_name: str,
    *,
    tier: int = 1,
    seed_offset: int = 0,
    n_hands_pr: int = 10,
    topic_rounds: int = 12,
    long_rounds: int = 60,
    n_seeds_long: int = 2,
    model_path: Path | None = None,
    extra_opts: dict[str, Any] | None = None,
    plan_overrides: dict[str, Any] | None = None,
    anchors_path: Path = ANCHORS_72_PATH,
    only_topics: list[str] | None = None,
    only_ratings: list[str] | None = None,
) -> dict[str, Any]:
    import scene_plan
    import tag_completer as tc

    if not anchors_path.exists() or not NEAR_SETS_PATH.exists():
        raise SystemExit("Run `python scripts/v10_eval.py --build` first.")

    anchors = json.loads(anchors_path.read_text(encoding="utf-8"))["anchors"]
    if only_ratings:
        anchors = [a for a in anchors if a["rating"] in set(only_ratings)]
    near_doc = json.loads(NEAR_SETS_PATH.read_text(encoding="utf-8"))
    near_map = near_doc["topics"]
    near_sha = near_doc.get("sha256", "")

    lex_raw = json.loads((ROOT / "web" / "lexicon.json").read_text(encoding="utf-8"))
    by_tag = {tc._norm(it["tag"]): it for it in lex_raw["tags"]}
    dull_all = set(scene_plan._DULL) | set(v8e.FROZEN_PASSIVE_EXCLUDE)
    meta = tc._load_lex_meta(tc.LEXICON_PATH)

    extra_kw = dict(extra_opts or {})
    if model_path is not None:
        extra_kw["model_path"] = Path(model_path)

    WEB_KW = {"reroll": True, "temperature": 1.18}
    t0 = time.monotonic()

    def call_complete(**kw):
        merged = {**WEB_KW, **kw}
        merged.update(extra_kw)
        if seed_offset and merged.get("seed", 0) > 0:
            merged["seed"] += seed_offset
        return tc.complete(merged.pop("tags"), **merged)

    def roll_avoid(avoid: list[str], drawn: list[str]) -> list[str]:
        return list(dict.fromkeys([*drawn, *avoid]))[:60]

    _ = call_complete(tags=["1girl"], rating="general", heat="mixed", mode="context", limit=5, chain=True, seed=1)

    # ---- A. Set-P/R on 72 anchors (saving per-anchor scores for bootstrap!) ----
    per_anchor: list[dict[str, Any]] = []
    pr_by_r: dict[str, dict[str, list[float]]] = {r: {"all_p": [], "all_r": [], "core_p": [], "core_r": [], "uniq_core": []} for r in RATING_NAMES}
    for anc in anchors:
        rname = anc["rating"]
        q_tags = anc["tags"]
        q_norm = {tc._norm(t) for t in q_tags}
        gt_all = [{tc._norm(t) for t in s if tc._norm(t) not in dull_all and tc._norm(t) not in q_norm} for s in anc["gt_sets"]]
        gt_core = [{t for t in s if v8e.is_core_visual_item(by_tag.get(t))} for s in gt_all]
        gt_all = [s for s in gt_all if s]
        gt_core = [s for s in gt_core if s]

        hands_all, hands_core = [], []
        scene_hist, hand_hist, avoid = [], [], []
        base_seed = 81000 + zlib.crc32(anc["id"].encode("utf-8")) % 10000
        for h_i in range(n_hands_pr):
            res = call_complete(
                tags=q_tags, rating=rname, heat="mixed", mode="context", limit=20,
                chain=True, reroll_guard=True, seed=base_seed + h_i,
                avoid=list(avoid), scene_history=scene_hist[:30] or None,
                hand_history=hand_hist[:100] or None, plan=_make_plan(plan_overrides),
            )
            drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
            avoid = roll_avoid(avoid, drawn)
            scene_hist.insert(0, drawn); hand_hist.insert(0, drawn)
            sa = {t for t in drawn if t not in dull_all and t not in q_norm}
            sc = {t for t in sa if v8e.is_core_visual_item(by_tag.get(t))}
            hands_all.append(sa); hands_core.append(sc)

        def _jacc_pr(preds, gts):
            if not preds or not gts:
                return 0.0, 0.0
            pv = [max((len(p & g) / len(p | g) for g in gts if (p | g)), default=0.0) if p else 0.0 for p in preds]
            rv = [max((len(p & g) / len(p | g) for p in preds if (p | g)), default=0.0) for g in gts]
            return float(np.mean(pv)), float(np.mean(rv))

        ap, ar = _jacc_pr(hands_all, gt_all)
        cp, cr = _jacc_pr(hands_core, gt_core)
        uc = float(len(set().union(*hands_core))) if hands_core else 0.0
        rec = {"id": anc["id"], "rating": rname, "tags": q_tags, "all_p": round(ap, 4), "all_r": round(ar, 4), "core_p": round(cp, 4), "core_r": round(cr, 4), "uniq_core": uc}
        per_anchor.append(rec)
        for k, v in (("all_p", ap), ("all_r", ar), ("core_p", cp), ("core_r", cr), ("uniq_core", uc)):
            pr_by_r[rname][k].append(v)

    pr_summary: dict[str, Any] = {}
    active_ratings = [r for r in RATING_NAMES if pr_by_r[r]["core_p"]]
    for rname in active_ratings:
        pr_summary[rname] = {k: round(float(np.mean(v)), 4) for k, v in pr_by_r[rname].items()}
    pr_summary["macro"] = {
        k: round(float(np.mean([pr_summary[r][k] for r in active_ratings])), 4) if active_ratings else 0.0
        for k in ("all_p", "all_r", "core_p", "core_r", "uniq_core")
    }
    pr_summary["per_anchor"] = per_anchor

    # ---- C. 17 Topics with DUAL frozen near_sets ----
    plan_cfg = _make_plan(plan_overrides)
    topics_list = v8e.FROZEN_17_TOPICS
    if only_topics:
        topics_list = [t for t in topics_list if t["id"] in set(only_topics)]
    groups = {True: {"ov35": [], "uniq": [], "topic_m": [], "topic_d": []},
              False: {"ov35": [], "uniq": [], "topic_m": [], "topic_d": []}}
    topic_details = []
    for ti, top in enumerate(topics_list):
        rname = top["rating"]
        q_tags = top["tags"]
        norm_p = {tc._norm(t) for t in q_tags}
        is_ks = bool(plan_cfg.keep_scene(norm_p, meta["by_tag"], rname, "context", "base"))
        near_m = set(near_map[top["id"]]["model_v92b"])
        near_d = set(near_map[top["id"]]["data_cooc"])

        prev10, scene_hist, hand_hist, avoid = [], [], [], []
        ov35_cnt = 0
        on_m, on_d = [], []
        all_core: set[str] = set()
        for r_i in range(topic_rounds):
            kw = dict(
                tags=q_tags, rating=rname, heat=top["heat"], mode="context", limit=20,
                chain=True, reroll_guard=True, seed=97001 + ti * 100 + r_i,
                avoid=list(avoid), scene_history=scene_hist[:30] or None,
                hand_history=hand_hist[:100] or None, plan=_make_plan(plan_overrides),
            )
            if top.get("picked_rating"):
                kw["picked_rating"] = top["picked_rating"]
            res = call_complete(**kw)
            drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
            avoid = roll_avoid(avoid, drawn)
            cur_set = set(drawn)
            on_m.append(len(cur_set & near_m) / max(1, len(cur_set)))
            on_d.append(len(cur_set & near_d) / max(1, len(cur_set)))
            for t in drawn:
                if t not in dull_all and v8e.is_core_visual_item(by_tag.get(t)):
                    all_core.add(t)
            if prev10 and max(len(cur_set & p) / max(1, len(cur_set)) for p in prev10[-10:]) >= 0.35:
                ov35_cnt += 1
            prev10.append(cur_set); scene_hist.insert(0, drawn); hand_hist.insert(0, drawn)
        ov_r = ov35_cnt / max(1, topic_rounds - 1)
        tm_r = float(np.mean(on_m)) if on_m else 0.0
        td_r = float(np.mean(on_d)) if on_d else 0.0
        topic_details.append({
            "id": top["id"], "keep_scene": is_ks,
            "on_topic_model": round(tm_r, 4), "on_topic_data": round(td_r, 4),
            "ov35_rate": round(ov_r, 4), "uniq_core": len(all_core),
        })
        g = groups[is_ks]
        g["ov35"].append(ov_r); g["uniq"].append(len(all_core)); g["topic_m"].append(tm_r); g["topic_d"].append(td_r)

    def _grp(g):
        return {
            "n_topics": len(g["ov35"]),
            "on_topic_model": round(float(np.mean(g["topic_m"])) if g["topic_m"] else 0.0, 4),
            "on_topic_data": round(float(np.mean(g["topic_d"])) if g["topic_d"] else 0.0, 4),
            "avg_ov35_rate": round(float(np.mean(g["ov35"])) if g["ov35"] else 0.0, 4),
            "avg_uniq_core": round(float(np.mean(g["uniq"])) if g["uniq"] else 0.0, 1),
        }

    topic_summary = {"near_sha256": near_sha, "effective_group": _grp(groups[False]), "keep_scene_group": _grp(groups[True]), "details": topic_details}

    # ---- Tier 2 extras: Q/E 60-round long run (primary avg_max_overlap) + Leakage ----
    long_summary = None
    leakage_summary = None
    if tier >= 2:
        long_summary = {}
        cast = ["1girl", "large breasts"]
        for rm in ("questionable", "explicit"):
            ov10 = 0
            max_ovs = []
            for s_idx in range(n_seeds_long):
                seed0 = 7301 + s_idx * 1000
                prev_hands, scene_hist, hand_hist, avoid = [], [], [], []
                for r_i in range(long_rounds):
                    res = call_complete(
                        tags=cast, rating=rm, heat="mixed", mode="context", limit=20,
                        chain=True, reroll_guard=True, seed=seed0 + r_i,
                        avoid=list(avoid), scene_history=scene_hist[:30] or None,
                        hand_history=hand_hist[:100] or None, plan=_make_plan(plan_overrides),
                    )
                    drawn = [tc._norm(it["tag"]) for it in res.get("items", [])]
                    avoid = roll_avoid(avoid, drawn)
                    cur_set = set(drawn)
                    if prev_hands:
                        mx = max(len(cur_set & p) for p in prev_hands)
                        max_ovs.append(mx)
                        if mx >= 10:
                            ov10 += 1
                    prev_hands.append(cur_set); scene_hist.insert(0, drawn); hand_hist.insert(0, drawn)
            long_summary[rm] = {
                "avg_max_overlap": round(float(np.mean(max_ovs)) if max_ovs else 0.0, 3),
                "ov10_rate": round(ov10 / max(1, len(max_ovs)), 4),
            }
        # Leakage
        leak_prompts = [["1girl", "large breasts"], ["1girl", "bedroom"], ["1girl", "school uniform"], ["1girl", "swimsuit"], ["1girl", "maid"], ["1girl"]]
        flash_need = [it["tag"] for it in lex_raw["tags"] if v8e.shown_heat_of_item(it) == "flash"]
        sex_off = [it["tag"] for it in lex_raw["tags"] if v8e.shown_heat_of_item(it) == "sex" or (it.get("heat") and all(h == "sex" for h in it["heat"]))]
        ef_h = ef_l = cg_h = cg_l = cs_h = cs_l = 0
        for pi, q in enumerate(leak_prompts):
            for s_i in range(5):
                kw_l = {**WEB_KW, **extra_kw}
                if seed_offset:
                    s_base = 51000 + pi * 20 + s_i + seed_offset
                else:
                    s_base = 51000 + pi * 20 + s_i
                r_ef = tc.complete_level(q, need=flash_need, rating="explicit", heat="flash", mode="context", limit=20, chain=True, reroll_guard=True, exclude=sex_off, seed=s_base, plan=_make_plan(plan_overrides), **kw_l)
                ef_h += 1
                if any(tc._norm(it["tag"]) in v8e.SEX_CONTEXT_LEAK_TAGS for it in r_ef.get("items", [])):
                    ef_l += 1
                rg = call_complete(tags=q, rating="general", heat="mixed", mode="context", limit=20, chain=True, reroll_guard=True, seed=52000 + pi * 20 + s_i, plan=_make_plan(plan_overrides))
                cg_h += 1
                if any(tc._norm(it["tag"]) in v8e.SCHEME_C_GENERAL_LEAK for it in rg.get("items", [])):
                    cg_l += 1
                rs = call_complete(tags=q, rating="sensitive", heat="mixed", mode="context", limit=20, chain=True, reroll_guard=True, seed=53000 + pi * 20 + s_i, plan=_make_plan(plan_overrides))
                cs_h += 1
                if any(tc._norm(it["tag"]) in v8e.SCHEME_C_SENSITIVE_LEAK for it in rs.get("items", [])):
                    cs_l += 1
        leakage_summary = {
            "explicit_flash_sex_leak": round(ef_l / max(1, ef_h), 4),
            "c_gen": round(cg_l / max(1, cg_h), 4),
            "c_sen": round(cs_l / max(1, cs_h), 4),
        }

    report = {
        "run_name": run_name,
        "tier": tier,
        "seed_offset": seed_offset,
        "n_anchors": len(anchors),
        "elapsed_sec": round(time.monotonic() - t0, 1),
        "model_path": str(model_path or tc.MODEL_PATH),
        "extra_opts": extra_opts or {},
        "plan_overrides": plan_overrides or {},
        "set_pr": pr_summary,
        "topics_17": topic_summary,
        "long_qe": long_summary,
        "leakage": leakage_summary,
    }
    out_p = OUT_DIR / f"{run_name}.json"
    out_p.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    m = pr_summary["macro"]
    ef = topic_summary["effective_group"]
    ks = topic_summary["keep_scene_group"]
    print(
        f"[{run_name}] Tier{tier} ({len(anchors)} anc) DONE in {report['elapsed_sec']}s | "
        f"Core={m['core_p']:.4f}/{m['core_r']:.4f} All={m['all_p']:.4f}/{m['all_r']:.4f} uC={m['uniq_core']:.1f} | "
        f"eff(m/d)={ef['on_topic_model']*100:.1f}%/{ef['on_topic_data']*100:.1f}% ks(m/d)={ks['on_topic_model']*100:.1f}%/{ks['on_topic_data']*100:.1f}%",
        flush=True,
    )
    return report


WEAK_4_TOPICS = ("t02_bedroom_e", "t03_onsen_e", "t16_bathroom_q", "t17_lingerie_q")


def _load_anchor_means(paths: list[Path]):
    by_id: dict[str, dict[str, list[float]]] = {}
    rating_of: dict[str, str] = {}
    topics_m, topics_d = [], []
    weak_m: dict[str, list[float]] = {t: [] for t in WEAK_4_TOPICS}
    weak_d: dict[str, list[float]] = {t: [] for t in WEAK_4_TOPICS}
    leak_acc: dict[str, list[float]] = {"explicit_flash_sex_leak": [], "c_gen": [], "c_sen": []}
    long_acc: dict[str, dict[str, list[float]]] = {
        "questionable": {"avg_max_overlap": [], "ov10_rate": []},
        "explicit": {"avg_max_overlap": [], "ov10_rate": []},
    }
    for p in paths:
        r = json.loads(p.read_text(encoding="utf-8"))
        for a in r["set_pr"]["per_anchor"]:
            aid = a["id"]
            rating_of[aid] = a["rating"]
            slot = by_id.setdefault(aid, {k: [] for k in ("all_p", "all_r", "core_p", "core_r", "uniq_core")})
            for k in slot:
                slot[k].append(float(a[k]))
        topics_m.append(r["topics_17"]["effective_group"]["on_topic_model"])
        topics_d.append(r["topics_17"]["effective_group"]["on_topic_data"])
        for d in r["topics_17"]["details"]:
            if d["id"] in weak_m:
                weak_m[d["id"]].append(float(d["on_topic_model"]))
                weak_d[d["id"]].append(float(d["on_topic_data"]))
        if r.get("leakage"):
            for lk in leak_acc:
                leak_acc[lk].append(float(r["leakage"][lk]))
        if r.get("long_qe"):
            for rm in ("questionable", "explicit"):
                if rm in r["long_qe"]:
                    long_acc[rm]["avg_max_overlap"].append(float(r["long_qe"][rm]["avg_max_overlap"]))
                    long_acc[rm]["ov10_rate"].append(float(r["long_qe"][rm]["ov10_rate"]))
    ids = sorted(by_id.keys())
    mat = {k: np.array([float(np.mean(by_id[i][k])) for i in ids], dtype=np.float64) for k in ("all_p", "all_r", "core_p", "core_r", "uniq_core")}
    meta_out = {
        "eff_model": float(np.mean(topics_m)) if topics_m else 0.0,
        "eff_data": float(np.mean(topics_d)) if topics_d else 0.0,
        "weak_model": {t: float(np.mean(v)) for t, v in weak_m.items() if v},
        "weak_data": {t: float(np.mean(v)) for t, v in weak_d.items() if v},
        "leakage": {k: float(np.mean(v)) for k, v in leak_acc.items() if v} or None,
        "long_qe": {rm: {k: float(np.mean(v)) for k, v in d.items() if v} for rm, d in long_acc.items() if d["avg_max_overlap"]} or None,
    }
    return ids, rating_of, mat, meta_out


def bootstrap_paired(base_paths: list[Path], cand_paths: list[Path], n_boot: int = 20000, seed: int = 2026) -> dict[str, Any]:
    """Stratified paired-by-anchor bootstrap 95% CI (matches Opus V10 Stage 2 §3.1 spec)."""
    ids_b, rat, mb, meta_b = _load_anchor_means(base_paths)
    ids_c, _, mc, meta_c = _load_anchor_means(cand_paths)
    assert ids_b == ids_c, "Anchor IDs must match"
    rng = np.random.default_rng(seed)
    groups = [np.flatnonzero([rat[i] == r for i in ids_b]) for r in RATING_NAMES]
    groups = [g for g in groups if len(g)]
    out: dict[str, Any] = {"n_anchors": len(ids_b), "macro": {}, "by_rating_core_p": {}}
    for k in ("core_p", "core_r", "all_p", "all_r", "uniq_core"):
        d = mc[k] - mb[k]
        boots = np.zeros(n_boot, dtype=np.float64)
        for g in groups:
            boots += d[g][rng.integers(0, len(g), (n_boot, len(g)))].mean(axis=1) / len(groups)
        pt = float(np.mean([d[g].mean() for g in groups]))
        out["macro"][k] = {
            "base": round(float(np.mean([mb[k][g].mean() for g in groups])), 4),
            "cand": round(float(np.mean([mc[k][g].mean() for g in groups])), 4),
            "diff": round(pt, 4),
            "lo": round(float(np.percentile(boots, 2.5)), 4),
            "hi": round(float(np.percentile(boots, 97.5)), 4),
        }
    for r in RATING_NAMES:
        g = np.flatnonzero([rat[i] == r for i in ids_b])
        if not len(g):
            continue
        d = mc["core_p"][g] - mb["core_p"][g]
        bb = d[rng.integers(0, len(g), (n_boot, len(g)))].mean(axis=1)
        out["by_rating_core_p"][r] = {
            "base": round(float(mb["core_p"][g].mean()), 4),
            "cand": round(float(mc["core_p"][g].mean()), 4),
            "diff": round(float(d.mean()), 4),
            "lo": round(float(np.percentile(bb, 2.5)), 4),
            "hi": round(float(np.percentile(bb, 97.5)), 4),
        }
    wm_diffs = {t: round(meta_c["weak_model"][t] - meta_b["weak_model"][t], 4) for t in WEAK_4_TOPICS if t in meta_b["weak_model"] and t in meta_c["weak_model"]}
    wd_diffs = {t: round(meta_c["weak_data"][t] - meta_b["weak_data"][t], 4) for t in WEAK_4_TOPICS if t in meta_b["weak_data"] and t in meta_c["weak_data"]}
    out["topics"] = {
        "eff_model": {"base": round(meta_b["eff_model"], 4), "cand": round(meta_c["eff_model"], 4), "diff": round(meta_c["eff_model"] - meta_b["eff_model"], 4)},
        "eff_data": {"base": round(meta_b["eff_data"], 4), "cand": round(meta_c["eff_data"], 4), "diff": round(meta_c["eff_data"] - meta_b["eff_data"], 4)},
        "weak4_model_avg_diff": round(float(np.mean(list(wm_diffs.values()))), 4) if wm_diffs else 0.0,
        "weak4_data_avg_diff": round(float(np.mean(list(wd_diffs.values()))), 4) if wd_diffs else 0.0,
        "weak4_model_per_topic": wm_diffs,
        "weak4_data_per_topic": wd_diffs,
    }
    out["tier2"] = {"base_leakage": meta_b["leakage"], "cand_leakage": meta_c["leakage"], "base_long_qe": meta_b["long_qe"], "cand_long_qe": meta_c["long_qe"]}
    return out


def check_v10_gates(base_paths: list[Path], cand_paths: list[Path]) -> tuple[bool, dict[str, Any]]:
    """Evaluate Opus V10 Stage 2 G1-G6 gates on 5-seed Tier-2 JSONs."""
    res = bootstrap_paired(base_paths, cand_paths)
    m = res["macro"]
    br = res["by_rating_core_p"]
    tp = res["topics"]
    t2 = res["tier2"]
    gates: dict[str, dict[str, Any]] = {}
    gates["G1_macro_core_p"] = {
        "pass": (m["core_p"]["diff"] >= 0.003) and (m["core_p"]["lo"] > 0.0),
        "val": f"{m['core_p']['diff']*100:+.2f}% [{m['core_p']['lo']*100:+.2f}%, {m['core_p']['hi']*100:+.2f}%]",
        "target": "diff >= +0.30% & CI95 lo > 0",
    }
    g2_ok = all((v["diff"] >= -0.003) and (v["hi"] > 0.0) for v in br.values())
    gates["G2_per_rating_core_p"] = {
        "pass": g2_ok,
        "val": " ".join(f"{r[0]}={v['diff']*100:+.2f}%[{v['hi']*100:+.2f}%]" for r, v in br.items()),
        "target": "all ratings diff >= -0.30% & CI95 hi > 0",
    }
    gates["G3_macro_core_r"] = {
        "pass": m["core_r"]["lo"] >= -0.003,
        "val": f"{m['core_r']['diff']*100:+.2f}% [lo={m['core_r']['lo']*100:+.2f}%]",
        "target": "CI95 lo >= -0.30%",
    }
    gates["G4_uniq_core"] = {
        "pass": m["uniq_core"]["diff"] >= -1.5,
        "val": f"{m['uniq_core']['diff']:+.2f} ({m['uniq_core']['base']:.1f}->{m['uniq_core']['cand']:.1f})",
        "target": "diff >= -1.5",
    }
    wm_min = min(tp["weak4_model_per_topic"].values(), default=0.0)
    wd_min = min(tp["weak4_data_per_topic"].values(), default=0.0)
    gates["G5_weak4_topics"] = {
        "pass": (tp["weak4_model_avg_diff"] >= 0.01) and (tp["weak4_data_avg_diff"] >= 0.01) and (wm_min >= -0.015) and (wd_min >= -0.015),
        "val": f"avg(m/d)={tp['weak4_model_avg_diff']*100:+.2f}%/{tp['weak4_data_avg_diff']*100:+.2f}% | min(m/d)={wm_min*100:+.2f}%/{wd_min*100:+.2f}%",
        "target": "avg >= +1.0% (both judges) & min topic >= -1.5%",
    }
    bl, cl = t2["base_leakage"], t2["cand_leakage"]
    bq, cq = t2["base_long_qe"], t2["cand_long_qe"]
    if bl and cl and bq and cq:
        leak_ok = all(cl[k] <= bl[k] + 1e-4 for k in ("explicit_flash_sex_leak", "c_gen", "c_sen"))
        long_ok = all(
            (cq[rm]["avg_max_overlap"] <= bq[rm]["avg_max_overlap"] + 0.3)
            and (cq[rm]["ov10_rate"] <= bq[rm]["ov10_rate"] + 0.02)
            for rm in ("questionable", "explicit")
        )
        gates["G6_tier2_safety_and_long"] = {
            "pass": leak_ok and long_ok,
            "val": (
                f"leak(ef/g/s)={cl['explicit_flash_sex_leak']*100:.1f}/{cl['c_gen']*100:.1f}/{cl['c_sen']*100:.1f}% "
                f"vs {bl['explicit_flash_sex_leak']*100:.1f}/{bl['c_gen']*100:.1f}/{bl['c_sen']*100:.1f}% | "
                f"ov(q/e)={cq['questionable']['avg_max_overlap']:.2f}/{cq['explicit']['avg_max_overlap']:.2f}"
            ),
            "target": "leak <= base & long_qe overlap <= base+0.3, ov10 <= base+0.02",
        }
    else:
        gates["G6_tier2_safety_and_long"] = {"pass": False, "val": "MISSING Tier-2 data", "target": "Run --tier 2 on both base and cand"}
    all_ok = all(g["pass"] for g in gates.values())
    return all_ok, {"passed": all_ok, "gates": gates, "bootstrap": res}


def bootstrap_compare(base_paths: list[Path], cand_paths: list[Path], n_boot: int = 10000) -> dict[str, Any]:
    """Alias returning stratified paired bootstrap comparison (keeps CLI backward compatibility)."""
    return bootstrap_paired(base_paths, cand_paths, n_boot=n_boot)


def bench_throughput() -> None:
    """Measure real calls/sec for (n_procs x blas_threads) on local CPU."""
    py = sys.executable
    worker_code = (
        "import time, tag_completer as tc, scene_plan\n"
        "tc.complete(['1girl','rain'], rating='general', heat='mixed', mode='context', limit=20, chain=True, seed=1, plan=scene_plan.Config())\n"
        "t0=time.perf_counter()\n"
        "for i in range(8):\n"
        "  tc.complete(['1girl','large breasts'], rating='explicit', heat='mixed', mode='context', limit=20, chain=True, reroll=True, temperature=1.18, seed=100+i, plan=scene_plan.Config())\n"
        "print(f'{time.perf_counter()-t0:.3f}')\n"
    )
    print("=== Throughput Bench (8 x 20-card calls per worker) ===", flush=True)
    for n_procs, n_thr in ((1, 4), (2, 4), (4, 2), (6, 2), (8, 1)):
        env = os.environ.copy()
        for k in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
            env[k] = str(n_thr)
        t0 = time.perf_counter()
        with concurrent.futures.ThreadPoolExecutor(max_workers=n_procs) as ex:
            futs = [ex.submit(subprocess.run, [py, "-c", worker_code], env=env, capture_output=True, text=True, check=True) for _ in range(n_procs)]
            for f in futs:
                f.result()
        dt = time.perf_counter() - t0
        total_calls = n_procs * 8
        print(f"  procs={n_procs} x thr={n_thr}: {total_calls:2d} calls in {dt:5.2f}s -> {total_calls/dt:5.2f} calls/sec ({1000*dt/total_calls:.1f} ms/call wall)", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true")
    ap.add_argument("--bench-throughput", action="store_true")
    ap.add_argument("--eval", type=str, default="")
    ap.add_argument("--tier", type=int, default=1)
    ap.add_argument("--seeds", type=str, default="0")
    ap.add_argument("--workers", type=int, default=1)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--model-path", type=Path, default=None)
    ap.add_argument("--opts-json", type=str, default="")
    ap.add_argument("--plan-json", type=str, default="")
    ap.add_argument("--only-topics", type=str, default="")
    ap.add_argument("--only-ratings", type=str, default="")
    ap.add_argument("--compare", nargs=2, metavar=("BASE_GLOB", "CAND_GLOB"))
    ap.add_argument("--gate", nargs=2, metavar=("BASE_GLOB", "CAND_GLOB"))
    args = ap.parse_args()

    if args.build:
        build_v10_eval_assets()
    if args.bench_throughput:
        bench_throughput()
    if args.compare:
        b_paths = sorted(OUT_DIR.glob(args.compare[0]))
        c_paths = sorted(OUT_DIR.glob(args.compare[1]))
        res = bootstrap_paired(b_paths, c_paths)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    if args.gate:
        b_paths = sorted(OUT_DIR.glob(args.gate[0]))
        c_paths = sorted(OUT_DIR.glob(args.gate[1]))
        ok, report = check_v10_gates(b_paths, c_paths)
        for gk, gv in report["gates"].items():
            tag = "PASS" if gv["pass"] else "FAIL"
            print(f"  [{tag}] {gk:26s}: {gv['val']} (target: {gv['target']})")
        print(f"OVERALL G1-G6: {'PASS' if ok else 'FAIL'}")
        if not ok:
            sys.exit(2)
    if args.eval:
        seeds = [int(x.strip()) for x in args.seeds.split(",") if x.strip()]
        extra = json.loads(args.opts_json) if args.opts_json else None
        plan_ov = json.loads(args.plan_json) if args.plan_json else None
        ot = [x.strip() for x in args.only_topics.split(",") if x.strip()] or None
        or_ = [x.strip() for x in args.only_ratings.split(",") if x.strip()] or None
        if len(seeds) == 1 or args.workers <= 1:
            for s in seeds:
                rname = f"{args.eval}_s{s}" if len(seeds) > 1 else args.eval
                run_v10_eval(rname, tier=args.tier, seed_offset=s, model_path=args.model_path, extra_opts=extra, plan_overrides=plan_ov, only_topics=ot, only_ratings=or_)
        else:
            env = os.environ.copy()
            for k in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
                env[k] = str(args.threads)
            def _run(s):
                cmd = [sys.executable, str(Path(__file__)), "--eval", f"{args.eval}_s{s}", "--tier", str(args.tier), "--seeds", str(s)]
                if args.model_path:
                    cmd += ["--model-path", str(args.model_path)]
                if args.opts_json:
                    cmd += ["--opts-json", args.opts_json]
                if args.plan_json:
                    cmd += ["--plan-json", args.plan_json]
                if args.only_topics:
                    cmd += ["--only-topics", args.only_topics]
                if args.only_ratings:
                    cmd += ["--only-ratings", args.only_ratings]
                res = subprocess.run(cmd, env=env, capture_output=True, text=True)
                if res.returncode != 0:
                    raise RuntimeError(f"seed {s} failed:\n{res.stdout}\n{res.stderr}")
                return res.stdout.strip()
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
                for out in ex.map(_run, seeds):
                    print(out, flush=True)


if __name__ == "__main__":
    main()
