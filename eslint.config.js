// コードの形をそろえる設定（ESLint）
// BSD スタイル：波かっこ { は次の行、字下げは4字幅、if などは1行でも { } を付ける
// 形だけを見る設定なので、バグを探すルールは入れていない
// npm run format で自動整形、npm run format:check で確認（CI でも使う）
import stylistic from "@stylistic/eslint-plugin";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default [
    {
        ignores: ["**/node_modules/**", "**/dist/**", "public/**"],
    },
    {
        files: ["src/**/*.{js,jsx,ts,tsx}", "tests/**/*.{js,ts,tsx}", "server/src/**/*.js", "scripts/**/*.{js,mjs}", "vite.config.ts"],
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
            "@stylistic/brace-style": ["error", "allman", { allowSingleLine: false }],
            curly: ["error", "all"],
            // 自動では直せないので使わない
            "@stylistic/max-statements-per-line": "off",
            "@stylistic/multiline-ternary": "off",
            "@stylistic/operator-linebreak": "off",
        },
    },
];
