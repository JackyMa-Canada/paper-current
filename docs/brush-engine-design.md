# 階段 2 設計方案：紋理筆刷引擎

狀態：**已確認，實作中**。2a、2b 已完成，實際 type 以 `src/brush.ts` 為準

## 1. 目標
- 筆刷 = 「筆形圖（tip）× 紋理圖（grain）」印章。
- 支援：間距、散佈、隨機旋轉、壓力／速度／傾斜分別控制大小同不透明度、濕混色。
- 內置五支筆改用新系統重寫，外觀同而家（階段 1）接近。
- 一個簡單嘅筆刷編輯介面，可以另存自訂筆刷。

## 2. 筆刷定義（純 JSON，存得、匯出得）

```ts
type BrushSpec = {
  id:string; name:string; version:1;
  group?:string;                                 // 筆刷庫分類
  kind:'paint'|'erase'|'smudge';
  tip:  {hardness:number; roundness:number; angle:number; followStroke:boolean};
  grain:{texture:'none'|'paper'|'canvas'|'rough'; scale:number; depth:number; anchored:boolean};
  stroke:{spacing:number; scatter:number; rotationJitter:number; sizeJitter:number; flowJitter:number};
  size: {min:number; pressure:number; speed:number; tilt:number};
  flow: {mode:'stroke'|'stamp'; base:number; pressure:number; speed:number; tilt:number};
  solid:number;                                  // 重力填滿紋理凹位（鉛筆）
  wet?: {pickup:number; refill:number};          // 濕混色
  defaults:{size:number; opacity:number};
};
```

- **size**：倍數 = lerp(1, min + (1−min)·壓力, pressure) × (1 + speed·速度) × (1 + tilt·傾斜)
  - 2b 起改用線性：Apple Pencil 平時只報 0.1–0.5，用 √壓力 會令輕重分別唔明顯
- **flow**：(base + pressure·壓力) × (1 + speed·速度) × (1 + tilt·傾斜)
  - `stroke` 模式：掃一次中心最濃去到 flow，間距唔同都會自動換算
  - `stamp` 模式：flow 就係每個印章嘅 alpha，用喺實色墨水同 Smudge
- **wet**：每個印章先吸 `pickup` 咁多底色（筆尖範圍取 5 點平均），再補 `refill` 咁多筆刷色，然後落「帶住嘅色」
- **smudge 類**：`flow.base` 係推色強度，1 = 原本嘅 Smudge

- **不透明度**仍然係 UI 嗰條滑桿，作為一筆嘅上限（同階段 0 一樣）。
- **流量**由 `flow` 加動態計算。
- 間距唔同時，靠階段 0 嗰條公式自動換算，所以改間距唔會令筆變濃或變淡。

## 3. 渲染流程（`Stroke` 入面）
1. **落筆時準備一次**
   - 按筆形同硬度畫一張 256 px 嘅 tip alpha 圖，再縮細幾個尺寸做 cache，大小筆都清晰。
   - 用筆刷顏色上色（`source-in`），整張上色版本，成筆都用佢。
   - 紋理用程式生成（paper／canvas／rough），固定 seed，唔使載入圖片。
2. **每個印章**
   - 由壓力、速度（用事件時間計 px/ms，平滑過）、傾斜，計出大小、流量、角度、散佈位置。
   - 隨機數用每筆固定 seed，預測筆跡回滾時一齊還原，保證結果一致。
   - 冇紋理同冇旋轉：直接 `drawImage(tip)` 落 tile mask，比而家每粒點整一個漸變仲快。
   - 有紋理：喺一塊細 scratch canvas 畫 tip，再用 `destination-in` 乘紋理 pattern，最後畫落 tile mask。
3. **之後全部唔變**：tile mask、預覽、Alpha 鎖定、橡皮擦、undo 快照，全部沿用而家嘅 code。
4. **濕混色**（只用喺 paint 類筆）：用分塊取色讀底色，規則見上面 `wet`。普通濕筆只會喺有顏料嘅地方吸色，空白紙唔會令顏料變淡。
   - 限制：取色讀嘅係落筆前嘅圖層，即係唔會溝到同一筆剛畫落去嘅顏色。
5. **Smudge** 唔用濕混色，沿用 GitHub `main` 嘅做法：將筆尖下面嘅 pixel 沿筆跡方向推移，唔使讀像素。強度再乘 `flow.base`（Soft Blend 用 0.45）。

## 4. 內置筆刷重寫
| 筆 | tip | grain | 重點設定 |
|---|---|---|---|
| Pencil | round 硬 | paper，錨定，depth 0.75 | 大小同流量都受壓力，tiltSpread 2.2 |
| Ink | round 硬 | none | 大小受壓力（min 0.28），流量 1 |
| Soft Brush | soft 0 | none | 流量 0.15–0.55 跟壓力，大小少少受壓力 |
| Smudge | soft | none | kind smudge：沿用 GitHub 版推動 pixel 嘅做法，只用筆刷嘅大小設定 |
| Eraser | round 硬 | none | kind erase，大小固定 |

驗收：用 `tests/brushes.html` 嘅壓力條，新舊並排對比，外觀要接近；Smudge 輸出要同而家一樣。

建議**另外加兩支示範筆**，順便測試新功能：
- **Charcoal**：rough 紋理、散佈、隨機旋轉。
- **Wet Paint**：濕混色，筆刷色會同底色溝埋。

### 2b 內置筆刷庫（21 支）
原本五支嘅 id（`Pencil`、`Ink`、`Soft Brush`、`Smudge`、`Eraser`）唔變，舊 preset 照用，畫出嚟同 2a 逐 pixel 一樣；只係顯示名改咗。

| 分類 | 筆 |
|---|---|
| Sketching | HB Pencil（`Pencil`）、6B Pencil、Mechanical Pencil、Charcoal |
| Inking | Ink、Technical Pen、Brush Pen、Dry Ink |
| Painting | Soft Airbrush（`Soft Brush`）、Hard Airbrush、Flat Brush、Gouache、Wet Watercolor、Marker |
| Texture | Spray、Stipple、Canvas Texture |
| Blend & Erase | Smudge、Soft Blend、Hard Eraser（`Eraser`）、Soft Eraser |

- 工具列唔放筆清單，只有一個「目前筆」按鈕（圖示＋名）。撳佢彈出筆刷庫，按分類排；用緊 Lasso 等工具時撳佢，先返去用筆。
  - （原本試過工具列放最近用開嘅 5 支筆，但係排位會郁，用戶決定唔要。）
- 撳彈出清單外面會收起，唔會喺畫布畫到嘢。
- 右上角按鈕改名「Save」：對話框第一個「Save image」一撳就開 iPad 分享選單，揀「儲存影像」入相簿；唔支援分享嘅瀏覽器就直接下載。
- 畫布紋改成有起伏、粗幼唔一嘅平紋布，交疊位順滑過渡，唔再似磚紋。
- 測試頁：`tests/library.html`（全部筆刷示範、紋理、原本五支筆嘅指紋）。

## 5. 筆刷編輯介面
- Brush settings 加一個「Edit brush」按鈕，開一個對話框，用而家 Presets 嗰種 modal。
  1. **預覽**：頂部一條 S 形試筆，壓力由輕到重，改任何設定即時重畫。
  2. **筆尖**：形狀、硬度、圓度、角度、跟方向。
  3. **紋理**：種類、大小、深淺、錨定。
  4. **筆畫**：間距、散佈、旋轉、大小抖動、流量抖動。
  5. **動態**：一個 2×3 滑桿表，大小／流量 × 壓力／速度／傾斜，加最細大小、側鋒闊度。
  6. **濕混色**：pickup、dilution、persistence。只有 paint／smudge 先顯示。
  7. **按鈕**：「另存新筆刷」、「還原內置設定」、「刪除」。內置筆只可以另存，唔會被改壞。
- 自訂筆刷會加入左邊筆刷列表，用通用圖示。

## 6. 資料同 migration
| 資料 | 位置 | 影響 |
|---|---|---|
| 畫作 | IndexedDB `paper-current` v1，圖層係 PNG | **完全唔受影響**，因為唔儲存筆刷資料，唔使改版本 |
| 備份檔 v1／v2 | 匯出檔 | 唔受影響 |
| 筆刷 preset | localStorage `brush-presets` | 舊格式 `{brush:'Pencil', size…}` 照讀：`brush` 當作內置筆刷 id；新 preset 加 `brushId` |
| 自訂筆刷 | 新 key `custom-brushes-v1`，BrushSpec 陣列 | 讀取時驗證，壞資料略過，唔會整死 App |

## 7. Code 結構（盡量細改）
- **新增 `src/brush.ts`**：BrushSpec type、內置筆刷、紋理同 tip 生成、動態計算。
- **`src/surface.ts`**：`Stroke.stamp()` 改用 spec。tile、預覽、undo、預測、取色全部保留。
- **`src/main.ts` + `index.html`**：筆刷列表改由 spec 生成，加編輯對話框，preset migration。
- **測試**：
  - 擴充 `tests/brushes.html`：加新舊對比，同埋每支筆 240 events 嘅速度。
  - 新增 `tests/brush-editor.html`：spec 存取、migration。

## 8. 分段 commit
1. **2a**（已完成）：引擎支援全部參數；五支內置筆重寫，同舊版逐 pixel 一樣；UI 唔變。
2. **2b**（已完成）：21 支內置筆，加筆刷庫彈出清單（工具列只有目前筆）；畫布紋同濕混色調整；壓力改線性；一撳存圖。
3. **2c**：筆刷編輯器、自訂筆刷儲存、preset migration。

每段都 build 同 commit。

## 9. 已決定（照建議）
- 20 支內置筆清單照建議
- 匯入 PNG／`.brushset` 遲啲先做
- 2a、2b、2c 每段停低俾你試

## 9a. 原本嘅問題
1. 要唔要加 **Charcoal** 同 **Wet Paint** 兩支示範筆？
2. 自訂紋理只用**程式生成**嗰幾種，定要支援**匯入 PNG** 做筆形／紋理？
   - 匯入要用 IndexedDB 存圖，工作量大啲，建議遲啲先做。
3. 2a／2b／2c 每段都停低俾你試，定成個階段 2 做完先停？
