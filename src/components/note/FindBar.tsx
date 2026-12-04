// ノートの中の検索（11/25〜。12/1 に NoteCanvas.tsx から分けた）
import { useEffect, useState } from "react";
import type { NotePart } from "../../beans/NotePart";
import { findInParts, type FindHit } from "../../lib/logic";
import { rangeOfChars } from "./editing";

/**
 * ノートの中の検索（11/25 夜）。Ctrl＋F か「検索」で開く。Enter で次、Shift＋Enter で前、Esc で閉じる。
 * 見つけた部品を選んで、見える所までスクロールし、文字の所に黄色い印を付ける（印は CSS Custom Highlight。使えないブラウザでは部品の枠だけ）
 */
export function FindBar({
    parts,
    root,
    onPick,
    onClose,
    inputRef,
}: {
    parts: NotePart[];
    root: () => HTMLElement | null;
    onPick: (partId: string) => void;
    onClose: () => void;
    inputRef: React.RefObject<HTMLInputElement>;
})
{
    const [q, setQ] = useState(""),
        [i, setI] = useState(0);
    const hits = q.trim() ? findInParts(parts, q) : [],
        n = hits.length,
        cur = n ? hits[Math.min(i, n - 1)] : null;
    useEffect(() =>
    {
        setI(0);
    }, [q]);
    useEffect(() =>
    {
        // 見つけた所に印を付けて、見える所までスクロールする
        const reg = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights,
            HL = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
        reg?.delete("note-find");
        if (!cur)
        {
            return;
        }
        onPick(cur.partId);
        const el = root()?.querySelector<HTMLElement>(`[data-id="${cur.partId}"]`);
        if (!el)
        {
            return;
        }
        el.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
        const target = hitTarget(el, cur);
        if (target instanceof HTMLElement && target.classList.contains("rt-edit") && reg && HL)
        {
            reg.set("note-find", new HL(rangeOfChars(target, cur.start, cur.end)));
        }
        if (target instanceof HTMLInputElement)
        {
            target.classList.add("found");
        }
        return () =>
        {
            reg?.delete("note-find");
            if (target instanceof HTMLInputElement)
            {
                target.classList.remove("found");
            }
        };
    }, [cur?.partId, cur?.field, cur?.word, cur?.start, q]);
    const step = (d: 1 | -1) => n && setI(x => (Math.min(x, n - 1) + d + n) % n);
    return (
        <span className="fsearch" role="search">
            <input
                ref={inputRef}
                className="fsel"
                value={q}
                placeholder="ノートの中を検索"
                aria-label="ノートの中を検索"
                onChange={e => setQ(e.target.value)}
                onKeyDown={(e) =>
                {
                    if (e.key === "Enter")
                    {
                        e.preventDefault();
                        step(e.shiftKey ? -1 : 1);
                    }
                    else if (e.key === "Escape")
                    {
                        e.preventDefault();
                        e.stopPropagation();
                        onClose();
                    }
                }}
            />
            <span className="fcnt" aria-live="polite">
                {q.trim() ? (n ? `${Math.min(i, n - 1) + 1}/${n}` : "0件") : ""}
            </span>
            <button
                className="fb"
                disabled={!n}
                onClick={() => step(-1)}
                title="前（Shift＋Enter）"
                aria-label="前を探す"
            >
                ↑
            </button>
            <button className="fb" disabled={!n} onClick={() => step(1)} title="次（Enter）" aria-label="次を探す">
                ↓
            </button>
            <button className="fb" onClick={onClose} title="検索を閉じる（Esc）" aria-label="検索を閉じる">
                ×
            </button>
        </span>
    );
}
/** 見つけた場所の入力欄（文字の欄・単語の用語・意味） */
function hitTarget(el: HTMLElement, h: FindHit): Element | null
{
    if (h.field === "text")
    {
        return el.querySelector(".rt-edit");
    }
    const row = el.querySelectorAll(".wr")[h.word ?? 0];
    return row?.querySelectorAll("input")[h.field === "term" ? 0 : 1] ?? null;
}
