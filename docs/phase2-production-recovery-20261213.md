# ノイキス Phase2 日次JSON：本番復旧記録

2026年12月13日、日本時間。利用者が「日次JSONの本番復旧を進める」と承認した範囲を実施。

## 復旧結果

商品全件と直近168時間の受注を、既存VercelサーバーからカラーミーAPIへ直接GETする方式で取得した。会話画面からの転記やMCP応答のファイル化に依存しない。既存の認証をサーバー内で使用し、トークンの再発行や利用者による貼付は不要だった。

| 項目 | 実測結果 |
| --- | --- |
| 公開商品 | 2,417件、49ページ、重複・欠落検証成功 |
| 掲載候補 | 2,240件（最低1,000件の条件を通過） |
| 候補除外 | 177件 |
| 直近7日分受注 | 211件、3ページ |
| 元受注明細 | 344件、集計対象259件 |
| APIリクエスト | 54回 |
| 本番生成所要時間 | 55.50秒 |
| JSON共通updatedAt | 2026-12-13T00:56:37.548Z（09:56:37.548 JST） |
| 保存完了 | 09:57:33.049 JST |

集計対象に入らない明細は、無償6件、現在の購入可能商品に対応しない明細78件、数量0の明細1件。同一受注内の他の有効明細は集計する。

## 公開確認

- https://nk-phase2-data.vercel.app/data/new.json
- https://nk-phase2-data.vercel.app/data/ranking.json
- https://nk-phase2-data.vercel.app/data/related.json

10:00:03〜04 JSTに固定公開URLの3件がHTTP200を返し、warehouseの直接APIと本文のSHA-256が完全一致することを確認した。previewでも同じ比較を実施済み。

| ファイル | グループ別件数 | 延べ掲載枠 |
| --- | --- | --- |
| new.json | all 0、wear 12、goods 12、pre 12 | 36 |
| ranking.json | all / wear / goods / pre 各12 | 48 |
| related.json | 既存32グループ、各グループ最大12 | 368 |

新着allはサイトの標準商品一覧を使う既存仕様なので0が正常。関連商品の32グループは従来の対応を維持し、新ブランド19グループへの切替は行っていない。

JSONのversion 1、6項目の商品カード、公開URL、48時間の期限は維持。今回のデータの期限は12月15日09:56:37.548 JST。5分キャッシュ、noiseandkisses.com向けCORS、JSON Content-Type、noindexを確認した。previewと固定公開URLのHEAD 200、OPTIONS 204、ETag/Last-Modified 304も全3件成功した。

現行の[トップ用JavaScript](https://web.noikisu.com/nk-phase2/js/top.js?v=7)を直接取得し、新着・ランキングがこの固定URLを参照していることを確認した。48時間を超えたJSONは拒否し、新着は標準の「すべて」へ戻り、ランキングは既存fallbackを表示する実装。JSON期限切れでショップ全体や新着の標準一覧が消えるわけではない。この確認はHTTP応答とコードによるもので、ブラウザ上の視覚確認ではない。

## 本番構成と実行記録

| 対象 | 識別子 |
| --- | --- |
| GitHub PR | Miyuu87/warehouse-system #2、merge済み |
| 動作確認したコード | 935ce89161c63e1bba773806b56c4669303d5c2b |
| warehouse deployment | dpl_2UuvgrZ53yW5QB8JRV2h8chPvPEE |
| JSON proxy preview | dpl_FrNRcGvC9cY9pr3LnFJyUEdBKun4 |
| JSON proxy production | dpl_5p7BGUiTkTKqqsdWsrRDvE8tJhd3 |
| validate run | 50e4c075-b13b-4afd-86e6-289996aa311a、validated |
| publish run | 3362ff71-dbcb-47b1-9406-badafeb6d37f、published |
| Supabase | hihqonvnnknvawaeudsp |
| Supabase cron | job 3、noikisu-phase2-daily、有効 |

cronはGMTで`0 21 * * *`、毎朝06:00 JST。次回予定は12月14日06:00 JST。該当ジョブは1つだけ。既存ジョブは変更していない。Vaultの専用実行キーを参照し、公開APIではなく認証付きPOST `/api/phase2/update` を起動する。

今回の手動publishは正常終了した。将来のcron実行成功は未発生なので、次回以降は`phase2_runs.status=published`とJSONのupdatedAtで確認する。pg_netへの受付だけで更新成功とは扱わない。

新規3テーブルはRLS有効、anon/authenticatedにSELECTなし。新規5関数はsecurity invokerでservice_role専用。publish_enabled=true、実行leaseは解放済み。公開できるのは検証済みの商品カードのみで、顧客情報・元受注明細・認証情報は集計用テーブルや公開JSONに保存・配信しない。

## 修正した障害

1. Previewのビルド時に既存5ルートがSupabase管理キーを要求していた。クライアント作成をリクエスト時へ移し、管理キーをPreviewへ追加せずビルドを成功させた。
2. 受注APIのfields指定で明細内の必要キーが欠落した。商品ID・数量・税込価格等も明示指定し、投影後のデータ構造は維持した。
3. 実際の受注に数量0の明細が1件あった。数量0は販売数に加算せず、他の正数明細は集計する。負数・小数・文字列・nullは検証エラーとする。

最終の46テストが全件成功。管理キーなしでのNext.js本番ビルドも成功。実API全件validateを通過した後、publishでも全件を再取得・検証している。

## 商品グループ統合とClaude側の引継ぎ

商品グループ統合は再開していない。進捗statusはactive、lock_run_idはnull、run 17のfetch_failed・更新0件の記録を維持。商品名・価格・在庫・所属グループ・注文は変更していない。日次JSON処理には価格グループの更新コードを含めていない。

Claudeの既存「ノイキス Phase2 日次更新」は、この接続から変更できていない。二重公開を防ぐため、利用者から担当会話へ次の内容を引き継ぐ。

> 日次JSONの生成・公開は既存Vercel/Supabaseへ移行済みで、毎朝06:00 JSTに動きます。既存のPhase2日次タスクを、公開3URLの更新日時・形式・グループ件数の確認と異常報告だけへ変更してください。確認時刻はサーバー処理完了後の06:10 JSTとし、新しいタスクは作らないでください。商品・受注の再集計、JSONの再公開、日時だけの更新は行わないでください。商品グループ統合および前身2タスクは一時停止を維持し、statusをcompletedに変更せず、価格グループ更新も再開しないでください。related.jsonの新ブランド切替も別作業です。

## 切戻し対象

切替前のJSON静的配信はdeployment `dpl_CVavGpQ4dqJjqvkW93Ds8KH3fadB`。5ファイルの原文・SHA-1を退避済み。新しいcronを無効にし、publish_enabled=falseにしたうえで、必要ならこの配信へ戻す。旧JSONの日時を延長しない。

新方式はVercel関数とSupabaseに依存し、障害時に旧静的ファイルへ自動的に戻る構成ではない。検証や取得に失敗した場合は、最後に成功したJSONと日時を保持する。
