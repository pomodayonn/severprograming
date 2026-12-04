// コードの形をそろえる設定（ESLint）
// BSD スタイル：波かっこ { は次の行、字下げは4字幅、if などは1行でも { } を付ける
// 形だけを見る設定なので、バグを探すルールは入れていない
// npm run format で自動整形、npm run format:check で確認（CI でも使う）
// CSS は ESLint では扱えないので scripts/format-css.mjs（js-beautify）が受け持つ
import stylistic from "@stylistic/eslint-plugin";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// 整形の対象：フロント（src）、テスト（tests）、サーバー（server/src・server/scripts）、補助スクリプト（scripts）、Vite の設定
const TARGET_FILES = [
    "src/**/*.{js,jsx,ts,tsx}",
    "tests/**/*.{js,ts,tsx}",
    "server/src/**/*.js",
    "server/scripts/**/*.js",
    "scripts/**/*.{js,mjs}",
    "vite.config.ts",
];

// 整形しないもの
const IGNORED_FILES = [
    "**/node_modules/**", // 外から入れたパッケージ
    "**/dist/**", // ビルドの結果（自動で作られる）
    "public/**", // 文字起こしの部品など、外から写したファイル
];

export default [
    {
        ignores: IGNORED_FILES,
    },
    {
        files: TARGET_FILES,
        languageOptions: {
            parser: tseslint.parser,
            ecmaVersion: "latest",
            sourceType: "module",
            parserOptions: { ecmaFeatures: { jsx: true } },
        },
        linterOptions: {
            reportUnusedDisableDirectives: "off",
        },
        // react-hooks は、コード中の「eslint-disable」コメントが指すルール名を認識させるためだけに読み込む（ルールは使っていない）
        plugins: { "@stylistic": stylistic, "react-hooks": reactHooks },
        rules: {
            ...stylistic.configs.customize({
                indent: 4,
                quotes: "double",
                semi: true,
                jsx: true,
                braceStyle: "allman",
                commaDangle: "always-multiline",
                arrowParens: false,
            }).rules,
            // 1行の if でも { } を改行して書く
            "@stylistic/brace-style": ["error", "allman", { allowSingleLine: false }],
            curly: ["error", "all"],
            // JSX を「1行に1つの式」に分けると、行のつなぎ目の空白（全角スペースを含む）が消えて
            // 画面の文字が変わってしまうことがあるので使わない
            "@stylistic/jsx-one-expression-per-line": "off",
            // 自動では直せないので使わない
            "@stylistic/max-statements-per-line": "off",
            "@stylistic/multiline-ternary": "off",
            "@stylistic/operator-linebreak": "off",
        },
    },
];
