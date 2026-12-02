"""關係圖（tagmap/）用的 Danbooru 數字：每張牌跟哪些牌常一起出現（cosine、雙向的同標比例）。

借 related_from_dataset.py 的整套對名字（別名、廢棄字照 wiki 合併、角色名）和共現矩陣，不另寫一份：
把它的 build() 換成「只把矩陣接出來」，其餘照跑。所以要先有那邊的資料集和別名表（見那支的說明）。

每張牌留：
- cosine 最高的 24 張（lift ≥ 1.5，不收到處都有的字）；
- 規則上有關的牌（附帶、誰帶它、親戚、同一格的牌），只要任一方向同標 ≥ 2% 就留，讓頁面能標出
  「規則說互斥、Danbooru 卻常一起標」。
範圍跟 related_tags.json 一樣：詞庫＋禁用角色＋永遠不抽的字（crawl_tags）。
2026-11-30 專案主：永遠不抽的字（HARD_BANNED）和禁用角色資料照算、照存，只在顯示時擋
（tagmap.js 的 visible() 比對 HARD_BANNED＋characterBan），跟 related_tags.json 同一套做法。

用法：python scripts/build_tag_map.py            # 寫 web/tag_links.json（牌系頁、墨池的 /api/tag-links 共用）
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import related_from_dataset as rfd  # noqa: E402
from fetch_related_tags import crawl_tags  # noqa: E402

OUT = ROOT / "web" / "tag_links.json"
TOP = 24
MIN_LIFT = 1.5
RULE_MIN_SHARE = 0.02


def engine_groups() -> dict[str, list[str]]:
    """引擎實際用的互斥格（mutex、mutexExtra，加上引擎裡寫死的那幾組），由 engine.js 自己算。"""
    js = (
        "import { readFileSync } from 'fs';"
        "import { indexLexicon } from './web/engine.js';"
        "const d = JSON.parse(readFileSync('web/lexicon.json', 'utf8'));"
        "const lex = indexLexicon(d); const out = {};"
        "for (const [g, tags] of lex.mutexOf) out[g] = [...tags];"
        "process.stdout.write(JSON.stringify(out));"
    )
    res = subprocess.run(["node", "--input-type=module", "-e", js], cwd=ROOT, capture_output=True, check=True)
    return json.loads(res.stdout.decode("utf-8"))


def capture_matrix() -> dict:
    got: dict = {}

    def fake_build(data, general, co, col_of_tag, n_img, out, top, min_cos, min_lift, child_share, quiet=False):
        got.update(data=data, co=co, col_of_tag=col_of_tag, n_img=n_img)
        return {"built": time.strftime("%Y-%m-%d")}, {}

    real = rfd.build
    rfd.build = fake_build
    try:
        with tempfile.TemporaryDirectory() as tmp:
            rfd.main(["--report", str(Path(tmp) / "report.json"), "--out", str(Path(tmp) / "unused.json")])
    finally:
        rfd.build = real
    return got


def main() -> None:
    got = capture_matrix()
    data, co, col_of_tag, n_img = got["data"], got["co"], got["col_of_tag"], got["n_img"]
    tags = list(dict.fromkeys(crawl_tags(data)))  # 詞庫＋禁用角色＋永遠不抽的字，資料照存、顯示才擋
    index = {t: i for i, t in enumerate(tags)}
    by = {t["tag"]: t for t in data["tags"]}
    cols = np.asarray([col_of_tag.get(t, -1) for t in tags], dtype=np.int64)
    has = cols >= 0
    diag = np.diag(co).astype(np.float64)
    n = np.where(has, diag[np.maximum(cols, 0)], 0.0)

    # 規則上有關的：附帶（兩個方向）、親戚（兩個方向）、同一格。
    rule: dict[str, set[str]] = {t: set() for t in tags}
    for t in tags:
        it = by.get(t, {})
        for d in (it.get("implies") or []) + (it.get("bind") or []) + (it.get("kin") or []):
            if d in index:
                rule[t].add(d)
                rule[d].add(t)
    for g, members in engine_groups().items():
        ms = [m for m in members if m in index]
        for m in ms:
            rule[m].update(x for x in ms if x != m)

    # 一列一列取（一萬七千張的整張方陣要 2 GB）。
    safe = np.maximum(cols, 0)
    links = []
    t0 = time.time()
    with np.errstate(divide="ignore", invalid="ignore"):
        for i, t in enumerate(tags):
            if not has[i]:
                links.append([])
                continue
            row = co[cols[i], safe].astype(np.float64)
            row[~has] = 0
            if n[i] <= 0:
                links.append([])
                continue
            cos = np.nan_to_num(row / np.sqrt(n[i] * n))
            lift = np.nan_to_num(row * n_img / (n[i] * n))
            p_ab = row / n[i]
            p_ba = np.nan_to_num(row / n)
            same = cols == cols[i]  # 詞庫的別名卡對到同一個 Danbooru 字
            cand = np.nonzero((lift >= MIN_LIFT) & ~same & (row > 0))[0]
            best = cand[np.argsort(-cos[cand])][:TOP]
            keep = set(int(j) for j in best)
            for r in rule[t]:
                j = index[r]
                if max(p_ab[j], p_ba[j]) >= RULE_MIN_SHARE:
                    keep.add(j)
            flat = []
            for j in sorted(keep, key=lambda j: -cos[j]):
                flat += [j, int(round(cos[j] * 1000)), int(round(p_ab[j] * 1000)), int(round(p_ba[j] * 1000))]
            links.append(flat)
    doc = {
        "version": 1,
        "built": time.strftime("%Y-%m-%d"),
        "images": int(n_img),
        "note": "links[i] 扁平：對方序號、cos×1000、P(對方|這張)×1000、P(這張|對方)×1000…",
        "tags": tags,
        "posts": [int(x) if h else -1 for x, h in zip(n, has)],
        "links": links,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_bytes(json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    pairs = sum(len(x) // 4 for x in links)
    rfd.say(f"寫好 {OUT.relative_to(ROOT)}：{len(tags)} 張牌、{pairs} 條連線（{time.time() - t0:.0f} 秒）")


if __name__ == "__main__":
    main()
