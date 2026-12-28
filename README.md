# Focus Notes

思考は自由に、実行は同時に1件。ランニング中のボイスメモを取り込み、タスクとメモに整理する自分専用のPWA。

- データ：端末内（IndexedDB）に保存。**同期は任意**：「Log → 同期を設定」で同期サーバー（`worker/`）を設定すると、端末間で同期し、Muse 向けの要約（`/summary`）と、Muse 用のタスク追加（`POST /tasks`、追加だけで編集・削除はできない）も提供する。未設定なら従来どおり端末内だけで動く。
- 音声の文字起こし：OpenAI（whisper-1 / gpt-4o-transcribe）、清書：Anthropic（Claude）。APIキーは端末内にのみ保存し、アプリの「Log → 設定」で入力。
- バックアップ：Log → バックアップ（コピー / ファイル書き出し / 復元）。

## 使い方
1. iPhoneのSafariで公開URLを開く
2. 共有ボタン →「ホーム画面に追加」
3. Log → 設定 で APIキーを入力

## 構成
- `index.html` アプリ本体（HTML/CSS/JS）
- `sw.js` オフライン用 Service Worker（更新時は `VERSION` を上げる）
- `manifest.webmanifest`, `icons/`
- `docs/` 仕様書・計画
- `worker/` 同期サーバー（Cloudflare Worker + Durable Objects）。設定とデプロイの手順は `worker/README.md`
- `.github/workflows/deploy-worker.yml` 同期サーバーのテストとデプロイ

このリポジトリには個人データ・APIキー・同期トークンを含めないこと。
