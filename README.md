# るんです。（Vite + React + TypeScript）

外部設計書 v1.0（あどれなりん）と要件定義書にそろえた画面（G001〜G011）。

```
npm install
npm run dev      # 開発
npm run build    # 型チェック + 本番ビルド
```

## ローカルで動かす
- フロントに必要な値（Neon Auth・Neon Data API・サーバーの URL）は `.env.development` に入っているので、`npm install` → `npm run dev` だけで動く（ログインは Neon のアカウント）
- 自分だけ値を変えたいときは `.env.example` を `.env.development.local` にコピーして書きかえる（GitHub には上がらない）
- サーバー（`server` フォルダ）も動かしたい人は、`server/.env` の値をチームの福山に聞く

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
| 共通の外枠（紫のヘッダー・ログアウト・左の階層・右サイド） | `components/Shell.tsx` |
| G001 ログイン / G002 新規登録（ログインID＋パスワード＋再入力） | `components/Auth.tsx` |
| G003 科目一覧（科目の作成・名前の編集・削除） | `components/SubjectList.tsx` |
| G004 学習画面（階層／部品、ノート、関連図／目次、資料・AI・テスト一覧・模擬テストのボタン） | `components/Study.tsx` + `NoteCanvas.tsx` + `RelationGraph.tsx` |
| G005 資料表示 / G006 文字起こし修正 | `components/Material.tsx` |
| G007 送信内容・提案確認（AIに送る内容の編集と、提案の確認） | `components/AiSend.tsx` |
| G008 テスト作成 / G009 解答 / G010 結果 / G011 一覧 | `components/Tests.tsx` |

## 差し替え口（実装時にここだけ置き換える）
- `services/ai.ts`：AI機能の窓口。サーバー経由でAIサービスを利用する。API未設定時の仮AIは開発環境に限定し、本番環境では設定エラーとする。
- `services/ocr.ts`：文字起こし（いまは仮実装。実装時は Tesseract.js など、ブラウザの中で処理）
- `services/db.ts`：前の保存場所に残っているデータを消すだけ（保存は Manager → `dao/` の IndexedDB、アカウントへの同期は `SyncManager`）
- `state/app.tsx`：ログイン中の学生・画面遷移・未保存ノートの確認・ダイアログ

## 決めごと（打ち合わせ・外部設計書より）
- ログインしないと使えない。データは学生ごとに端末へ保存し、ログアウトしても消さない
- ノートは「保存」を押したときだけ保存。未保存のまま別の画面へ移ろうとすると確認が出る
- AIは1日20回まで。1万文字を超えると分けて送り、回数を余分に消費する
- 単語テストはAIを使わない。採点は「意味→用語」だけ（全角半角・大文字小文字・前後の空白は区別せず全体一致）
- 解き直しの解答は保存しない。過去の結果は、テストを選んでそのまま見る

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

