# Aether Reader

專為 macOS 打造的極簡光學全能閱讀器，結合原生 `AppKit / WKWebView / PDFKit / CoreFoundation` 引擎與本地 SQLite FTS5 知識庫。

## 快速啟動

- **編譯原生應用（初次 Clone 必先執行）**：
  ```bash
  bash native/build_app.sh
  ```
- **桌面原生模式**：執行 `open Aether.app`（或直接雙擊開啟 `Aether.app`／執行 `./launch.command`）。
- **瀏覽器 / iPad 區網模式**：
  ```bash
  ./launch.command --browser   # 本機瀏覽器
  ./launch.command --lan       # 同 Wi-Fi 的 iPad / 手機亦可連線閱讀
  ```
- **執行測試套件**：
  ```bash
  python3 -m unittest discover -s tests -v
  ```

## 支援格式

- **EPUB 2 / 3**：多層目錄、直排與右翻偵測、滿框等比插圖縮放與燈箱檢視、註腳玻璃氣泡預覽
- **PDF**：macOS 原生 `PDFKit` Retina 高解析渲染、書籤大綱、智慧護眼色調、單頁／雙頁滿框對齊與文字擷取
- **TXT**：自動偵測 `UTF-8 / UTF-16 / Big5 (CP950) / GB18030 / Shift-JIS` 編碼＋自動切分章節
- **Markdown**：GFM 表格、程式碼區塊、離線向量 Mermaid `flowchart`（支援 `LR ↔ TD` 轉向與放大）、提示框（Callout）、腳註、連續捲動右側章節大綱
- **漫畫 CBZ / ZIP**：日漫右翻雙頁、韓漫條漫捲動、單頁滿框等比適配、預載下一頁
- **MOBI / AZW3 / PRC（無 DRM）**：PalmDOC / HUFF-CDIC 解壓與內嵌插圖
- **DOCX / HTML / FB2**：乾淨提取結構化排版與圖片
- **書庫整理與專注統計**：資料夾階層書庫與書脊書櫃（Spine Shelf）、防誤刷閱讀遙測儀表板、雙欄對照視窗與五大光學主題

## 常用快捷鍵

| 快捷鍵 | 功能 |
| :--- | :--- |
| `←` / `→` 或 `J` / `K` | 翻頁（直排 / 日漫模式自動調整方向） |
| `⌘K` | 全能指令中心與跨書庫全文檢索 |
| `⌘F` | 書內全文搜尋 |
| `⌘B` | 目錄、劃線筆記與書籤面板 |
| `⌘T` | 排版控制台與五大光學主題切換 |
| `⌘\` | 極簡純淨禪模式 |
| `V` | 切換直排 (`vertical-rl`) / 橫排 |
| `S` | 開啟雙欄對照視窗 |
| `B` | 快速加入書籤 |
| `Esc` | 關閉面板或返回書庫 |

## AI 閱讀副駕駛設定

預設關閉且零外部連線。可於左下角「系統與 AI 設定」啟用並接入：
- **Ollama**（本機離線推薦，預設 `http://127.0.0.1:11434`）
- **OpenAI / DeepSeek / OpenRouter 相容 API**
- **Google Gemini API**
- **Anthropic Claude API**
