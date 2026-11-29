#!/usr/bin/env node
/** Fixed-seed POS / RNG / draw timing baselines. Failures print and exit 1. */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { defaultSettings, drawOne, indexLexicon, mulberry32 } from "../web/engine.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(readFileSync(join(ROOT, "web/lexicon.json"), "utf8"));
const lex = indexLexicon(data);
const settings = defaultSettings(data);

let failed = 0;
function ok(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}${detail ? "\n  " + detail : ""}`);
  }
}

const GOLD = {
  // 2026-11-28 第二次：黑洞、博麗神社、綾波泳池、紅魔館書庫補上場地互斥（以前是場地格裡唯四沒有的），互斥索引跟著變、候選池位移：seed 1、42、999 換牌，亂數次數各少 1。仍是 1girl solo，沒有男生或人類陰莖。同日引擎改「池裡沒互斥的牌不佔格」只影響有釘牌的抽法：用舊詞庫跑新引擎，五張、矩陣、supplement 都沒變。
  // 2026-11-28：陰道塞物改成一個女生就成立（以前要一男一女），單人女的性愛體位池多一張。seed 1 spread ass → folded、seed 42 vibrator under panties → spread toes、seed 999 prolapse → inflation；亂數次數不變，仍是 1girl solo、沒有男生。
  // 2026-11-27 第二次：tagcomplete 那批 1065 張（.planning/tac-1127，Opus 分類、Grok 第二輪審查）進池，五張全換、亂數次數跟著變。仍是 1girl solo，沒有男生或陰莖。
  // 2026-11-27：專案主指定 imminent netorare、before netorare 進誘惑・情境那一格：seed 42 的 heart in heart hands → kissing hand、seed 999 的 necrophilia → electrostimulation，RNG 次數沒變。仍是 1girl solo，沒有男生。
  // 2026-11-26：專案主的模型認得清單、alltags 剩下的一般字、版面外框畫材共 1704 字和 87 張別名卡進池（.planning/tags-1126、1126b、1126c，Grok 十三批、Opus 驗收），五張全換。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-24 第四輪驗收（Opus）：早晨／夜晚、室內外規則補上新字，戶外也擲傢俱格，五張全換。仍是 1girl solo，沒有 1boy、沒有陰莖。
  // 2026-10-24 Grok 建議池 558 張（Opus 驗收）：候選池變大，亂數順序跟著變，五張全換。仍是 1girl solo，沒有 1boy、沒有陰莖。
  // 2026-10-24 第四輪合併：新增 468 張場景、衣服、特徵與姿勢卡，候選池位移。
  // 重新檢查五張 POS／人數後更新金標與 RNG；同輪也更新 supplement 的 30 列（見討論區）。
  // 2026-09-26：詞庫加進背景、用色、打光、畫面特效、構圖共 47 個字，場地前面多了一格
  // 「背景」（現代、沒有活動時 12% 改用素色／圖樣背景），env 的候選池也跟著變大 ——
  // 五張全部換過一次。見 merge_lexicon.extra_look_tags 與 engine 的 BACKGROUND_CHANCE。
  // 2026-09-27：精液類改成必須有男性。預設是單人女性，這些字離開性愛與走光的候選池，
  // 池子變小，同一顆亂數落到別的字。seed 100 是誘惑，池子沒變。五張都沒有陰莖或精液。
  // 2026-09-27 第二次：加 30 個色情字。單人女性能進池的（側乳、連身襪、乳貼、破損過膝襪、
  // 潮吹的愛液、觸手、肛塞這類）讓候選池變大，五張都換過。要一男一女的字沒有進這五張。
  // 2026-09-28：鳥瞰、貼地仰視進鏡頭池（誘惑、走光、性愛都進）。用過的保險套從三檔收成只有性愛，
  // 誘惑和走光的衣服池少一個字。要一男一女的粗暴類不進單人女性的池。五張仍是 1girl solo，
  // 沒有陰莖或粗暴。seed 42 不再出現 hand in panties，是鏡頭池和衣服池挪動了亂數，不是那個洞補上了。
  // 2026-09-28 第二次：現代、三檔都進的新衣服進了單人女性的衣服池（過膝靴、太陽眼鏡、髮帶這類）。
  // 女巫帽是中世紀／維多利亞，廚師職業預設不抽，這兩條不進預設池。五張仍是單人女性、沒有男生。
  // seed 1 抽到過膝靴。seed 100 變成 solo focus，是因為這張有 crowd，人只有一個時本來就會加。
  // 2026-09-28 第三次：舉手、走路、跑步、跳躍、四種髮型，以及瑪麗珍鞋、及膝靴、格裙進了單人女性的池。
  // 立乳不進誘惑。內射受孕和抓手腕要一男一女，不進這五張。五張仍是 1girl solo。
  // seed 100 抽到格裙。seed 2026 抽到內彎鬢髮。seed 100 這次沒有 crowd，所以是 solo 不是 solo focus。
  // 2026-09-28 第四次：第三輪 22 個新字進了單人女性的池。抓頭髮本來就在詞庫，沒有再加一筆。
  // 五張仍是 1girl solo，沒有男生。seed 999 抽到踮腳，連帶站著。seed 2026 抽到咧嘴笑。
  // 2026-09-28 第五次：loli 離開候選池（NEVER_DRAW，shota 一起，釘選也拿掉）。
  // 沒有水的濕、雪配泳衣、騎車配走跑跳、跳水配走跑劈腿、漂浮配走跑、被褥配直立、
  // 全身動作配半身構圖、沒有怪物的獠牙，這些組合不再成立。現代外套不再吃時代加權，
  // 聚光燈不再吃打光的時代加權。基本負面詞多了 loli, child, aged down，drawOne 不回傳
  // negative，這五張的 POS 不含那一串。五張仍是 1girl solo，沒有男生。
  // 2026-09-28 第六次：身體格不再均權。站立劈腿權重 1、踮腳 60、走跑跳各 50，其餘 300。
  // 站立劈腿在唯一合法時權重救不了，再按種子擋掉三成。五張仍是 1girl solo，沒有男生。
  // 2026-09-28 第七次：立乳、穴口滴精離開候選池。抓手腕改成 holding another's wrist，
  // 要一男一女，不進這五張。池子變小，牌序位移。五張仍是 1girl solo，沒有男生。seed 100 沒變。
  // 2026-09-29 第三次：沒釘場所的性愛不再只用私密場地，場地權重改成 1:1。
  // 這張是性愛，浴室換成咖啡廳，後面的傢俱和光線跟著換。仍是 1girl solo。
  // 2026-10-05 第四次：CSV 缺的現役詞進池。這張仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-05 第五次：第二輪 149 個現役詞進池。這張抽到海豚短褲、換裝，仍是 1girl solo。
  // 2026-10-05 第六次：第三輪 104 個現役詞進池。這張抽到卷髮、腕銬、筆電，仍是 1girl solo。
  // 2026-10-06：第四輪、地點與第五輪進池。這張換成發光頭髮、鼻血、洋裝、山。仍是 1girl solo。
  // 2026-10-06 第六輪：CSV 119 個現役詞進池（袖長、蝴蝶結、緞帶、花、獸耳這些）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09：胸部互動 118 個現役詞進池。這張換成裸體、眼罩、球場。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09 第二次：第三、四輪 38 個現役詞進池。這張換成衝浪衣、百褶裙、隔衣自慰、太空船。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-12：Grok 的角色追加、一般標籤、焦點共 648 個字進池（Opus 驗收時修了時代、室內外、日夜、眼睛出框）。這張換成裙裡短褲、自慰、泳池梯、柳橙。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-14：WAI v17 實測後，Danbooru 併掉的舊名和替代字加成同中文名的卡（scripts/alt_names.json；Grok 逐組實測後留 22 組，其中 7 組只留新名），池子變大；截肢補動作、上衣補下著在收尾後再補一次。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-16：細肩帶背心算上衣，拉吊帶背心沒穿著它就不進池，池子變小、亂數落到別的牌。仍是 1girl solo。
  // 2026-10-23：摔角、觀眾、公開場合 28 個字進池。這張換成鉛筆裙、伊莉莎白塔。仍是 1girl solo，動物陰莖不是男生。
  // 2026-10-23 第二輪：主人指定加回 12 個字、族裔這批進池，六招進 FIGHT_PLACE。這張換成戰鬥架勢、大自然；背景有人群，所以是 solo focus。仍是 1girl，沒有男生或人類陰莖。
  // 2026-10-24 第三輪：口塞、衣外繩縛、綁法、俘虜進池。人群離開，回到 solo；蠟刑換成被撞見，天空換成雪。仍是 1girl，沒有男生或人類陰莖。
  // 2026-10-26 第二次：57 個日常物品（尺、捲尺、文具、工具、梳妝、電器）進環境池，亂數位移。這張換成鄉間、陰天、啤酒節。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第三次：衣服 1402 張進池（作品制服只在釘了才出現），花紋前綴跟顏色一樣不再吃時代加權。這張換成多帶比基尼下身、雙面外套、羽毛袖、楓葉。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第四次：脫下、圍在腰上、衣服底下的狀態不再帶出那件衣服；裙式比基尼不再帶出連身比基尼。羽毛袖換成星座印花。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第五次：環境 866 張進池（審查遮蓋不收；作品專屬、版面、政治符號、血腥、泛用大標籤只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第六次：姿勢、特徵、主題 628 張進池（raimon 進詞庫後封鎖；作品、版面、血腥、泛用大標籤、整張改寫只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第七次：品質與 54.csv 共 110 張進池（9 個未成年保護字封鎖；noose、self-harm 不收）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-01：260 個新字進池。這張換成冬制服、高叉內褲、橡實。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-29 第三次：附帶照 Danbooru 共現改完（不相關的不帶、騎乘位類改帶跨坐、只為佔格的改成保留格），室內室外都行的場地照 Danbooru 比例擲；候選池位移、亂數次數跟著變，仍是 1girl solo，沒有男生或陰莖
  1: {
    rng: 3358,
    pos: "1girl, solo, pixie cut, orange eyes, light blue hair, folded hair, large breasts, prosthesis, single blush sticker, blush stickers, blood on breasts, high heel sandals, sandals, bridal garter, white trim, strapless dress, dress, strapless, female masturbation, seiza, through screen, facing ahead, >o<, covering face, public restroom, indoors, morning, wall lamp, kagami mochi, hexagram, nsfw, explicit, masterpiece, best quality, amazing quality",
  },
  // 2026-09-29：路人進了環境池，同一顆亂數落到別的環境字，後面的姿勢跟著換。
  // seed 42 少了束縛和手銬（手銬是束縛之後才拉的），多了咬唇。seed 100 花瓣換成剪影。
  // seed 1、999、2026 的落點沒變。百合、多女、多男、乳貼、運動服不消耗主亂數。
  // 2026-09-29 第二次：浴場在收尾多擲一次毛巾。包、瓶底眼鏡、保險套、玩具、獠牙走另一條亂數。
  // 2026-09-29 第三次：這張是性愛。場地從道場換成巴士車廂，後面的字跟著換。仍是 1girl solo。
  // 2026-10-05 第四次：布料和領口進了衣服池。仍是 1girl solo，沒有男生。
  // 2026-10-05 第五次：全身塗裝、澡堂。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-05 第六次：單眼眼罩、肚臍穿環、性愛機器。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06：第四輪、地點與第五輪進池。這張換成自由女神、超級英雄裝、拉鍊。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06 第六輪：CSV 119 個現役詞進池（袖長、蝴蝶結、緞帶、花、獸耳這些）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06：花紋衣服拿掉、駕駛員服換成機甲駕駛服。衣服池少一個疊層，這張換成破襯衫、藍內褲、屈膝禮。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09：胸部互動 118 個現役詞進池。這張換成羽毛翅膀、紫洋裝、指交、晴空塔。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09 第二次：第三、四輪 38 個現役詞進池。這張換成大量泌乳、觸手夾乳、玄關。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09 第四次：正常場景不再自己補手的構圖母題（HAND_MOTIF）。這張只有觸手夾乳換成乳頭牽繩。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-12：Grok 的角色追加、一般標籤、焦點共 648 個字進池（Opus 驗收時修了時代、室內外、日夜、眼睛出框）。這張換成瞇眼笑、哥德風、自由女神。瞇眼笑是閉眼，沒有視線。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-14：WAI v17 實測後，Danbooru 併掉的舊名和替代字加成同中文名的卡（scripts/alt_names.json；Grok 逐組實測後留 22 組，其中 7 組只留新名），池子變大；截肢補動作、上衣補下著在收尾後再補一次。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-16：細肩帶背心算上衣，拉吊帶背心沒穿著它就不進池，池子變小、亂數落到別的牌。仍是 1girl solo。
  // 2026-10-23：摔角、觀眾、公開場合 28 個字進池。這張換成藍帽、地鐵站。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23 第二輪：主人指定加回 12 個字、族裔這批進池，六招進 FIGHT_PLACE。這張換成籃球服、天堂。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-24 第三輪：口塞、衣外繩縛、綁法、俘虜進池。這張多了性玩具、拉珠，披薩換成月餅。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第二次：57 個日常物品（尺、捲尺、文具、工具、梳妝、電器）進環境池，亂數位移。這張換成駕駛艙、長椅。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第三次：衣服 1402 張進池，花紋前綴降權。駕駛艙、長椅、產卵留著，衣服換成襯衫、丹寧短褲、王子服。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第四次：衣服狀態不再把那件衣服穿回去。這張換成夢可愛、踢腿、飛機。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第五次：環境 866 張進池（審查遮蓋不收；作品專屬、版面、政治符號、血腥、泛用大標籤只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第六次：姿勢、特徵、主題 628 張進池（raimon 進詞庫後封鎖；作品、版面、血腥、泛用大標籤、整張改寫只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第七次：品質與 54.csv 共 110 張進池（9 個未成年保護字封鎖；noose、self-harm 不收）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-01：260 個新字進池。澡堂、狼換成道場、畫架。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-29 第三次：附帶照 Danbooru 共現改完（不相關的不帶、騎乘位類改帶跨坐、只為佔格的改成保留格），室內室外都行的場地照 Danbooru 比例擲；候選池位移、亂數次數跟著變，仍是 1girl solo，沒有男生或陰莖
  42: {
    rng: 3282,
    pos: "1girl, solo, very short hair, yellow eyes, pink hair, snake hair, medium breasts, hair flower, fake mustache, webbed hands, dolphin shorts, shorts, halter shirt, shirt, strawberry print panties, print panties, panties, waist apron, female masturbation, on back, profile, looking at mirror, :x, interspecies, window, indoors, twilight, city lights, happy new year, new year, chimera, nsfw, explicit, masterpiece, best quality, amazing quality",
  },
  // 2026-10-05 第五次：女僕圍裙是布料疊層，不占連身裙。仍是 1girl solo。
  // 2026-10-05 第六次：爆炸頭跟長裙、探頭偷看。仍是 1girl solo。
  // 2026-10-06：第四輪、地點與第五輪進池。這張換成巫女、逛街、都市風景。仍是 1girl solo。
  // 2026-10-06 第二次：購物的場地補上店家。這張仍是逛街，都市風景換成市集攤。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06 第六輪：CSV 119 個現役詞進池（袖長、蝴蝶結、緞帶、花、獸耳這些）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09：胸部互動 118 個現役詞進池。這張抽到搧胸，背景有人群，所以是 solo focus 不是 solo。沒有男生或人類陰莖。
  // 2026-10-09 第二次：第三、四輪 38 個現役詞進池。這張沒有人群，回到 solo。沒有男生或人類陰莖。
  // 2026-10-09 第四次：正常場景不再自己補手的構圖母題（HAND_MOTIF）。這張只有一個字變：掙扎換成抬腿。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-12：Grok 的角色追加、一般標籤、焦點共 648 個字進池（Opus 驗收時修了時代、室內外、日夜、眼睛出框）。這張換成吃東西、端著托盤、帳篷。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-14：WAI v17 實測後，Danbooru 併掉的舊名和替代字加成同中文名的卡（scripts/alt_names.json；Grok 逐組實測後留 22 組，其中 7 組只留新名），池子變大；截肢補動作、上衣補下著在收尾後再補一次。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23：摔角、觀眾、公開場合 28 個字進池。這張換成高領背心、下廚。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23 驗收：觀眾、擁擠進 CROWD_TAGS（私密場地不放），廚房的場景池少兩張，後面落點挪一格：
  // lifted by self、tray 換成 holding bottle、麵。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23 第二輪：主人指定加回 12 個字、族裔這批進池，六招進 FIGHT_PLACE。這張換成韓服、托胸。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-24 第三輪：口塞、衣外繩縛、綁法、俘虜進池。頭髮焦點換成眼睛焦點，噴火換成花束。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26：測量、抱人（一般牌）、量陰莖進池，候選池變大、亂數位移。這張換成滑雪、雪山。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第二次：57 個日常物品（尺、捲尺、文具、工具、梳妝、電器）進環境池，亂數位移。只有最後的米飯碗換成景深。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第三次：衣服 1402 張進池，花紋前綴降權。滑雪和雪山留著，衣服換成裙下短褲、黑抹胸、雙面大衣。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第四次：衣服狀態不再把那件衣服穿回去。滑雪和雪山留著，上衣換成格紋襯衫、連帽運動外套。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第五次：環境 866 張進池（審查遮蓋不收；作品專屬、版面、政治符號、血腥、泛用大標籤只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第六次：姿勢、特徵、主題 628 張進池（raimon 進詞庫後封鎖；作品、版面、血腥、泛用大標籤、整張改寫只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第七次：品質與 54.csv 共 110 張進池（9 個未成年保護字封鎖；noose、self-harm 不收）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-01：260 個新字進池。這張換成滑雪、雪山、脫下的裙子。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-29：附帶照 Danbooru 共現審過（scripts/implies_review.json），淋浴 → 淋浴間改成只管規則、不出字：拿掉 shower (place)，亂數次數不變（規則沒動，只是少寫一個字）。
  // 2026-11-29 第三次：附帶照 Danbooru 共現改完（不相關的不帶、騎乘位類改帶跨坐、只為佔格的改成保留格），室內室外都行的場地照 Danbooru 比例擲；候選池位移、亂數次數跟著變，仍是 1girl solo，沒有男生或陰莖
  100: {
    rng: 3411,
    pos: "1girl, solo, medium hair, grey eyes, aqua hair, hair vines, large breasts, freckles, asymmetrical bangs, very sweaty, sweat, bathrobe, glasses, stud earrings, earrings, showering, indian style, twitter strip game (meme), looking to the side, shy, holding detached head, indoors, shower (place), twilight, light rays, tuna, mitsudomoe (shape), nsfw, explicit, masterpiece, best quality, amazing quality",
  },
  // 2026-09-29 第三次：這張是性愛。淋浴間換成海邊，衣服和光線跟著換。仍是 1girl solo。
  // 2026-10-04（9a087a5）：帶衣物名的姿勢（hand in panties 這類）在候選階段就要先有對的衣服，
  // 性愛的姿勢池變小，同一顆亂數落點挪一格：moaning 換成 clenched teeth，RNG 次數不變。
  // 2026-10-05：56 個現役詞進池。單人女性能進的是鏡頭、表情、破衣、露背、膚況、
  // 地牢和牢房這類；要男生或只在多元模式抽的種族不進這五張。五張仍是 1girl solo，
  // 沒有男生或陰莖。seed 999 抽到地牢。
  // 2026-10-05 第四次：獸莖不拉男生、也不暗示人類陰莖。這張仍是 1girl solo。
  // 2026-10-05 第五次：乳環帶出穿洞，異種族不拉獸姦、也不拉男生。產卵不用手。仍是 1girl solo。
  // 2026-10-05 第六次：油頭後梳佔髮型格，咬痕、褲裝、計程車。仍是 1girl solo。
  // 2026-10-06：第四輪、地點與第五輪進池。這張換成後台、武士刀、地藏。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06 第六輪：CSV 119 個現役詞進池（袖長、蝴蝶結、緞帶、花、獸耳這些）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09：胸部互動 118 個現役詞進池。這張抽到舔自己乳頭。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09 第二次：第三、四輪 38 個現役詞進池。這張換成花店、坐在物件上。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-12：Grok 的角色追加、一般標籤、焦點共 648 個字進池（Opus 驗收時修了時代、室內外、日夜、眼睛出框）。這張換成泳裝、耳麥、艾菲爾鐵塔、花卉焦點。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-14：WAI v17 實測後，Danbooru 併掉的舊名和替代字加成同中文名的卡（scripts/alt_names.json；Grok 逐組實測後留 22 組，其中 7 組只留新名），池子變大；截肢補動作、上衣補下著在收尾後再補一次。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23：摔角、觀眾、公開場合 28 個字進池。這張換成連身襪、實驗室。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23 第二輪：主人指定加回 12 個字、族裔這批進池，六招進 FIGHT_PLACE。這張換成條紋衫、踢腿、房子。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-24 第三輪：口塞、衣外繩縛、綁法、俘虜進池。運動短褲換成裙裡短褲，點乳頭換成肚臍插入。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第二次：57 個日常物品（尺、捲尺、文具、工具、梳妝、電器）進環境池，亂數位移。這張換成運河、黃昏。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第三次：衣服 1402 張進池，花紋前綴降權。運河留著，衣服換成運動緊身衣、蕾絲邊過膝襪、繩式胸罩。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第四次：衣服狀態不再把那件衣服穿回去。運河留著，過膝襪換成紅色褲襪、女僕裝。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第五次：環境 866 張進池（審查遮蓋不收；作品專屬、版面、政治符號、血腥、泛用大標籤只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第六次：姿勢、特徵、主題 628 張進池（raimon 進詞庫後封鎖；作品、版面、血腥、泛用大標籤、整張改寫只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第七次：品質與 54.csv 共 110 張進池（9 個未成年保護字封鎖；noose、self-harm 不收）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-01：260 個新字進池。這張換成酒吧、往前看。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-29 第三次：附帶照 Danbooru 共現改完（不相關的不帶、騎乘位類改帶跨坐、只為佔格的改成保留格），室內室外都行的場地照 Danbooru 比例擲；候選池位移、亂數次數跟著變，仍是 1girl solo，沒有男生或陰莖
  999: {
    rng: 3348,
    pos: "1girl, solo, long hair, glowing eyes, light blue hair, afro, small breasts, tan, tweaking own nipple, multicolored nails, nude, frilled gloves, gloves, two-tone headwear, butterfly brooch, brooch, bag, nipple rings, piercing, masturbation, arm at side, full body, looking at mirror, :d, bouncing ass, beach, outdoors, dusk, different shadow, motion lines, hatsumoude, nsfw, explicit, masterpiece, best quality, amazing quality",
  },
  // 2026-09-23：走光補抽改成「所有成立的走光動作同一池、衣服吻合的權重 10」之後，
  // 這張的走光動作從 exhibitionism 換成 cameltoe（她穿 thong，吻合），場景跟著換。
  // 見 test_clothing_reachability.mjs 的走光段落與討論區同日那輪。
  // 2026-10-05 第四次：looking away 不收回。視線格抽到的是 averting eyes。仍是 1girl solo。
  // 2026-10-05 第五次：萬聖節服裝、迷你女孩。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-05 第六次：裸外套、滑落肩帶。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06：第四輪、地點與第五輪進池。這張換成公園、下雨、走開帶出走路。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06 第二次：畫畫可以在女僕咖啡廳。這張從公園換成女僕咖啡廳和咖啡廳。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-06 第六輪：CSV 119 個現役詞進池（袖長、蝴蝶結、緞帶、花、獸耳這些）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09：胸部互動 118 個現役詞進池。這張換成辦公室、解開的襯衫。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-09 第二次：第三、四輪 38 個現役詞進池。這張換成粉紅胸罩、手探胸罩、教室。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-12：Grok 的角色追加、一般標籤、焦點共 648 個字進池（Opus 驗收時修了時代、室內外、日夜、眼睛出框）。這張換成釣魚、泳池。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-14：WAI v17 實測後，Danbooru 併掉的舊名和替代字加成同中文名的卡（scripts/alt_names.json；Grok 逐組實測後留 22 組，其中 7 組只留新名），池子變大；截肢補動作、上衣補下著在收尾後再補一次。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-16：細肩帶背心算上衣，拉吊帶背心沒穿著它就不進池，池子變小、亂數落到別的牌。仍是 1girl solo。
  // 2026-10-23：摔角、觀眾、公開場合 28 個字進池。這張換成直播、泳池梯。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-23 第二輪：主人指定加回 12 個字、族裔這批進池，六招進 FIGHT_PLACE。這張換成連身泳裝、旋轉木馬。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-24 第三輪：口塞、衣外繩縛、綁法、俘虜進池。披薩換成啤酒杯。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26：測量、抱人（一般牌）、量陰莖進池，候選池變大、亂數位移。這張換成韓服、拍照、女僕咖啡廳。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第三次：衣服 1402 張進池，花紋前綴降權。這張換成開襟帽衫、透視裙、教堂。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第四次：衣服狀態不再把那件衣服穿回去。這張換成捲起的褲子、白色水手領、道場。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-10-26 第五次：環境 866 張進池（審查遮蓋不收；作品專屬、版面、政治符號、血腥、泛用大標籤只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第六次：姿勢、特徵、主題 628 張進池（raimon 進詞庫後封鎖；作品、版面、血腥、泛用大標籤、整張改寫只在釘了才出現）。仍是 1girl solo，沒有男生或人類陰莖。動物陰莖留在性愛檔。
  // 2026-10-26 第七次：品質與 54.csv 共 110 張進池（9 個未成年保護字封鎖；noose、self-harm 不收）。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-01：260 個新字進池。這張換成贅肉、保齡球館。仍是 1girl solo，沒有男生或人類陰莖。
  // 2026-11-29 第三次：附帶照 Danbooru 共現改完（不相關的不帶、騎乘位類改帶跨坐、只為佔格的改成保留格），室內室外都行的場地照 Danbooru 比例擲；候選池位移、亂數次數跟著變，仍是 1girl solo，沒有男生或陰莖
  2026: {
    rng: 3343,
    pos: "1girl, solo, bob cut, purple eyes, pink hair, two side up, medium breasts, turn pale, dog tail, tail, deep wound, injury, unitard, ainu clothes, blue sports bra, sports bra, zebra print, animal print, juliet sleeves, long sleeves, puffy sleeves, weightlifting, outstretched arm, over shoulder, upturned eyes, sad smile, pantyhose pull, school gym, indoors, day, screen light, crest, radio antenna, nsfw, explicit, masterpiece, best quality, amazing quality",
  },
};

function drawCounted(seed, opts) {
  let n = 0;
  const base = mulberry32(seed);
  const rand = () => {
    n += 1;
    return base();
  };
  const drawn = drawOne(lex, settings, new Set(), new Set(), rand, seed, opts);
  return { n, pos: drawn.positive, drawn };
}

for (const seed of Object.keys(GOLD).map(Number)) {
  const a = drawCounted(seed);
  const b = drawCounted(seed);
  ok(`seed ${seed} POS matches baseline`, a.pos === GOLD[seed].pos, a.pos);
  ok(`seed ${seed} RNG count matches baseline`, a.n === GOLD[seed].rng, String(a.n));
  ok(`seed ${seed} is deterministic`, a.pos === b.pos && a.n === b.n);
}

{
  const times = [];
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    drawOne(lex, settings, new Set(), new Set(), mulberry32(i), i);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const p95 = times[Math.floor(times.length * 0.95)];
  ok("drawOne median under 80ms", median < 80, `median=${median.toFixed(2)} p95=${p95.toFixed(2)}`);
  const t0 = performance.now();
  for (let i = 0; i < 100; i += 1) {
    drawOne(lex, settings, new Set(), new Set(), mulberry32(1000 + i), 1000 + i);
  }
  const batch = performance.now() - t0;
  ok("100 draws under 8s", batch < 8000, `batch100=${batch.toFixed(1)}ms`);
  console.log(`perf drawOne median=${median.toFixed(2)}ms p95=${p95.toFixed(2)}ms batch100=${batch.toFixed(1)}ms`);
}


// --- 情境矩陣的指紋 ---------------------------------------------------------
// 上面那五個金標只鎖住「預設設定」這一條路徑。要證明「這次只是把 allow() 裡的
// 判斷式重排、行為完全沒動」，一條路徑不夠 —— 重排會不會改變結果，要看的是
// 各種情境下每一張圖的每一個 byte。
//
// 不把四千條 POS 寫進檔案（那會讓這支測試變成一本字典）。改成把整個矩陣雜湊成
// 一個指紋：只要任何一張圖的 POS 或 NEG 差一個 byte，指紋就變。
//
// 這條守衛的用法跟金標一樣：真的要改抽取行為時，它會紅，那時候人要看過差異、
// 確認那是想要的改變，再把新指紋寫回來。它抓的是「以為自己沒改到東西」。
const MATRIX_CONTEXTS = [
  {},
  { sceneMode: "weird", lockScene: false },
  { sceneMode: "diverse" },
  { heats: ["sex"] },
  { heats: ["activity"] },
  { heats: ["tease"] },
  { eras: ["edo"] },
  { eras: ["victorian"] },
  { eras: ["ancient_greece"] },
  { drawJob: true },
  { girl: false, boy: true },
  { girl: true, boy: true },
];
const MATRIX_SEEDS = 200;
// 8d903972 是重排 allow() 之前算的，重排之後一模一樣。
// 2026-09-23 刻意改了抽取行為，換成 31cc5db8。改之前逐張比對過 2405 張：
//   不同的 41 張 = 1 張走光（補抽改成同一池）+ 40 張性愛；
//   只把 rules/clothing.js 換回舊版時，只剩那 1 張走光不同，
//   其餘 203 張性愛／2001 張誘惑／200 張活動逐字相同。
// 那 40 張性愛是 sports bra lift（原本任何胸罩都算）和 downblouse（原本只認 blouse）
// 兩個衣服條件修正後，allow() 過濾出的候選池大小變了，同一個亂數挑到不同位置 ——
// 這 40 張裡一次都沒出現那兩個字本身。
// 2026-09-23 第二次：現代的鞋子與布料不再吃時代專屬加權（sneakers 47%→、latex 53%→），
// 換成 2d85ba0f，seed 100／999／2026 跟著換。逐張比過 2405 張：不同 1570 張，全部是現代；
// 古代 0 張不同。對照組 —— 同一份新引擎只把 MODERN_PLAIN_SLOTS 清空 —— 2405 張逐字相同，
// 所以差異 100% 來自這一條。其中 184 張新舊都沒有鞋子／布料的字：衣服補抽時整個候選池的
// 總權重變了，同一個亂數落在別件衣服上，後面整張岔開。
// 2026-09-26：詞庫加進背景／用色／打光／畫面特效／構圖 47 個字，場地前面多一格「背景」，
// 純色背景擋掉天空、天氣、景物與場景光。env 的候選池變大、RNG 呼叫次數跟著變。
// 背景格不走有專屬場地的職業、運動、泡澡游泳（test_engine「sex+pin firefighter always has a
// place」抓到的），那些情境不再擲背景那一顆骰子，所以矩陣裡的職業／運動情境跟著岔開，換成 4e0df84a。
// 新規則另外用 2000 張隨機＋各種釘選掃過：背景配場地／室內外／時段／天空／場景光 0、
// 室內落葉 0、夜晚陽光 0、同時兩個畫面特效 0。
// 2026-09-26 第二次：no humans／scenery／solo focus／people 進詞庫（只能釘），人群不進私人場地；
// 候選池多了被擋掉的字，同一顆亂數落點岔開，換成 b71e9966。
// 2026-09-27：精液類必須有男性才進池，四人性愛補上 foursome，雙手被佔的姿勢不再配手交。
// 單人女性的性愛／走光池變小；男性和兩邊都開的情境多了新字。指紋換成 a6b607a5。
// 2026-09-27 第二次：30 個色情字。單人女性能進的池子變大，男女都開的情境多了對象是女生的字。
// 只開男生的 200 張逐字沒變（b5ceecd7）。五張預設金標都仍是 1girl solo，沒有陰莖或精液。
// 指紋換成 98f71f39。
// 2026-09-28：鳥瞰與貼地仰視進鏡頭池（三檔都進），誘惑的鏡頭洗牌跟著變。
// 用過的保險套從三檔收成只有性愛，誘惑和走光的衣服池少一個字。
// 要一男一女的粗暴類在單人女性的池裡過不了 allow()，不進這條矩陣的抽取。
// 五張預設金標仍是 1girl solo，沒有陰莖或粗暴。指紋 98f71f39 → 9438e336。
// 2026-09-28 第二次：現代、三檔都進的新衣服進了單人女性的衣服池。
// 女巫帽不在現代，廚師職業預設關閉，這兩條自己不動預設矩陣。
// 開職業的那一格會抽到廚師。指紋 9438e336 → a578a1ef。
// 2026-09-28 第三次：舉手、走路、跑步、跳躍和四種髮型，以及瑪麗珍鞋、及膝靴、格裙進了單人女性的池。
// 立乳不進誘惑。未釘選的走路／跑步／跳躍在性愛熱度直接略過。
// 內射受孕、抓手腕要一男一女，女生單人的性愛抽不到；穴口滴精只要求女生，進得了。
// 指紋 a578a1ef → 9252d4cb。
// 2026-09-28 第四次：第三輪 22 個新字進池。抓頭髮本來是三檔的特徵，改成只有性愛、
// 要一男一女的姿勢，沒有另加同名的第二筆。單人女性的五張因此換過。
// 未釘選的站立劈腿在性愛直接略過。踮腳在性愛仍可抽。股縫和掩私處不進誘惑。
// 按住頭、抓頭髮要一男一女。指紋 9252d4cb → fff3a5d4。
// 2026-09-28 第五次：loli 離開候選池，亂數落點跟著挪。品質規則再改一次池子：
// 沒有水的濕拿掉、雪不配泳衣、騎車擋走跑跳、跳水擋走跑劈腿、漂浮擋走跑、
// 被褥擋直立、全身動作不配半身構圖、獠牙要先有怪物。現代外套從權重 30／20
// 降到普通衣服的 4／2，聚光燈從打光時代階的 4 降到 1。基本負面詞加了
// loli, child, aged down，drawOne 不回傳 negative，指紋不含那一串。
// 指紋 fff3a5d4 → a188bd33。
// 2026-09-28 第六次：身體格的站立劈腿、踮腳、走路、跑步、跳躍降權。
// 站立劈腿在它是唯一合法姿勢時還會被抽到，所以再按種子擋掉三成。
// 指紋 a188bd33 → 0cd7db41。
// 2026-09-28 第七次：立乳和穴口滴精離開池。抓手腕改成 holding another's wrist，
// 單人女性抽不到。指紋 0cd7db41 → aa8c9d3f。
// 2026-09-29：路人進環境池，所以環境格和它後面的姿勢會換。
// 釘了室內或室外時場地改成平權，兩邊都能畫的場地不再補上相反的那一側。
// 沒釘的預設路徑裡，seed 1、999、2026 逐字沒變。
// 另開亂數補的字（百合、多女、多男、露胸時的乳貼、有運動場合的運動服）
// 只在補中的那張多一個字。2400 張沒有矛盾，也沒有藏在衣服裡的乳貼、
// 沒有運動場合的運動服、帶男生的百合。指紋 aa8c9d3f → 276690ea。
// 2026-09-29 第二次：包、手提包、瓶底眼鏡、保險套、性玩具、浴場毛巾、
// 露肩裝的裸肩、連帽的戴上兜帽、怪物的獠牙。另開亂數的沒中不改牌；
// 浴場多擲的毛巾、以及露肩／連帽那幾條，中了才多一個字。
// 2400 張矛盾 0。沒有男生的圖沒有保險套，日常沒有玩具，
// 用過的保險套不跟沒拆的疊，獠牙不長在普通人臉上。指紋 276690ea → 5421d490。
// 2026-09-29 第三次：沒釘場所的性愛改走跟誘惑同一池場地，權重 1:1。
// 變的是性愛那 200 張，加上預設路徑裡抽到性愛的種子。
// 誘惑的 seed 100、走光的 seed 2026 逐字沒變。2400 張矛盾 0。
// 指紋 5421d490 → fc11fc00。
// 2026-10-04（9a087a5）：needsClothingDependency —— 帶衣物名的姿勢（hand in panties）和
// adjusting clothes／clothes tug／clothed sex 這類在 allow() 就要求身上有對的衣服，
// 不再等事後清理。逐張比過 2400 張：只有性愛那 200 張裡的 74 張不同，其他 11 種情境
// 2200 張逐字相同。改前 6 張是「沒穿內褲卻 hand in panties」，改後 0 張；其餘是姿勢池
// 變小、同一顆亂數落到別的字。釘選這 6 個字照舊保留（各 400 次全在）。指紋 fc11fc00 → 8f0538b7。
// 2026-10-05：56 個現役詞進池。鏡頭、表情、破衣和全年齡場地男女都會抽到，
// 所以只開男生的情境也換了。五張預設金標仍是 1girl solo。指紋 8f0538b7 → 5a7b89fd。
// 2026-10-05 第二次：貞操帶擋住要打開下體的動作，四肢截斷擋住手套、袖子、腕環和分腿棍。
// 單人沒有手，拳交不進；有第二個人時拳交留著。口交、乳交、手交仍可跟貞操帶同時在。
// 五張預設金標的句子和亂數次數沒變。2400 張裡只有性愛情境的 20 張不同，
// 舊圖或新圖都帶著貞操帶或四肢截斷。其餘 11 種情境逐字相同。指紋 5a7b89fd → 8a19b46f。
// 2026-10-05 第三次：單人四肢截斷如果自慰和拳交都不成立，就從機器、觸手、道具、產卵補一個。
// 貞操帶鎖著的不補。2400 張裡只有性愛情境的 seed 128 不同：多了 sex machine，少了 leash。
// 五張預設金標仍逐字相同。指紋 8a19b46f → 8a80bf64。
// 2026-10-05 第四次：CSV 缺的 149 個現役詞進池。looking away 是 2023-06 停用字，
// 不收回，視線仍用 averting eyes。毛皮大衣不帶出只有現代的 coat，維多利亞才抽得到。
// 獸莖、馬屌不拉男生，也不暗示人類陰莖。五張預設金標都換了，仍是 1girl solo，
// 沒有男生，也沒有人類陰莖。指紋 8a80bf64 → ddd31d28。
// 2026-10-05 第五次：第二輪 149 個現役詞進池。衣服、布料疊層、性愛配件和主題
// 會挪動各情境的牌序。五張預設金標仍是 1girl solo，沒有男生，也沒有人類陰莖。
// 指紋 ddd31d28 → 45e1207f。
// 同一次再收緊：衣服裡的泳裝不是那件泳裝，吊襪帶也不算蓋住它的外衣，
// 而且它跟只穿內衣互斥。五張預設金標逐字沒變。指紋 45e1207f → bc2a1e0e。
// 2026-10-05 第六次：第三輪 104 個現役詞進池。手勢、場所、髮型細節和性愛結果
// 會挪動各情境的牌序。運動服蓋住下半身，不再跟只穿內衣同時成立。
// 五張預設金標仍是 1girl solo，沒有男生，也沒有人類陰莖。
// 指紋 bc2a1e0e → 6b4fe788。
// 2026-10-06：第四輪 157 個、地點與第五輪 247 個現役詞進池。
// 江戶的木屐和草履留在鞋履的時代層。釘選澀谷不再收成城市。
// 王座補上維多利亞，王座廳才帶得動王座。
// 釘了雨又穿女僕裝時，對不上場地的活動會先拿掉，場地格才不會空。
// 五張預設金標仍是 1girl solo，沒有男生，也沒有人類陰莖。
// 指紋 6b4fe788 → 1e79e1bc。
// 2026-10-06 第二次：新場地補進它們本來該在的活動和職業清單。
// 購物能進店，吃飯能進飯廳和女僕咖啡廳，女僕裝能去咖啡廳，護士能去保健室。
// 沒有改權重。五張裡 seed 1、42、999 逐字沒變。seed 100 和 2026 換了場地，
// 仍是 1girl solo，沒有男生，也沒有人類陰莖。
// 指紋 1e79e1bc → 6ef42105。
// 2026-10-06 第三次：古中國時代訊號。游泳、涉水、漂浮、跳水、釣魚的場地加上池塘和河。
// 池塘是古中國、江戶、中世紀、維多利亞；河是古中國、江戶、中世紀。現代沒有這兩個場地。
// 歷史時代的性愛若身上沒有時代衣服，場地權重從 3:1 改回 14:1；已經穿上時代衣服的仍是 3:1。
// 招牌場地（城堡、東亞建築）仍不吃這次加權。
// 五張預設金標逐字沒變，仍是 1girl solo，沒有男生，也沒有人類陰莖。
// 指紋 6ef42105 → 929ae20d。
// 2026-10-06 第六輪：CSV 119 個現役詞。新的動物種類規則、袖長／瀏海／指甲色／翅膀各一格、
// 嘴叼物算口中物、手上拿著佔手勢格。指紋 929ae20d → bc0ae058。
// 2026-10-06：patterned clothing 停用且沒有後繼，拿掉。pilot suit 拆成三種衣服，
// 這一格換成 mecha pilot suit。種子 1、999 逐字沒變。42、100、2026 換了衣服，
// 仍是 1girl solo，沒有男生，也沒有人類陰莖。指紋 bc0ae058 → f55bf037。
// 2026-10-09：胸部互動 118 個現役詞進池。單人女性能進的是自己摸自己、隔衣、泌乳狀態這類；
// 要兩人、男生或三個人的不進這五張預設。五張仍沒有男生或人類陰莖。
// seed 100 因為背景人群變成 solo focus。指紋 f55bf037 → c9efb1fa。
// 2026-10-09 第二次：第三、四輪 38 個現役詞進池。五張仍是 1girl solo，沒有男生或人類陰莖。
// seed 100 這次沒有人群，回到 solo。指紋 c9efb1fa → 132b101b。
// 2026-10-09 第三次：協力性事這類 group 的人數。多個女生的標籤加上 2female；
// 排比胸、被胸包圍改成至少四個人。五張預設金標逐字沒變，仍是 1girl solo。
// 指紋 132b101b → 09132e6e。
// 2026-10-09 第四次：正常場景不再自己補影子手、巨手、一堆手、浮空手（HAND_MOTIF），姿勢池少四個字。
// 指紋 09132e6e → c64b8aed。
// 2026-10-10：兩人互動補 25 個字（並肩、面對面、靠肩、擊掌、同撐傘…），雙人以上的姿勢池變大。
// 指紋 c64b8aed → 614e0ef8。
// 2026-10-12：Grok 的 648 個字進池；Opus 驗收補上時代、室內外天空、日夜光源、眼睛出框、正常場景的非人五官。
// 同日再補：全裸字不接在要衣服的走光動作後、看手機不配要拿別的道具的活動、編髮環佔髮型格。指紋 614e0ef8 → 556b9a5f。
// 2026-10-14：舊名、替代字加成同中文名的卡（alt_names.json），截肢補動作、上衣補下著在收尾後再補一次。指紋 a68766ae → 0988bd1b。
// 2026-10-16：細肩帶背心算上衣（GARMENT_KEYS 加 camisole）：拉吊帶背心要穿著它才進池，穿著它也不再配比基尼的動作。指紋 0988bd1b → 75c293f7。
// 2026-10-23：摔角、觀眾、公開場合 28 個字進池。指紋 75c293f7 → 89eb4660。
// 2026-10-23 驗收：觀眾、擁擠照人群處理；公開自慰、公開綁縛不進私密場地；摔角、相撲、武術、綜合格鬥限場地（FIGHT_PLACE）；
// 加油歡呼帶彩球；摔角服、拳擊頭盔的父字不再被剝；武術也能在海邊練；打鬥類活動進 AWAKE_ACT（睡著不能打）。89eb4660 → 467c4554。
// 2026-10-23 第二輪：主人指定加回的 12 個字、族裔這批（東亞人、南亞人與舊名、印度服飾、中東建築、男女對打），六招進 FIGHT_PLACE。467c4554 → eb9023be。
// 2026-10-23 驗收：背摔、倒插也進摔角的場地（Grok 的建議）；八招不限時代，場地補上各時代的庭院、寺廟、戰場、競技場、城堡、酒館、街頭（HOLD_PLACE）。eb9023be → ac710745。
// 2026-10-24 第三輪：口塞、衣外繩縛、綁手臂、綁腿、綁軀幹、被俘、綁在椅子上、被鎖鏈拴住、囚犯、小陰莖羞辱、貞操鎖、籠子，加上口塞頭套的舊名。ac710745 → 2114a9ba。
// 2026-10-24 主人留下秒墮、被迫觀看。兩個都要男或要三人，五張單人女金標逐字沒變。2114a9ba → daf7568c。
// 2026-10-24 第四輪合併：新增 468 張卡，詞庫 4068 → 4536；engine 與既有規則未改。
// 候選池擴大，矩陣 2400 張指紋 daf7568c → 704bdc35。疑義詞 D/C 與未接規則見討論區。
// 2026-10-24 第四輪驗收（Opus）：早晨進白天、紅月／星座只在夜裡、新天空與戶外景物進室外表、版面類只在釘了才出現、
// 戶外也擲傢俱格（地上、長椅、鞦韆）。704bdc35 → fdc19d02。
// 同日：有顏色的皮鞋、靴子、涼鞋限定時代（江戶不再抽到黑皮鞋、白靴子）。fdc19d02 → cb8b5a38。
// 同日：Grok 建議池 558 張新字進候選池（版面、改寫角色的字只在釘了才出現）。cb8b5a38 → 73524ddc。
// 2026-10-26：測量、量陰莖、抱人進候選池（抱人從封鎖拿出來改成一般牌）；child、child carry 進詞庫但封鎖、不進池。73524ddc → 455f5403。
// 2026-10-26 第二次：57 個日常物品進環境池（拿在手上的佔 held_prop）。455f5403 → b8a442d6。
// 2026-10-26 第三次：衣服 1402 張進池，花紋前綴跟顏色一樣降權。新披風不進古希臘。單人女的情境沒有男生；性愛檔出現的陰莖都是動物陰莖。b8a442d6 → eaeec8a7。
// 2026-10-26 第四次：脫下、圍在腰上、衣服底下不再帶出那件衣服；裙式比基尼、比基尼上衣不再帶出連身比基尼；皮鞋不再帶出洋裝。單人女的情境沒有男生；性愛檔的陰莖都是動物陰莖。eaeec8a7 → 7a85ff77。
// 2026-10-26 第五次：環境 866 張進池。單人女的情境沒有男生；性愛檔出現的陰莖都是動物陰莖（另有一張馬陰莖）。7a85ff77 → 4d8d157e。
// 2026-10-26 第六次：姿勢、特徵、主題 628 張進池（raimon 封鎖）。單人女的情境沒有男生；性愛檔 9 張陰莖都是動物陰莖（馬陰莖 3、狗陰莖 2，都帶出動物陰莖）。4d8d157e → 95ca9f5d。
// 同日：衣服下穿比基尼、緊身衣、連身衣不再算穿著那件衣服（跟衣服下穿泳裝同一句）。五張單人女金標與 supplement 沒變。矩陣 95ca9f5d → 78a3c125。單人女的情境沒有男生；那 9 張仍是動物陰莖。
// 2026-10-26 第七次：品質與 54.csv 共 110 張進池（9 個未成年保護字封鎖；noose、self-harm 不收）。仍是 1girl solo，沒有男生或人類陰莖。 矩陣 78a3c125 → 6b42ebfb。單人女的情境沒有男生，沒有人類陰莖。
// 2026-10-31：加反拉手臂 arm held back（性愛、要一男一女、佔兩隻手臂）與 arm grab（grabbing another's arm 的舊名）。姿勢候選多兩張，矩陣 6b42ebfb → 6ce30a24；五張單人女金標沒變。
// 2026-11-01：260 個新字進池。洗浴時非白名單內衣先卸下，免得補救池把浴袍穿回去。五張單人女金標都換了，仍是 1girl solo，沒有男生或人類陰莖。矩陣 6ce30a24 → abf1e2a3。單人女情境沒有 1boy；掃到的 futanari 是既有標籤。
// 2026-11-26：性愛情境多 angry sex、awkward sex、acrobatic sex，multitasking 從環境（怪異母題）搬到性愛情境；都要一男一女，單人女情境碰不到。五張單人女金標沒變。矩陣 abf1e2a3 → bb0454b1。
// 2026-11-26 第二次：專案主的模型認得清單 716 字、alltags 剩下的一般字 945 字、版面外框畫材 43 字（扣掉不收的 2 字），加 87 張別名卡進池（scripts/sync_20261126_tags.py）。單人女十種情境 2000 張掃過沒有男生、陰莖（1815 張抽到新字）。矩陣 bb0454b1 → 6d812352；through screen 不再帶 screen、性愛不自己補會帶出 cooking 的做巧克力／烘焙，→ fa4b1e66；alltags 角色收 178 個、幼稚園等 12 字，→ 60a4c990；推車體位、專案主指定的 7 字、絞索自殘補進 ODD_MOTIF，→ 365aac8d；專案主親自測過的 29 字與 4 張別名卡，→ 11ec6c76；2026-11-27 專案主指定 imminent netorare、before netorare（後者只在釘了才出現），→ 654ac140；tagcomplete 那批 1065 張進池，→ ea62b516；同日整套測試抓到的三條：布料卡（fur-trimmed dress）帶出連身要先過「穿了上衣不抽連身」、condom left inside 要一男一女、釘了室內擺設（書桌）不抽只能在車廂機艙的活動（開車），→ 910dfb9e；上衣有了補下著時不挑會帶出連身的下著（pants under dress），→ bdbe97ee（補牌基準 supplement 30 列裡 15 列跟著換：毛邊洋裝不再疊在毛衣上、抽下著的順序跟著變）；2026-11-28 陰道塞物（vaginal object insertion）改成一個女生就成立（以前標成一男一女，人物選女、釘了它每張都冒出 1boy），單人女的性愛體位池多一張：金標 seed 1、42、999 各換一張姿勢（仍是 1girl solo、沒有男生，亂數次數不變），supplement 30 列裡 7 列（都是性愛）跟著換，→ c54f2462；2026-11-28 第二次：四張場地牌補上場地互斥（黑洞、博麗神社、綾波泳池、紅魔館書庫），候選池位移，→ 23f408f0；同日眼睛被遮住補上視線互斥（改成只當父字用、不自己被抽到），魔物娘、怪物男、非人生物、獸化人補上種族互斥，五張單人女金標沒再變，supplement 30 列裡共 20 列跟著換（跟 c54f2462 那版比；都沒有新增男生或陰莖），→ 72bef94f（同日引擎改「池裡沒互斥的牌不佔格」只影響有釘牌的抽法，舊詞庫跑新引擎指紋仍是 c54f2462）；2026-11-29 附帶照 Danbooru 全站共現審過 665 條（scripts/implies_review.json）：意思錯的拿掉（衣領 → 項圈、匕首 → 劍），不相關的拿掉、被帶的字當普通牌（口交 → 性交、側馬尾 → 馬尾），騎乘位類改帶跨坐、鎖頸體位改帶折疊體位，只為佔格才綁的改成那張牌自己的保留格（blocks，引擎不再隨機補那一格、使用者自己釘的照常並存）；溫泉、城堡這類室內室外都行的場地不綁室內外，照 Danbooru 比例擲（PLACE_OUT_SHARE），→ f66b9840；同日拿掉附帶的兩張記成親戚（kin），照舊不互斥（側馬尾＋馬尾、分離領＋項圈），互斥跟改之前一樣，→ 661f74d6；同日 GPT Sol 審查後修：保留格改成即時看場上的牌（親戚不能繞過）、附帶遇到使用者自己釘的親戚同格牌讓路、做菜換廚房不刪必抽和補相關牌、interior 也算室內（不會室內下雨）、水下保留室內外格、擂台和王座也照比例擲，→ 8f3a169e；同日 GPT Sol 第二輪後修：親戚只給使用者釘的那層、廚房接受同側的室內空間、必抽和補相關牌不受保留格擋、泳池帳篷冰屋照比例擲，→ bbf8dc81。
const MATRIX_GOLD = "bbf8dc81";

function matrixSettings(over) {
  const s = defaultSettings(data);
  s.sceneMode = "normal";
  s.lockScene = true;
  s.eras = ["modern"];
  s.heats = ["mixed"];
  s.girl = true;
  s.boy = false;
  s.counts = { subject: 10, feature: 10, pose: 10, clothing: 10, env: 10 };
  return Object.assign(s, over);
}

// FNV-1a：不引 node:crypto，這裡只要「差一個 byte 就不同」，不需要密碼學強度。
function fingerprint(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= (text.charCodeAt(i) >> 8) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

{
  let acc = "";
  let n = 0;
  for (const over of MATRIX_CONTEXTS) {
    const s = matrixSettings(over);
    for (let seed = 42; seed < 42 + MATRIX_SEEDS; seed += 1) {
      const out = drawOne(lex, s, new Set(), new Set(), mulberry32(seed), seed);
      acc += out.positive + "\u0000" + out.negative + "\u0001";
      n += 1;
      if (acc.length > 200000) {
        acc = fingerprint(acc);
      }
    }
  }
  const got = fingerprint(acc);
  ok(
    `情境矩陣 ${MATRIX_CONTEXTS.length} 種 × seed 42..${41 + MATRIX_SEEDS}（${n} 張）逐字指紋`,
    got === MATRIX_GOLD,
    `指紋 ${got}，金標 ${MATRIX_GOLD} —— 有東西改到抽取結果了`,
  );
}

// --- allow() 的關卡順序 -----------------------------------------------------
// 量到的事實：allow() 有 272 道關卡、每抽一張被呼叫 2141 次，而 66% 的拒絕來自
// 三道 O(1)、只看候選字自己的純判斷式 —— 它們原本排在第 9、第 10、和最後一位。
// 排在它們前面的 supportCandidateAllowed 每次呼叫配置一個物件，佔總時間 6.5%，
// 由那 66% 一起埋單。把三道搬到最前面，量到快 27%，而且四千張逐字相同。
//
// 這條守衛守的是「別再被搬回去」。它不檢查快不快（那會是一條看機器心情的測試），
// 只檢查順序 —— 順序才是那 27% 的來源。
{
  const CR = String.fromCharCode(13);
  const src = readFileSync(join(ROOT, "web", "engine.js"), "utf8").split(CR).join("");
  const at = src.indexOf("  allow = (item, opts) => {");
  const body = src.slice(at, src.indexOf(String.fromCharCode(10) + "  };", at));
  const posOf = (needle) => body.indexOf(needle);
  const heat = posOf("!heatOk(item, heat) || !gateOk(item, female, male)");
  const era = posOf("!(opts && opts.skipEra) && !eraOk(item, era)");
  const mutex = posOf("for (const g of extraMutex(item))");
  const support = posOf("supportCandidateAllowed({");
  ok("allow() 裡三道便宜的關卡都還在", heat > 0 && era > 0 && mutex > 0 && support > 0);
  ok(
    "尺度／人選／時代排在 supportCandidateAllowed 前面",
    heat < support && era < support,
    `heat=${heat} era=${era} support=${support}`,
  );
  ok(
    "互斥格排在 supportCandidateAllowed 前面，不是留在最後一關",
    mutex < support,
    `mutex=${mutex} support=${support} —— 每抽一張有 195 個候選字走完 270 關才被它擋掉`,
  );
}

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("all ok");
