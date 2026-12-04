// ノートの文字の書式を直すための道具（11/25〜。12/1 に NoteCanvas.tsx から分けた）
// ・savedRange：最後に選んでいた文字の範囲（ボタンを押すと選択が外れるので覚えておく）
// ・exec・setPt・currentPt：ブラウザの書式のコマンドを使って、選んだ文字の書式・大きさを変える
// ・editors・editSel：書式を「保存の形」（lib/rich.ts）のほうで直す（マーカーを消す・書式を消す・箇条書き）
// ・charsBefore・selectChars・rangeOfChars：欄の中の「何文字目か」と、画面の位置（Range）を行き来する
import { clampPt, fromNodes, type Rich } from "../../lib/rich";

/** ノートの中で最後に選んでいた文字の範囲（11/25）。選択肢（select）や色のボタンを押すと選択が外れるので、押す前の範囲を覚えておく */
export let savedRange: Range | null = null;
if (typeof document !== "undefined")
{
    document.addEventListener("selectionchange", () =>
    {
        const s = document.getSelection();
        if (!s || !s.rangeCount)
        {
            return;
        }
        const r = s.getRangeAt(0),
            box = (
                r.commonAncestorContainer instanceof Element
                    ? r.commonAncestorContainer
                    : r.commonAncestorContainer.parentElement
            )?.closest(".rt-edit");
        if (box)
        {
            savedRange = r.cloneRange();
        }
    });
}
/** 覚えておいた範囲を選び直して、ブラウザの書式のコマンドを実行する。中身が変わると、その欄の onInput が呼ばれて保存の形になる */
export function exec(cmd: string, value?: string)
{
    const r = savedRange,
        box =
            r &&
            (r.commonAncestorContainer instanceof Element
                ? r.commonAncestorContainer
                : r.commonAncestorContainer.parentElement
            )?.closest(".rt-edit");
    if (!r || !(box instanceof HTMLElement) || !box.isConnected)
    {
        return false;
    }
    box.focus();
    const s = document.getSelection();
    s?.removeAllRanges();
    s?.addRange(r);
    document.execCommand("styleWithCSS", false, "true");
    document.execCommand(cmd, false, value);
    return true;
}
/** 選んだ文字の大きさを pt で変える（11/25 夕）。ブラウザのコマンドは 1〜7 の7段階しかないので、
 *  いったん「7」（xxx-large）にしてから、その部分だけ pt に書きかえ、もう一度 onInput を呼ぶ */
export function setPt(pt: number)
{
    if (!exec("fontSize", "7"))
    {
        return;
    }
    const box = document.activeElement;
    if (!(box instanceof HTMLElement) || !box.classList.contains("rt-edit"))
    {
        return;
    }
    box.querySelectorAll<HTMLElement>("[style*=\"xxx-large\"], font[size=\"7\"]").forEach((el) =>
    {
        el.removeAttribute("size");
        el.style.fontSize = `${pt}pt`;
    });
    box.dispatchEvent(new Event("input", { bubbles: true }));
}
/** 今カーソルのある所の文字の大きさ（pt）。ノートの外なら null */
export function currentPt(): number | null
{
    const r = savedRange;
    if (!r)
    {
        return null;
    }
    const n = r.startContainer,
        el = n instanceof Element ? n : n.parentElement;
    if (!el || !el.closest(".rt-edit"))
    {
        return null;
    }
    return clampPt(parseFloat(getComputedStyle(el).fontSize) * 0.75) ?? null;
}

/** 書式つきの欄ごとの「選んだ範囲の書式を直す」関数（11/25 夕） */
type EditFn = (text: string, rich: Rich, a: number, b: number) => { text?: string; rich: Rich; sel?: [number, number] };
export const editors = new WeakMap<HTMLElement, (fn: EditFn) => void>();
/** 欄の先頭から、その位置までの文字数（text の何文字目か）。lib/rich.ts の fromNodes と同じ数え方 */
export function charsBefore(box: HTMLElement, node: Node, offset: number): number
{
    const r = document.createRange();
    r.setStart(box, 0);
    r.setEnd(node, offset);
    return fromNodes(r.cloneContents() as unknown as Parameters<typeof fromNodes>[0], { keepLastBr: true }).text.length;
}
/** 作り直した欄（toHtml の形：文字・<span>・<br>）で、a〜b 文字目を選ぶ */
export function selectChars(box: HTMLElement, a: number, b: number)
{
    const r = rangeOfChars(box, a, b);
    box.focus();
    const s = document.getSelection();
    s?.removeAllRanges();
    s?.addRange(r);
}
/** 欄の a〜b 文字目を指す Range（選びはしない。検索の印にも使う） */
export function rangeOfChars(box: HTMLElement, a: number, b: number): Range
{
    const at = (pos: number): [Node, number] =>
    {
        let n = 0;
        const w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        for (let x = w.nextNode(); x; x = w.nextNode())
        {
            if (x.nodeType === 3)
            {
                const len = x.textContent?.length ?? 0;
                if (pos <= n + len)
                {
                    return [x, pos - n];
                }
                n += len;
            }
            else if (x.nodeName === "BR")
            {
                if (pos === n)
                {
                    return [x.parentNode!, Array.prototype.indexOf.call(x.parentNode!.childNodes, x)];
                }
                n += 1;
            }
        }
        return [box, box.childNodes.length];
    };
    const r = document.createRange(),
        [sn, so] = at(a),
        [en, eo] = at(b);
    r.setStart(sn, so);
    r.setEnd(en, eo);
    return r;
}
/** 今選んでいる欄の書式を、保存の形のほうで直す */
export function editSel(fn: EditFn)
{
    const r = savedRange,
        el =
            r &&
            (r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement)?.closest(
                ".rt-edit",
            );
    if (el instanceof HTMLElement)
    {
        editors.get(el)?.(fn);
    }
}

/** 部品の枠（文字の外）を押したら、書いていた欄から出る（ドラッグはフォーカスを動かさないので、Ctrl＋C が文字のコピーのままになってしまう） */
export function blurEditor(target: EventTarget)
{
    const a = document.activeElement;
    if (a instanceof HTMLElement && a.isContentEditable && !(target instanceof Element && target.closest(".rt-edit")))
    {
        a.blur();
    }
}
