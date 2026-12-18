# Focus Notes 同期サーバー（Cloudflare Worker + Durable Objects）

Focus Notes の端末間同期と、監視エージェント（Muse）向けの要約・タスク追加を提供する小さなサーバーです。依存ライブラリはありません。

- コード: `src/index.js`
- 設定: `wrangler.toml`（秘密情報は書かない）
- テスト: `node --test worker/test/*.test.mjs`
- デプロイ: `.github/workflows/deploy-worker.yml`（`worker/` が main に入ると自動）

## しくみ

- 状態は Durable Object（SQLite版）に1件ずつ保存し、**直近20世代**を残します。
- 版番号（rev）はサーバーが採番します。アプリは「最後に受け取った版」を `baseRev` として送り、違っていれば **409** と最新の状態が返ります。アプリはそれを項目ごとにマージしてから送り直します（オフライン中の編集が消えないようにするため）。
- トークンは3種類です。
  - **書き込み用**（`SYNC_WRITE_TOKEN`）：アプリが使う（オーナーの端末だけに置く）。すべての操作
  - **Muse用**（`SYNC_MUSE_TOKEN`、任意）：Muse が使う。**`GET /summary` と `POST /tasks` だけ**。それ以外（`/state` の読み書き、編集・完了・削除など）はすべて 403。漏れても「タスクが追加される」までで、メモ本文の閲覧や既存データの変更はできない。未設定ならこの役割は無効
  - **読み取り専用**（`SYNC_READ_TOKEN`）：**`GET /summary` だけ**。タスク追加の権限がいらない監視用
- CORS は `wrangler.toml` の `ALLOWED_ORIGIN`（アプリのオリジン）だけに許可します。
- 状態は暗号化しません（Muse が要約を読めるようにするため）。代わりに、読み取り専用トークン・`/summary` 限定・トークンをすぐ作り直せる手順で守ります。Cloudflare アカウントの二段階認証を前提とします。

## API

| メソッド | パス | トークン | 内容 |
|---|---|---|---|
| GET | `/state` | 書き込み | `{ rev, savedAt, state }`。`If-None-Match: "r<rev>"` なら変化がないとき 304 |
| PUT | `/state` | 書き込み | 本文 `{ baseRev, state }`。成功で `{ rev, savedAt }`、古い版なら 409 と `{ rev, savedAt, state }` |
| GET | `/summary` | どれでも | Muse 向けの要約（下記）。ETag 付き |
| POST | `/tasks` | Muse用・書き込み | 新しいタスクを1件「次にやる」に追加する（下記） |

エラー：400 入力が不正／401 トークンなし・誤り／403 そのトークンでは使えない操作／413 データが大きすぎる（約1.9MBまで）／429 1日の上限を超えた／503 サーバーのトークン未設定。

## POST /tasks（タスクを1件追加するだけ）

リクエスト（これ以外のフィールドは 400）：

```json
{ "title": "タスク名", "due": "2026-12-29", "idempotencyKey": "呼び出し側が作る一意な文字列" }
```

- `title`：必須。前後の空白を除いて1〜200文字
- `due`：任意。`YYYY-MM-DD`（実在する日付）または `null`
- `idempotencyKey`：必須（1〜200文字）。**同じキーでの再送は追加せず、初回と同じ結果を返す**（30日間覚えている）。再送のときはヘッダ `Idempotent-Replayed: true` が付く

サーバーが決めること：

- `status` は常に `NEXT`（実行中には直接入れない）
- `id`、`date`（日本時間の当日）、`order`（既存の最大＋1）、`source: "muse"`、更新時刻
- 追加と同時に `rev` を進め、世代履歴（直近20世代）にも残る。Log 画面の履歴にも「登録」として残る
- 端末側でオフライン中に編集していても、端末は次の同期で 409 を受けて項目ごとにマージするので、どちらも消えない

レスポンス：

- **201**：追加した `{ id, title, status, due, rev }` だけ（ほかのタスクやメモは返さない）
- **200**：同じタイトル＋同じ期限の未完了タスクが既にある場合。作らずに既存の `{ id, title, status, due, rev, duplicate: true }` を返す
- **429**：1日（日本時間）に追加できるのは **20件まで**。`Retry-After`（翌日0時までの秒数）付き。重複（200）と再送は数えない

例：

```
POST https://focus-notes-sync.<あなたのサブドメイン>.workers.dev/tasks
Authorization: Bearer <Muse用トークン>
Content-Type: application/json

{"title":"資料を送る","due":"2026-12-29","idempotencyKey":"muse-20261218-001"}
```

## /summary の形式（schema 1）

日時は ISO 8601（`+09:00` 付き）、日付だけの項目は `YYYY-MM-DD`。形式を変えるときは `schema` を上げます。

```json
{
  "schema": 1,
  "rev": 42,
  "generatedAt": "2026-12-16T12:00:00+09:00",
  "updatedAt": "2026-12-16T11:59:00+09:00",
  "timezone": "+09:00",
  "tasks": [
    { "id": "…", "title": "…", "status": "NOW", "due": "2026-12-20", "date": "2026-12-16", "order": 3,
      "startedAt": "2026-12-16T11:00:00+09:00", "resume": null, "updatedAt": "2026-12-16T11:00:00+09:00" }
  ],
  "counts": { "tasks": { "next": 8, "now": 1, "pause": 1 }, "notes": { "inbox": 2, "memo": 5, "hold": 0 }, "oldestInboxDate": "2026-12-10" },
  "progress": { "completedToday": 3, "lastCompletedAt": "2026-12-16T10:00:00+09:00" },
  "lastActivity": { "at": "2026-12-16T11:00:00+09:00", "type": "start" }
}
```

- `status`：`NOW`（実行中）／`PAUSE`（中断中）／`NEXT`（次にやる）。並びは 実行中 → 中断中 → 次にやる（`order` 順）
- `startedAt` は実行中のときだけ、`resume`（再開点）は中断中のときだけ入ります
- **含めないもの**：メモ・未整理メモの本文、作業メモ、今回やらないこと、ゴミ箱の中身、削除した項目、履歴の全文と理由

### Muse からの読み方

```
GET https://focus-notes-sync.<あなたのサブドメイン>.workers.dev/summary
Authorization: Bearer <Muse用トークン（または読み取り専用トークン）>
If-None-Match: "r<前回のrev>"     ← 変化がなければ 304
```

トークンは URL に付けず、必ず `Authorization` ヘッダで送ってください。1時間おき（細かくても15分おき）の取得を想定しています。

## はじめての設定（iPhoneからでもできます）

1. **トークンを作る**（書き込み用・読み取り専用・Muse用）。推測されない長いランダムな文字列にし（32文字以上）、3つとも別の値にします。
   - iPhone：「パスワード」アプリで新しい項目を作り、「強力なパスワード」を使う
   - パソコン：`openssl rand -hex 32`
2. **Cloudflare**
   - アカウントの二段階認証をオンにする
   - Workers を初めて使う場合は、ダッシュボードの「Workers & Pages」で workers.dev のサブドメインを登録する
   - 「My Profile → API Tokens → Create Token」で「Edit Cloudflare Workers」テンプレートからAPIトークンを作る
   - アカウントID（ダッシュボードの右側に表示）を控える
3. **GitHub**：リポジトリの「Settings → Secrets and variables → Actions → New repository secret」で登録する
   - `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`SYNC_WRITE_TOKEN`、`SYNC_READ_TOKEN`
   - Muse にタスク追加をさせる場合は `SYNC_MUSE_TOKEN` も（未登録でもデプロイはでき、その場合 Muse用の役割は無効）
4. **デプロイ**：「Actions → Deploy sync worker → Run workflow」を実行する（以後は `worker/` が main に入るたびに自動）。成功すると、ログに `https://focus-notes-sync.<サブドメイン>.workers.dev` が表示されます。
5. **アプリ**：ホーム画面の Focus Notes で「Log → 同期を設定」を開き、URL と**書き込み用**トークンを入れて「接続して保存」。ほかの端末でも同じように設定します（iPhoneのホーム画面アプリとSafariは別扱いなので、使う方で設定してください）。
6. **Muse**：URL と **Muse用トークン**を、Muse のセキュアな保管場所に渡す（チャットやリポジトリには書かない）。Muse用トークンで `/summary` も読めるので、Muse に読み取り専用トークンを別に渡す必要はない。

## トークンを作り直す（漏れた・端末をなくしたとき）

1. 新しいトークンを作る（上の手順1）
2. GitHub の Secrets の `SYNC_WRITE_TOKEN`（または `SYNC_READ_TOKEN`・`SYNC_MUSE_TOKEN`）を新しい値に更新する
3. 「Actions → Deploy sync worker → Run workflow」を実行する。古いトークンはこの時点で使えなくなります
4. 書き込み用を変えた場合：手元の各端末で「Log → 同期 → 設定」に新しいトークンを入れる。Muse用・読み取り専用を変えた場合：Muse に新しい値を渡す

Muse用トークンをすぐ無効にしたいときは、GitHub の Secrets から `SYNC_MUSE_TOKEN` を消すだけでは Worker 側に残ります。Cloudflare ダッシュボードの Worker（focus-notes-sync）→「Settings → Variables and Secrets」で `SYNC_MUSE_TOKEN` を削除するか、上の手順で別の値に置き換えてください。

## データを前の版に戻したいとき

直近20世代は Durable Object 内に残っています。現時点では戻すための画面や API はありません（必要になったら追加します）。急ぎの場合は、アプリの「Log → バックアップ」の書き出しファイルから復元してください。
