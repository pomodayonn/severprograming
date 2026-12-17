# るんです。（Vite + React + TypeScript）

ノートまとめシステム。実装上の画面IDは G001〜G011 であり、パスワード再設定（外部設計書の G012）は G001 内の表示切り替えで実装する。

```
npm ci
npm run dev      # 開発
npm run build    # 型チェック + 本番ビルド
```

## ローカルで動かす
- フロントエンドの接続先（Neon Auth・Neon Data API・サーバーのURL）は `.env.development` に設定済み。`npm ci` の後に `npm run dev` を実行する。ログインには Neon Auth のアカウントを使用する。
- ローカル環境で接続先を変更する場合は `.env.example` を `.env.development.local` にコピーし、必要な値を書き換える。このファイルは Git の管理対象外である。
- サーバー（`server` フォルダ）も動かしたい人は、`server/.env` の値を管理者に確認する

## Node.js のバージョン
- 推奨は **Node.js 24**（`.nvmrc` に書いてある。CI もこのバージョンで動く）
- 動く範囲は `package.json` の `engines`（22.13 以上の 22 系、または 24 系）

## コードの形（BSD スタイル）
- 波かっこ `{` は次の行に置く。字下げは4字幅。`if` や `for` は1行でも `{ }` を付ける
- JS / TS（`src`・`tests`・`server/src`・`server/scripts`・`scripts`・`vite.config.ts`）は ESLint（`eslint.config.js`）でそろえる
- CSS は ESLint では扱えないので、js-beautify（`scripts/format-css.mjs`）でそろえる
  - `package.json` の `overrides` は、js-beautify が中で使う glob・editorconfig を新しい版に差し替えて、`npm audit` の警告をなくすためのもの（どちらもコマンドで使う部品で、CSS の整形には使っていない）
- `node_modules`・`dist`・`public`（外から写したファイル）は対象外
- JSON（`package.json`・`tsconfig.json` など）は数が少なくほとんど編集しないので、チェックの対象外にしている

```
npm run format        # 全部まとめて整形する
npm run format:check  # 整形がそろっているか確かめるだけ（CI でも実行される）
```

VS Code を使う場合
- おすすめの拡張「ESLint」（dbaeumer.vscode-eslint）を入れると、保存したときに JS / TS が自動でそろう
- CSS は拡張なしで、保存したときに自動でそろう（`.vscode/settings.json` に設定済み）
- まれに、VS Code で保存した CSS が CI のチェックで ✕ になることがある（VS Code の中の js-beautify と、`npm install` で入る js-beautify のバージョンが少し違うため）。そのときは `npm run format` を1回実行する

## 画面と部品の対応
| 画面 | ファイル |
|---|---|
| 共通の画面構成（ヘッダー・ログアウト・左の階層・右サイドバー） | `components/Shell.tsx` |
| G001 ログイン / G002 新規登録（メールアドレス・パスワード・登録時の確認入力） / G001 内のパスワード再設定（外部設計上の G012） | `components/Auth.tsx` |
| G003 科目一覧（科目の作成・名前の編集・削除） | `components/SubjectList.tsx` |
| G004 学習画面（学習項目・資料の階層、ノート、関連図・目次、AI整理・テスト操作） | `components/Study.tsx` + `NoteCanvas.tsx` + `RelationGraph.tsx` |
| G005 資料表示 / G006 文字起こし修正 | `components/Material.tsx` |
| G007 送信内容・提案確認（AIに送る内容の編集と、提案の確認） | `components/AiSend.tsx` |
| G008 テスト作成 / G009 解答 / G010 結果 / G011 一覧 | `components/TestCreate.tsx` / `components/TestAnswer.tsx` / `components/TestResult.tsx` / `components/TestList.tsx` |

## 主なサービスと状態管理
- `services/ai.ts`：AI機能の窓口。サーバー経由でAIサービスを利用する。API未設定時の仮AIは開発環境に限定し、本番環境では設定エラーとする。
- `services/ocr.ts`：Tesseract.js と PDF.js を使用して、ブラウザ内で画像・PDFの文字を読み取る。
- `services/db.ts`：前の保存場所に残っているデータを消すだけ（保存は Manager → `dao/` の IndexedDB、アカウントへの同期は `SyncManager`）
- `state/app.tsx`：ログイン中の学生・画面遷移・未保存ノートの確認・ダイアログ

## 主な仕様
- 利用にはログインが必要である。端末のデータは学生ごとに管理し、ログアウト時に端末データの削除を選択できる。
- ノートは「保存」を押したときだけ保存。未保存のまま別の画面へ移ろうとすると確認が出る
- AIは1日20回まで。1万文字を超えると分けて送り、回数を余分に消費する
- 単語テストはAIを使わない。自動採点は「意味→用語」のみとし、NFKC正規化、小文字化、前後の空白除去、連続する空白の統一後に完全一致で判定する。
- 初回・解き直しともに受験履歴を保存する。過去の解答と採点結果を確認できるが、問題文・模範解答・解説は現在の内容を表示する。

## DBファイルの役割と注意事項
- `db/schema.sql`
  - 新規データベースを構築するためのスキーマ定義。
  - 既存の本番データベースには実行しない。

- `db/rls.sql`
  - 学生ごとのデータアクセスを制限するRLSの定義。
  - 変更・適用時は対象環境と既存ポリシーを確認する。

- `db/migrations/`
  - 既存データベースの構造を段階的に変更するSQLを管理する。
  - 実行前に対象ブランチ、適用履歴、バックアップ、影響範囲を確認する。
  - `001_owner_integrity.sql` は、所有者の不整合19件への対応方針が決まるまで実行しない。
  - `002_word_term_ratio.sql` は、ノートの単語欄の幅を保存するカラムを追加する。

- `db/proposals/`
  - DBの改善案、設計検討、検証用SQLを保管する。
  - 正式なマイグレーションとは区別し、検証用SQLをそのまま本番環境で実行しない。

