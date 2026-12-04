// CSS を BSD スタイル（{ を次の行・4字下げ）にそろえる
// JS / TS は ESLint が受け持つ。ESLint は CSS を扱えないので、CSS だけこのスクリプトで js-beautify を使う
// （VS Code の CSS 整形も中で js-beautify を使っているので、保存したときと同じ形になる）
//
// 使い方：node scripts/format-css.mjs          … 整形して書きかえる
//         node scripts/format-css.mjs --check  … 書きかえずに確かめるだけ（そろっていなければ終了コード 1）
// ふだんは npm run format / npm run format:check から呼ばれる
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import beautify from "js-beautify";

const check = process.argv.includes("--check");
const options = { indent_size: 4, brace_style: "expand", end_with_newline: true, eol: "\n" };

// Git で管理している .css だけを対象にする（node_modules・dist・public は入れない）
const files = execFileSync("git", ["ls-files", "*.css"], { encoding: "utf8" })
    .split("\n")
    .filter(f => f && !f.startsWith("public/"));

const changed = [];
for (const file of files)
{
    const before = readFileSync(file, "utf8");
    const after = beautify.css(before, options);
    if (before === after)
    {
        continue;
    }
    changed.push(file);
    if (!check)
    {
        writeFileSync(file, after);
    }
}

if (check && changed.length > 0)
{
    console.error("CSS の形がそろっていません（npm run format で直せます）：");
    for (const file of changed)
    {
        console.error(`  ${file}`);
    }
    process.exit(1);
}
console.log(check ? `CSS：${files.length} ファイルを確認しました` : `CSS：${changed.length} ファイルを整形しました`);
