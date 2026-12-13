# 商品グループ統合更新：利用者提示の最新版仕様

2026年12月13日に利用者から提示された既存Claudeタスクの仕様。現在はスケジュール無効、進捗`active`、run 17は`fetch_failed`・更新0件。これは再開指示ではなく、移行実装と変更予定の検証の基準とする。

対象ショップはNOISEANDKISSES、PA01330949。2026年12月11日に承認された変更範囲は、SHOP BY PRICE初回登録と旧ブランド所属から新ブランド所属への追加を、商品IDごとにまとめて1回の更新で反映すること。1回最大100商品、開始35分後は新しい商品の更新を始めない。旧ブランドは解除しない。5時台・6時台は開始しない。旧スケジュールはAsia/Tokyoで`17 1,3,7,9,11,13,15,17,19,21,23 * * *`。

## 許可範囲

- updateProductの`product`には`group_ids`だけを渡す。商品名・価格・在庫・SKU/オプション・説明・掲載状態・注文は変更しない。
- 付け外し可能なのは価格子グループ3238717〜3238721のみ。親3238716は追加しない。既にあれば、価格子以外の既存所属として保持する。
- 新ブランド19グループは追加だけ。その他のグループは追加・削除しない。旧ブランドをすべて保持する。
- グループの作成・削除・設定変更、他の定期タスク変更、related.json変更、メール操作・送信はしない。

## 価格子グループ（税込）

| ID | 範囲 |
| --- | --- |
| 3238717 | 1〜1,000円 |
| 3238718 | 1,001〜3,000円 |
| 3238719 | 3,001〜5,000円 |
| 3238720 | 5,001〜10,000円 |
| 3238721 | 10,001円以上 |

対象条件はすべて満たすこと：`display_state==showing`、unlistedでない、名前に福袋を含まない、グループ3171335に属さない、`sales_price_including_tax>0`、開始日が未来でなく終了日が過去でない、購入可能。

購入可能は`stock_managed=false`なら可。それ以外はvariantsがあれば在庫1以上のvariantが一つ以上、variantsがなければ商品在庫1以上。画像有無、最低購入数、最大購入数等のPhase2表示用条件は加えない。

対象外は価格子グループ0件が正しい。非公開の商品は、ブランド取得の範囲でids再取得した商品だけ扱えばよい。全非公開商品の走査は不要。

## ブランド対応表

| 旧ID | 新ID | 名称 |
| --- | --- | --- |
| 1716588 | 3238948 | ACDC RAG |
| 2635046 | 3238949 | POWER TO THE PEOPLE |
| 2587871 | 3238950 | VISION STREET WEAR |
| 1291984 | 3238951 | XTS |
| 2340495 | 3238952 | FILA |
| 2704650 | 3238953 | Purple Cream |
| 2991178 | 3238954 | MYUUA |
| 1232478 | 3238955 | Socksmith |
| 1716589 | 3238956 | MISHKA |
| 1456103 | 3238957 | 47 |
| 3047122 | 3238958 | THRASHER |
| 2549038 | 3238959 | JAWBREAKER |
| 1398824 | 3238960 | MORPH8NE |
| 1391723 | 3238961 | Restyle.pl |
| 2549578 | 3238962 | Demonia |
| 2456623 | 3238963 | TRACY x NOIKISU |
| 3000785 | 3238964 | B Fresh Gear |
| 3013676 | 3238965 | PSYCHO NATION |
| 3047123 | 3238966 | TOY MACHINE |

## 取得・判定

1. 公開商品をdisplay_state=showing、limit=50でmeta.totalまで全ページ取得。元タスクfieldsは`id,name,group_ids,display_state,sales_price_including_tax,stocks,stock_managed,unlisted,sale_start_date,sale_end_date,variants,expl,images`。expl/imagesはMCPファイル保存を狙った付加項目なので、サーバー移行では判定に不要な本文・画像は保存しない。件数不一致・欠落なら書込なしfetch_failed。
2. 旧19・新19グループの商品ID集合を、group_idsで絞りfields=id、limit=50で全件取得する。group_ids絞込応答の所属配列は絞込グループだけに省略される既知の挙動があるため、所属判定・更新には絶対に使わない。所属はids=で再取得する。
3. 価格未処理は現在の価格子集合とあるべき集合が違う商品。ブランド未処理は旧所属から必要となる新所属が不足する商品。商品IDで統合し、価格・ブランド両方未処理を先に、その後片方のみ、各優先度内で商品ID昇順、先頭最大100件。
4. 更新直前にids=最大50件、limit=50、fields=`id,group_ids,display_state,unlisted,sales_price,sales_price_including_tax,price,members_price,stocks,stock_managed,sale_start_date,sale_end_date,variants,name`で再取得し、この最新値で再判定。不要なら書き込まない。
5. 更新リストは最新group_idsから価格子5件だけを除く＋あるべき価格子1件（あれば）＋不足新ブランド。updateProductを1回呼ぶ。価格以外の旧所属は残す。

## 更新後検証

(a) 元の価格子以外の所属がすべて残る。(b) 価格子は期待の1件、対象外は0件。(c) 必要新ブランドがすべて存在。(d) それ以外の所属が増えていない。(e) display_state・sales_price・sales_price_including_tax・price・members_priceが更新直前と同じ。(f) variantsの件数・各model_numberが一致。

在庫が異なればids=で当該商品を再取得し、最新在庫が応答の在庫と同じなら外部変更として記録して継続する。在庫値を更新ペイロードへ入れない。a〜fの不一致、またはAPIエラーが1回の再試行後も続く場合はstopped_errorで停止する。

## 進捗とロック

Supabaseのnk_ops.start_run()/finish_run()を使う。start_runは5〜6時以外で開始。previous_run_unfinished/lockedは書込せず終了し、ロックを自動解除しない。status_completed/status_stopped_errorも開始しない。進捗DB不通なら書込しない。

finish_runは必須。outcomeはprogress/completed/stopped_error/fetch_failed。detailには所要分数、更新済み商品ID、外部在庫変更、異常を記録。残件は初期未処理−この回の解消数を価格・ブランドそれぞれ数える。

残件0なら全公開商品と旧新ブランド集合を再取得し最終照合する。価格未処理0かつ各旧新ブランドのID集合が一致すること。旧にあって新にない分は再処理して照合。新にだけある商品は一覧記録し、完全一致しなければstopped_error。新のみの所属を削除する権限はない。

完了ならcompletedを記録し一時タスクを停止。旧ブランドは保持。Phase2日次タスクの価格差分更新は統合完了記録を条件に再開する。related.jsonの新ブランド切替は別途。

## 現時点の移行作業範囲

Claudeスケジュールは利用者の指示で停止済み。元の前身2タスクも停止中。サーバー側の全件取得、判定、変更予定一覧、検証コードを準備し、ここまでで既存run状態・商品所属・タスクスケジュールを変更しない。

## 読み取り専用の準備コード（2026年12月13日）

`app/lib/group-integration/client.ts`は固定カラーミーAPIのGETだけを実装する。公開商品IDと旧新38グループのID集合を全ページ取得し、その和集合をids=最大50件で再取得して判定エンジンへ渡す。ブランド集合とids再取得にはinclude_unlisted=trueを付ける。絞込応答のgroup_idsは捨てる。

1ページの取得は55秒以内、各GETは最大3試行、呼出間隔は1秒以上。全ページのdriverをVercelの1リクエスト内で回さず、将来の接続時にはページ単位のサーバー処理を外部driverから順次呼ぶ。トークンをチャットへ取り出す運用は採用しない。

`engine.ts`は価格・ブランドの変更予定を純粋関数で算出し、最大100件の候補を返す。更新payloadの生成とa〜fの検証関数もあるが、updateProductを呼ぶwriterやHTTP routeはない。DBやrun管理の呼出、スケジュールの登録もない。

```sh
node --experimental-strip-types --test tests/group-integration-client.test.ts tests/group-integration-engine.test.ts
```

フィクスチャによる48テスト、型検査、ESLint、本番ビルドを確認した。実APIへ接続しての変更予定件数はまだ算出していない。新ブランドだけにある商品は自動削除せず、最終集合不一致として扱う。

日次JSONは別途本番復旧済みだが、そのサーバー処理は商品グループを変更しない。上記の旧Claude仕様にある「統合完了後に日次価格差分更新を再開」は、移行先のwriterと引継ぎの実装が必要。この準備コードの保存や日次JSONの復旧だけで、価格グループ更新は再開しない。
