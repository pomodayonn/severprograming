# 第33弾：遠隔テスト保存の権限境界試作（合成DB専用）

第32弾の合成PostgreSQLでは35項目が成功したが、試験用GRANTで本人のreceipt偽造と下位関数直呼出を再現した。今回は既存試験を残してその後に権限分離を適用し、両方を拒否することを検証する。

- SECURITY DEFINERは公開入口1個だけ。所有者はNOLOGIN、NOBYPASSRLS、テーブル非所有の専用ロール。下位関数はSECURITY INVOKERのまま専用ロールに限定。固定search_path、JWT由来ID、RLS、所有者条件を維持。模擬auth.user_id()はSET LOCALで設定されたテスト値を読むだけで、実JWTの検証ではない。
- receipt表は一般ロールから読み書き不可。専用ロールはSELECT/INSERTのみ。元の試験用ポリシーを専用ロールのみに切り替える。旧クライアントの4表への直接DMLと科目・項目のDELETE/TRUNCATEを閉じ、CASCADE経由の削除も防ぐ。4表の本人SELECTは残す。既存UIの保存経路はまだ対応していないため、本番に適用してはならない。
- SQLは合成DB名を要求し、本番用移行ファイルではない。既存提案3関数の本体はロール判定と入口のSECURITY DEFINER以外を維持する。CREATE ROLE/ALTER OWNER/権限継承や実Neonのauth.user_id()がdefiner内で正しく動くかは未検証。実DBの全ロール・継承権限・列権限・既存関数・Data APIの公開範囲の監査が必要。
- 粗粒度ロック、永続的な端末操作記録、完全基準の保存、receiptの保持、送達ack、旧クライアントの移行は残る。既存の19件の不整合には触れない。
