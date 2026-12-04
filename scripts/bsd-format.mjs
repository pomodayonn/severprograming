// フロントエンドのファイルを BSD スタイルにそろえる（12/3）
//
// 【このファイルで何が起きているか】
// 1. Biome で、4字下げ（scripts/bsd/bsd-biome.json）にして整形する
// 2. TypeScript の読み取り機（typescript パッケージ）でコードを読み、
//    関数・if・for・while・switch・try・class などの「{」を、次の行の頭に移す（BSD スタイル）
//    「} else {」「} catch (e) {」も、「}」「else」「{」をそれぞれ別の行にする
// ・オブジェクト（{ a: 1 }）や型（{ a: number }）、JSX の中の {} は動かさない
// ・ほかの関数に渡す短い関数（useEffect(() => { ... }) や onClick={() => { ... }}）も動かさない（JSX が読みにくくならないように）
// ・対象のファイルは scripts/bsd/files.json。ほかの人のファイルは今までどおり Biome（biome.json）で整形する
//
// 使い方：npm run format（全員のファイルをまとめて整形） / npm run format:check（整形がそろっているか確かめるだけ）
//   このスクリプトだけ：node scripts/bsd-format.mjs [--check]
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const check = process.argv.includes("--check");
const { files } = JSON.parse(readFileSync(new URL("./bsd/files.json", import.meta.url), "utf8"));

/** 1. Biome で4字下げにした中身を返す（元のファイルは書きかえず、一時フォルダの写しを整形する。Biome は1回だけ呼ぶ）
 *  途中で失敗しても、一時フォルダは finally でかならず消す */
function biome4All(list)
{
    const dir = mkdtempSync(join(tmpdir(), "bsd-"));
    try
    {
        for (const f of list)
        {
            mkdirSync(dirname(join(dir, f)), { recursive: true });
            writeFileSync(join(dir, f), readFileSync(f, "utf8").replace(/\r\n/g, "\n"));
        }
        const conf = resolve("scripts/bsd/bsd-biome.json");
        const args = ["format", "--write", `--config-path=${conf}`, ...list];
        // BIOME_BIN：npx を使わずに Biome を動かすとき（オフラインの確認用）
        if (process.env.BIOME_BIN) execFileSync(process.env.BIOME_BIN, args, { cwd: dir, stdio: "pipe" });
        else
            execFileSync(process.platform === "win32" ? "npx.cmd" : "npx", ["--yes", "@biomejs/biome@2.3.8", ...args], {
                cwd: dir,
                stdio: "pipe",
                shell: process.platform === "win32",
            });
        return new Map(list.map(f => [f, readFileSync(join(dir, f), "utf8")]));
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** 行の頭の空白（インデント） */
function indentAt(text, pos)
{
    const start = text.lastIndexOf("\n", pos - 1) + 1;
    return /^[ \t]*/.exec(text.slice(start))[0];
}

/** 2. 「{」を次の行に移す場所と、「} else」を分ける場所を集めて、うしろから順に書きかえる */
function bsd(file, text)
{
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : /\.m?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
    const edits = []; // { at: 文字の位置, insert: 入れる文字, cut: 消す文字数 }

    /** pos の「{」の前の空白を消して、改行＋ownerの行のインデントを入れる（すでに行の頭なら何もしない） */
    const breakBefore = (pos, owner) =>
    {
        let i = pos;
        while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) i--;
        if (i === 0 || text[i - 1] === "\n") return;
        edits.push({ at: i, cut: pos - i, insert: "\n" + indentAt(text, owner.getStart(sf)) });
    };
    const openBrace = node => node.getStart(sf); // Block・ClassDeclaration の本体などの「{」の位置
    const isLocalFunctionValue = fn =>
    {
        // const f = () => { ... } のように、名前を付けて置く関数だけ（ほかの関数に渡す関数は動かさない）
        const p = fn.parent;
        return p && ts.isVariableDeclaration(p) && p.initializer === fn;
    };
    const ownerOf = node =>
    {
        // インデントを合わせる相手（その文の行）
        let n = node;
        while (
            n.parent &&
            !ts.isSourceFile(n.parent) &&
            !ts.isBlock(n.parent) &&
            !ts.isCaseClause(n.parent) &&
            !ts.isDefaultClause(n.parent) &&
            !ts.isModuleBlock(n.parent) &&
            !ts.isClassLike(n.parent)
        )
            n = n.parent;
        return n;
    };

    const visit = node =>
    {
        // 関数・メソッド・コンストラクタ・get/set の本体
        if (
            (ts.isFunctionDeclaration(node) ||
                ts.isMethodDeclaration(node) ||
                ts.isConstructorDeclaration(node) ||
                ts.isGetAccessorDeclaration(node) ||
                ts.isSetAccessorDeclaration(node) ||
                (ts.isFunctionExpression(node) && isLocalFunctionValue(node))) &&
            node.body
        )
            breakBefore(openBrace(node.body), ownerOf(node));
        if (ts.isArrowFunction(node) && ts.isBlock(node.body) && isLocalFunctionValue(node))
            breakBefore(openBrace(node.body), ownerOf(node));
        // class・interface・enum の本体
        if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node))
        {
            const brace = node.getChildren(sf).find(c => c.kind === ts.SyntaxKind.OpenBraceToken);
            if (brace) breakBefore(brace.getStart(sf), node);
        }
        // if・for・while・do・switch・try
        const stmtBlock = (blk, owner) => blk && ts.isBlock(blk) && breakBefore(openBrace(blk), owner);
        if (ts.isIfStatement(node))
        {
            stmtBlock(node.thenStatement, node);
            if (node.elseStatement)
            {
                const elseKw = node.getChildren(sf).find(c => c.kind === ts.SyntaxKind.ElseKeyword);
                if (elseKw && ts.isBlock(node.thenStatement)) breakBefore(elseKw.getStart(sf), node); // } else → }\nelse
                if (ts.isBlock(node.elseStatement)) stmtBlock(node.elseStatement, node);
                // else if は、if の側で処理される（インデントは最初の if にそろえる）
            }
        }
        if (
            ts.isForStatement(node) ||
            ts.isForOfStatement(node) ||
            ts.isForInStatement(node) ||
            ts.isWhileStatement(node)
        )
            stmtBlock(node.statement, node);
        if (ts.isDoStatement(node)) stmtBlock(node.statement, node);
        if (ts.isSwitchStatement(node)) breakBefore(node.caseBlock.getStart(sf), node);
        if (ts.isTryStatement(node))
        {
            stmtBlock(node.tryBlock, node);
            if (node.catchClause)
            {
                breakBefore(node.catchClause.getStart(sf), node); // } catch → }\ncatch
                stmtBlock(node.catchClause.block, node);
            }
            if (node.finallyBlock)
            {
                const fin = node.getChildren(sf).find(c => c.kind === ts.SyntaxKind.FinallyKeyword);
                if (fin) breakBefore(fin.getStart(sf), node);
                stmtBlock(node.finallyBlock, node);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);

    edits.sort((a, b) => b.at - a.at);
    let out = text;
    for (const e of edits) out = out.slice(0, e.at) + e.insert + out.slice(e.at + e.cut);
    return out;
}

let bad = 0;
const formatted = biome4All(files);
for (const file of files)
{
    const before = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const after = bsd(file, formatted.get(file));
    if (after === before) continue;
    if (check)
    {
        console.log(`形式がそろっていません：${file}`);
        bad++;
    }
    else
    {
        writeFileSync(file, after);
        console.log(`整形しました：${file}`);
    }
}
if (check && bad)
{
    console.log(`\n${bad} 個のファイルの形式がそろっていません。npm run format を流してください。`);
    process.exit(1);
}
console.log(check ? "BSD スタイルのファイルは、すべてそろっています。" : "BSD スタイルの整形が終わりました。");
