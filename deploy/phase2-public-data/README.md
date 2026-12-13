# nk-phase2-data の転送設定

2026年12月13日に全件検証、preview比較、本番URL比較を経て適用済み。詳細は[本番復旧記録](../../docs/phase2-production-recovery-20261213.md)を参照。

このディレクトリを単独で本番デプロイしない。新しいサーバーで全件validateとpublishが成功してから、`nk-phase2-data`の最新デプロイに含まれる既存ファイルをそのまま取得し、`vercel.json`だけをこの設定案へ差し替えてpreviewで確認する。

3つの既存公開パスだけを新APIへ転送し、公開URLとJSONスキーマを維持する。転送先から成功時の5分キャッシュ・CORS・noindexを返す。失敗時の503/no-storeを上書きしない。

`routes`をファイル探索より前に置くため、同名の旧静的JSONが残っていても更新済みサーバー応答を優先する。元ファイルは切戻し用で、転送先エラー時の自動フォールバックではない。

確認対象：3URLのHTTP200、Content-Type、CORS、Cache-Control、noindex、全group件数、updatedAt、ETag/304、OPTIONS、許可外ファイル名。preview成功後だけ本番に切り替える。倉庫システムのルート`vercel.json`として使わない。
