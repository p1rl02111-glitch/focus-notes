# Focus Notes — Claude Code向け前提

自分専用のPWA。「思考は自由に、実行は同時に1件」。ランニング中のボイスメモを取り込み、タスクとメモに整理する。
公開URL: https://p1rl02111-glitch.github.io/focus-notes/ （GitHub Pagesで公開）

## まず読むもの

- `README.md` — 概要と使い方
- `docs/spec.md` — 仕様書
- `docs/plan.md` — 計画
- 作業対象のIssueがあれば、その本文（受け入れ条件まで含む）を最優先する

## 構成

- `index.html` — アプリ本体。HTML/CSS/JSが1ファイルにまとまっている（ビルドなし、依存ライブラリなし）。この形を崩さないこと
- `sw.js` — オフライン用Service Worker。**`index.html` を変更したら `VERSION` を必ず上げる**（現在 `fn-v1.7.0`）
- `worker/` — 同期サーバー（Cloudflare Worker + Durable Objects）。テストは `node --test worker/test/*.test.mjs`、手順は `worker/README.md`
  - トークンは3種類：書き込み用（オーナーの端末のみ）、Muse用（`GET /summary` と `POST /tasks` だけ）、読み取り専用（`GET /summary` だけ）。権限を広げる変更はIssueで決めてから
- `manifest.webmanifest`, `icons/` — PWA用
- `docs/` — 仕様書・計画。仕様が変わる変更では該当箇所も更新する

## データと状態（壊してはいけない前提）

- データは端末内: IndexedDB（`state`）＋ localStorageへのミラー（`fn-mirror`）。同期は任意で、未設定なら端末内だけで動く（この挙動を変えない）
- 状態は1オブジェクトに集約: `S = { v: 2, t, notes, tasks, events, trash, tomb }`
- 保存は `save()` 一箇所を通り、`S.t = Date.now()` が更新時刻になる。状態変更は必ずこの経路を通す（`save()` が変わった項目に更新時刻 `u` を付け、消えた項目を `tomb` に記録する。これを経由しない変更は同期で失われる）
- タブ間同期は BroadcastChannel（`focus-notes`）
- バックアップ／復元（JSONコピー・ファイル書き出し・復元）はLog画面にある。エクスポート形式を変える場合は旧形式の復元互換を保つ
- 既存データの移行が必要な変更では、`S.v` のバージョン管理と移行処理を明示する

## 秘密情報（厳守）

- OpenAI / Anthropic のAPIキーは状態 `S` の外（localStorage）にあり、エクスポートJSONにも含まれない。この分離を維持する
- APIキー、トークン、個人データ（メモ本文・バックアップJSON）を、リポジトリ・Issue・PR・ログに含めない
- 新しい認証情報（同期トークン等）を追加する場合も、保存先は端末内のみとし、コードに埋め込まない。同期のURLとトークンは localStorage の `fn-sync` にあり、状態 `S` とエクスポートには含めない

## 外部API

- 音声の文字起こし: OpenAI（whisper-1 / gpt-4o-transcribe）、清書: Anthropic（Claude）
- APIキーはユーザーが「Log → 設定」で入力する。キー未設定でもアプリの他機能は動くこと
- Service WorkerはAPI通信（他オリジン・GET以外）に触らない。この方針を維持する

## 作業の進め方

- 提案レビューを求められた段階では実装せず、懸念点・代替案を先に提示する
- 実装はブランチを切ってプルリクエストで出す。`main` に直接コミットしない
- 変更は最小限に。単一ファイル構成・依存なし・オフライン動作を前提に、大きなリファクタは提案として分ける
- 動作確認: ローカルで `index.html` を開く／簡易サーバーで配信し、起動・メモ／タスクの追加・再読み込み後の保持・オフライン起動（可能なら）を確認する。確認できなかった項目はPRに明記する
- PRには、変更内容・受け入れ条件への対応・`sw.js` の `VERSION` 更新の有無を書く

## 連携の役割分担

- Muse（監視エージェント）: 要件整理、設計、Issue作成、PRレビュー、デプロイ後のページ監視
- Claude Code: ローカル実装、動作確認、コミット、PR作成
- オーナー: 方針決定、マージ承認、秘密情報の設定
