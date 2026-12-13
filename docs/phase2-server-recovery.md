# ノイキス Phase2 日次更新：サーバー移行設計

作成日：2026年12月12日（日本時間）。2026年12月13日に利用者の本番復旧承認を受け、全件検証・公開・06:00 JST定期起動まで適用済み。実行結果、公開URL、切戻し対象は[本番復旧記録](phase2-production-recovery-20261213.md)を参照。以下の「適用順序」は当初の設計手順として残す。

## 解決する問題

Claudeの現在の実行環境では、カラーミーMCPの応答をPythonから読めず、正常な商品API応答を集計に渡せない。タスクの文章やページ件数を変えるだけではこの経路を復旧できない。

既存の`warehouse-system`サーバー内でAPIを直接読み取り、検証・集計・公開データ保存を完結させる。AIの会話に全商品や受注明細を渡す処理をなくす。

## 調査で確認した既存資源

- 本番：`warehouse-system-pi.vercel.app`、GitHub `Miyuu87/warehouse-system`、基準commit `385fcbbb327ea82d2dac76b71de456da5c603c9c`。
- `COLORME_ACCESS_TOKEN`は本番・previewにsensitive変数として存在。値は取り出していない。
- 既存の読み取り専用`/api/test-colorme-products`で、実際に商品情報を取得できることを確認。既存の同期・snapshot処理は実行していない。この確認は全件取得や新実装の試運転ではない。
- Supabaseの既存`colorme_oauth_get_token`はservice_roleだけが実行でき、受注用の`read_sales`認証を返す。既存stateのショップIDは`PA01330949`。商品用と受注用を同じトークンとは扱わない。
- 既存Supabaseに`pg_cron`、`pg_net`、Vaultが導入済み。cronのタイムゾーンはGMT。
- カラーミートークンの新規発行・チャットへの貼り付けは前提にしない。追加するのは更新処理専用のランダムな実行キーで、サーバー側で生成・登録する。

## 追加する構成

| 対象 | 内容 |
| --- | --- |
| `POST /api/phase2/update` | 専用Bearerキーで実行。既定は`validate`。商品と受注をGETし、3JSONを生成。 |
| `GET /api/phase2/data/{new,ranking,related}.json` | 最後に正常保存した3JSONだけを配信。APIトークン、元受注明細、内部エラーは返さない。 |
| `phase2_cache` | 3JSONを1行にまとめて保存。検証完了後だけ1トランザクションで更新。 |
| `phase2_update_state` | 公開可否と360秒の実行所有権。公開は初期状態で無効。 |
| `phase2_runs` | 実行状態と集計件数のみ。顧客情報や生API応答は保存しない。 |
| 定期起動 | 承認・実測確認後、既存Supabase cronから毎日06:00 JSTに1回POST。 |
| 既存公開URL | `nk-phase2-data.vercel.app/data/*.json`を新しい公開APIへ転送する設定案を用意。切替は実測検証後。 |

既存のWMSデータ、実在庫、商品本体、注文、価格グループを変更するコードは追加しない。価格グループ更新は12月11日の最新指示どおり停止を維持する。

## 取得と集計

商品は公開状態に限定し、50件ずつ取得する。2417件なら49ページだが固定ページ数にはせず、毎回の`meta.total/limit/offset`と取得数を照合する。受注は100件ずつ、実行開始時を基準に直前168時間を取得する。両トークンのショップIDを先に確認する。

商品追加によるページずれを抑えるため、商品登録時刻の上限を開始時に固定する。全ページで総数を照合し、短いページ・重複ID・総数変動・不正な応答があれば中断する。API自体を原子的なスナップショットにする保証ではない。

- 新着：ウェア・雑貨・予約を各12件。登録日時の降順、同日時は数値PID降順。全件タブは既存の標準出力なので`new.all`は空配列。
- ランキング：直前168時間の販売個数順。同数量は数値PID降順。キャンセル・無償明細・現在購入できない商品を除外。
- 予約：商品名の文字列`【予約】`で判定。
- 関連商品：既存allowlistの32グループと実際の所属グループだけを使用。各12件、新着順、空グループも残す。
- 現在の税込販売価格を使用。通常価格はショップ税設定と現在の税込価格が整合する場合だけ計算し、確定できなければ`null`。
- 候補が1000商品未満、受注0件、必須情報欠落、不明な在庫、意味を確認できていない`max_num=0`等は公開を止める。

API呼び出しは原則1秒以上の間隔で行い、429/一時障害を限定的に再試行する。取得予算240秒、関数上限300秒。制限時間を超える場合は前回データを残し、分割実行等を別途検討する。

## 個人情報と公開制御

受注APIの`fields`から顧客・配送先を除外する。さらに各明細をID・商品ID・数量・税込価格へ投影し、名入れ等の`customizations`も保持しない。商品も原価・内部メモ・説明HTMLを保持しない。

公開カードは`id/name/price/regularPrice/image/preorder`の6項目だけ。新規3テーブルはRLSを有効にし、anon/authenticatedには権限を付与しない。新規RPCはsecurity invoker、service_role専用。

期限切れの実行や、後から戻ってきた古い実行は保存できない。保存後に応答だけ失われた場合は同一runの確定状態を確認し、再公開を繰り返さない。失敗時は既存の内容と`updatedAt`を保持する。

## 適用順序（設計時の手順。本番適用済み）

1. 本番変更前にこの差分を承認する。基準mainが進んでいれば最新版へ整合させる。
2. 新規専用キーを生成し、Vercel本番の`PHASE2_UPDATE_SECRET`とSupabase Vaultの`phase2_update_secret`へ同じ値を保存する。秘密値をログ、コード、タスク本文へ書かない。
3. 新規migrationを適用する。既存テーブルは変更しない。`publish_enabled=false`のままコードを本番へデプロイする。
4. 認証付きPOSTで`{"mode":"validate"}`を実行する。全商品・7日分受注のページ完了、候補1000件以上、所要時間、3JSONの件数、価格と在庫の代表例を確認する。エラーがあれば安全なissuesを元に原因を直し、先に公開へ進まない。
5. 検証成功後に公開を有効にし、`{"mode":"publish"}`を1回実行する。DB保存と3つの公開APIの内容・共通日時・件数が一致することを確認する。
6. `nk-phase2-data`の既存JSONをそのまま回復用に残したpreviewを作成し、`deploy/phase2-public-data/vercel.json`の転送を検証する。HTTP、CORS、キャッシュ、noindex、商品リンクを確認してから本番へ切り替える。
7. 下記の06:00 JST定期起動を1つだけ登録する。Claudeの既存タスクは取得・集計・公開を止め、公開データの更新確認と失敗通知だけへ変更する。Claude側はこの接続から編集できないため、切替時に担当会話へ依頼する。

この手順に沿って本番の全件検証、公開、cron登録を実施した。単体テストに加え、実APIの全件取得と固定公開URLの応答で復旧を確認している。

### 定期起動設定

既存cronがGMTであることを再確認してから使う。`21:00 UTC`は翌日の`06:00 JST`。先にVaultと更新APIの動作を確認し、同名ジョブや旧起動元との二重登録を避ける。

```sql
select cron.schedule(
  'noikisu-phase2-daily',
  '0 21 * * *',
  $job$
  select net.http_post(
    url := 'https://warehouse-system-pi.vercel.app/api/phase2/update',
    body := '{"mode":"publish"}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'Authorization','Bearer ' || (
        select decrypted_secret from vault.decrypted_secrets
        where name = 'phase2_update_secret'
      )
    ),
    timeout_milliseconds := 280000
  );
  $job$
);
```

`net.http_post`のrequest IDは受付確認であり更新完了ではない。`phase2_runs.status`と公開JSONの`updatedAt`を完了の根拠にする。

## 公開方式が変わる点

従来の静的3ファイルの再デプロイから、サーバーで確定した同一世代の3JSONを配信する方式へ移る。既存URL・JSON形式・48時間の有効期限は維持する。

DB内での3JSON更新は原子的だが、閲覧者の3回のHTTPアクセスやCDNキャッシュは瞬間的に異なる世代を返し得る。現行UIは各セクションを独立に扱う。完全に同じ世代を1回で取得する契約は追加していない。

配信は新しいサーバーとDBに依存する。転送先が障害の場合、元の静的ファイルへ自動的に戻るわけではない。5分のキャッシュで通常アクセスを抑え、障害時は汎用503。必要なら下記手順で旧配信へ戻す。追加の有料プランや新プロジェクトは作らないが、実行・配信分は既存の利用量に加わる。

## 切戻し

- 新しいcronを停止し、`phase2_update_state.publish_enabled=false`にする。
- `nk-phase2-data`を切替直前の正常デプロイへ戻す。旧データの日時を書き換えて延命しない。
- 専用テーブル・run履歴は調査のため保持する。既存在庫同期や受注同期は停止しない。
- 旧Claudeの集計は実行環境問題が解消したことを確認するまで再開しない。

## 検証方法

Node 24で`npm ci`後、`npm run test:phase2`。PGliteによる隔離されたPostgreSQLテストを含む。本番DBはテストに使用しない。

型検査：`npx tsc --noEmit --incremental false`。変更箇所のESLintとNext.js本番ビルドも確認する。既存秘密値を取り出さず、ローカルビルドではSupabaseのURL・公開キー・サーバーキーに無効なダミー値を使用する。

### Previewでの管理キー未設定に対応

最初の自動Previewは、既存の`sync-colorme-cron`がモジュール読込時にSupabaseクライアントを作成し、Previewに存在しない管理キーを要求したため失敗した（`supabaseKey is required`）。同じ構造の既存5ルートを、各リクエストの`try`内で既存の`createServerSupabase()`を呼ぶ形に変更する。ビルド時には管理キーを要求せず、実行時に未設定なら既存のエラー応答で停止する。

本番の管理キーをPreviewへ追加しない。Previewと同じ条件の確認には、公開URL・anonキーだけに無効なダミー値を指定し、`SUPABASE_SERVICE_ROLE_KEY`を未設定にしたビルドも使用する。このビルド成功はデータベース接続や全件集計の成功を意味しない。

## 参照

- [カラーミー公式API](https://developer.shop-pro.jp/docs/colorme-api)
- [公式OpenAPI](https://api.shop-pro.jp/v1/spec/open_api.json)
- [Supabase Cron](https://supabase.com/docs/guides/cron)
- [Supabase pg_net](https://supabase.com/docs/guides/database/extensions/pg_net)
- [Supabase Vault](https://supabase.com/docs/guides/database/vault)
