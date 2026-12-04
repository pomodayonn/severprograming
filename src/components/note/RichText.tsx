// 書式つきで書ける欄（11/25〜。12/1 に NoteCanvas.tsx から分けた）
import { memo, useEffect, useLayoutEffect, useRef } from "react";
import type { NotePart } from "../../beans/NotePart";
import { continueList, fromNodes, parseRich, stringifyRich, toHtml } from "../../lib/rich";
import { charsBefore, editors, savedRange, selectChars } from "./editing";
import type { Handlers } from "./types";

/**
 * 書式つきで書ける欄（11/25。前は textarea で、文字しか書けなかった）。
 * 文字は part.text（書式なし）、書式は part.style（JSON）に入れる。形は lib/rich.ts。
 * 中身はブラウザ（contentEditable）が書きかえるので、こちらから HTML を入れ直すのは、外から text・style が変わったとき
 * （元に戻す・AIのまとめ・別の端末から受け取ったとき）だけ。自分で書いた分は last に覚えておき、入れ直さない（カーソルが飛ばないように）
 */
export const RichText = memo(function RichText({
    part: p,
    h,
    placeholder,
}: {
    part: NotePart;
    h: Handlers;
    placeholder: string;
})
{
    const ref = useRef<HTMLDivElement>(null),
        last = useRef<{ text: string; style: string } | null>(null);
    const cur = useRef(p);
    cur.current = p;
    const keepSel = useRef<[number, number] | null>(null); // 書式を直したあと、画面を作り直してから選び直す範囲（文字数）
    useLayoutEffect(() =>
    {
        const el = ref.current;
        if (!el)
        {
            return;
        }
        if (last.current && last.current.text === p.text && last.current.style === p.style)
        {
            return;
        }
        el.innerHTML = toHtml(p.text, parseRich(p.style, p.text.length));
        last.current = { text: p.text, style: p.style };
        if (keepSel.current)
        {
            selectChars(el, ...keepSel.current);
            keepSel.current = null;
        }
    }, [p.text, p.style]);
    // 11/25 夕：書式のボタン（マーカーを消す・書式を消す）から、選んだ範囲の書式を保存の形のほうで直せるようにする
    useEffect(() =>
    {
        const el = ref.current;
        if (!el)
        {
            return;
        }
        editors.set(el, (fn) =>
        {
            const q = cur.current,
                r = savedRange;
            if (!r || !el.contains(r.startContainer))
            {
                return;
            }
            const a = charsBefore(el, r.startContainer, r.startOffset),
                b = charsBefore(el, r.endContainer, r.endOffset);
            const res = fn(q.text, parseRich(q.style, q.text.length), Math.min(a, b), Math.max(a, b)),
                text = res.text ?? q.text;
            const style = stringifyRich(res.rich, text.length);
            if (style === q.style && text === q.text)
            {
                return;
            }
            keepSel.current = res.sel ?? [Math.min(a, b), Math.max(a, b)];
            h.upd(q.partId, { text, style });
        });
        return () =>
        {
            editors.delete(el);
        };
    }, [h]);
    const onInput = () =>
    {
        const el = ref.current;
        if (!el)
        {
            return;
        }
        const q = cur.current,
            { text, runs } = fromNodes(el);
        const style = stringifyRich({ align: parseRich(q.style).align, runs }, text.length);
        last.current = { text, style };
        if (text === q.text && style === q.style)
        {
            return;
        }
        // 文字があふれたら、あふれた分だけ部品を高くする（下の部品は grow でずらす）
        const over = el.scrollHeight - el.clientHeight;
        h.upd(q.partId, over > 0 ? { text, style, height: q.height + over } : { text, style });
    };
    const align = parseRich(p.style).align ?? "left";
    return (
        <div
            ref={ref}
            className={`rt-edit h${p.headingLevel}`}
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label={placeholder}
            data-ph={placeholder}
            style={{ textAlign: align }}
            onInput={onInput}
            onFocus={() => h.select(p.partId)}
            onKeyDown={(e) =>
            {
                if (e.key !== "Enter" || e.nativeEvent.isComposing)
                {
                    return;
                }
                e.preventDefault();
                // 11/25 夜：箇条書き・番号の行なら、次の行にも印を付ける（印だけの行なら箇条書きを終わる）
                const el = ref.current,
                    s = document.getSelection(),
                    q = cur.current;
                if (el && s && s.rangeCount && s.isCollapsed && el.contains(s.anchorNode))
                {
                    const pos = charsBefore(el, s.anchorNode!, s.anchorOffset),
                        rich = parseRich(q.style, q.text.length),
                        r = continueList(q.text, rich.runs, pos);
                    if (r)
                    {
                        keepSel.current = [r.caret, r.caret];
                        h.upd(q.partId, {
                            text: r.text,
                            style: stringifyRich({ ...rich, runs: r.runs }, r.text.length),
                        });
                        return;
                    }
                }
                document.execCommand("insertLineBreak");
            }}
            onPaste={(e) =>
            {
                e.preventDefault();
                document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
            }}
        />
    );
});
