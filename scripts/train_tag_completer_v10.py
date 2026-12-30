#!/usr/bin/env python3
"""墨池靈感補牌 V10 Stage 2 微調訓練器（接續 V8a 主幹，匯出 .npz version 7）。

規格：opus_stage2_spec.md §2.0–§2.7。v8／v9 原檔一行都不動；`_train()` 從 v8._train 複製一份，改動處標 # [V10-Dn]：
  D1   權重從 base npz（tc._load_model 去量化後）接續；out_bias 不重設成 log prior；開訓前 FP32 對位 max_err < 1e-3
  D2   AdamW 兩組 weight decay、峰值 2e-4、warmup 300、cosine 降到 0.1 倍、clip 1.0、EMA 0.999（起點＝載入的權重）
  D3   損失：BCE 不乘 salience；全域 listwise 乘平滑 salience（sex_act=1.0、無斷崖）；分段 listwise（env 1.25）
  D4   Q/E 有場景的圖 w_comp ×1.25（Train 上平均正規化回 1；rating cap 50/50 斷言照舊）
  D5   單步模型自生草稿（general 0.30／sensitive、questionable、explicit 0.50），自生列 corrupt 0.15
  D6   錨點／草稿長度分布貼近推論端（空池 15%、錨點 65% U[1,5]、20% U[6,15]；草稿 70% U[1,20]、30% U[21,45]）
  D7   匯出：fp16／int8 權重先寫回模型，再擬 C0、跑稀少格與 Test（成績就是出貨權重的成績）
  BAN  禁詞輸出欄不進任何正例、listwise 一律遮掉、匯出 out_bias = -30（E0、E1 都開）
--null-finetune（E0 對照組）：D3～D6 全關，只用 v8 原損失接續訓練，其餘超參數相同。

用法（要用有 torch＋CUDA 的 Python，例如 ComfyUI 的 python_embeded）：
  python scripts/train_tag_completer_v10.py --exam-file data/v9_models/v9_frozen_exams.npz --dry-run-steps 20
  python scripts/train_tag_completer_v10.py --exam-file data/v9_models/v9_frozen_exams.npz                    # E1
  python scripts/train_tag_completer_v10.py --exam-file data/v9_models/v9_frozen_exams.npz --null-finetune    # E0
  537 萬版：另外加 --base-model <朋友的 npz> --data-dir <資料夾>，--exam-file 用另一份考卷
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import subprocess
import sys
import time
import traceback
from datetime import datetime
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = ROOT / "scripts"
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(SCRIPTS_DIR))

import related_from_dataset as rfd  # noqa: E402  load_vocab() 在呼叫時才讀 rfd.DATA_DIR
import tag_completer as tc  # noqa: E402
import train_tag_completer as v5  # noqa: E402
import train_tag_completer_v8 as v8  # noqa: E402
import train_tag_completer_v9 as v9  # noqa: E402
import v8_exams  # noqa: E402
from fetch_related_tags import hard_banned, to_danbooru  # noqa: E402

WEB_NPZ = ROOT / "web" / "tag_completer.npz"
LEX_PATH = ROOT / "web" / "lexicon.json"
DEFAULT_OUT_DIR = ROOT / "data" / "v10_models"
DEFAULT_LIVE_DIR = ROOT / "data" / "v10_train_live"
VERSION_V6 = 6  # 暫存檔的版本；v9.export_v7_npz 再包成 7

SEC_LIST = (1, 2, 3, 4)  # feature／clothing／pose／env（subject 0、quality 5 不算）
DEFAULT_SEG_SEC_W = (0.75, 1.0, 1.0, 1.25)
BAN_OUT_BIAS = -30.0

# rating_in 0..7 → 推論端送出這個 id 時用的分級字串（tag_completer.complete）：
#   0..3 來自 _RATING_TO_ID（非自由分級）；4..7 只在 rating ∈ {free, any, mixed} 時才會送
#   （UNK=4；_V6_CAP_RATING_TO_ID 的 sensitive→5、questionable→6、explicit→7），那條路 max_heat_allowed=2、不擋 explicit-only。
RATING_ROW_RULE = ("general", "sensitive", "questionable", "explicit", "free", "free", "free", "free")

# 匯出時從 base 原樣複製、不重算（§2.6 第 3 點）
BASE_COPY_KEYS = (
    "tags", "tag_sec", "tag_shown_heat", "log_prior", "raw_log_prior", "era_log_prior", "oov_tags", "oov_sec",
    "rating_rows", "heat_flag_rows", "heat_cap_rows", "q_cond_cols", "cal_tier_edges", "dim", "heads", "n_layers", "ffn",
    "asl_gamma_neg",
)
BASE_REQUIRED_KEYS = ("tags", "tag_sec", "tag_shown_heat", "log_prior", "dim", "heads", "n_layers", "ffn")
EXTRA_KEYS_OK = frozenset(v9._V9_OWNED_NPZ_KEYS) | {"v10_meta_json"}
MISSING_KEY_PREFIXES_OK = ("rank_", "pair_")
REQUIRED_DATA_FILES = ("image_ids.npy", "offsets.npy", "tag_ids.npy", "vocab.tsv")
CAL_TIER_NAMES = v8.CAL_TIERS


# ---------------------------------------------------------------- 資料夾（235 萬／537 萬共用）

def apply_data_dir(data_dir: Path) -> dict:
    """把資料夾換掉。三個模組各自在呼叫時才讀自己的全域變數：
    - v8.load_full_csr_v8 讀 v8.DATA_DIR、v8.META_PATH（train_tag_completer_v8.py:523-532）
    - v8.build_mapping_v8 → related_from_dataset.load_vocab 讀 rfd.DATA_DIR / vocab.tsv（related_from_dataset.py:129）
    - v8.META_PATH 是 import 時從 v5.META_PATH 綁的（v8:70），只改 DATA_DIR 不會跟著變，所以要另外設
    v5 的同名變數也一起換（v5.load_full_csr 讀 v5.DATA_DIR），避免以後有人改呼叫 v5 時又讀回舊路徑。"""
    data_dir = Path(data_dir).resolve()
    missing = [n for n in REQUIRED_DATA_FILES if not (data_dir / n).is_file()]
    if missing:
        raise SystemExit(f"--data-dir {data_dir} 缺少 {missing}")
    meta = data_dir / "post_meta.npz"
    v5.DATA_DIR = data_dir
    v8.DATA_DIR = data_dir
    rfd.DATA_DIR = data_dir
    v5.META_PATH = meta
    v8.META_PATH = meta
    if not meta.is_file():
        print(f"[data-dir] 警告：{meta} 不存在，收藏權重與 rating 會退回 v8 的無 metadata 路徑", flush=True)
    return {"data_dir": str(data_dir), "meta_path": str(meta), "has_meta": meta.is_file()}


# ---------------------------------------------------------------- 詞表對齊 base npz

def era_fields_of_item(it: dict | None) -> tuple[int, int]:
    """v8.build_mapping_v8 的時代欄位（train_tag_completer_v8.py:460-475）逐行對照；查不到的牌時代全開。"""
    if not it:
        return 0, 0x7F
    es = it.get("era") or ["any"]
    if isinstance(es, str):
        es = [es]
    if "any" in es or not es:
        if it.get("section") == "clothing" and (it.get("layer") or "normal") == "garment" and (it.get("mutex") or "") in ("onepiece", "top", "bottom"):
            return 0, 0x01
        return 0, 0x7F
    specific = [v5.ERA_TO_ID[e] for e in es if e in v5.ERA_TO_ID and e != "mixed"]
    era = specific[0] if len(specific) == 1 else 0
    m_bits = 0
    for eid in specific:
        m_bits |= 1 << (eid - 1)
    return era, (m_bits if m_bits else 0x7F)


def lexicon_fields_for(base_tags: list[str], lex_any: dict) -> dict:
    """base 詞表每個詞重新查詞庫：V5 三階 heat（只給 load_full_csr_v8 推無 metadata 的 rating）、時代、中文。"""
    V = len(base_tags)
    tag_heat = np.zeros(V, dtype=np.int8)
    tag_era = np.zeros(V, dtype=np.int8)
    tag_era_mask = np.zeros(V, dtype=np.uint8)
    tag_zh: list[str] = []
    n_missing = 0
    for i, t in enumerate(base_tags):
        it = lex_any.get(t) or lex_any.get(tc._norm(t))
        if not it:
            n_missing += 1
        h = set((it or {}).get("heat") or [])
        tag_heat[i] = 0 if ("tease" in h or not h) else (1 if "flash" in h else 2)
        tag_era[i], tag_era_mask[i] = era_fields_of_item(it)
        tag_zh.append((it or {}).get("zh") or "")
    return {"tag_heat": tag_heat, "tag_era": tag_era, "tag_era_mask": tag_era_mask, "tag_zh": tag_zh, "n_missing": n_missing}


def align_mapping_to_base(mp: dict, base_tags: list[str], base_oov_tags: list[str]) -> dict:
    """詞表一律對齊 base npz（v9:1844-1883 的做法，向量化）：
    - 資料集字 → base 輸出欄：經目前詞庫的欄位、再用正規化名對到 base 的詞
    - 不在 base 詞表的詞庫牌不能當輸出；它（或任何資料集字）的名字在 base oov_tags 裡就當唯讀輸入；兩邊都不在就丟掉"""
    mp_col = np.asarray(mp["col_of_vocab"], dtype=np.int64)
    n_vocab = len(mp_col)
    tag2idx_b = {tc._norm(t): i for i, t in enumerate(base_tags)}
    lex2base = np.array([tag2idx_b.get(tc._norm(t), -1) for t in mp["mochi_tags"]] + [-1], dtype=np.int64)
    col_of_vocab = np.where(mp_col >= 0, lex2base[np.where(mp_col >= 0, mp_col, len(lex2base) - 1)], -1).astype(np.int32)

    oov_of_vocab = np.full(n_vocab, -1, dtype=np.int32)
    n_lex_to_oov = 0
    if base_oov_tags:
        oov2idx_b = {tc._norm(t): i for i, t in enumerate(base_oov_tags)}
        names = [""] * n_vocab
        for nm, vi in mp["vocab_index"].items():
            names[vi] = nm
        is_ban = np.asarray(mp["is_ban_vocab"], dtype=np.bool_)
        for vi in np.flatnonzero(col_of_vocab < 0):
            if is_ban[vi]:
                continue
            j = oov2idx_b.get(tc._norm(names[vi]))
            if j is not None:
                oov_of_vocab[vi] = j
                if mp_col[vi] >= 0:
                    n_lex_to_oov += 1
    base_cols_hit = np.zeros(len(base_tags), dtype=np.bool_)
    base_cols_hit[col_of_vocab[col_of_vocab >= 0]] = True
    lex_dropped = [t for t, j in zip(mp["mochi_tags"], lex2base[:-1]) if j < 0]
    return {
        "col_of_vocab": col_of_vocab, "oov_of_vocab": oov_of_vocab,
        "report": {
            "base_V": len(base_tags), "base_O": len(base_oov_tags),
            "base_cols_without_data": int((~base_cols_hit).sum()),
            "lexicon_tags_not_in_base": len(lex_dropped), "lexicon_not_in_base_as_oov_input_vids": int(n_lex_to_oov),
            "lexicon_not_in_base_examples": lex_dropped[:30],
            "oov_input_vids": int((oov_of_vocab >= 0).sum()),
        },
    }


# ---------------------------------------------------------------- 禁詞

def ban_name_set(lex_raw: dict) -> set[str]:
    """v8.build_mapping_v8 同一份（v8:336-337）：目前的 hard_banned() ＋ 全量 characterBan。"""
    return {to_danbooru(b) for b in list(hard_banned()) + list(lex_raw.get("characterBan", []))}


def build_ban_out(mochi_tags: list[str], ban_names: set[str]) -> np.ndarray:
    return np.array([to_danbooru(t) in ban_names for t in mochi_tags], dtype=np.bool_)


def tighten_ban_vocab(is_ban_vocab: np.ndarray, col_of_vocab: np.ndarray, ban_out: np.ndarray) -> tuple[np.ndarray, int]:
    """[V10-BAN] 整圖剔除沿用 v8 的 is_ban_vocab，只再加嚴：對到禁詞輸出欄的資料集字也算禁詞
    （例如 base 的某張牌現在被禁，但它經角色對齊／wiki 合併對到的是別的資料集字）。回 (新表, 多擋的字數)。"""
    base = np.asarray(is_ban_vocab, dtype=np.bool_)
    col = np.asarray(col_of_vocab)
    hit = (col >= 0) & np.asarray(ban_out, dtype=np.bool_)[np.maximum(col, 0)]
    return base | hit, int((hit & ~base).sum())


def assert_no_ban_tokens(tags_flat: np.ndarray, ban_out: np.ndarray, what: str) -> None:
    ban_ids = np.flatnonzero(ban_out)
    if len(ban_ids) and np.isin(tags_flat, ban_ids).any():
        raise AssertionError(f"{what} 裡出現禁詞 token（{int(np.isin(tags_flat, ban_ids).sum())} 個）；整圖剔除沒有生效")


# ---------------------------------------------------------------- 分級→允許的牌（推論端 _valid_info 同一套）

def max_heat_allowed_of(rating_l: str) -> int:
    """tag_completer.complete（tag_completer.py:1666-1690）的 max_heat_allowed 對照。"""
    if rating_l in ("free", "any", "mixed"):
        return 2
    if rating_l in ("general", "safe", "sfw"):
        return 0
    if rating_l in ("sensitive", "questionable", "nsfw"):
        return 1
    return 2


def rating_extra_exclude(rating_l: str) -> frozenset[str]:
    """tag_completer.py:1574-1577：非 explicit 擋 _EXPLICIT_ONLY_TAGS，general 另擋 seikan hikou。"""
    rid = tc._RATING_TO_ID.get(rating_l, 3)
    out = set()
    if rid < 3:
        out |= tc._EXPLICIT_ONLY_TAGS
    if rid == 0:
        out.add("seikan hikou")
    return frozenset(out)


def build_allowed_by_rating(mochi_tags: list[str], by_tag: dict, banned: frozenset[str] = frozenset()) -> np.ndarray:
    """(8, V) 布林表：rating_in 那一列推論端會不會放行這張牌。
    逐條對照 _valid_info（tag_completer.py:1874-1892）：查不到詞庫、quality、character（include_characters 預設 False）、
    heat_lv > max_heat_allowed 一律不行；另加 banned（hardban＋characterBan）與分級額外排除。by_tag 用 tc._load_lex_meta 的。"""
    V = len(mochi_tags)
    out = np.zeros((len(RATING_ROW_RULE), V), dtype=np.bool_)
    norms = [tc._norm(t) for t in mochi_tags]
    for r, rule in enumerate(RATING_ROW_RULE):
        mh = max_heat_allowed_of(rule)
        excl = rating_extra_exclude(rule)
        for i, nt in enumerate(norms):
            info = by_tag.get(nt)
            if not info or info["section"] == "quality" or info["group"] == "character":
                continue
            if nt in banned or nt in excl or info["heat_lv"] > mh:
                continue
            out[r, i] = True
    return out


# ---------------------------------------------------------------- Salience（V10 平滑版）

def _ramp(lp, lo, hi):
    return np.clip((lp - lo) / (hi - lo), 0.0, 1.0)


def build_salience_weights_v10(mochi_tags: list[str], lex_by_tag: dict, raw_prior: np.ndarray) -> np.ndarray:
    """取代 v9.build_salience_weights：拿掉 garment <0.15、second <0.12、泛詞 >=0.15 三個斷崖，改成對數頻率的線性坡；
    sex_act／activity／grp=sex 改回 1.0（優先順序在 second 前面）。quality/boost 與邊框詞 0.0，碎詞 0.65。"""
    lp = np.log(np.clip(np.asarray(raw_prior, dtype=np.float64), 1e-6, 1.0))
    rare = 1.0 - _ramp(lp, math.log(0.03), math.log(0.30))   # p<=3% → 1，p>=30% → 0
    common = _ramp(lp, math.log(0.05), math.log(0.40))       # p<=5% → 0，p>=40% → 1
    w = np.ones(len(mochi_tags), np.float32)
    for i, t in enumerate(mochi_tags):
        nt = tc._norm(t)
        it = lex_by_tag.get(t) or lex_by_tag.get(nt)
        sec, grp, mtx = ((it or {}).get(k) or "" for k in ("section", "group", "mutex"))
        layer = (it or {}).get("layer") or "normal"
        if (sec == "quality" and grp == "boost") or nt in v9.NON_VISUAL_BORDER_TAGS:
            w[i] = 0.0
            continue
        if nt in v9.SALIENCE_FILLER:
            w[i] = 0.65
            continue
        if not it:
            w[i] = 1.0 - 0.15 * common[i]
            continue
        is_sex_main = sec == "pose" and (mtx in ("sex_act", "activity") or grp == "sex")
        is_garment = sec == "clothing" and (layer == "garment" or mtx in ("onepiece", "top", "bottom", "swimsuit", "costume", "uniform", "dress"))
        is_second = (sec == "env" and grp in ("light", "weather", "sky", "time", "effect", "furniture")) or \
                    (sec == "pose" and (grp in ("camera", "angle", "flash", "tease", "action") or mtx in ("clothes_action", "body_pose", "camera")))
        if sec == "env" and grp == "place":
            w[i] = 1.35
        elif is_sex_main:
            w[i] = 1.00
        elif is_garment:
            w[i] = 1.0 + 0.35 * rare[i]
        elif is_second:
            w[i] = 1.0 + 0.15 * rare[i]
        else:
            w[i] = 1.0 - 0.15 * common[i]
    return w


# ---------------------------------------------------------------- 損失（純 torch 函式，單元測試直接呼叫）

def listwise_global(logits, lw, block):
    """全域 listwise：-(lw · log_softmax(z 遮掉 block)) / Σlw（clamp 1，跟 v8:1700 同一個分母）。"""
    import torch.nn.functional as F
    log_soft = F.log_softmax(logits.masked_fill(block, -1e4), dim=-1)
    return -(lw * log_soft).sum(dim=-1) / lw.sum(dim=-1).clamp(min=1.0)


def seg_listwise(logits, lw, block, sec_idx_list, sec_a, sec_list=SEC_LIST):
    """分段 listwise（§2.3）：每個花色各自 softmax；這列在這個花色沒有正例 → 不算分子也不算分母；四段都沒正例 → 0。"""
    import torch
    import torch.nn.functional as F
    B = logits.shape[0]
    num = torch.zeros(B, dtype=torch.float32, device=logits.device)
    den = torch.zeros(B, dtype=torch.float32, device=logits.device)
    for k, s in enumerate(sec_list):
        idx = sec_idx_list[s]
        if idx.numel() == 0:
            continue
        z = logits.index_select(1, idx).masked_fill(block.index_select(1, idx), -1e4)
        t = lw.index_select(1, idx)
        ts = t.sum(1)
        valid = ts > 0
        lk = -(t * F.log_softmax(z, dim=-1)).sum(1) / ts.clamp(min=1e-6)
        num = num + sec_a[k] * torch.where(valid, lk, torch.zeros_like(lk))
        den = den + sec_a[k] * valid.float()
    return torch.where(den > 0, num / den.clamp(min=1e-6), torch.zeros_like(num))


# ---------------------------------------------------------------- 取樣（純 numpy）

def build_qe_scene_boost(d: dict, train_n: int, train_rows: np.ndarray, mochi_tags: list[str], lex_by_tag: dict,
                         tag_sec: np.ndarray, boost_val: float) -> tuple[np.ndarray, np.ndarray]:
    """§2.4：Q/E 且有場景（地點詞 >=1 或 env 詞 >=3）的圖權重 ×boost_val；Train 上平均正規化成 1（loss 尺度不變）。"""
    offs = np.asarray(d["offs"], dtype=np.int64)
    if not (np.diff(offs) > 0).all():
        raise AssertionError("有空的列：np.add.reduceat 遇到空列會算錯（min_tags=12 應該保證不會發生）")
    place_m = np.array([((lex_by_tag.get(t) or lex_by_tag.get(tc._norm(t)) or {}).get("group") == "place") for t in mochi_tags], dtype=np.bool_)
    env_m = np.asarray(tag_sec) == 4
    starts = offs[:-1]
    n_place = np.add.reduceat(place_m[d["tags"]].astype(np.int32), starts)
    n_env = np.add.reduceat(env_m[d["tags"]].astype(np.int32), starts)
    has_scene = (n_place >= 1) | (n_env >= 3)
    boost = np.where((np.asarray(d["ratings"]) >= 2) & has_scene, float(boost_val), 1.0).astype(np.float64)
    boost[:train_n] /= boost[np.asarray(train_rows, dtype=np.int64)].mean()
    return boost, has_scene


def sample_anchor_draft_v8(rng, lens_np: np.ndarray, args, max_obs: int):
    """v8:1541-1550 原樣（同樣的亂數消耗順序），--null-finetune 用。"""
    B = len(lens_np)
    role_np = rng.random(B) < args.role_p
    cap_tot = np.minimum(lens_np - 1, max_obs)
    empty_np = role_np & (rng.random(B) < args.empty_pool_p)
    k_hi = np.maximum(1, np.minimum(args.max_anchor, cap_tot - 1))
    k_anc_np = np.where(empty_np, 0, rng.integers(1, k_hi + 1))
    k_anc_np = np.where(role_np, np.minimum(k_anc_np, np.maximum(0, cap_tot - 1)), 0)
    l_hi = np.maximum(1, np.minimum(args.max_draft, cap_tot - k_anc_np))
    l_draft_np = np.where(role_np, rng.integers(1, l_hi + 1), 0)
    return role_np, k_anc_np, l_draft_np


def sample_anchor_draft_v10(rng, lens_np: np.ndarray, args, max_obs: int):
    """[V10-D6] 錨點：空池 empty_pool_p（0.15）、U[1,anchor_small_max] anchor_small_p（0.65）、其餘 U[small_max+1, max_anchor]；
    草稿：draft_short_p（0.70）U[1,draft_short_max]、其餘 U[short_max+1, max_draft]；全部夾在 cap_tot − k_anc 以內。"""
    B = len(lens_np)
    role_np = rng.random(B) < args.role_p
    cap_tot = np.minimum(lens_np - 1, max_obs)
    u = rng.random(B)
    k_hi = np.maximum(1, np.minimum(args.max_anchor, cap_tot - 1))
    k_small = rng.integers(1, np.minimum(args.anchor_small_max, k_hi) + 1)
    large_lo = np.where(k_hi > args.anchor_small_max, args.anchor_small_max + 1, 1)
    k_large = rng.integers(large_lo, k_hi + 1)
    empty = u < args.empty_pool_p
    small = (~empty) & (u < args.empty_pool_p + args.anchor_small_p)
    k_anc_np = np.where(empty, 0, np.where(small, k_small, k_large))
    k_anc_np = np.where(role_np, np.minimum(k_anc_np, np.maximum(0, cap_tot - 1)), 0)
    l_hi = np.maximum(1, np.minimum(args.max_draft, cap_tot - k_anc_np))
    l_short = rng.integers(1, np.minimum(args.draft_short_max, l_hi) + 1)
    long_lo = np.where(l_hi > args.draft_short_max, args.draft_short_max + 1, 1)
    l_long = rng.integers(long_lo, l_hi + 1)
    use_short = rng.random(B) < args.draft_short_p
    l_draft_np = np.where(role_np, np.where(use_short, l_short, l_long), 0)
    return role_np, k_anc_np, l_draft_np


def make_lr_lambda(total_steps: int, warmup_steps: int, floor: float):
    """[V10-D2] 線性 warmup → cosine 降到 floor 倍。"""
    def lr_lambda(step):
        if step < warmup_steps:
            return (step + 1) / max(1, warmup_steps)
        prog = min(1.0, (step - warmup_steps) / max(1, total_steps - warmup_steps))
        return floor + (1.0 - floor) * 0.5 * (1.0 + math.cos(math.pi * prog))
    return lr_lambda


# ---------------------------------------------------------------- 模型（照抄 v8._train 的 class）

def make_set_completer(torch, V: int, O: int, dim: int, heads: int, layers: int, ffn: int,
                       tag_sec_np: np.ndarray, oov_sec_np: np.ndarray, device, dropout: float = 0.08):
    """v8:1204-1286 的 SetTransformerBlock／SetCompleterV8 照抄（只把 dropout 改成參數），回 (model, sec_idx_list)。"""
    import torch.nn as nn
    import torch.nn.functional as F

    UNK_HEAT_CAP = v8.UNK_HEAT_CAP
    UNK_QUAL = v8.UNK_QUAL
    tag_sec_t = torch.from_numpy(np.asarray(tag_sec_np).astype(np.int64)).to(device)
    oov_sec_t = torch.from_numpy(np.asarray(oov_sec_np).astype(np.int64)).to(device)
    sec_idx_list = [torch.nonzero(tag_sec_t == s, as_tuple=True)[0] for s in range(6)]

    class SetTransformerBlock(nn.Module):
        def __init__(self, dim: int, heads: int, ffn: int, dropout: float = 0.08):
            super().__init__()
            self.heads = heads
            self.head_dim = dim // heads
            self.ln1 = nn.LayerNorm(dim)
            self.qkv = nn.Linear(dim, dim * 3, bias=False)
            self.proj = nn.Linear(dim, dim, bias=False)
            self.ln2 = nn.LayerNorm(dim)
            self.w12 = nn.Linear(dim, ffn * 2, bias=False)
            self.w3 = nn.Linear(ffn, dim, bias=False)
            self.drop = dropout

        def forward(self, x, attn_mask):
            B, S, D = x.shape
            h = self.ln1(x)
            qkv = self.qkv(h).view(B, S, 3, self.heads, self.head_dim).permute(2, 0, 3, 1, 4)
            out = F.scaled_dot_product_attention(qkv[0], qkv[1], qkv[2], attn_mask=attn_mask, dropout_p=self.drop if self.training else 0.0)
            out = out.transpose(1, 2).contiguous().view(B, S, D)
            x = x + F.dropout(self.proj(out), p=self.drop, training=self.training)
            gate, up = self.w12(self.ln2(x)).chunk(2, dim=-1)
            return x + F.dropout(self.w3(F.silu(gate) * up), p=self.drop, training=self.training)

    class SetCompleterV8(nn.Module):
        """V8a（version 6）：6 查詢槽 × 條件閘門 q_cond_gate (6, 5) × [rating, heat_flag, heat_cap, era, qual]。"""

        def __init__(self, vocab_size, oov_size, dim, heads, layers, ffn):
            super().__init__()
            self.vocab_size = vocab_size
            self.pad_id = vocab_size + oov_size
            self.emb = nn.Embedding(self.pad_id + 1, dim, padding_idx=self.pad_id)
            nn.init.normal_(self.emb.weight[: self.pad_id], std=0.04)
            self.query_embs = nn.Parameter(torch.randn(1, 6, dim) * 0.04)
            self.rating_emb = nn.Embedding(8, dim)
            self.heat_flag_emb = nn.Parameter(torch.randn(4, dim) * 0.04)
            self.heat_cap_emb = nn.Embedding(5, dim, padding_idx=UNK_HEAT_CAP)
            self.era_emb = nn.Embedding(7, dim)
            self.qual_emb = nn.Embedding(5, dim)
            self.q_cond_gate = nn.Parameter(torch.ones(6, 5))
            self.sec_emb = nn.Embedding(7, dim, padding_idx=6)
            self.role_emb = nn.Embedding(3, dim, padding_idx=2)
            for em in (self.rating_emb, self.heat_cap_emb, self.era_emb, self.qual_emb, self.sec_emb, self.role_emb):
                nn.init.normal_(em.weight, std=0.04)
            with torch.no_grad():
                self.emb.weight[self.pad_id].zero_()
                self.heat_cap_emb.weight[UNK_HEAT_CAP].zero_()
                self.sec_emb.weight[6].zero_()
                self.role_emb.weight[2].zero_()
            self.blocks = nn.ModuleList([SetTransformerBlock(dim, heads, ffn, dropout) for _ in range(layers)])
            self.out_ln = nn.LayerNorm(dim)
            self.out_bias = nn.Parameter(torch.zeros(vocab_size))
            self.register_buffer("tag_sec_pad", torch.cat([tag_sec_t, oov_sec_t, torch.tensor([6], device=device)]))

        def forward(self, obs_pad, ratings, heat_flags, heat_caps, eras, quals=None, roles=None):
            B = obs_pad.shape[0]
            valid = obs_pad != self.pad_id
            if roles is None:
                roles = torch.where(valid, torch.zeros_like(obs_pad), torch.full_like(obs_pad, 2))
            if quals is None:
                quals = torch.full((B,), UNK_QUAL, dtype=torch.long, device=obs_pad.device)
            tok_e = self.emb(obs_pad) + self.sec_emb(self.tag_sec_pad[obs_pad]) + self.role_emb(roles)
            g = self.q_cond_gate
            hf = heat_flags.to(self.heat_flag_emb.dtype) @ self.heat_flag_emb
            cond = (
                self.rating_emb(ratings)[:, None, :] * g[None, :, 0:1]
                + hf[:, None, :] * g[None, :, 1:2]
                + self.heat_cap_emb(heat_caps)[:, None, :] * g[None, :, 2:3]
                + self.era_emb(eras)[:, None, :] * g[None, :, 3:4]
                + self.qual_emb(quals)[:, None, :] * g[None, :, 4:5]
            )
            x = torch.cat([self.query_embs.expand(B, 6, -1) + cond, tok_e], dim=1)
            key_ok = torch.cat([torch.ones((B, 6), dtype=torch.bool, device=obs_pad.device), valid], dim=1)[:, None, None, :]
            for blk in self.blocks:
                x = blk(x, key_ok)
            q_global = x[:, 0, :]
            sec_h = torch.stack([self.out_ln(q_global + x[:, s + 1, :]) for s in range(5)] + [self.out_ln(q_global)], dim=1)
            logits = torch.empty((B, self.vocab_size), dtype=torch.float32, device=obs_pad.device)
            E_w = self.emb.weight[: self.vocab_size]
            for s in range(6):
                s_idx = sec_idx_list[s]
                if s_idx.numel():
                    logits[:, s_idx] = F.linear(sec_h[:, s, :], E_w[s_idx], self.out_bias[s_idx]).float()
            return logits

    model = SetCompleterV8(V, O, dim, heads, layers, ffn).to(device)
    return model, sec_idx_list


def init_from_npz(model, m: dict, V: int, O: int, torch) -> None:
    """[V10-D1] §2.2：用 tc._load_model() 去量化後的陣列填滿 SetCompleterV8（strict）。out_bias 不重設成 log prior。"""
    sd = {k: v.detach().clone() for k, v in model.state_dict().items()}

    def T(a):
        return torch.from_numpy(np.ascontiguousarray(a, dtype=np.float32))

    D = m["emb"].shape[1]
    emb = np.zeros((V + O + 1, D), np.float32)
    emb[:V] = m["emb"]
    if O:
        emb[V:V + O] = m["oov_emb"]
    sd["emb.weight"] = T(emb)                                   # pad 列 = 0
    sd["query_embs"] = T(m["query_embs"][None])                 # (1, 6, D)
    sd["rating_emb.weight"] = T(m["rating_emb"])                # (8, D)
    sd["heat_flag_emb"] = T(m["heat_flag_emb"])                 # (4, D)
    hc = np.zeros((5, D), np.float32)
    hc[:4] = m["heat_cap_emb"][:4]                              # UNK = 0
    sd["heat_cap_emb.weight"] = T(hc)
    sd["era_emb.weight"] = T(m["era_emb"])
    sd["qual_emb.weight"] = T(m["qual_emb"])
    sd["q_cond_gate"] = T(m["q_cond_gate"])                     # (6, 5)
    se = np.zeros((7, D), np.float32)
    se[:6] = m["sec_emb"][:6]
    sd["sec_emb.weight"] = T(se)
    re_ = np.zeros((3, D), np.float32)
    re_[:len(m["role_emb"])] = m["role_emb"]
    re_[2] = 0
    sd["role_emb.weight"] = T(re_)
    for li, (l1w, l1b, qkvT, projT, l2w, l2b, w12T, w3T) in enumerate(m["layers"]):
        p = f"blocks.{li}."
        sd[p + "ln1.weight"], sd[p + "ln1.bias"] = T(l1w), T(l1b)
        sd[p + "qkv.weight"], sd[p + "proj.weight"] = T(qkvT.T), T(projT.T)   # loader 存的是轉置
        sd[p + "ln2.weight"], sd[p + "ln2.bias"] = T(l2w), T(l2b)
        sd[p + "w12.weight"], sd[p + "w3.weight"] = T(w12T.T), T(w3T.T)
    sd["out_ln.weight"], sd["out_ln.bias"] = T(m["out_ln_w"]), T(m["out_ln_b"])
    sd["out_bias"] = T(m["out_bias"])
    oov_sec = np.asarray(m.get("oov_sec") if O else np.zeros(0), dtype=np.int64)
    want_pad = np.concatenate([np.asarray(m["tag_sec"], dtype=np.int64), oov_sec, [6]])
    if not np.array_equal(sd["tag_sec_pad"].cpu().numpy(), want_pad):
        raise AssertionError("模型的 tag_sec_pad 跟 base npz 的 tag_sec／oov_sec 不同")
    model.load_state_dict(sd, strict=True)


def nn_parity_vs_numpy(model, m: dict, torch, device, apply_c0=None) -> float:
    """[V10-D1] SetCompleterV8（fp32、eval、無 autocast）對 tc._forward_v4 的最大誤差。
    前 4 組同 v9.verify_teacher_parity（(n_anc, n_draft) ∈ (0,0),(3,0),(3,12),(5,25)，flash／cap<=flash／questionable），
    另加兩組換條件、帶 OOV 的。apply_c0(raw, n_tok) 給 FrozenBackboneV9.apply_c0，C0 才對得上 _forward_v4。"""
    V = len(m["tags"])
    O = len(m.get("oov_tags") or ())
    rng = np.random.default_rng(2029)
    cases = [
        (0, 0, 0, (1 << 2, 3), 2, 0, 4), (3, 0, 0, (1 << 2, 3), 2, 0, 4),
        (3, 12, 0, (1 << 2, 3), 2, 0, 4), (5, 25, 0, (1 << 2, 3), 2, 0, 4),
        (2, 6, min(3, O), (1 | 8, 4), 4, 1, 2), (0, 0, min(2, O), (0, 0), 5, 3, 0),
    ]
    was_training = model.training
    model.eval()
    max_err = 0.0
    with torch.no_grad():
        for n_anc, n_dr, n_oov, (flag_mask, cap), r_in, era, qual in cases:
            n_tot = n_anc + n_dr
            ids = rng.choice(V, size=n_tot, replace=False).tolist() if n_tot else []
            oov = rng.choice(O, size=n_oov, replace=False).tolist() if n_oov else []
            z_np = tc._forward_v4(m, ids, (flag_mask, cap), r_in, era, n_anc, qual, oov or None)
            S = max(1, n_tot + n_oov)
            obs = np.full((1, S), V + O, dtype=np.int64)
            roles = np.full((1, S), 2, dtype=np.int64)
            if n_tot:
                obs[0, :n_tot] = ids
                roles[0, :n_anc] = 0
                roles[0, n_anc:n_tot] = 1
            if n_oov:
                obs[0, n_tot:n_tot + n_oov] = np.asarray(oov, dtype=np.int64) + V
                roles[0, n_tot:n_tot + n_oov] = 0
            hf = np.array([[(flag_mask >> b) & 1 for b in range(4)]], dtype=np.float32)
            raw = model(
                torch.from_numpy(obs).to(device), torch.tensor([r_in], dtype=torch.long, device=device),
                torch.from_numpy(hf).to(device), torch.tensor([cap], dtype=torch.long, device=device),
                torch.tensor([era], dtype=torch.long, device=device), torch.tensor([qual], dtype=torch.long, device=device),
                torch.from_numpy(roles).to(device),
            ).float()
            z = apply_c0(raw, torch.tensor([n_tot + n_oov], device=device)) if apply_c0 is not None else raw
            max_err = max(max_err, float(np.abs(z[0].cpu().numpy() - z_np).max()))
    model.train(was_training)
    return max_err


def param_groups(model, weight_decay: float) -> tuple[list[dict], dict]:
    """[V10-D2] {emb, qkv, proj, w12, w3} 用 weight_decay；LayerNorm、out_bias、q_cond_gate、條件嵌入、query_embs 不 decay。"""
    decay, no_decay, names = [], [], {"decay": [], "no_decay": []}
    for n, p in model.named_parameters():
        if n == "emb.weight" or n.endswith((".qkv.weight", ".proj.weight", ".w12.weight", ".w3.weight")):
            decay.append(p)
            names["decay"].append(n)
        else:
            no_decay.append(p)
            names["no_decay"].append(n)
    return [{"params": decay, "weight_decay": weight_decay}, {"params": no_decay, "weight_decay": 0.0}], names


def _set_tf32(torch, on: bool) -> None:
    torch.backends.cuda.matmul.allow_tf32 = on
    torch.backends.cudnn.allow_tf32 = on
    if hasattr(torch, "set_float32_matmul_precision"):
        torch.set_float32_matmul_precision("high" if on else "highest")


# ---------------------------------------------------------------- 匯出

def _cast_like(base_np: dict, key: str, arr: np.ndarray, default_dtype) -> np.ndarray:
    """跟 base 共有的鍵：shape 必須一樣、dtype 照 base；base 沒有的鍵用 default_dtype。"""
    arr = np.asarray(arr)
    if key in base_np:
        ref = base_np[key]
        if ref.shape != arr.shape:
            raise AssertionError(f"匯出鍵 {key} 形狀 {arr.shape} ≠ base {ref.shape}")
        return arr.astype(ref.dtype)
    return arr.astype(default_dtype)


def build_v6_out(sd: dict, base_np: dict, V: int, O: int, n_layers: int, ban_out: np.ndarray) -> tuple[dict, dict]:
    """v8:1873-1923 的匯出（量化方式一樣），但 §2.6 第 3 點的鍵從 base 原樣複製。
    回 (out, writeback)：writeback 是要寫回模型的 fp32 陣列（int8 去量化、fp16 四捨五入），
    之後的 C0、稀少格、Test 才是在出貨權重上算的 [V10-D7]。sd 是 state_dict 的 numpy 版。"""
    for k in BASE_REQUIRED_KEYS:
        if k not in base_np:
            raise SystemExit(f"base npz 缺少 {k}")
    out = {k: base_np[k] for k in BASE_COPY_KEYS if k in base_np}
    out["version"] = _cast_like(base_np, "version", np.int32(VERSION_V6), np.int32)
    if "asl_gamma_neg" not in out:
        out["asl_gamma_neg"] = np.float32(0.0)
    if float(out["asl_gamma_neg"]) != 0.0:
        raise SystemExit(f"base asl_gamma_neg={float(out['asl_gamma_neg'])}，V10 要求 0")
    wb: dict[str, np.ndarray] = {}

    def f16(key, arr):
        return _cast_like(base_np, key, arr, np.float16)

    out["query_embs"] = f16("query_embs", sd["query_embs"][0])
    wb["query_embs"] = out["query_embs"].astype(np.float32)[None]
    for key, sk in (("rating_emb", "rating_emb.weight"), ("era_emb", "era_emb.weight"), ("qual_emb", "qual_emb.weight")):
        out[key] = f16(key, sd[sk])
        wb[sk] = out[key].astype(np.float32)
    out["heat_flag_emb"] = f16("heat_flag_emb", sd["heat_flag_emb"])
    wb["heat_flag_emb"] = out["heat_flag_emb"].astype(np.float32)
    out["heat_cap_emb"] = f16("heat_cap_emb", sd["heat_cap_emb.weight"][:4])   # UNK = 0 向量（不存）
    hc = sd["heat_cap_emb.weight"].astype(np.float32).copy()
    hc[:4] = out["heat_cap_emb"].astype(np.float32)
    hc[4] = 0.0
    wb["heat_cap_emb.weight"] = hc
    out["q_cond_gate"] = f16("q_cond_gate", sd["q_cond_gate"])
    wb["q_cond_gate"] = out["q_cond_gate"].astype(np.float32)
    out["sec_emb"] = f16("sec_emb", sd["sec_emb.weight"][:6])
    se = sd["sec_emb.weight"].astype(np.float32).copy()
    se[:6] = out["sec_emb"].astype(np.float32)
    se[6] = 0.0
    wb["sec_emb.weight"] = se
    out["role_emb"] = f16("role_emb", sd["role_emb.weight"][:3])
    re_ = out["role_emb"].astype(np.float32).copy()
    re_[2] = 0.0
    wb["role_emb.weight"] = re_
    out["out_ln_w"] = f16("out_ln_w", sd["out_ln.weight"])
    out["out_ln_b"] = f16("out_ln_b", sd["out_ln.bias"])
    wb["out_ln.weight"] = out["out_ln_w"].astype(np.float32)
    wb["out_ln.bias"] = out["out_ln_b"].astype(np.float32)
    ob = sd["out_bias"].astype(np.float32).copy()
    ob[np.asarray(ban_out, dtype=np.bool_)] = BAN_OUT_BIAS                     # [V10-BAN]
    out["out_bias"] = f16("out_bias", ob)
    wb["out_bias"] = out["out_bias"].astype(np.float32)

    D = sd["emb.weight"].shape[1]
    emb_q, emb_sc = v5.quantize_row_int8(sd["emb.weight"][:V])
    out["emb_q"] = _cast_like(base_np, "emb_q", emb_q, np.int8)
    out["emb_scale"] = _cast_like(base_np, "emb_scale", emb_sc, np.float16)
    deq = np.zeros((V + O + 1, D), dtype=np.float32)
    deq[:V] = out["emb_q"].astype(np.float32) * out["emb_scale"].astype(np.float32)
    if O > 0:
        oq, osc = v5.quantize_row_int8(sd["emb.weight"][V:V + O])
        out["oov_emb_q"] = _cast_like(base_np, "oov_emb_q", oq, np.int8)
        out["oov_emb_s"] = _cast_like(base_np, "oov_emb_s", osc, np.float16)
        deq[V:V + O] = out["oov_emb_q"].astype(np.float32) * out["oov_emb_s"].astype(np.float32)
    wb["emb.weight"] = deq
    for li in range(n_layers):
        for nm in ("ln1", "ln2"):
            for suf, sk in (("w", "weight"), ("b", "bias")):
                key = f"l{li}_{nm}_{suf}"
                out[key] = f16(key, sd[f"blocks.{li}.{nm}.{sk}"])
                wb[f"blocks.{li}.{nm}.{sk}"] = out[key].astype(np.float32)
        for wn in ("qkv", "proj", "w12", "w3"):
            q, sc = v5.quantize_row_int8(sd[f"blocks.{li}.{wn}.weight"])
            out[f"l{li}_{wn}_q"] = _cast_like(base_np, f"l{li}_{wn}_q", q, np.int8)
            out[f"l{li}_{wn}_s"] = _cast_like(base_np, f"l{li}_{wn}_s", sc, np.float16)
            wb[f"blocks.{li}.{wn}.weight"] = out[f"l{li}_{wn}_q"].astype(np.float32) * out[f"l{li}_{wn}_s"].astype(np.float32)
    return out, wb


def write_back(torch, model, wb: dict) -> None:
    """[V10-D7] 把出貨的 fp32 值（去量化／fp16 四捨五入）寫回模型參數（state_dict 的張量跟參數共用記憶體）。"""
    st = model.state_dict()
    with torch.no_grad():
        for k, arr in wb.items():
            if tuple(st[k].shape) != tuple(arr.shape):
                raise AssertionError(f"寫回 {k} 形狀不合：{tuple(st[k].shape)} vs {arr.shape}")
            st[k].copy_(torch.from_numpy(np.ascontiguousarray(arr, dtype=np.float32)).to(st[k].device))


def check_export_compat(out_path: Path, base_path: Path, torch, device, *, smoke: bool = True) -> dict:
    """§2.6 第 6 點：tc._load_model 讀得到、version 7、cal_cont_mode c0；FrozenBackboneV9 對 NumPy < 1e-3；
    跟 base 共有的鍵 shape／dtype 相同（字串鍵只比型別，長度本來就會不同）；多出來的鍵只能是 V9 擁有的鍵或 v10_meta_json；
    少掉的鍵只能是 rank_*／pair_*；tags、tag_sec、tag_shown_heat、log_prior 跟 base 一模一樣。"""
    problems: list[str] = []
    res: dict = {"out": str(out_path), "base": str(base_path)}
    m_out = tc._load_model(Path(out_path))
    if m_out is None:
        problems.append("tc._load_model 回 None")
    else:
        res["version"] = int(m_out.get("version", 0))
        res["cal_cont_mode"] = m_out.get("cal_cont_mode")
        if res["version"] != 7:
            problems.append(f"version={res['version']}，要 7")
        if res["cal_cont_mode"] != "c0":
            problems.append(f"cal_cont_mode={res['cal_cont_mode']!r}，要 'c0'")
        frozen, m2 = v9.load_frozen_backbone_torch(Path(out_path), torch, device)
        err = v9.verify_teacher_parity(frozen, m2, torch, device)
        res["teacher_parity_err"] = err
        if not err < 1e-3:
            problems.append(f"verify_teacher_parity={err:.3e} ≥ 1e-3")
        del frozen
    with np.load(base_path, allow_pickle=False) as zb, np.load(out_path, allow_pickle=False) as zo:
        kb, ko = set(zb.files), set(zo.files)
        mism = []
        for k in sorted(kb & ko):
            a, b = zb[k], zo[k]
            if a.dtype.kind in "US" or b.dtype.kind in "US":
                if a.dtype.kind != b.dtype.kind or a.shape != b.shape:
                    mism.append(f"{k}: base {a.dtype}{a.shape} vs out {b.dtype}{b.shape}")
            elif a.dtype != b.dtype or a.shape != b.shape:
                mism.append(f"{k}: base {a.dtype}{a.shape} vs out {b.dtype}{b.shape}")
        extra = sorted(k for k in ko - kb if k not in EXTRA_KEYS_OK)
        missing = sorted(k for k in kb - ko if not k.startswith(MISSING_KEY_PREFIXES_OK))
        for k in ("tags", "tag_sec", "tag_shown_heat", "log_prior"):
            if k in kb and k in ko and not np.array_equal(zb[k], zo[k]):
                mism.append(f"{k}: 內容跟 base 不同（應該原樣複製）")
        res.update(shape_dtype_mismatch=mism, unexpected_extra_keys=extra, unexpected_missing_keys=missing,
                   n_shared=len(kb & ko), extra_keys=sorted(ko - kb), dropped_keys=sorted(kb - ko))
    problems += mism
    if extra:
        problems.append(f"多出不該有的鍵 {extra}")
    if missing:
        problems.append(f"少了 base 的鍵 {missing}")
    if smoke and m_out is not None:
        sm = tc.complete(["1girl", "rain"], limit=10, chain=True, seed=7, rating="general", heat="tease", model_path=Path(out_path))
        n_items = len(sm.get("items") or ())
        res["smoke_items"] = n_items
        if not (sm.get("available") and n_items > 0):
            problems.append("tc.complete 冒煙測試沒有回任何牌")
    res["problems"] = problems
    res["ok"] = not problems
    return res


def _cal_tuple_of(m: dict) -> tuple[np.ndarray, np.ndarray]:
    """tc 模型 dict 的 C0 三檔 → (S(3,V), B(3,V))；沒有 mid 時照 FrozenBackboneV9 取 sparse、dense 平均。"""
    sp_s, dn_s = m["cal_scale_sparse"], m["cal_scale_dense"]
    sp_b, dn_b = m["cal_bias_sparse"], m["cal_bias_dense"]
    md_s = m.get("cal_scale_mid", 0.5 * (sp_s + dn_s))
    md_b = m.get("cal_bias_mid", 0.5 * (sp_b + dn_b))
    return np.stack([sp_s, md_s, dn_s]).astype(np.float32), np.stack([sp_b, md_b, dn_b]).astype(np.float32)


def g7_summary(base_test: dict, new_test: dict, base_rare: list, new_rare: list, base_sd: dict, new_sd: dict) -> dict:
    """G7（離線凍結 Test）逐條判定：只寫報告，不擋匯出；上線與否看 v10_eval.py --gate。"""
    out = {}
    for k in ("mask50_truth", "mask50_blind", "mask50_cap"):
        b, n = base_test[k]["post_cal"], new_test[k]["post_cal"]
        out[f"{k}_ndcg"] = {"base": b["ndcg"], "new": n["ndcg"], "pass": n["ndcg"] >= b["ndcg"] - 0.002}
        out[f"{k}_nll"] = {"base": b["nll"], "new": n["nll"], "pass": n["nll"] <= b["nll"] * 1.005}
    base_status = {(r["rating"], r["flag"]): r["status"] for r in base_rare}
    worse = [f"{r['rating']}+{r['flag']}: {base_status.get((r['rating'], r['flag']))}→{r['status']}"
             for r in new_rare if base_status.get((r["rating"], r["flag"])) == "pass" and r["status"] in ("fallback", "fail")]
    out["rare_no_regression"] = {"regressed": worse, "pass": not worse}
    out["hist_viol20"] = {"base": base_test["hist_macro_viol20"], "new": new_test["hist_macro_viol20"],
                          "pass": new_test["hist_macro_viol20"] <= base_test["hist_macro_viol20"] + 0.002}
    out["selfdraft_ndcg"] = {"base": base_sd["ndcg"], "new": new_sd["ndcg"], "pass": new_sd["ndcg"] >= base_sd["ndcg"] + 0.005}
    out["all_pass"] = all(v["pass"] for v in out.values() if isinstance(v, dict) and "pass" in v)
    return out


# ---------------------------------------------------------------- 主程式

def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="墨池靈感補牌 V10 Stage 2 微調（接續 V8a 主幹，匯出 version 7）")
    ap.add_argument("--base-model", type=Path, default=WEB_NPZ, help="接續的 base npz（537 萬版傳朋友那份）")
    ap.add_argument("--data-dir", type=Path, default=None, help="資料集資料夾（image_ids／offsets／tag_ids／vocab.tsv／post_meta.npz）")
    ap.add_argument("--exam-file", type=Path, required=True, help="凍結考卷（235 萬：data/v9_models/v9_frozen_exams.npz）")
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--report", type=Path, default=None)
    ap.add_argument("--save-ckpt", type=Path, default=None, help="另存選模後、量化前的 state_dict")
    ap.add_argument("--allow-web-out", action="store_true", help="允許 --out 指到 web/tag_completer.npz（預設拒絕）")
    ap.add_argument("--epochs", type=int, default=None, help="預設 2（Train < 350 萬張）或 1；--dry-run-steps 時 1")
    ap.add_argument("--batch-size", type=int, default=1024)
    ap.add_argument("--max-obs", type=int, default=56)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--warmup", type=int, default=300)
    ap.add_argument("--lr-floor", type=float, default=0.1)
    ap.add_argument("--weight-decay", type=float, default=1e-2)
    ap.add_argument("--clip-grad", type=float, default=1.0)
    ap.add_argument("--ema-decay", type=float, default=0.999)
    ap.add_argument("--listwise-w", type=float, default=0.5)
    ap.add_argument("--seg-listwise-w", type=float, default=0.30)
    ap.add_argument("--seg-sec-w", type=str, default=",".join(str(x) for x in DEFAULT_SEG_SEC_W), help="feature,clothing,pose,env")
    ap.add_argument("--compat-w", type=float, default=2.0)
    ap.add_argument("--sole-anchor-w", type=float, default=0.35)
    ap.add_argument("--asl-gamma-neg", type=float, default=0.0, help="必須是 0（C0 與 v9 校準管線都假設標準 BCE）")
    ap.add_argument("--qe-scene-boost", type=float, default=1.25)
    ap.add_argument("--self-p-g", type=float, default=0.30)
    ap.add_argument("--self-p-sqe", type=float, default=0.50)
    ap.add_argument("--self-topk", type=int, default=24)
    ap.add_argument("--self-temp", type=float, default=1.0)
    ap.add_argument("--corrupt-p", type=float, default=0.25)
    ap.add_argument("--corrupt-p-self", type=float, default=0.15)
    ap.add_argument("--empty-pool-p", type=float, default=None, help="預設 0.15（E0 照 v8 是 0.18）")
    ap.add_argument("--anchor-small-p", type=float, default=0.65)
    ap.add_argument("--anchor-small-max", type=int, default=5)
    ap.add_argument("--max-anchor", type=int, default=15)
    ap.add_argument("--draft-short-p", type=float, default=0.70)
    ap.add_argument("--draft-short-max", type=int, default=20)
    ap.add_argument("--max-draft", type=int, default=45)
    ap.add_argument("--role-p", type=float, default=0.50)
    ap.add_argument("--p-unk", type=float, default=0.30)
    ap.add_argument("--p-exact", type=float, default=0.45)
    ap.add_argument("--p-cap", type=float, default=0.25)
    ap.add_argument("--heat-flag-drop", type=float, default=0.35)
    ap.add_argument("--heat-cap-drop", type=float, default=0.35)
    ap.add_argument("--rare-min", type=int, default=5000)
    ap.add_argument("--rare-holdout-frac", type=float, default=0.2)
    ap.add_argument("--cal-eval-n", type=int, default=8192)
    ap.add_argument("--selfdraft-exam-n", type=int, default=4096)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--null-finetune", action="store_true", help="E0 對照組：D3～D6 全關，只用 v8 原損失接續訓練")
    ap.add_argument("--no-backbone-salience", action="store_true", help="主幹 listwise 不乘 sal_w（保留純準度，交給外掛排序頭做溫和多樣性）")
    ap.add_argument("--skip-prior-assert", action="store_true", help="不檢查重算的 log_prior 跟 base 一致（只該在資料確定不同時用）")
    ap.add_argument("--skip-inference-test", action="store_true", help="匯出後不跑 scripts/test_v8_inference.py")
    ap.add_argument("--fetch-wiki", action="store_true")
    ap.add_argument("--live-dir", type=Path, default=DEFAULT_LIVE_DIR)
    ap.add_argument("--no-live", action="store_true")
    ap.add_argument("--run-id", type=str, default=None)
    ap.add_argument("--log-every", type=int, default=25)
    ap.add_argument("--sample-every", type=int, default=50)
    ap.add_argument("--dry-run-steps", type=int, default=0, help="只跑 N 步，小量 Cal/Test 走完整條管線")
    ap.add_argument("--scan-tail-rows", type=int, default=None, help="只掃資料集最後 N 列（試跑預設 1,500,000）")
    args = ap.parse_args(argv)

    dry = args.dry_run_steps > 0
    args.seg_sec_w = tuple(float(x) for x in str(args.seg_sec_w).split(","))
    if len(args.seg_sec_w) != len(SEC_LIST) or any(x < 0 for x in args.seg_sec_w):
        raise SystemExit("--seg-sec-w 要 4 個非負數：feature,clothing,pose,env")
    if args.empty_pool_p is None:
        args.empty_pool_p = 0.18 if args.null_finetune else 0.15
    if args.scan_tail_rows is None:
        args.scan_tail_rows = 1_500_000 if dry else 0
    if args.out is None:
        name = "tag_completer_v10_dryrun.npz" if dry else ("tag_completer_v10_e0.npz" if args.null_finetune else "tag_completer_v10_e1.npz")
        args.out = DEFAULT_OUT_DIR / name
    if args.report is None:
        args.report = args.out.with_name(args.out.stem + "_report.json")
    if args.out.resolve() == WEB_NPZ.resolve() and not args.allow_web_out:
        raise SystemExit("拒絕覆蓋 web/tag_completer.npz（正式版）；真的要覆蓋請加 --allow-web-out")
    if not args.base_model.is_file():
        raise SystemExit(f"--base-model 找不到：{args.base_model}")
    if args.base_model.resolve() == args.out.resolve():
        raise SystemExit("--out 不能跟 --base-model 同一個檔")
    if args.asl_gamma_neg != 0.0:
        raise SystemExit("--asl-gamma-neg 必須是 0：C0 與 v9 校準管線都假設標準 BCE")
    if abs(args.p_unk + args.p_exact + args.p_cap - 1.0) > 1e-6:
        raise SystemExit("--p-unk + --p-exact + --p-cap 必須等於 1")
    if not 0.0 < args.heat_cap_drop <= 1.0:
        raise SystemExit("--heat-cap-drop 必須在 (0, 1]")
    if args.empty_pool_p + args.anchor_small_p > 1.0 + 1e-9:
        raise SystemExit("--empty-pool-p + --anchor-small-p 不能超過 1")
    if args.self_topk < 1 or args.self_temp <= 0.0:
        raise SystemExit("--self-topk 要 >= 1、--self-temp 要 > 0")
    if not 0.0 < args.lr_floor <= 1.0:
        raise SystemExit("--lr-floor 要在 (0, 1]")
    if args.run_id is None:
        args.run_id = datetime.now().strftime("v10-" + ("e0" if args.null_finetune else "e1") + "-%Y%m%d-%H%M%S") + ("-dry" if dry else "")
    return args


def main(argv=None):
    args = parse_args(argv)
    live = v8.LiveLog(None if args.no_live else args.live_dir, args.run_id)
    try:
        _train(args, live)
    except SystemExit as exc:
        if exc.code not in (None, 0, 2):
            live.update(state="error", error=f"SystemExit: {exc.code}")
        raise
    except BaseException as exc:
        live.update(state="error", error=f"{type(exc).__name__}: {exc}", traceback=traceback.format_exc()[-4000:])
        raise
    finally:
        live.close()


def _train(args, live):
    import torch
    import torch.nn.functional as F

    dry = args.dry_run_steps > 0
    v10_on = not args.null_finetune  # [V10-D3..D6] 總開關
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
    print(f"Device: {device} ({gpu_name}) | run_id={args.run_id} | dry_run={dry} | null_finetune={args.null_finetune}", flush=True)
    hp = {k: (str(v) if isinstance(v, Path) else v) for k, v in vars(args).items()}
    live.update(state="loading", phase="base 模型", gpu=gpu_name, hyper=hp, dry_run=dry)
    t_all = time.monotonic()

    # ---------------- [V10-D1] base 模型：tc._load_model 去量化 → 凍結 FP32 老師（關 TF32）
    _set_tf32(torch, False)
    frozen_mod, m = v9.load_frozen_backbone_torch(args.base_model, torch, device)
    if float(m.get("asl_gamma_neg", 0.0)) != 0.0:
        raise SystemExit(f"base asl_gamma_neg={m.get('asl_gamma_neg')}，V10 要求 0")
    with np.load(args.base_model, allow_pickle=False) as zb:
        base_np = {k: zb[k] for k in zb.files}
    if "asl_gamma_neg" in base_np and float(base_np["asl_gamma_neg"]) != 0.0:
        raise SystemExit(f"base npz asl_gamma_neg={float(base_np['asl_gamma_neg'])}，V10 要求 0")
    base_sha = hashlib.sha256(args.base_model.read_bytes()).hexdigest()
    teacher_err = v9.verify_teacher_parity(frozen_mod, m, torch, device)
    if not teacher_err < 1e-3:
        raise SystemExit(f"base 凍結老師對 NumPy 誤差 {teacher_err:.3e} ≥ 1e-3")
    mochi_tags = list(m["tags"])
    oov_tags = list(m.get("oov_tags") or [])
    V, O = len(mochi_tags), len(oov_tags)
    pad_id = V + O
    dim, heads, n_layers, ffn = int(m["emb"].shape[1]), int(m["heads"]), len(m["layers"]), int(m["ffn"])
    tag_sec = np.asarray(m["tag_sec"], dtype=np.int8)
    tag_shown_heat = np.asarray(base_np["tag_shown_heat"], dtype=np.int8)
    oov_sec = np.asarray(m["oov_sec"], dtype=np.int8) if O else np.zeros(0, dtype=np.int8)
    base_cal = _cal_tuple_of(m)
    print(f"[base] {args.base_model} v{int(m['version'])} V={V:,} O={O:,} dim={dim} heads={heads} layers={n_layers} ffn={ffn} "
          f"| teacher parity {teacher_err:.2e} | sha {base_sha[:12]}", flush=True)

    # ---------------- 詞表與資料（資料夾要在 build_mapping_v8 之前換）
    data_dir_info = apply_data_dir(args.data_dir) if args.data_dir else {"data_dir": str(v8.DATA_DIR), "meta_path": str(v8.META_PATH), "has_meta": v8.META_PATH.is_file()}
    live.update(phase="詞表", data_dir=data_dir_info)
    lex_raw = json.loads(LEX_PATH.read_text(encoding="utf-8"))
    lex_by_tag = {it["tag"]: it for it in lex_raw["tags"]}
    lex_by_norm = {tc._norm(it["tag"]): it for it in lex_raw["tags"]}
    lex_any = dict(lex_by_tag)
    lex_any.update(lex_by_norm)
    mp = v8.build_mapping_v8(oov_top=8000, recover_min_cnt=50, fetch_missing_wiki=args.fetch_wiki)
    al = align_mapping_to_base(mp, mochi_tags, oov_tags)
    lf = lexicon_fields_for(mochi_tags, lex_any)
    tag_era, tag_era_mask, tag_zh = lf["tag_era"], lf["tag_era_mask"], lf["tag_zh"]
    vocab_report = dict(al["report"], base_tags_missing_in_lexicon=lf["n_missing"])
    print(f"[map v10] aligned to base: {vocab_report}", flush=True)
    # [V10-BAN] 輸出詞裡的禁詞；整圖剔除（has_ban）沿用 v8，只再加嚴
    ban_names = ban_name_set(lex_raw)
    ban_out = build_ban_out(mochi_tags, ban_names)
    is_ban_vocab, n_ban_extra = tighten_ban_vocab(mp["is_ban_vocab"], al["col_of_vocab"], ban_out)
    print(f"[ban] ban_out.sum()={int(ban_out.sum())}（輸出欄裡的禁詞，訓練不當正例、匯出 out_bias={BAN_OUT_BIAS}）"
          f" | 另外加嚴的資料集字 {n_ban_extra} 個", flush=True)
    mp_aligned = {
        "col_of_vocab": al["col_of_vocab"], "is_ban_vocab": is_ban_vocab, "vocab_index": mp["vocab_index"],
        "oov_of_vocab": al["oov_of_vocab"], "tag_heat": lf["tag_heat"], "tag_shown_heat": tag_shown_heat,
    }

    live.update(phase="資料", vocab={"V": V, "O": O, **{k: v for k, v in vocab_report.items() if k != "lexicon_not_in_base_examples"}})
    d = v8.load_full_csr_v8(mp_aligned, scan_tail_rows=args.scan_tail_rows)
    all_offs, all_tags, all_lens = d["offs"], d["tags"], d["lens"]
    all_ratings, has_flag, max_heat = d["ratings"], d["has_flag"], d["max_heat"]
    all_image_ids = d["image_ids"]
    n_use = len(all_lens)
    assert_no_ban_tokens(all_tags, ban_out, "整份資料")

    # ---------------- 嚴格時間序三切分（v8 同公式）
    test_n = min(8192, max(2048, n_use // 50))
    cal_n = min(16384, max(4096, n_use // 30))
    train_n = n_use - cal_n - test_n
    cal_start, test_start = train_n, train_n + cal_n
    split = {
        "train": int(train_n), "cal": int(cal_n), "test": int(test_n), "total": int(n_use),
        "train_id_range": [int(all_image_ids[0]), int(all_image_ids[train_n - 1])],
        "cal_id_range": [int(all_image_ids[cal_start]), int(all_image_ids[test_start - 1])],
        "test_id_range": [int(all_image_ids[test_start]), int(all_image_ids[-1])],
        "cal_meta_cov": float(d["has_meta"][cal_start:test_start].mean()),
        "test_meta_cov": float(d["has_meta"][test_start:].mean()),
    }
    print(f"[split] Train={train_n:,} | Cal={cal_n:,} | Test={test_n:,} (ids {split['test_id_range']})", flush=True)
    assert_no_ban_tokens(all_tags[: all_offs[train_n]], ban_out, "訓練列")
    if args.epochs is None:
        args.epochs = 1 if dry else (2 if train_n < 3_500_000 else 1)

    all_weights, all_quals = v5.compute_train_only_weights_and_quals(all_ratings, d["favs"], d["has_meta"], d["years"], train_n)
    era_ev = v5.build_era_evidence_arrays(mochi_tags, tag_era)
    all_eras, all_sole, _leaky = v5.classify_training_eras_detailed(all_tags, all_lens, era_ev)
    del _leaky
    tr_tok_end = int(all_offs[train_n])
    tr_eras, _tr_sole, tr_arch_w = v5.classify_training_eras_detailed(all_tags[:tr_tok_end], all_lens[:train_n], era_ev)
    if not np.array_equal(tr_eras, all_eras[:train_n]):
        raise AssertionError("時代分類應該是逐圖的")
    all_arch_w = np.ones(n_use, dtype=np.float32)
    all_arch_w[:train_n] = tr_arch_w

    # ---------------- 稀少格留出（v8 同邏輯：rare_min、rare_holdout_frac、Train 最新一段）
    jt_train = v8.joint_table(all_ratings[:train_n], has_flag[:train_n], max_heat[:train_n])
    train_ok = np.ones(train_n, dtype=np.bool_)
    rare_cells = []
    for ri, rn in enumerate(v8.RATING_NAMES):
        for fi, fn in enumerate(v8.HEAT_FLAGS):
            cnt = jt_train["joint"][rn][fn]
            if cnt >= args.rare_min or cnt == 0:
                continue
            in_cell = (all_ratings == ri) & has_flag[:, fi] & (max_heat <= fi + 1)
            tr_rows = np.flatnonzero(in_cell[:train_n])
            n_hold = int(round(len(tr_rows) * args.rare_holdout_frac)) if args.rare_holdout_frac > 0 else 0
            n_hold = min(n_hold, 1000)
            hold = tr_rows[len(tr_rows) - n_hold:]
            train_ok[hold] = False
            rare_cells.append({"rating": rn, "rating_id": ri, "flag": fn, "flag_id": fi, "train_joint": int(cnt),
                               "marginal_flag": jt_train["marginal_flag"][rn][fn], "holdout_rows": hold,
                               "cal_n": int(in_cell[cal_start:test_start].sum())})
    train_rows = np.flatnonzero(train_ok)
    if not train_rows.max() < cal_start:
        raise AssertionError("訓練列碰到 Cal")

    # ---------------- 先驗（只用 Train，排除留出；用沒加權的 all_weights）
    w_tr = all_weights[:train_n].astype(np.float64) * train_ok
    tok_ok = np.repeat(train_ok, all_lens[:train_n])
    train_toks = all_tags[:tr_tok_end]
    raw_counts = np.bincount(train_toks[tok_ok], minlength=V).astype(np.float64)
    raw_tag_prior = np.clip(raw_counts / max(1, len(train_rows)), 1e-6, 1.0 - 1e-6)
    w_counts = np.bincount(train_toks, weights=np.repeat(w_tr, all_lens[:train_n]), minlength=V)
    tag_prior = np.clip(w_counts / max(1e-6, float(w_tr.sum())), 1e-6, 1.0 - 1e-6)
    del tok_ok
    lp_new16 = np.log(tag_prior).astype(np.float16).astype(np.float32)
    lp_base = base_np["log_prior"].astype(np.float32)
    prior_err = float(np.abs(lp_new16 - lp_base).max())
    prior_same = bool(np.allclose(lp_new16, lp_base, atol=1e-3, rtol=1e-3))
    print(f"[prior] 重算 log_prior 對 base：max|Δ|={prior_err:.4f}，allclose={prior_same}", flush=True)
    if not dry and args.data_dir is None and not args.skip_prior_assert and not prior_same:
        raise SystemExit("235 萬版的 log_prior 重算結果跟 base 不同：資料、詞表對齊或過濾變了（確定要繼續請加 --skip-prior-assert）")

    # ---------------- [V10-D4] Q/E 場景加權；50/50 斷言用加權過的 sampler 跑
    if v10_on:
        boost, has_scene = build_qe_scene_boost(d, train_n, train_rows, mochi_tags, lex_any, tag_sec, args.qe_scene_boost)
    else:
        boost, has_scene = np.ones(n_use, dtype=np.float64), np.zeros(n_use, dtype=np.bool_)
    w_sampler = all_weights.astype(np.float64) * boost
    qe_tr = all_ratings[train_rows] >= 2
    boost_info = {"qe_scene_frac_of_qe_train": float(has_scene[train_rows][qe_tr].mean()) if qe_tr.any() else 0.0,
                  "train_mean": float(boost[train_rows].mean()), "max": float(boost.max()), "min": float(boost.min())}
    print(f"[w_comp] Q/E scene boost {args.qe_scene_boost if v10_on else 1.0}: {boost_info}", flush=True)

    rng = np.random.default_rng(args.seed)
    rng_mon = np.random.default_rng(args.seed + 31)
    sampler = v8.CondSampler(rng, train_rows, d, w_sampler, all_quals, all_eras, all_arch_w, args)
    chk = v8.CondSampler(np.random.default_rng(args.seed + 99), train_rows, d, w_sampler, all_quals, all_eras, all_arch_w, args)
    sums = {c: [0.0, 0.0, []] for c in (1, 2, 3)}
    for _ in range(16 if dry else 128):
        bt = chk.sample()
        for c in (1, 2, 3):
            eqm = (bt["branch"] == 2) & (bt["cap_row"] == c) & bt["is_eq"]
            ltm = (bt["branch"] == 2) & (bt["cap_row"] == c) & (~bt["is_eq"])
            sums[c][0] += float(bt["w"][eqm].sum())
            sums[c][1] += float(bt["w"][ltm].sum())
            if c in bt["share_before"]:
                sums[c][2].append(bt["share_before"][c])
    cap_assert = {}
    for c in (1, 2, 3):
        share = sums[c][0] / max(1e-12, sums[c][0] + sums[c][1])
        ok = abs(share - 0.5) < 1e-3
        cap_assert[v8.RATING_ROWS[v8.UNK_RATING + c]] = {"eq_share": round(share, 6), "abs_err": abs(share - 0.5), "passed": ok,
                                                        "before_norm_mean": round(float(np.mean(sums[c][2])), 4) if sums[c][2] else None}
        if not ok:
            raise AssertionError(f"開訓前 50/50 斷言失敗 cap<={v8.RATING_NAMES[c]}: {share}")
    del chk
    print("[assert 50/50 weighted] " + " | ".join(f"{k}: eq={v['eq_share']:.6f}" for k, v in cap_assert.items()), flush=True)

    # ---------------- 凍結考卷（v8:1105-1181 的 build_eval_pack 照抄，考卷 sha 才對得上）
    t_pack = time.monotonic()
    tag_sec_np = tag_sec.astype(np.int64)
    env_mask_np = tag_sec == 4
    rare_mask_np = raw_tag_prior < 0.002
    max_obs = args.max_obs

    def build_eval_pack(rows: np.ndarray, seed: int) -> dict:
        rows = np.asarray(rows, dtype=np.int64)
        n = len(rows)
        erng = np.random.default_rng(seed)
        pk = {"rows": rows, "image_ids": all_image_ids[rows], "n": n}
        for vn in ("50", "sp", "env", "kobs"):
            pk[f"obs_{vn}"] = np.full((n, max_obs), pad_id, dtype=np.int64)
            pk[f"len_{vn}"] = np.zeros(n, dtype=np.int64)
        pk["obs_1a"] = np.full((n, 1), pad_id, dtype=np.int64)
        pk["len_1a"] = np.ones(n, dtype=np.int64)
        pk["valid_env"] = np.zeros(n, dtype=np.bool_)
        for i, iid in enumerate(rows):
            t = all_tags[all_offs[iid]: all_offs[iid + 1]].astype(np.int64)
            L = len(t)
            p = erng.permutation(L)
            n_m = max(1, min(L - 1, L // 2))
            o = t[p[n_m:]][:max_obs]
            pk["obs_50"][i, : len(o)] = o
            pk["len_50"][i] = len(o)
            p2 = erng.permutation(L)
            picked, seen = [], set()
            for j in p2:
                sv = int(tag_sec_np[t[j]])
                if sv not in seen and sv != 5:
                    picked.append(j)
                    seen.add(sv)
                    if len(picked) == 3:
                        break
            for j in p2:
                if len(picked) >= min(3, L - 1):
                    break
                if j not in picked:
                    picked.append(j)
            pk["obs_sp"][i, : len(picked)] = t[picked]
            pk["len_sp"][i] = len(picked)
            core = [j for j in p2 if int(tag_sec_np[t[j]]) in (1, 2, 3, 4)]
            pk["obs_1a"][i, 0] = t[core[0] if core else p2[0]]
            is_env = tag_sec_np[t] == 4
            if is_env.sum() >= 2 and (~is_env).sum() >= 4:
                eo = t[~is_env][:max_obs]
                pk["obs_env"][i, : len(eo)] = eo
                pk["len_env"][i] = len(eo)
                pk["valid_env"][i] = True
            hi = min(L - 1, max_obs)
            tr = i % 3
            k = int(erng.integers(0, 4)) if tr == 0 else (int(erng.integers(4, 16)) if tr == 1 else int(erng.integers(16, max(17, hi + 1))))
            k = min(k, hi)
            p3 = erng.permutation(L)
            pk["obs_kobs"][i, :k] = t[p3[:k]]
            pk["len_kobs"][i] = k
        R = all_ratings[rows].astype(np.int64)
        hf = has_flag[rows]
        mh = max_heat[rows].astype(np.int64)
        crng = np.random.default_rng(seed + 1)
        cap_c = crng.integers(np.maximum(R, 1), 4)
        span = np.maximum(1, 4 - mh)
        hc_cap = np.where(mh <= 3, np.minimum(3, mh + np.floor(crng.random(n) * span).astype(np.int64)), v8.UNK_HEAT_CAP)
        u = crng.random(n)
        mix_r = np.where(u < args.p_unk, v8.UNK_RATING, np.where(u < args.p_unk + args.p_exact, R, v8.UNK_RATING + cap_c))
        mix_hf = hf & (crng.random((n, 4)) >= args.heat_flag_drop)
        mix_drop = (mh >= 4) | (crng.random(n) < args.heat_cap_drop)
        mix_hc = np.where(mix_drop, v8.UNK_HEAT_CAP, np.minimum(3, mh + np.floor(crng.random(n) * span).astype(np.int64)))
        zf = np.zeros((n, 4), dtype=np.float32)
        pk["cond"] = {
            "truth": (R, hf.astype(np.float32), np.where(mh <= 3, mh, v8.UNK_HEAT_CAP)),
            "blind": (np.full(n, v8.UNK_RATING, np.int64), zf, np.full(n, v8.UNK_HEAT_CAP, np.int64)),
            "cap": (v8.UNK_RATING + cap_c, zf, hc_cap),
            "mix": (mix_r.astype(np.int64), mix_hf.astype(np.float32), mix_hc.astype(np.int64)),
        }
        pk["mix_w"] = v8.heat_cap_ipw(mh, mix_hc, args.heat_cap_drop).astype(np.float32)
        pk["R"] = R
        pk["eras"] = all_eras[rows].astype(np.int64)
        v8_exams.add_role_cases(pk, d, V, pad_id, max_obs, seed + 2)
        return pk

    exam_path = args.exam_file if not dry else args.exam_file.with_name(args.exam_file.stem + "_v10dry.npz")
    cal_rows_eval = np.arange(cal_start, test_start) if not dry else np.arange(cal_start, cal_start + min(cal_n, 1024))
    test_rows_eval = np.arange(test_start, n_use) if not dry else np.arange(test_start, test_start + min(test_n, 512))
    cal_pack = build_eval_pack(cal_rows_eval, seed=12345)
    test_pack = build_eval_pack(test_rows_eval, seed=67890)
    exam_info = v8_exams.freeze_exams(exam_path, {"cal": cal_pack, "test": test_pack}, d, mochi_tags, oov_tags)
    print(f"[packs] Cal {cal_pack['n']:,} / Test {test_pack['n']:,} frozen in {time.monotonic()-t_pack:.1f}s | exam={exam_info['sha256'][:12]}", flush=True)

    # ---------------- [V10-D1] 模型：SetCompleterV8 ＋ base 權重 ＋ FP32 對位檢查（開訓前硬擋）
    model, sec_idx_list = make_set_completer(torch, V, O, dim, heads, n_layers, ffn, tag_sec, oov_sec, device)
    init_from_npz(model, m, V, O, torch)
    init_err = nn_parity_vs_numpy(model, m, torch, device, apply_c0=frozen_mod.apply_c0)
    print(f"[init] SetCompleterV8(base) vs tc._forward_v4 max_err={init_err:.2e}", flush=True)
    if not init_err < 1e-3:
        raise SystemExit(f"init_from_npz 對位失敗：max_err={init_err:.3e} ≥ 1e-3")
    n_params = sum(p.numel() for p in model.parameters())

    # ---------------- 評測工具（v8:1314-1444 照抄）
    is_sexctx_np = np.array([(t in v8.SEX_CONTEXT_LEAK_TAGS) or tag_shown_heat[i] == 4 for i, t in enumerate(mochi_tags)], dtype=np.bool_)

    def dense_tgt(rows, obs, variant):
        toks, ln = v8.gather_rows(all_offs, all_tags, rows)
        n = len(rows)
        gt = np.zeros((n, V), dtype=np.bool_)
        gt[np.repeat(np.arange(n), ln), toks] = True
        if variant == "env":
            gt &= env_mask_np[None, :]
        om = np.zeros((n, V), dtype=np.bool_)
        rr, cc = np.nonzero(obs < V)
        om[rr, obs[rr, cc]] = True
        return gt & ~om, om

    def forward_pack(mod, pk, variant, cond, sel=None, era_override=None, as_torch=False, bs=1024):
        mod.eval()
        sel = np.arange(pk["n"]) if sel is None else np.asarray(sel)
        obs, lens = pk[f"obs_{variant}"], pk[f"len_{variant}"]
        roles_arr = pk.get(f"roles_{variant}")
        r, f, h = pk["cond"][cond]
        outs = []
        with torch.no_grad(), torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=device.type == "cuda"):
            for s in range(0, len(sel), bs):
                ii = sel[s: s + bs]
                mx = max(1, int(lens[ii].max()))
                o_t = torch.from_numpy(obs[ii, :mx]).to(device)
                e_np = np.zeros(len(ii), np.int64) if era_override is None else era_override[ii]
                rol_t = torch.from_numpy(roles_arr[ii, :mx]).to(device) if roles_arr is not None else None
                z = mod(o_t, torch.from_numpy(r[ii]).to(device), torch.from_numpy(f[ii]).to(device),
                        torch.from_numpy(h[ii]).to(device), torch.from_numpy(e_np).to(device), roles=rol_t)
                outs.append(z.half() if as_torch else z.float().cpu().numpy())
        if as_torch:
            return torch.cat(outs, 0)
        return np.concatenate(outs, 0)

    disc = 1.0 / np.log2(np.arange(2, 22, dtype=np.float64))
    cumd = np.cumsum(disc)

    def eval_rows(z, pk, variant, sel=None, cal=None, sec_only=None, chunk=1024):
        sel = np.arange(pk["n"]) if sel is None else np.asarray(sel)
        n = len(sel)
        res = {k: np.zeros(n) for k in ("r10", "r20", "ndcg", "nll", "brier", "pv", "ts", "rp", "rt", "rc")}
        res["top20"] = np.zeros((n, 20), dtype=np.int32)
        tiers = v8.tier_of(pk[f"len_{variant}"][sel])
        for s in range(0, n, chunk):
            jj = np.arange(s, min(n, s + chunk))
            ii = sel[jj]
            zc = np.asarray(z[jj], dtype=np.float32).copy()
            if cal is not None:
                zc = zc * cal[0][tiers[jj]] + cal[1][tiers[jj]]
            tgt, om = dense_tgt(pk["rows"][ii], pk[f"obs_{variant}"][ii], variant)
            tf = tgt.astype(np.float32)
            if sec_only is None:
                p = 1.0 / (1.0 + np.exp(-np.clip(zc, -20.0, 20.0)))
                vf = (~om).astype(np.float32)
                pc = np.clip(p, 1e-7, 1 - 1e-7)
                res["nll"][jj] = (-(tf * np.log(pc) + (1 - tf) * np.log(1 - pc)) * vf).sum(1)
                res["brier"][jj] = (((pc - tf) ** 2) * vf).sum(1)
                res["pv"][jj] = (p * vf).sum(1)
                res["ts"][jj] = tf.sum(1)
                rm = rare_mask_np[None, :] & ~om
                res["rp"][jj] = (p * rm).sum(1)
                res["rt"][jj] = (tf * rm).sum(1)
                res["rc"][jj] = rm.sum(1)
                del p, pc, vf, rm
            zc[om] = -1e9
            if sec_only is not None:
                zc[:, ~sec_only] = -1e9
            top = np.argpartition(-zc, 20, axis=1)[:, :20]
            ridx = np.arange(len(jj))[:, None]
            top = top[ridx, np.argsort(-zc[ridx, top], axis=1)]
            hits = tf[ridx, top]
            nt = tf.sum(1)
            res["r10"][jj] = hits[:, :10].sum(1) / np.maximum(1, nt)
            res["r20"][jj] = hits.sum(1) / np.maximum(1, nt)
            ki = np.minimum(20, nt.astype(np.int32))
            res["ndcg"][jj] = (hits * disc[None, :]).sum(1) / np.where(ki > 0, cumd[np.maximum(0, ki - 1)], 1.0)
            res["top20"][jj] = top
        return res

    def agg(res, mask=None, with_nll=True):
        mk = np.ones(len(res["r10"]), dtype=np.bool_) if mask is None else np.asarray(mask)
        n = int(mk.sum())
        if n == 0:
            return {"n": 0}
        out = {"n": n, "r10": float(res["r10"][mk].mean()), "r20": float(res["r20"][mk].mean()), "ndcg": float(res["ndcg"][mk].mean())}
        if with_nll:
            out["nll"] = float(res["nll"][mk].mean())
            out["brier"] = float(res["brier"][mk].mean())
            out["mass"] = float(res["pv"][mk].sum() / max(1.0, res["ts"][mk].sum()))
            rt = res["rt"][mk].sum()
            out["rare"] = float(res["rp"][mk].sum() / rt) if rt > 0 else 1.0
        return out

    def eval_era_violation(mod, pk):
        idx_spec = np.flatnonzero(pk["eras"] > 0)[:4096]
        if len(idx_spec) == 0:
            return 0.0, 0.0
        z = forward_pack(mod, pk, "sp", "truth", sel=idx_spec, era_override=pk["eras"])
        res = eval_rows(z, pk, "sp", sel=idx_spec, sec_only=np.ones(V, np.bool_))
        eras_sub = pk["eras"][idx_spec]
        e_bits = (1 << (eras_sub - 1)).astype(np.uint8)[:, None]
        viol = (~((tag_era_mask[res["top20"]] & e_bits) > 0)).mean(axis=1)
        mod_v = float(viol[eras_sub == 1].mean()) if (eras_sub == 1).any() else 0.0
        hv = [float(viol[eras_sub == e].mean()) for e in range(2, 7) if (eras_sub == e).any()]
        return mod_v, (float(np.mean(hv)) if hv else 0.0)

    def epoch_eval(mod, n_max):
        sel = np.arange(min(cal_pack["n"], n_max))
        out = {}
        z = forward_pack(mod, cal_pack, "50", "truth", sel)
        r = eval_rows(z, cal_pack, "50", sel)
        out["mask50"] = agg(r)
        out["per_rating"] = {rn: agg(r, cal_pack["R"][sel] == ri) for ri, rn in enumerate(v8.RATING_NAMES)}
        del z
        for cond in ("blind", "cap"):
            out[f"mask50_{cond}"] = agg(eval_rows(forward_pack(mod, cal_pack, "50", cond, sel), cal_pack, "50", sel))
        out["anc3"] = agg(eval_rows(forward_pack(mod, cal_pack, "sp", "truth", sel), cal_pack, "sp", sel))
        out["anc3_blind"] = agg(eval_rows(forward_pack(mod, cal_pack, "sp", "blind", sel), cal_pack, "sp", sel))
        out["anc1"] = agg(eval_rows(forward_pack(mod, cal_pack, "1a", "truth", sel), cal_pack, "1a", sel))
        env_sel = sel[cal_pack["valid_env"][sel]]
        if len(env_sel):
            out["env"] = agg(eval_rows(forward_pack(mod, cal_pack, "env", "truth", env_sel), cal_pack, "env", env_sel, sec_only=env_mask_np), with_nll=False)
        else:
            out["env"] = {"n": 0}
        return out

    def cal_score(e):
        return 0.5 * (e["mask50"]["ndcg"] + e["anc3"]["ndcg"]), (e["mask50"]["nll"] + e["anc3"]["nll"] + e["mask50_blind"]["nll"]) / 3.0

    def rare_eval(mod, cal_tuple):
        """v8:1983-2048 照抄，包成函式（base 與新模型各跑一次）。"""
        rare_report = []
        for ci, cell in enumerate(rare_cells):
            rows = cell["holdout_rows"].astype(np.int64)
            if dry:
                rows = rows[:96]
            rec = {"rating": cell["rating"], "flag": cell["flag"], "train_joint": cell["train_joint"], "marginal_flag": cell["marginal_flag"],
                   "holdout_n": int(len(cell["holdout_rows"])), "cal_n": cell["cal_n"], "cal_used": False, "eval_n": int(len(rows)),
                   "holdout_id_range": [int(all_image_ids[rows[0]]), int(all_image_ids[rows[-1]])] if len(rows) else None}
            if len(rows) < 30:
                rec.update(status="insufficient", recommended="hard_filter",
                           note="留出樣本不足 30 張，不信任模型排序：heat_flag 送 UNK、保留 heat_cap，交由 _valid_info 硬過濾＋complete_level() 單格保底")
                rare_report.append(rec)
                continue
            pk = build_eval_pack(rows, seed=4242 + ci)
            n = pk["n"]
            ri, fi = cell["rating_id"], cell["flag_id"]
            cap_level = fi + 1
            one_f = np.zeros((n, 4), np.float32)
            one_f[:, fi] = 1.0
            zf = np.zeros((n, 4), np.float32)
            hc = np.full(n, fi if fi < 3 else v8.UNK_HEAT_CAP, np.int64)
            unk_hc = np.full(n, v8.UNK_HEAT_CAP, np.int64)
            rr = np.full(n, ri, np.int64)
            conds = {"full": (rr, one_f, hc), "relax_flag": (rr, zf, hc), "relax_cap": (rr, one_f, unk_hc), "both_unk": (rr, zf, unk_hc)}
            res = {}
            for cname, cv in conds.items():
                pk["cond"][cname] = cv
                m_out = {}
                for variant in ("sp", "50"):
                    z = forward_pack(mod, pk, variant, cname)
                    r = eval_rows(z, pk, variant, cal=cal_tuple)
                    a = agg(r)
                    top = r["top20"]
                    a["above_cap_leak20"] = float((tag_shown_heat[top] > cap_level).mean()) if cap_level < 4 else 0.0
                    a["sex_ctx_leak20"] = float(is_sexctx_np[top].mean())
                    m_out[variant] = {k: (round(v, 5) if isinstance(v, float) else v) for k, v in a.items()}
                res[cname] = m_out
            rec["metrics"] = res
            loose, full = res["both_unk"], res["full"]

            def passes(c, res=res, loose=loose, full=full, cap_level=cap_level):
                ok = True
                for variant in ("sp", "50"):
                    m_c, m_r, m_f = res[c][variant], loose[variant], full[variant]
                    if cap_level < 4:
                        for lk in ("above_cap_leak20", "sex_ctx_leak20"):
                            ok &= m_c[lk] <= m_r[lk] + 0.005
                            ok &= m_c[lk] <= m_f[lk]
                    ok &= m_c["ndcg"] >= m_r["ndcg"] - 0.01
                    ok &= 0.80 <= m_c["mass"] <= 1.25
                return bool(ok)

            if passes("full"):
                rec.update(status="pass", recommended="full")
            elif passes("relax_flag"):
                rec.update(status="fallback", recommended="relax_flag",
                           note="推論端此格自動回退：heat_flag 送 UNK、保留 heat_cap，並保留 _valid_info 硬過濾＋complete_level() 單格保底")
            else:
                rec.update(status="fail", recommended="hard_filter",
                           note="full 與 relax_flag 都不合格：heat_flag 送 UNK、heat_cap 仍要保留，不信任模型排序，交由 _valid_info 硬過濾＋complete_level() 單格保底")
            rare_report.append(rec)
        fallback = {f"{r['rating']}|flag={r['flag']}|cap<={r['flag'] if r['flag'] != 'sex' else 'UNK'}": r["recommended"] for r in rare_report}
        return rare_report, fallback

    def test_report(mod, cal_tuple):
        """v8:2050-2081 照抄（不含 V5 共同詞表盲測：base 不是 V5）。只報告，不參與選模。"""
        test_res = {}
        for variant, cond in (("50", "truth"), ("sp", "truth"), ("1a", "truth"), ("kobs", "truth"), ("50", "blind"), ("50", "cap"), ("sp", "cap")):
            z = forward_pack(mod, test_pack, variant, cond)
            r0 = eval_rows(z, test_pack, variant)
            r1 = eval_rows(z, test_pack, variant, cal=cal_tuple)
            key = f"{'mask50' if variant == '50' else {'sp': 'anc3', '1a': 'anc1', 'kobs': 'kobs'}[variant]}_{cond}"
            test_res[key] = {"pre_cal": agg(r0), "post_cal": agg(r1)}
            if variant == "kobs":
                tiers = v8.tier_of(test_pack["len_kobs"])
                test_res[key]["post_cal_tier"] = {tn: agg(r1, tiers == ti) for ti, tn in enumerate(CAL_TIER_NAMES)}
            if variant == "50" and cond == "truth":
                test_res["per_rating_truth"] = {rn: agg(r1, test_pack["R"] == ri) for ri, rn in enumerate(v8.RATING_NAMES)}
            del z
        env_sel = np.flatnonzero(test_pack["valid_env"])
        if len(env_sel):
            test_res["env_truth"] = agg(eval_rows(forward_pack(mod, test_pack, "env", "truth", env_sel), test_pack, "env", env_sel, sec_only=env_mask_np), with_nll=False)
        mod_viol, hist_viol = eval_era_violation(mod, test_pack)
        test_res["modern_viol20"], test_res["hist_macro_viol20"] = mod_viol, hist_viol
        role_res = {}
        for rk in v8_exams.ROLE_CASES:
            rsel = np.flatnonzero(test_pack[f"valid_{rk}"])
            if not len(rsel):
                continue
            for cond in ("blind", "truth"):
                z_r = forward_pack(mod, test_pack, rk, cond, sel=rsel)
                role_res[f"{rk}_{cond}"] = agg(eval_rows(z_r, test_pack, rk, sel=rsel, cal=cal_tuple))
                del z_r
        test_res["role_cases"] = role_res
        return test_res

    # ---------------- 牌的屬性表（salience、分級允許、自生草稿禁區）
    sal_w_np = build_salience_weights_v10(mochi_tags, lex_any, raw_tag_prior)
    lex_meta = tc._load_lex_meta(LEX_PATH)
    allowed_np = build_allowed_by_rating(mochi_tags, lex_meta["by_tag"], lex_meta.get("banned", frozenset()))
    no_self_np = (tag_sec == 0) | (tag_sec == 5) | (sal_w_np == 0) | ban_out
    sal_w_t = torch.from_numpy(sal_w_np).to(device)
    allowed_t = torch.from_numpy(allowed_np).to(device)
    no_self_t = torch.from_numpy(no_self_np).to(device)
    ban_out_t = torch.from_numpy(ban_out).to(device)
    tag_sec_t = torch.from_numpy(tag_sec_np).to(device)
    tag_shown_heat_t = torch.from_numpy(tag_shown_heat.astype(np.int64)).to(device)
    sec_a_t = torch.tensor(args.seg_sec_w, dtype=torch.float32, device=device)
    print(f"[tables] salience range [{sal_w_np.min():.2f},{sal_w_np.max():.2f}] zero={int((sal_w_np == 0).sum())} | "
          f"allowed per rating_in={allowed_np.sum(1).tolist()} | no_self={int(no_self_np.sum())}", flush=True)

    # ---------------- 凍結「自生草稿考卷」：base 的 C0 logits、greedy top-m、固定 seed（只當 G7 離線指標，不選模）
    def build_selfdraft_pack() -> dict:
        n_sd = min(cal_pack["n"], 512 if dry else args.selfdraft_exam_n)
        rows = cal_pack["rows"][:n_sd]
        R = cal_pack["R"][:n_sd]
        hf = cal_pack["cond"]["truth"][1][:n_sd]
        hc = cal_pack["cond"]["truth"][2][:n_sd]
        k_anc = cal_pack["len_sp"][:n_sd]
        m_draft = np.random.default_rng(24680).integers(4, 13, size=n_sd).astype(np.int64)
        width = 3 + 12
        obs = np.full((n_sd, width), pad_id, dtype=np.int64)
        roles = np.full((n_sd, width), 2, dtype=np.int64)
        lens = np.zeros(n_sd, dtype=np.int64)
        with torch.no_grad():
            for s in range(0, n_sd, 512):
                ii = np.arange(s, min(n_sd, s + 512))
                o_np = cal_pack["obs_sp"][ii, :3]
                r_np = np.where(o_np < pad_id, 0, 2).astype(np.int64)
                raw, _h = frozen_mod.forward_raw_and_h(
                    torch.from_numpy(o_np).to(device), torch.from_numpy(R[ii]).to(device), torch.from_numpy(hf[ii]).to(device),
                    torch.from_numpy(hc[ii]).to(device), torch.zeros(len(ii), dtype=torch.long, device=device),
                    roles=torch.from_numpy(r_np).to(device))
                z = frozen_mod.apply_c0(raw, torch.from_numpy(k_anc[ii]).to(device))
                occ = torch.zeros((len(ii), V), dtype=torch.bool, device=device)
                o_t = torch.from_numpy(o_np).to(device)
                rr, cc = torch.nonzero(o_t < V, as_tuple=True)
                occ[rr, o_t[rr, cc]] = True
                hc_s = torch.from_numpy(hc[ii]).to(device)
                heat_bad = (hc_s[:, None] < 4) & (tag_shown_heat_t[None, :] > hc_s[:, None])
                z = z.masked_fill(occ | no_self_t[None, :] | heat_bad | ~allowed_t[torch.from_numpy(R[ii]).to(device)], -1e4)
                tz, ti = z.topk(min(12, V), dim=1)
                tz, ti = tz.cpu().numpy(), ti.cpu().numpy()
                for j, i in enumerate(ii):
                    ka = int(k_anc[i])
                    picks = [int(t) for t, zz in zip(ti[j, : m_draft[i]], tz[j, : m_draft[i]]) if zz > -1e3]
                    obs[i, :ka] = cal_pack["obs_sp"][i, :ka]
                    roles[i, :ka] = 0
                    obs[i, ka: ka + len(picks)] = picks
                    roles[i, ka: ka + len(picks)] = 1
                    lens[i] = ka + len(picks)
        return {"rows": rows, "image_ids": all_image_ids[rows], "n": n_sd, "obs_selfdraft": obs, "roles_selfdraft": roles,
                "len_selfdraft": lens, "m_draft": m_draft, "R": R, "cond": {"truth": (R, hf, hc)}}

    sd_pack = build_selfdraft_pack()
    sd_exam_path = exam_path.with_name(exam_path.stem + "_v10_selfdraft.npz")
    sd_exam_info = v8_exams.freeze_exams(sd_exam_path, {"selfdraft": sd_pack}, d, mochi_tags, oov_tags)
    sd_toks, sd_ln = v8.gather_rows(all_offs, all_tags, sd_pack["rows"])
    sd_gt = np.zeros((sd_pack["n"], V), dtype=np.bool_)
    sd_gt[np.repeat(np.arange(sd_pack["n"]), sd_ln), sd_toks] = True
    sd_dr = (sd_pack["roles_selfdraft"] == 1) & (sd_pack["obs_selfdraft"] < V)
    sd_hit = float(sd_gt[np.nonzero(sd_dr)[0], sd_pack["obs_selfdraft"][sd_dr]].mean()) if sd_dr.any() else 0.0
    del sd_toks, sd_ln, sd_gt
    print(f"[selfdraft exam] n={sd_pack['n']} base 自生牌在 GT 的比例={sd_hit:.3f} | sha={sd_exam_info['sha256'][:12]} ({sd_exam_path.name})", flush=True)
    del frozen_mod
    if device.type == "cuda":
        torch.cuda.empty_cache()

    def sd_eval(mod, cal_tuple=None):
        return agg(eval_rows(forward_pack(mod, sd_pack, "selfdraft", "truth"), sd_pack, "selfdraft", cal=cal_tuple))

    # ---------------- base 基準（同一份考卷、base 的 C0；Test 只報告）
    live.update(phase="base 基準", split=split, cap_50_50_assert={"passed": True, "per_cap": cap_assert})
    t_b = time.monotonic()
    base_ev0 = epoch_eval(model, 1024 if dry else args.cal_eval_n)
    base_sd_raw = sd_eval(model)
    base_sd_cal = sd_eval(model, base_cal)
    base_test = test_report(model, base_cal)
    base_rare, _base_fb = rare_eval(model, base_cal)
    print(f"[base] Cal 50% NDCG={100*base_ev0['mask50']['ndcg']:.2f}% NLL={base_ev0['mask50']['nll']:.2f} | selfdraft NDCG raw="
          f"{100*base_sd_raw['ndcg']:.2f}% cal={100*base_sd_cal['ndcg']:.2f}% | rare={[r['status'] for r in base_rare]} "
          f"({time.monotonic()-t_b:.1f}s)", flush=True)

    # ---------------- 訓練設定
    _set_tf32(torch, True)
    ema_model = copy.deepcopy(model).eval()          # [V10-D2] EMA 起點＝載入的權重
    for p in ema_model.parameters():
        p.requires_grad_(False)
    groups, group_names = param_groups(model, args.weight_decay)
    opt = torch.optim.AdamW(groups, lr=args.lr, betas=(0.9, 0.95))
    steps_per_epoch = len(train_rows) // args.batch_size
    if dry:
        steps_per_epoch = min(steps_per_epoch, args.dry_run_steps)
    total_steps = max(1, args.epochs * steps_per_epoch)
    warmup_steps = max(1, min(args.warmup, total_steps // 2))
    sched = torch.optim.lr_scheduler.LambdaLR(opt, make_lr_lambda(total_steps, warmup_steps, args.lr_floor))
    print(f"[opt] AdamW lr={args.lr:g} warmup={warmup_steps} floor={args.lr_floor} wd={args.weight_decay} "
          f"(decay {len(group_names['decay'])} / no-decay {len(group_names['no_decay'])}) | epochs={args.epochs} "
          f"steps/ep={steps_per_epoch:,} total={total_steps:,} | params={n_params:,}", flush=True)

    era_compat_np = np.ones((7, V), dtype=np.bool_)
    for eid in range(1, 7):
        era_compat_np[eid] = (tag_era_mask & (1 << (eid - 1))) > 0
    era_compat_t = torch.from_numpy(era_compat_np).to(device)
    valid_decoy = tag_sec != 5
    freq_p = np.where(valid_decoy, np.power(raw_tag_prior, 0.75), 0.0)
    freq_p /= freq_p.sum()
    freq_cdf_t = torch.from_numpy(np.cumsum(freq_p).astype(np.float32)).to(device)
    sec_pools_t = []
    for s_id in range(6):
        s_arr = np.flatnonzero(tag_sec == s_id)
        sec_pools_t.append(torch.from_numpy((s_arr if len(s_arr) else np.arange(V)).astype(np.int64)).to(device))

    def tag_info(tid: int) -> dict:
        if tid < V:
            return {"tag": mochi_tags[tid], "zh": tag_zh[tid], "sec": v8.SEC_NAMES[int(tag_sec[tid])]}
        return {"tag": oov_tags[tid - V], "zh": "", "sec": "oov", "oov": True}

    def heat_cap_name(h):
        return v8.HEAT_CAP_ROWS[h] if h < 4 else "UNK"

    def rating_mode(r_in):
        if r_in < 4:
            return "exact", v8.RATING_NAMES[r_in]
        if r_in == 4:
            return "UNK", "UNK"
        return "cap", f"cap<={v8.RATING_NAMES[r_in - 4]}"

    epoch_eval_secs = 30.0 if not dry else 5.0
    step_secs_ema = None
    t_train0 = time.monotonic()
    global_step = 0
    acc_loss = torch.zeros(5, device=device)
    acc_n = 0
    win_t0 = time.monotonic()
    win_imgs = 0
    win_stats: list[dict] = []
    win_self = {"rows": 0, "placed": 0, "hit": 0, "batch_rows": 0}
    win_replay: dict[str, int] = {}
    last_cap_share: dict = {}
    history: list[dict] = [{"epoch": 0, "model": "base", "cal": base_ev0, "selfdraft_raw": base_sd_raw}]
    best = {"epoch": 0, "nll": math.inf, "ndcg": 0.0, "model": None, "state": None}
    live.update(state="training", phase="訓練", epoch=0, epochs=args.epochs, step=0, steps_per_epoch=steps_per_epoch,
                global_step=0, total_steps=total_steps, params=int(n_params))

    for ep in range(1, args.epochs + 1):
        model.train()
        ep_t0 = time.monotonic()
        loss_sum_t = torch.zeros((), device=device)
        for step in range(steps_per_epoch):
            t_step0 = time.monotonic()
            bt = sampler.sample()
            idx = bt["idx"]
            B = len(idx)
            flat_np, lens_np = v8.gather_rows(all_offs, all_tags, idx)
            is_log = (global_step + 1) % args.log_every == 0 or step == steps_per_epoch - 1
            is_sample = (global_step + 1) % args.sample_every == 0 or step == steps_per_epoch - 1

            # [V10-D6] Anchor/Draft 課程（E0 用 v8 原分布）
            if v10_on:
                role_np, k_anc_np, l_draft_np = sample_anchor_draft_v10(rng, lens_np, args, max_obs)
            else:
                role_np, k_anc_np, l_draft_np = sample_anchor_draft_v8(rng, lens_np, args, max_obs)
            n_obs_role_np = k_anc_np + l_draft_np
            empty_np = role_np & (k_anc_np == 0)

            toks_t = torch.from_numpy(flat_np.astype(np.int64)).to(device)
            lens_t = torch.from_numpy(lens_np).to(device)
            role_t = torch.from_numpy(role_np).to(device)
            kanc_t = torch.from_numpy(k_anc_np.astype(np.int64)).to(device)
            nobs_role_t = torch.from_numpy(n_obs_role_np.astype(np.int64)).to(device)
            rats_t = torch.from_numpy(bt["rating_in"]).to(device)
            hf_t = torch.from_numpy(bt["hf_in"].astype(np.float32)).to(device)
            hc_t = torch.from_numpy(bt["hc_in"]).to(device)
            eras_t = torch.from_numpy(bt["era_in"]).to(device)
            quals_t = torch.from_numpy(bt["qual_in"]).to(device)
            sole_t = torch.from_numpy(all_sole[idx].astype(np.int64)).to(device)
            w_t = torch.from_numpy(bt["w"]).to(device)

            N_tok = toks_t.shape[0]
            row_ids = torch.repeat_interleave(torch.arange(B, device=device), lens_t)
            row_starts = torch.cumsum(lens_t, 0) - lens_t
            tok_secs = tag_sec_t[toks_t]
            gt_mat = torch.zeros((B, V), dtype=torch.bool, device=device)
            gt_mat[row_ids, toks_t] = True

            not_role = ~role_t
            reg_u = torch.rand(B, device=device)
            is_one = (reg_u < 0.10) & not_role
            is_sparse = (reg_u < 0.35) & not_role
            is_sec_reg = (reg_u >= 0.70) & not_role
            tok_rand = torch.rand(N_tok, device=device)
            mask_ratio = torch.empty(B, device=device).uniform_(0.20, 0.92)
            mask_ratio = torch.where(is_sec_reg, torch.empty(B, device=device).uniform_(0.10, 0.40), mask_ratio)
            empty_p = (torch.rand(B, device=device) < 0.015) & not_role
            mask_ratio = torch.where(empty_p, torch.ones_like(mask_ratio), mask_ratio)
            is_obs = tok_rand >= mask_ratio[row_ids]

            k_sp = torch.where(is_one, torch.ones(B, dtype=torch.long, device=device), torch.randint(2, 6, (B,), device=device))
            k_sp = torch.minimum(k_sp, (lens_t - 1).clamp(min=1))
            tok_key = torch.where(is_one[row_ids] & (tok_secs >= 1) & (tok_secs <= 4), tok_rand - 1.5, tok_rand)
            cross_sec = is_sparse & (~is_one) & (torch.rand(B, device=device) < 0.60)
            if bool(cross_sec.any()):
                rs_id = row_ids * 6 + tok_secs
                min_key = torch.full((B * 6,), 2.0, device=device)
                min_key.scatter_reduce_(0, rs_id, tok_rand, reduce="amin", include_self=True)
                is_first_sec = (tok_rand <= min_key[rs_id] + 1e-7) & (tok_secs != 5)
                tok_key = torch.where(cross_sec[row_ids] & is_first_sec, tok_key - 2.0, tok_key)
            order = torch.argsort(row_ids.to(torch.float64) * 10.0 + tok_key.to(torch.float64))
            rank_sorted = torch.arange(N_tok, device=device) - row_starts[row_ids[order]]
            tok_rank = torch.empty_like(rank_sorted)
            tok_rank[order] = rank_sorted
            is_obs = torch.where(is_sparse[row_ids] & (~empty_p[row_ids]), tok_rank < k_sp[row_ids], is_obs)
            is_obs = torch.where(role_t[row_ids], tok_rank < nobs_role_t[row_ids], is_obs)
            drop_sec_1 = torch.randint(1, 5, (B,), device=device)
            drop_sec_2 = torch.randint(1, 5, (B,), device=device)
            drop_two = torch.rand(B, device=device) < 0.35
            sec_dropped = is_sec_reg[row_ids] & ((tok_secs == drop_sec_1[row_ids]) | (drop_two[row_ids] & (tok_secs == drop_sec_2[row_ids])))
            is_obs = is_obs & (~sec_dropped)

            obs_rows = row_ids[is_obs]
            obs_toks = toks_t[is_obs]
            obs_rank = tok_rank[is_obs]
            obs_counts = torch.bincount(obs_rows, minlength=B)
            obs_starts = torch.cumsum(obs_counts, 0) - obs_counts
            pos_in_row = torch.arange(obs_toks.shape[0], device=device) - obs_starts[obs_rows]
            keep_pos = pos_in_row < max_obs
            obs_rows_k, obs_toks_k, pos_k, rank_k = obs_rows[keep_pos], obs_toks[keep_pos], pos_in_row[keep_pos], obs_rank[keep_pos]

            no_oov_row = empty_p | (role_t & (kanc_t == 0))
            oov_counts_kept = torch.zeros(B, dtype=torch.long, device=device)
            oov_rows_k = oov_toks_k = oov_pos_k = None
            if O > 0:
                oflat, olens = v8.gather_rows(d["oov_offs"], d["oov"], idx)
                if olens.any():
                    olens_t = torch.from_numpy(olens).to(device)
                    otoks_t = torch.from_numpy(oflat.astype(np.int64) + V).to(device)
                    orow = torch.repeat_interleave(torch.arange(B, device=device), olens_t)
                    use_row = (torch.rand(B, device=device) < 0.65) & (olens_t > 0) & (~no_oov_row)
                    ostarts = torch.cumsum(olens_t, 0) - olens_t
                    opos = torch.arange(otoks_t.shape[0], device=device) - ostarts[orow]
                    okeep = use_row[orow] & (opos < 6)
                    if bool(okeep.any()):
                        oov_rows_k, oov_toks_k, oov_pos_k = orow[okeep], otoks_t[okeep], opos[okeep]
                        oov_counts_kept = torch.bincount(oov_rows_k, minlength=B)

            L_max = max(1, int((oov_counts_kept + obs_counts.clamp(max=max_obs)).max().item()))
            obs_pad = torch.full((B, L_max), pad_id, dtype=torch.long, device=device)
            obs_roles = torch.full((B, L_max), 2, dtype=torch.long, device=device)
            if oov_rows_k is not None:
                obs_pad[oov_rows_k, oov_pos_k] = oov_toks_k
                obs_roles[oov_rows_k, oov_pos_k] = 0
            lex_pos_k = oov_counts_kept[obs_rows_k] + pos_k
            obs_pad[obs_rows_k, lex_pos_k] = obs_toks_k
            is_draft_tok = role_t[obs_rows_k] & (rank_k >= kanc_t[obs_rows_k])
            obs_roles[obs_rows_k, lex_pos_k] = torch.where(is_draft_tok, 1, 0)

            # [V10-D5b] 記錄覆蓋前的原觀察詞集合（供 BCE 遮罩，避免被 corrupt／自生草稿覆蓋掉的原 GT 回流進 BCE，導致 role=1 的 dense/draft 機率總和膨脹到 1.33！）
            orig_obs_mat = torch.zeros((B, V), dtype=torch.bool, device=device)
            orig_obs_mat[obs_rows_k, obs_toks_k] = True

            # [V10-D5] 先決定哪幾列用自生草稿（自生列的 corrupt 比例改成 corrupt_p_self）
            self_row_t = None
            l_draft_t = torch.from_numpy(l_draft_np.astype(np.int64)).to(device)
            if v10_on and (args.self_p_g > 0.0 or args.self_p_sqe > 0.0):
                R_true_t = torch.from_numpy(bt["R"]).to(device)
                self_p = torch.where(R_true_t >= 1, torch.full((B,), args.self_p_sqe, device=device), torch.full((B,), args.self_p_g, device=device))
                self_row_t = role_t & (torch.rand(B, device=device) < self_p) & (l_draft_t >= 2)

            # Corrupted Draft（v8:1645-1669）；[V10-D5] 自生列用 corrupt_p_self，並記下被換掉的位置
            dec_rows = dec_orig = dec_new = dec_pos = None
            corrupt_p_tok = torch.full((obs_toks_k.shape[0],), args.corrupt_p, device=device)
            if self_row_t is not None:
                corrupt_p_tok = torch.where(self_row_t[obs_rows_k], torch.full_like(corrupt_p_tok, args.corrupt_p_self), corrupt_p_tok)
            corrupt_mask = is_draft_tok & (torch.rand(obs_toks_k.shape[0], device=device) < corrupt_p_tok)
            c_idx = torch.nonzero(corrupt_mask, as_tuple=True)[0]
            if c_idx.numel() > 0:
                n_c = c_idx.numel()
                c_rows, c_pos, c_orig = obs_rows_k[c_idx], lex_pos_k[c_idx], obs_toks_k[c_idx]
                c_orig_sec = tag_sec_t[c_orig]
                src_u = torch.rand(n_c, device=device)
                decoys = torch.randint(0, V, (n_c,), device=device)
                m_freq = (src_u >= 0.30) & (src_u < 0.70)
                if bool(m_freq.any()):
                    decoys[m_freq] = torch.searchsorted(freq_cdf_t, torch.rand(int(m_freq.sum().item()), device=device)).clamp(max=V - 1)
                m_sec = src_u >= 0.70
                for s_id in range(5):
                    ms = m_sec & (c_orig_sec == s_id)
                    if bool(ms.any()):
                        pool_s = sec_pools_t[s_id]
                        decoys[ms] = pool_s[torch.randint(0, pool_s.numel(), (int(ms.sum().item()),), device=device)]
                bad = gt_mat[c_rows, decoys]
                if bool(bad.any()):
                    decoys[bad] = torch.randint(0, V, (int(bad.sum().item()),), device=device)
                keep_d = ~gt_mat[c_rows, decoys]
                obs_pad[c_rows[keep_d], c_pos[keep_d]] = decoys[keep_d]
                dec_rows, dec_orig, dec_new, dec_pos = c_rows[keep_d], c_orig[keep_d], decoys[keep_d], c_pos[keep_d]

            # [V10-D5] 單步自生草稿：只看錨點＋OOV 前向一次，Gumbel top-k 抽 m 張蓋掉沒被 corrupt 的草稿位置（全向量化、零逐次同步）
            if self_row_t is not None and bool(self_row_t.any()):
                sr = torch.nonzero(self_row_t, as_tuple=True)[0]
                o_sr = obs_pad[sr]
                r_sr = obs_roles[sr]
                is_dr = r_sr == 1
                anc_pad = torch.where(is_dr, torch.full_like(o_sr, pad_id), o_sr)
                anc_rol = torch.where(is_dr, torch.full_like(r_sr, 2), r_sr)
                model.eval()
                with torch.no_grad(), torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=device.type == "cuda"):
                    z_s = model(anc_pad, rats_t[sr], hf_t[sr], hc_t[sr], eras_t[sr], quals_t[sr], anc_rol).float()
                model.train()
                n_sr = sr.numel()
                k_top = min(args.self_topk, V)
                k_eff = min(k_top, L_max)
                rho = torch.empty(n_sr, device=device).uniform_(0.2, 0.6)
                l_sr = l_draft_t[sr]
                m_row = torch.minimum((rho * l_sr.float()).round().long().clamp(min=1), l_sr.clamp(max=k_eff))
                dec_mat = torch.zeros((B, L_max), dtype=torch.bool, device=device)
                if dec_rows is not None and dec_rows.numel() > 0:
                    dec_mat[dec_rows, dec_pos] = True
                is_dec = dec_mat[sr]
                pkey = torch.where(is_dr & ~is_dec, torch.rand(is_dr.shape, device=device), torch.full(is_dr.shape, 2.0, device=device))
                porder = pkey.argsort(dim=1)
                pos_k = porder[:, :k_eff]                                      # (n_sr, k_eff)
                j_idx = torch.arange(k_eff, device=device)[None, :]
                slot_ok = (j_idx < m_row[:, None]) & (pkey.gather(1, pos_k) < 2.0)
                # 只遮住「保留不動的牌」（錨點＋corrupt＋未被選中覆蓋的草稿），讓模型能抽出真實 Top-24（不跳過即將被覆蓋的原草稿，也不會產生重複牌）
                will_rep = torch.zeros((n_sr, L_max), dtype=torch.bool, device=device)
                will_rep.scatter_(1, pos_k, slot_ok)
                kept_mask = (o_sr < V) & (~will_rep)
                occ = torch.zeros((n_sr, V), dtype=torch.bool, device=device)
                r_, c_ = torch.nonzero(kept_mask, as_tuple=True)
                occ[r_, o_sr[r_, c_]] = True
                hc_s = hc_t[sr]
                heat_bad = (hc_s[:, None] < 4) & (tag_shown_heat_t[None, :] > hc_s[:, None])   # 跟 v8 稀少格的洩漏定義同一套
                z_s = z_s.masked_fill(occ | no_self_t[None, :] | heat_bad | ~allowed_t[rats_t[sr]], -1e4)
                top_z, top_i = z_s.topk(k_top, dim=1)
                gmb = -torch.log(-torch.log(torch.rand_like(top_z).clamp(1e-9, 1.0 - 1e-7)))
                p_ord = (top_z / args.self_temp + gmb).argsort(dim=1, descending=True)
                picks = top_i.gather(1, p_ord)[:, :k_eff]
                pick_ok = (top_z.gather(1, p_ord)[:, :k_eff]) > -1e3           # 被擋掉的牌（-1e4）絕不放進草稿
                on_mat = slot_ok & pick_ok
                rr, jj = torch.nonzero(on_mat, as_tuple=True)
                if rr.numel() > 0:
                    rows_on = sr[rr]
                    pos_on = pos_k[rr, jj]
                    toks_on = picks[rr, jj]
                    obs_pad[rows_on, pos_on] = toks_on
                    win_self["placed"] += int(rr.numel())
                    win_self["hit"] += int(gt_mat[rows_on, toks_on].sum().item())
                win_self["rows"] += int(n_sr)
                if is_log:
                    # 統計用（不影響訓練）：v9.classify_replay_draft 把自生後的草稿分 compatible／noisy／diverged
                    sr_np = sr[:16].cpu().numpy()
                    op_np = obs_pad[sr[:16]].cpu().numpy()
                    ro_np = obs_roles[sr[:16]].cpu().numpy()
                    starts_np = np.cumsum(lens_np) - lens_np
                    for jj, rw in enumerate(sr_np):
                        orig = [mochi_tags[int(t)] for t in flat_np[starts_np[rw]: starts_np[rw] + lens_np[rw]]]
                        dr = [mochi_tags[int(t)] for t, rl in zip(op_np[jj], ro_np[jj]) if rl == 1 and t < V]
                        cls = v9.classify_replay_draft(orig, dr, lex_by_norm)
                        win_replay[cls] = win_replay.get(cls, 0) + 1
            win_self["batch_rows"] += B

            obs_mat = torch.zeros((B, V), dtype=torch.bool, device=device)
            v_r, v_c = torch.nonzero(obs_pad < V, as_tuple=True)
            obs_mat[v_r, obs_pad[v_r, v_c]] = True
            tgt_mat = gt_mat & (~obs_mat)

            opt.zero_grad(set_to_none=True)
            with torch.amp.autocast("cuda", dtype=torch.bfloat16, enabled=device.type == "cuda"):
                logits = model(obs_pad, rats_t, hf_t, hc_t, eras_t, quals_t, obs_roles)

            compat_b = era_compat_t[eras_t]
            tgt_eff = tgt_mat & compat_b & (~ban_out_t[None, :])                  # [V10-BAN] 禁詞欄不當正例
            tgt_f = tgt_eff.to(torch.float32)
            bce_raw = F.binary_cross_entropy_with_logits(logits, tgt_f, reduction="none")
            pos_cell_w = torch.ones((B, V), dtype=torch.float32, device=device)
            sole_apply = (eras_t >= 2) & (sole_t >= 0)
            if bool(sole_apply.any()):
                s_rows = torch.nonzero(sole_apply, as_tuple=True)[0]
                pos_cell_w[s_rows, sole_t[s_rows]] = args.sole_anchor_w
            cell_w = torch.where(tgt_eff, pos_cell_w, torch.ones_like(pos_cell_w))  # asl_gamma_neg == 0（parse_args 已擋）
            block = obs_mat | ban_out_t[None, :]
            block_bce = block | orig_obs_mat if v10_on else block                     # [V10-D5b] 防止被蓋掉的原 GT 回流撐爆 role=1 機率總和
            cell_w.masked_fill_(block_bce, 0.0)                                       # [V10-BAN] 觀察到的格子、被覆蓋的原草稿、禁詞欄為 0
            loss_bce = (bce_raw * cell_w).sum(dim=-1)                                 # [V10-D3] BCE 不乘 salience
            del bce_raw, cell_w, block_bce, orig_obs_mat
            lw_tgt = tgt_f * pos_cell_w
            if v10_on and (not getattr(args, "no_backbone_salience", False)):
                lw_tgt = lw_tgt * sal_w_t[None, :]                                    # [V10-D3] 全域 listwise 乘 salience
            loss_list = listwise_global(logits, lw_tgt, block) if args.listwise_w > 0.0 else torch.zeros_like(loss_bce)
            if v10_on and args.seg_listwise_w > 0.0:
                loss_seg = seg_listwise(logits, lw_tgt, block, sec_idx_list, sec_a_t)  # [V10-D3] 分段 listwise
            else:
                loss_seg = torch.zeros_like(loss_bce)
            del lw_tgt
            loss_comp = torch.zeros_like(loss_bce)
            if args.compat_w > 0.0:
                spec_rows = eras_t >= 1
                if bool(spec_rows.any()):
                    incompat_z = logits.masked_fill(~((~compat_b) & (~obs_mat)), -1e4)
                    l_comp = F.softplus(torch.topk(incompat_z, k=32, dim=-1).values).mean(dim=-1)
                    loss_comp = torch.where(spec_rows, l_comp, torch.zeros_like(l_comp))
                    del incompat_z, l_comp
            per_img = loss_bce + args.listwise_w * loss_list + args.seg_listwise_w * loss_seg + args.compat_w * loss_comp
            loss = (per_img * w_t).mean()

            sample_rec = None
            if is_sample:
                sample_rec = v8._capture_samples(
                    torch, ep, step + 1, global_step + 1, bt, role_np, k_anc_np, l_draft_np, logits, obs_pad, obs_roles,
                    obs_mat, tgt_mat, dec_rows, dec_orig, dec_new, all_image_ids, tag_info, heat_cap_name, rating_mode, rng_mon,
                )
            empty_oov_bad = None
            if is_log:
                empty_oov_bad = int((((obs_pad >= V) & (obs_pad < pad_id)) & (role_t & (kanc_t == 0))[:, None]).sum().item())
                if empty_oov_bad != 0:
                    raise AssertionError("空池分支被注入了 OOV")

            del pos_cell_w, compat_b, tgt_eff, tgt_f, gt_mat, obs_mat, tgt_mat, block
            loss.backward()
            grad_norm = torch.nn.utils.clip_grad_norm_(model.parameters(), args.clip_grad)   # [V10-D2] 1.0
            if not bool(torch.isfinite(loss.detach()) & torch.isfinite(grad_norm)):
                raise FloatingPointError(
                    f"第 {ep} 輪 step {step + 1}（global_step {global_step + 1}）出現非有限值，停訓："
                    f"loss={loss.item()} bce={loss_bce.mean().item()} list={loss_list.mean().item()} seg={loss_seg.mean().item()} "
                    f"compat={loss_comp.mean().item()} grad_norm={grad_norm.item()} lr={sched.get_last_lr()[0]:.3e}")
            opt.step()
            sched.step()
            global_step += 1
            with torch.no_grad():
                dcy = min(args.ema_decay, (1.0 + global_step) / (10.0 + global_step))
                for ep_p, p in zip(ema_model.parameters(), model.parameters()):
                    ep_p.mul_(dcy).add_(p, alpha=1.0 - dcy)
                acc_loss += torch.stack([loss.detach(), (loss_bce * w_t).mean().detach(), (loss_list * w_t).mean().detach(),
                                         (loss_seg * w_t).mean().detach(), (loss_comp * w_t).mean().detach()])
                loss_sum_t += loss.detach()
            acc_n += 1
            win_imgs += B
            win_stats.append({
                "exact": float((bt["branch"] == 0).mean()), "unk": float((bt["branch"] == 1).mean()), "cap": float((bt["branch"] == 2).mean()),
                "empty_pool": float(empty_np.mean()), "draft_ratio": float(role_np.mean()),
                "heat_flag_active": float(bt["hf_in"].any(1).mean()), "heat_cap_active": float((bt["hc_in"] != v8.UNK_HEAT_CAP).mean()),
            })
            for c, v in bt["share_after"].items():
                last_cap_share.setdefault(c, []).append((v, bt["share_before"][c]))

            if sample_rec is not None:
                live.append("samples.jsonl", sample_rec)
            if is_log:
                vals = (acc_loss / max(1, acc_n)).tolist()
                now = time.monotonic()
                dt = now - win_t0
                step_secs_ema = dt / max(1, acc_n) if step_secs_ema is None else 0.7 * step_secs_ema + 0.3 * dt / max(1, acc_n)
                remaining = (args.epochs * steps_per_epoch - global_step) * step_secs_ema + (args.epochs - ep + 1) * epoch_eval_secs + 240.0
                ratios = {k: round(float(np.mean([w[k] for w in win_stats])), 4) for k in win_stats[0]}
                cap_share = {v8.RATING_NAMES[c]: round(float(np.mean([a for a, _ in v])), 6) for c, v in sorted(last_cap_share.items())}
                vram = torch.cuda.max_memory_allocated(device) / 1024**3 if device.type == "cuda" else 0.0
                n_rep = max(1, sum(win_replay.values()))
                self_stats = {
                    "self_row_frac": round(win_self["rows"] / max(1, win_self["batch_rows"]), 4),
                    "self_placed_per_row": round(win_self["placed"] / max(1, win_self["rows"]), 3),
                    "self_hit": round(win_self["hit"] / max(1, win_self["placed"]), 4),
                    "replay_class": {k: round(v / n_rep, 3) for k, v in sorted(win_replay.items())},
                }
                rec = {
                    "epoch": ep, "step": step + 1, "global_step": global_step, "t": round(now - t_train0, 2),
                    "loss_total": vals[0], "loss_bce": vals[1], "loss_list": vals[2], "loss_seg": vals[3], "loss_compat": vals[4],
                    "lr": float(sched.get_last_lr()[0]), "img_per_sec": round(win_imgs / max(1e-6, dt), 1), "grad_norm": float(grad_norm.item()),
                    "vram_gb": round(vram, 3), "branch_ratios": ratios, "cap_50_50_actual": cap_share,
                    "empty_pool_oov_tokens": empty_oov_bad, "last_step_sec": round(time.monotonic() - t_step0, 4), **self_stats,
                }
                live.append("metrics.jsonl", rec)
                live.update(state="training", epoch=ep, step=step + 1, global_step=global_step, eta_sec=round(remaining, 1),
                            img_per_sec=rec["img_per_sec"], vram_gb=rec["vram_gb"], last_loss=vals[0], lr=rec["lr"])
                if global_step == args.log_every or (step + 1) % 200 == 0 or step == steps_per_epoch - 1 or dry:
                    print(f"  [ep {ep} step {step+1}/{steps_per_epoch}] loss={vals[0]:.3f} bce={vals[1]:.2f} list={vals[2]:.3f} "
                          f"seg={vals[3]:.3f} comp={vals[4]:.4f} | {rec['img_per_sec']:.0f} img/s | VRAM {vram:.2f} GB | "
                          f"self rows={self_stats['self_row_frac']:.2f} hit={self_stats['self_hit']:.2f} {self_stats['replay_class']}", flush=True)
                acc_loss.zero_()
                acc_n = 0
                win_t0 = time.monotonic()
                win_imgs = 0
                win_stats = []
                win_self = {"rows": 0, "placed": 0, "hit": 0, "batch_rows": 0}
                win_replay = {}
                last_cap_share = {}

        # 每輪在 Cal 前 N 張看進度（絕不看 Test）；EMA 從載入權重起算，每輪都看 EMA
        live.update(state="evaluating", phase=f"第 {ep} 輪 Cal 評估")
        bad = [f"{tn}.{pn}" for tn, md in (("raw", model), ("ema", ema_model)) for pn, p in md.named_parameters() if not bool(torch.isfinite(p).all())]
        if bad:
            raise FloatingPointError(f"第 {ep} 輪結束時權重含非有限值：{bad[:8]}")
        t_ev = time.monotonic()
        ev = epoch_eval(ema_model, 1024 if dry else args.cal_eval_n)
        sd_ep = sd_eval(ema_model)
        epoch_eval_secs = time.monotonic() - t_ev
        ev_ndcg, ev_nll = cal_score(ev)
        if best["state"] is None or ev_nll < best["nll"]:
            best = {"epoch": ep, "nll": ev_nll, "ndcg": ev_ndcg, "model": "ema",
                    "state": {k: v.detach().cpu().clone() for k, v in ema_model.state_dict().items()}}
        ep_rec = {"epoch": ep, "train_loss": float(loss_sum_t.item()) / max(1, steps_per_epoch), "secs": round(time.monotonic() - ep_t0, 1),
                  "eval_secs": round(epoch_eval_secs, 1), "eval_model": "ema", "cal": ev, "selfdraft_raw": sd_ep, "best_epoch": best["epoch"],
                  "q_cond_gate": np.round(model.q_cond_gate.detach().float().cpu().numpy(), 4).tolist()}
        history.append(ep_rec)
        live.append("epochs.jsonl", ep_rec)
        print(f"Epoch {ep}/{args.epochs} ({time.monotonic()-ep_t0:.1f}s) | 50%: NDCG={100*ev['mask50']['ndcg']:.2f}% "
              f"(base {100*base_ev0['mask50']['ndcg']:.2f}%) NLL={ev['mask50']['nll']:.2f} (base {base_ev0['mask50']['nll']:.2f}) | "
              f"3-Anc NDCG={100*ev['anc3']['ndcg']:.2f}% | selfdraft NDCG={100*sd_ep['ndcg']:.2f}% (base {100*base_sd_raw['ndcg']:.2f}%)", flush=True)
        win_t0 = time.monotonic()

    train_secs = time.monotonic() - t_train0
    print(f"[DONE TRAINING] {train_secs:.1f}s", flush=True)

    # ---------------- 選模（v8:1840-1859 照抄，只看 Cal）；之後全部關 TF32
    _set_tf32(torch, False)
    live.update(state="calibrating", phase="選模（Cal）")
    n_sel = 512 if dry else min(cal_pack["n"], 8192)

    def sel_score(mod):
        return cal_score(epoch_eval(mod, n_sel))

    ndcg_raw, nll_raw = sel_score(model)
    ndcg_ema, nll_ema = sel_score(ema_model)
    best_mod = ema_model if (nll_ema <= nll_raw + 0.35 and ndcg_ema >= ndcg_raw - 0.001) else model
    chosen = "ema" if best_mod is ema_model else "raw"
    print(f"[select on Cal] raw NDCG={100*ndcg_raw:.2f}% NLL={nll_raw:.2f} vs EMA NDCG={100*ndcg_ema:.2f}% NLL={nll_ema:.2f} -> {chosen}", flush=True)
    if best["state"] is not None and best["epoch"] < args.epochs:
        best_ep_model = copy.deepcopy(ema_model)
        best_ep_model.load_state_dict(best["state"])
        ndcg_best, nll_best = sel_score(best_ep_model)
        ndcg_cur, nll_cur = (ndcg_ema, nll_ema) if best_mod is ema_model else (ndcg_raw, nll_raw)
        if nll_best < nll_cur and ndcg_best >= ndcg_cur - 0.001:
            best_mod, chosen = best_ep_model, f"best_ep{best['epoch']}_{best['model']}"
        print(f"[select on Cal] best epoch {best['epoch']} NDCG={100*ndcg_best:.2f}% NLL={nll_best:.2f} -> {chosen}", flush=True)
    del opt
    if device.type == "cuda":
        torch.cuda.empty_cache()
    if args.save_ckpt:
        if v8._atomic_torch_save(torch, {"arch": "set_completer_v8a", "version": VERSION_V6, "mochi_tags": mochi_tags, "oov_tags": oov_tags,
                                         "dim": dim, "heads": heads, "layers": n_layers, "ffn": ffn, "state_dict": best_mod.state_dict(),
                                         "selected": chosen, "run_id": args.run_id, "base_sha256": base_sha}, args.save_ckpt):
            print(f"[ckpt] saved {args.save_ckpt}", flush=True)

    # ---------------- [V10-D7] int8／fp16 量化並寫回 best_mod（禁詞 out_bias = -30 也一起寫回）
    live.update(phase="int8 量化")
    sd_np = {k: v.detach().float().cpu().numpy() for k, v in best_mod.state_dict().items()}
    out, wb = build_v6_out(sd_np, base_np, V, O, n_layers, ban_out)
    write_back(torch, best_mod, wb)
    del wb, sd_np

    # ---------------- 三檔階層校準 C0（v8:1925-1981 照抄，Cal、真實 int8 logits、條件 mix、mix_w）
    live.update(phase="三檔校準 C0（Cal）")
    t_cal = time.monotonic()
    freq_bkt = v5.make_freq_buckets(raw_tag_prior, n_buckets=6)
    group_of_tag = (tag_sec.astype(np.int64) * 6 + freq_bkt).astype(np.int64)

    def fit_c0(mod) -> tuple[np.ndarray, np.ndarray, dict]:
        group_t = torch.from_numpy(group_of_tag).to(device)
        z_parts, y_parts, v_parts, tier_parts, w_parts = [], [], [], [], []
        for variant in ("kobs", "50", "sp", "1a"):
            sel = np.arange(cal_pack["n"]) if variant in ("kobs", "50") else np.arange(min(cal_pack["n"], 4096))
            z_parts.append(forward_pack(mod, cal_pack, variant, "mix", sel, as_torch=True))
            for s in range(0, len(sel), 4096):
                ii = sel[s: s + 4096]
                tg, om = dense_tgt(cal_pack["rows"][ii], cal_pack[f"obs_{variant}"][ii], variant)
                y_parts.append(torch.from_numpy(tg).to(device))
                v_parts.append(torch.from_numpy(~om).to(device))
            tier_parts.append(v8.tier_of(cal_pack[f"len_{variant}"][sel]))
            w_parts.append(cal_pack["mix_w"][sel])
        w_all = torch.from_numpy(np.concatenate(w_parts)).to(device)
        z_all = torch.cat(z_parts, 0)
        y_all = torch.cat(y_parts, 0)
        v_all = torch.cat(v_parts, 0)
        tier_all = np.concatenate(tier_parts)
        del z_parts, y_parts, v_parts
        cal_S = np.ones((3, V), dtype=np.float32)
        cal_B = np.zeros((3, V), dtype=np.float32)
        rows_per_tier = {}
        for ti, tn in enumerate(CAL_TIER_NAMES):
            rows_t = torch.from_numpy(np.flatnonzero(tier_all == ti)).to(device)
            rows_per_tier[tn] = int(rows_t.numel())
            if rows_t.numel() == 0:
                continue
            log_a = torch.zeros(36, device=device, requires_grad=True)
            b_p = torch.zeros(36, device=device, requires_grad=True)
            c_opt = torch.optim.Adam([log_a, b_p], lr=0.05)
            Nt = rows_t.numel()
            Wt = float(w_all[rows_t].sum())
            for _ in range(40):
                c_opt.zero_grad(set_to_none=True)
                for s in range(0, Nt, 2048):
                    rr = rows_t[s: s + 2048]
                    zc = z_all[rr].float() * torch.exp(log_a.clamp(-0.6, 0.6))[group_t][None, :] + b_p[group_t][None, :]
                    bce = F.binary_cross_entropy_with_logits(zc, y_all[rr].float(), reduction="none") * v_all[rr].float()
                    ((bce.sum(dim=1) * w_all[rr]).sum() / Wt).backward()
                (0.02 * (log_a.pow(2).sum() + b_p.pow(2).sum())).backward()
                c_opt.step()
            cal_S[ti] = torch.exp(log_a.detach().clamp(-0.6, 0.6)).cpu().numpy()[group_of_tag]
            cal_B[ti] = b_p.detach().cpu().numpy()[group_of_tag]
            print(f"[cal {tn}] rows={Nt:,} scale=[{cal_S[ti].min():.3f},{cal_S[ti].max():.3f}] bias=[{cal_B[ti].min():+.3f},{cal_B[ti].max():+.3f}]", flush=True)
        del z_all, y_all, v_all
        if device.type == "cuda":
            torch.cuda.empty_cache()
        return cal_S, cal_B, rows_per_tier

    cal_S, cal_B, cal_rows_per_tier = fit_c0(best_mod)
    for ti, tn in enumerate(CAL_TIER_NAMES):
        out[f"cal_scale_{tn}"] = _cast_like(base_np, f"cal_scale_{tn}", cal_S[ti], np.float16)
        out[f"cal_bias_{tn}"] = _cast_like(base_np, f"cal_bias_{tn}", cal_B[ti], np.float16)
    # 評估用出貨的 fp16 校準值（跟推論端讀到的一樣）
    cal_tuple = (np.stack([out[f"cal_scale_{tn}"].astype(np.float32) for tn in CAL_TIER_NAMES]),
                 np.stack([out[f"cal_bias_{tn}"].astype(np.float32) for tn in CAL_TIER_NAMES]))
    print(f"[cal] three-tier C0 in {time.monotonic()-t_cal:.1f}s", flush=True)

    # ---------------- 稀少格留出驗證 → 重算 rare_fallback_json；Test 報告；自生草稿考卷
    live.update(phase="稀少格留出驗證")
    rare_report, fallback_table = rare_eval(best_mod, cal_tuple)
    for r in rare_report:
        print(f"[rare] {r['rating']}+{r['flag']}: n={r['eval_n']} -> {r['status']} ({r['recommended']})", flush=True)
    live.update(phase="Test 報告")
    test_res = test_report(best_mod, cal_tuple)
    new_sd_cal = sd_eval(best_mod, cal_tuple)
    g7 = g7_summary(base_test, test_res, base_rare, rare_report, base_sd_cal, new_sd_cal)
    for k, v in g7.items():
        if isinstance(v, dict):
            print(f"  [G7 {'PASS' if v['pass'] else 'FAIL'}] {k}: {({kk: vv for kk, vv in v.items() if kk != 'pass'})}", flush=True)
    print(f"  [G7] all_pass={g7['all_pass']}（只寫報告；上線門檻看 v10_eval.py --gate）", flush=True)

    # ---------------- 匯出：v6 暫存檔 → v9.export_v7_npz 包成 version 7（不帶舊 rank_*／pair_*）
    live.update(phase="匯出 version 7")
    v10_flags = {"D1_init_from_npz": True, "D2_opt": True, "D3_loss": v10_on, "D4_qe_scene_boost": v10_on,
                 "D5_self_draft": v10_on, "D6_anchor_draft_dist": v10_on, "D7_writeback_before_cal": True, "BAN": True}
    meta = {
        "version": VERSION_V6, "run_id": args.run_id, "dry_run": dry, "selected": chosen, "exam_file": exam_info,
        "rating_rows": v8.RATING_ROWS, "heat_flag_rows": v8.HEAT_FLAGS, "heat_cap_rows": v8.HEAT_CAP_ROWS, "heat_cap_unk": "zero vector",
        "q_cond_cols": v8.COND_NAMES, "query_rows": v8.QUERY_NAMES,
        "cal_tiers": {"sparse": "0-3", "mid": "4-15", "dense": "16+", "empty_pool": "sparse"},
        "split": split, "rare_cells": rare_report, "rare_fallback": fallback_table, "cal_rows_per_tier": cal_rows_per_tier,
        "finetuned_from": {"path": str(args.base_model), "sha256": base_sha},
    }
    out["meta_json"] = np.asarray(v8._dumps(meta))
    out["rare_fallback_json"] = np.asarray(v8._dumps(fallback_table))
    v10_meta = {
        "spec": "opus_stage2_spec.md §2.0-§2.7", "run_id": args.run_id, "dry_run": dry, "null_finetune": args.null_finetune,
        "flags": v10_flags, "base_model": str(args.base_model), "base_sha256": base_sha, "data_dir": data_dir_info,
        "exam": exam_info, "selfdraft_exam": sd_exam_info, "ban_out_sum": int(ban_out.sum()), "ban_vocab_extra": n_ban_extra,
        "selected": chosen, "teacher_parity_err": teacher_err, "init_parity_err": init_err, "prior_vs_base_max_abs": prior_err,
        "g7": g7, "hyper": hp,
    }
    out["v10_meta_json"] = np.asarray(v8._dumps(v10_meta))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    v6_tmp = args.out.with_name(args.out.stem + "_v6tmp.npz")
    np.savez_compressed(v6_tmp, **out)
    v9_meta = {"spec": "V10 Stage 2 (opus_stage2_spec.md)", "run_id": args.run_id, "stage2_only": False, "base_model": str(args.base_model),
               "teacher_parity_err": teacher_err, "cal_chosen": "c0", "stage2a": None, "stage2b": None, "v10": True}
    sz = v9.export_v7_npz(
        v6_tmp, args.out, {"chosen": "c0", "wa": np.zeros((36, 4), np.float32), "wb": np.zeros((36, 4), np.float32)},
        group_of_tag, None, None, v9_meta, allow_web_out=args.allow_web_out,
    )
    v6_tmp.unlink(missing_ok=True)
    print(f"\n[EXPORT v10] {args.out} ({sz:.2f} MiB, version=7, cal=c0, no rank head)", flush=True)

    # ---------------- 匯出後自動相容檢查（沒過 exit 2）
    live.update(phase="相容檢查")
    compat = check_export_compat(args.out, args.base_model, torch, device, smoke=True)
    if not args.skip_inference_test and not dry:
        r_t = subprocess.run([sys.executable, str(SCRIPTS_DIR / "test_v8_inference.py")], cwd=str(ROOT), capture_output=True, text=True)
        compat["test_v8_inference"] = {"returncode": r_t.returncode, "tail": (r_t.stdout + r_t.stderr)[-3000:]}
        if r_t.returncode != 0:
            compat["problems"].append("scripts/test_v8_inference.py 沒過")
            compat["ok"] = False
    print(f"[compat] ok={compat['ok']} parity={compat.get('teacher_parity_err')} problems={compat['problems']}", flush=True)

    total_secs = time.monotonic() - t_all
    rep = {
        "run_id": args.run_id, "dry_run": dry, "null_finetune": args.null_finetune, "out": str(args.out), "size_mib": round(sz, 3),
        "params": int(n_params), "arch": {"dim": dim, "heads": heads, "layers": n_layers, "ffn": ffn, "vocab": V, "oov": O},
        "train_secs": round(train_secs, 1), "total_secs": round(total_secs, 1), "selected": chosen, "flags": v10_flags,
        "vocab_alignment": vocab_report, "ban_out_sum": int(ban_out.sum()), "ban_vocab_extra": n_ban_extra, "split": split,
        "data_dir": data_dir_info, "teacher_parity_err": teacher_err, "init_parity_err": init_err,
        "prior_vs_base": {"max_abs": prior_err, "allclose": prior_same}, "w_comp_boost": boost_info, "cap_50_50_assert": cap_assert,
        "salience": {"min": float(sal_w_np.min()), "max": float(sal_w_np.max()), "zero": int((sal_w_np == 0).sum())},
        "allowed_by_rating_counts": allowed_np.sum(1).tolist(), "history": history,
        "base": {"cal_epoch0": base_ev0, "test": base_test, "rare_cells": base_rare, "selfdraft_raw": base_sd_raw, "selfdraft_cal": base_sd_cal},
        "test": test_res, "rare_cells": rare_report, "rare_fallback": fallback_table, "selfdraft_cal": new_sd_cal,
        "selfdraft_exam": {**sd_exam_info, "base_self_hit": sd_hit}, "g7": g7, "compat": compat, "meta": v10_meta,
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_bytes(v8._dumps(rep).encode("utf-8"))
    print(f"[report] {args.report}", flush=True)
    live.update(state="done" if compat["ok"] else "compat_failed", phase="完成" if compat["ok"] else "相容檢查沒過",
                out=str(args.out), report=str(args.report), size_mib=round(sz, 3), g7=g7, compat=compat, eta_sec=0)
    if not compat["ok"]:
        print("[ERROR] 匯出相容檢查沒過，不可上線", file=sys.stderr, flush=True)
        sys.exit(2)


if __name__ == "__main__":
    main()
