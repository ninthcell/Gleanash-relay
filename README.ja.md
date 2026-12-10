# Gleanash リレー

[English](README.md) | [한국어](README.ko.md) | **日本語** | [简体中文](README.zh.md)

Gleanash のリレーです。ルーム(room)ごとに Durable Object を1つ持つ Cloudflare Worker で、WebSocket Hibernation API を使います。

Gleanash は、サーバーを持たないエンドツーエンド暗号化の画像ライブラリです。1つのライブラリの各デバイスは完全なレプリカを持ち、できるときはお互いに直接(WebRTC)同期します。リレーはその間に立つ小さな部品です。同じライブラリのデバイスがルームで**互いを見つける**のを助け、直接の経路がないときは**フレームを中継**します。フレームはデバイス間で暗号化・認証済みなので、リレーが運ぶのは中身の読めないバイト列です。何も保存せず、何も読めず、何も記録しません(コードに `console` 出力はなく、Workers Logs もオフのままにします)。

このリポジトリは、Worker とテスト、設定だけで完結しています。Gleanash のアプリは含まれていません。

| パス | |
|---|---|
| `src/index.js` | Worker と `Room` Durable Object(約300行) |
| `wrangler.toml` | デプロイ設定 |
| `test/relay.test.mjs` | ローカルの `wrangler dev` に対する動作テスト |
| `test/dev.mjs` | テスト用にリレーをローカルで起動します(`node test/dev.mjs 8811`) |

## プロトコル

```
GET /health                                   -> 200 {"ok":true,"service":"gleanash-relay","protocol":1}
GET /v1/room/<32桁の hex>?id=<peer>&inst=<inst>   (WebSocket アップグレード)
```

- **room**: 小文字の hex 32文字。ルーム id は、ライブラリのデバイスがリレーと共有する唯一の値です。**id**: デバイスのピア id、`A-Za-z0-9_-` の1〜32文字。**inst**: プロセスごとのインスタンス id、同じ文字種の1〜64文字。不正なリクエストは `400`、存在しないパスは `404`、WebSocket アップグレードでなければ `426`、許可されていないブラウザの origin は `403` を返します。
- **リレー → クライアント、テキスト(JSON)**: 接続時に1度 `{"t":"welcome","you":id,"peers":[..]}`、デバイスの出入りに応じて `{"t":"join","peer":id}` と `{"t":"leave","peer":id}`、宛先がいないとき `{"t":"gone","peer":id}`、新しい接続が拒否されるとき `{"t":"dup"}`、そして `{"t":"error","why":..}`。
- **クライアント → リレー、バイナリ**: `[u8 n][宛先 id、nバイト][payload]`。
  **リレー → クライアント、バイナリ**: `[u8 n][送信元 id、nバイト][payload]`。送信元 id はリレーが埋めます。クライアントが送ったテキストフレームは転送しません。
- テキストの `ping` には、ランタイムがオブジェクトを起こさずに `pong` で答えます。
- **同じ id が2つあるとき。** 同じインスタンスの再接続は古いソケットを置き換えます(close `4000`)。無音のソケット(`STALE_MS` の間メッセージも ping もない)は新しい接続が置き換えます(`4002`)。別インスタンスの生きたソケットがあれば、1台のデバイスのコピーが2つあるということなので、新しい接続を拒否します(`4001`、`dup`)。

| close コード | 意味 |
|---|---|
| `4000` | 同じインスタンスに置き換えられた |
| `4001` | id の重複。新しい接続を拒否 |
| `4002` | 古い接続を置き換えた |
| `4008` | ルームが満員(`MAX_PEERS`) |
| `4029` | レート制限(`RATE_PER_SEC`、`RATE_BURST`) |
| `4030` | 1日の上限(バイト数またはメッセージ数) |
| `4031` | blob の上限(`BLOB_CAP`) |
| `4400` | プロトコルエラー(不正なフレーム) |

### リレーがペイロードで見る唯一のもの

リレーはメディアを区別しませんが、ファイル転送にはステートレスな上限をかけます。すでに外側を外したペイロードの**先頭1バイトだけ**を読みます。リレーが判別できるセッションフレームは2つです。

- `0x11` BLOB: `type(1) tag(4) seq(8) stream(4) offset(8) gmac(16) payload`。41バイトのヘッダーの後に、ファイル断片の封印されたバイト列が続きます。
- `0x05` BATCH: `0x05` の後に `u32 ビッグエンディアンの長さ ‖ フレーム` が何回でも続きます。バッチは入れ子になりません。

BLOB の終端(`offset + payload の長さ`)が `BLOB_CAP` を超えたら転送せず、送信元を `4031` で閉じます。ヘッダーより短いフレームや途中で切れたバッチは不正な形式なので、チェックを飛ばし、両端のデバイスに拒否させます。リレーはアイテム id、MIME タイプ、ファイルサイズ、ファイルごとの状態を読まず、何も書き込みません。`BLOB_CAP` は、クライアントの直接接続専用のしきい値(direct-only threshold)以上に設定してください。

## ローカルでテスト

Node 18 以上(22 で確認)。Cloudflare アカウントは不要です。

```
npm install
npm test        # wrangler dev を 127.0.0.1:8811、8812、8814、8815 で起動し、実行して、止めます
```

`wrangler dev` はインスペクター用にポート + 1000 も使います。`node test/dev.mjs 8811` でリレーを手動で1つ起動できます(終了するまで動き続けます)。

## デプロイ

Cloudflare アカウントが必要です。始めるだけなら無料プランで足ります(無料プランの Durable Object は SQLite ベースである必要があり、`wrangler.toml` がそう宣言しています。何も書き込みません)。

1. `wrangler.toml` の `ALLOWED_ORIGINS` に Web アプリの origin を入れます(複数ならカンマ区切り、厳密に、`https://` 付き、末尾のスラッシュなし)。ネイティブアプリは `Origin` ヘッダーを送らないため常に許可されます。ブラウザは必ず送るので検査されます(`*` はすべての origin を許可)。同じアカウントのカスタムドメインを使うなら `routes` のコメントを外します。
2. ログインしてデプロイします。
   ```
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   wrangler がアドレス `https://<name>.<サブドメイン>.workers.dev` を表示します。`<name>` は `wrangler.toml` の `name` です。クライアントが使うリレーの origin は、このアドレスの `https` を `wss` に変えたものです。
3. 確認: `curl https://<アドレス>/health` が `{"ok":true,"service":"gleanash-relay","protocol":1}` を返します。
4. origin ルールの確認: 許可された `Origin` を付けて `/v1/room/00000000000000000000000000000000` に WebSocket アップグレードのリクエストを送ると `400`(許可されたが id がない)、それ以外の origin なら `403` です。

### Cloudflare ダッシュボードで確認する設定

- **Workers & Pages → Worker → Settings → Observability**: Workers Logs は**オフ**(`wrangler.toml` が `[observability] enabled = false` を設定します)。リクエストログの URL にルーム id が含まれるためです。同じ理由で、通常運用では `wrangler tail` も実行しないでください。
- **Durable Objects**: 初回デプロイ後に `Room` 名前空間ができます。設定することはありません。ストレージは 0 バイトのままです。

### 上限(`wrangler.toml` の `[vars]`)

| 変数 | 既定値 | |
|---|---|---|
| `MAX_PEERS` | 16 | ルームあたりの接続数 |
| `MAX_MESSAGE_BYTES` | 262144 | WebSocket メッセージ1件あたり(ルーティングヘッダー込み) |
| `DAILY_BYTES` | 8589934592 | ルームごとの UTC 1日のソフト上限。メモリ上のみ(ルームが休止するとリセット) |
| `DAILY_MESSAGES` | 200000 | ルームごとの UTC 1日の受信メッセージのソフト上限。`DAILY_BYTES` と同じくメモリ上のみ。ping(ランタイムが応答)は数えない。超えると `error daily messages`、close `4030` |
| `RATE_PER_SEC` / `RATE_BURST` | 300 / 600 | 接続ごとの毎秒メッセージ数(トークンバケット) |
| `STALE_MS` | 60000 | 無音の接続は、同じ id の別インスタンスに置き換えられることがある |
| `BLOB_CAP` | 10485760 | BLOB 断片ごとの `offset + payload` バイト数: 超えた断片は転送せず、送信元を `4031` で閉じる |

1日の上限2つはソフトです。メモリ上にあり、ルームがハイバネートするとリセットされるため(リレーはストレージに書き込みません)、悪用コストを抑えるもので、厳密な保証ではありません。

値は `wrangler.toml` で変更し、`npx wrangler deploy` を再実行してください(ダッシュボードの変数として設定することもできます)。

## アップデート

もう一度 `npx wrangler deploy` を実行します。新しいバージョンをデプロイすると開いている WebSocket は切断されますが、クライアントがバックオフ付きで再接続し、セッションはデータを失わずに再開します。

## ライセンス

Copyright 2026 Ninthcell Studio. Apache License 2.0 で提供しています。[LICENSE](LICENSE) をご覧ください。
