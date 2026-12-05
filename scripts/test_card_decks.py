"""card_decks.py：只收詞庫有的字、要有名字、核對版本後更新、明確復原、刪除。"""
import json
import os
import sys
import tempfile
from pathlib import Path

tmp = Path(tempfile.mkdtemp())
os.environ["CARD_DECKS_PATH"] = str(tmp / "decks.json")
os.environ["CARD_FAV_CHARS_PATH"] = str(tmp / "fav_chars.json")
os.environ["CARD_FAV_HAND_PATH"] = str(tmp / "fav_hand.json")
lex = tmp / "lexicon.json"
lex.write_text(json.dumps({"tags": [{"tag": "1girl"}, {"tag": "solo"}, {"tag": "cat ears"}]}), encoding="utf-8")
os.environ["CARD_USAGE_LEXICON"] = str(lex)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import card_decks  # noqa: E402

failed = 0


def ok(name, cond):
    global failed
    print(("ok   " if cond else "FAIL ") + name)
    if not cond:
        failed += 1


def raises(name, fn):
    try:
        fn()
        ok(name, False)
    except card_decks.DeckError:
        ok(name, True)


r = card_decks.save({"name": "  貓耳   單人 ", "tags": ["1girl", "cat ears", "cat ears"]})
d = r["deck"]
ok("新的一組有 id、名字收空白", d["id"].startswith("d-") and d["name"] == "貓耳 單人")
ok("只收詞庫有的字、去重、照原本順序", d["tags"] == ["1girl", "cat ears"])
ok("讀回來一樣", card_decks.load() == [d])

r2 = card_decks.save({**d, "name": "改名", "tags": ["solo"]})
ok("帶 id 是覆寫，不是多一組", len(r2["decks"]) == 1 and r2["deck"]["name"] == "改名" and r2["deck"]["tags"] == ["solo"])
ok("覆寫保留建立時間", r2["deck"]["createdAt"] == d["createdAt"])

r3 = card_decks.save({"name": "第二組", "tags": ["1girl"]})
ok("新的排在前面（最近改過的先）", r3["decks"][0]["id"] == r3["deck"]["id"])

gone = card_decks.delete(d["id"])
ok("刪掉回傳被刪的那組、剩下的", gone["deck"]["id"] == d["id"] and len(gone["decks"]) == 1)
back = card_decks.save({**gone["deck"], "restore": True})
ok("明確復原會接回同一個 id", back["deck"]["id"] == d["id"] and len(back["decks"]) == 2)

raises("沒有名字要擋", lambda: card_decks.save({"name": "  ", "tags": ["1girl"]}))
raises("tags 不是陣列要擋", lambda: card_decks.save({"name": "x", "tags": "1girl"}))
raises("一張詞庫的牌都沒有要擋", lambda: card_decks.save({"name": "x", "tags": ["nope"]}))
raises("刪不存在的要擋", lambda: card_decks.delete("d-000000000000"))
raises("payload 不是物件要擋", lambda: card_decks.save(["x"]))

raises("有一張牌不能存也要擋", lambda: card_decks.save({"name": "很多", "tags": ["1girl", "not a tag", 5]}))

w = card_decks.save({"name": "有份量", "tags": ["1girl", "solo"], "weights": {"1girl": 1.2, "solo": 1, "cat ears": 0.7, "bogus": 1.4}})["deck"]
ok("份量：只留牌組裡有的、不是 1 的", w["weights"] == {"1girl": 1.2})
w2 = card_decks.save({"name": "份量怪值", "tags": ["1girl", "solo"], "weights": {"1girl": 9, "solo": "x"}})["deck"]
ok("份量：超出 0.5～1.5、不是數字的不收", w2["weights"] == {})
ok("讀回來份量還在", next(d for d in card_decks.load() if d["id"] == w["id"])["weights"] == {"1girl": 1.2})

# 檔案壞掉不能讀成空的：下一次存牌組會用空的那份把整份蓋掉。每次寫入都同步一份 .bak，壞了用它換回來。
import file_lock  # noqa: E402
decks_before = card_decks.load()
deck_path = Path(os.environ["CARD_DECKS_PATH"])
deck_path.write_text("{壞掉的 json", encoding="utf-8")
ok("檔案壞掉：用 .bak 換回最新那份，不會變成空的", bool(decks_before) and card_decks.load() == decks_before)
ok("檔案壞掉：壞的那份改名留著（.corrupt-時間）", any(p.name.startswith("decks.json.corrupt-") for p in tmp.iterdir()))
deck_path.write_text("{又壞了", encoding="utf-8")
Path(str(deck_path) + ".bak").write_text("{備份也壞了", encoding="utf-8")
try:
    card_decks.load()
    ok("正本和備份都壞了：丟 StoreCorrupt（伺服器回 503），不當成空的", False)
except file_lock.StoreCorrupt:
    ok("正本和備份都壞了：丟 StoreCorrupt（伺服器回 503），不當成空的", True)
ok("正本和備份都壞了：之後從空的開始（壞的已經改名留著）", card_decks.load() == [])

# 偏好角色：伺服器上一份（所有裝置共用）。沒存過 saved=False（瀏覽器會把自己那份搬上來）；存了照順序、去重、空陣列也算存過。
f0 = card_decks.load_fav_chars()
ok("偏好角色：還沒存過 saved=False、空的", f0["saved"] is False and f0["tags"] == [])
f1 = card_decks.save_fav_chars({"tags": ["hatsune miku", "kagamine rin", "hatsune miku", 3, "", "  "]})
ok("偏好角色：照順序、去重、不是字串的不收", f1["tags"] == ["hatsune miku", "kagamine rin"] and f1["saved"])
ok("偏好角色：讀回來一樣", card_decks.load_fav_chars()["tags"] == ["hatsune miku", "kagamine rin"] and card_decks.load_fav_chars()["saved"])
_kept = card_decks.load_fav_chars()["tags"]
try:
    card_decks.save_fav_chars({"tags": [None, 1, {"tag": "x"}]})
    ok("偏好角色：整份都是壞的不會把名單清空", False)
except card_decks.DeckError:
    ok("偏好角色：整份都是壞的不會把名單清空", card_decks.load_fav_chars()["tags"] == _kept)
card_decks.save_fav_chars({"tags": []})
ok("偏好角色：清空也算存過（別台不會再把舊的搬回來）", card_decks.load_fav_chars() == {**card_decks.load_fav_chars(), "tags": [], "saved": True})
try:
    card_decks.save_fav_chars({"tags": "miku"})
    ok("偏好角色：tags 不是陣列要擋", False)
except card_decks.DeckError:
    ok("偏好角色：tags 不是陣列要擋", True)
# 原本沒有檔案（換了一份資料夾跑、被刪掉）卻只收到改動：回 fresh，網頁會把它那整份合起來再送一次（2026-10-21 偏好角色被蓋掉）。
for _p in (Path(os.environ["CARD_FAV_CHARS_PATH"]), Path(os.environ["CARD_FAV_CHARS_PATH"] + ".bak")):
    _p.unlink(missing_ok=True)
_fresh = card_decks.save_fav_chars({"add": ["android 18"]})
ok("偏好角色：沒有檔案時只收到改動，回 fresh", _fresh.get("fresh") is True and _fresh["tags"] == ["android 18"])
ok("偏好角色：有檔案之後就不再 fresh", "fresh" not in card_decks.save_fav_chars({"add": ["hado nejire"]}))
ok("偏好角色：整份送上來不算 fresh", "fresh" not in card_decks.save_fav_chars({"tags": ["yor briar", "android 18"]}))
card_decks.save_fav_chars({"tags": ["hatsune miku"]})
Path(os.environ["CARD_FAV_CHARS_PATH"]).write_text("{壞掉", encoding="utf-8")
ok("偏好角色：檔案壞掉用 .bak 換回來", card_decks.load_fav_chars()["tags"] == ["hatsune miku"])
Path(os.environ["CARD_FAV_CHARS_PATH"]).write_text("{壞掉", encoding="utf-8")
Path(os.environ["CARD_FAV_CHARS_PATH"] + ".bak").write_text("{也壞", encoding="utf-8")
try:
    card_decks.load_fav_chars()
    ok("偏好角色：備份也壞了要回錯誤", False)
except file_lock.StoreCorrupt:
    ok("偏好角色：備份也壞了要回錯誤", True)

# 偏好卡牌（2026-11-18 改成伺服器共用）：跟偏好角色同一套，多一個順序。
ok("偏好卡牌：沒存過", card_decks.load_fav_hand() == {"tags": [], "saved": False, "at": 0})
card_decks.save_fav_hand({"tags": ["1girl", "solo", "cat ears"]})
ok("偏好卡牌：整份存下、照順序讀回", card_decks.load_fav_hand()["tags"] == ["1girl", "solo", "cat ears"])
ok("偏好卡牌：排順序（order）照著排", card_decks.save_fav_hand({"order": ["cat ears", "1girl", "solo"]})["tags"] == ["cat ears", "1girl", "solo"])
# 手機加了 red hair（送 add），電腦同時把順序排過（order 裡沒有 red hair）：red hair 不能被排掉，留在最前面。
card_decks.save_fav_hand({"add": ["red hair"]})
_h = card_decks.save_fav_hand({"order": ["solo", "cat ears", "1girl"]})["tags"]
ok("偏好卡牌：別台剛加的（order 裡沒有）留著、在最前面", _h == ["red hair", "solo", "cat ears", "1girl"])
ok("偏好卡牌：拿掉一張", card_decks.save_fav_hand({"remove": ["solo"]})["tags"] == ["red hair", "cat ears", "1girl"])
ok("偏好卡牌：跟偏好角色各存各的", "red hair" not in card_decks.load_fav_chars()["tags"])

# 偏好卡牌的群組（2026-12-04）：托盤上方的膠囊；改動照順序套、送兩次一樣、別台刪掉的不救活。
ok("群組：沒指定時放在偏好卡牌旁邊（測試、沙箱跟著隔離）", card_decks._fav_groups_path() == tmp / "fav_groups.json")
ok("群組：沒存過是空的", card_decks.load_fav_groups()["groups"] == [])
_create = {"op": "create", "id": "g-summer", "name": "  夏天  ", "color": "jade"}
_g = card_decks.save_fav_groups({"ops": [_create, {"op": "add", "id": "g-summer", "tags": ["solo", "cat ears", "solo"]}]})["groups"]
ok("群組：建一組、加牌（名字收空白、牌去重）", _g == [{"id": "g-summer", "name": "夏天", "color": "jade", "tags": ["solo", "cat ears"]}])
_g = card_decks.save_fav_groups({"ops": [_create, {"op": "add", "id": "g-summer", "tags": ["solo"]}]})["groups"]
ok("群組：同一批改動送兩次結果一樣（斷線重送）", _g == [{"id": "g-summer", "name": "夏天", "color": "jade", "tags": ["solo", "cat ears"]}])
_g = card_decks.save_fav_groups({"ops": [{"op": "create", "id": "g-school", "name": "制服", "color": "nope", "tags": ["solo"]}]})["groups"]
ok("群組：一張牌可以在好幾組；不認得的顏色換成預設", _g[1] == {"id": "g-school", "name": "制服", "color": "ink", "tags": ["solo"]} and "solo" in _g[0]["tags"])
ok("群組：排順序；順序裡沒有的（別台剛建的）留在最後", [g["id"] for g in card_decks.save_fav_groups({"ops": [{"op": "order", "ids": ["g-school"]}]})["groups"]] == ["g-school", "g-summer"])
_g = card_decks.save_fav_groups({"ops": [{"op": "drop", "tags": ["solo"]}]})["groups"]
ok("群組：牌從托盤拿掉，所有群組都拿掉", all("solo" not in g["tags"] for g in _g))
_gone = card_decks.load_fav_groups()["groups"][1]
card_decks.save_fav_groups({"ops": [{"op": "delete", "id": "g-summer"}]})
_g = card_decks.save_fav_groups({"ops": [{"op": "rename", "id": "g-summer", "name": "救活"}, {"op": "add", "id": "g-summer", "tags": ["1girl"]}]})["groups"]
ok("群組：別台刪掉的，晚到的改名、加牌不會把它救活", [g["id"] for g in _g] == ["g-school"])
_g = card_decks.save_fav_groups({"ops": [{"op": "restore", "group": _gone, "at": 0}]})["groups"]
ok("群組：復原照原本的 id 放回指定位置", [g["id"] for g in _g] == ["g-summer", "g-school"] and _g[0]["tags"] == _gone["tags"])
raises("群組：不認得的改動整批不存", lambda: card_decks.save_fav_groups({"ops": [{"op": "rename", "id": "g-school", "name": "改了"}, {"op": "explode"}]}))
ok("群組：整批不存（前面那個改名也沒存）", card_decks.load_fav_groups()["groups"][1]["name"] == "制服")
raises("群組：沒有名字不收", lambda: card_decks.save_fav_groups({"ops": [{"op": "create", "id": "g-blank", "name": "   "}]}))
raises("群組：id 不對不收", lambda: card_decks.save_fav_groups({"ops": [{"op": "create", "id": "../x", "name": "x"}]}))
ok("群組：名字最多 24 字", len(card_decks.save_fav_groups({"ops": [{"op": "rename", "id": "g-school", "name": "長" * 50}]})["groups"][1]["name"]) == 24)
ok("群組：跟偏好卡牌各存各的", card_decks.load_fav_hand()["tags"] == ["red hair", "cat ears", "1girl"])

print("all ok" if not failed else f"{failed} failed")
sys.exit(1 if failed else 0)
