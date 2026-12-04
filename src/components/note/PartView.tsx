// ノートの部品1つ（枠・文字・図形・矢印）を描く（12/1 に NoteCanvas.tsx から分けた）
// 1つの部品を動かしても、ほかの部品は描き直さない（memo）。中の文字を変えたら h.upd で知らせる
import { memo, useRef } from "react";
import type { FrameType } from "../../types";
import { NotePart, type ShapeKind } from "../../beans/NotePart";
import { Word } from "../../beans/Word";
import { now } from "../../beans/DateTime";
import { PartType } from "../../enums/PartType";
import { ARROW_W, arrowStyleOf, FT, newWord, withArrowStyle } from "../../lib/logic";
import { Arrow } from "./Arrow";
import { blurEditor } from "./editing";
import { RichText } from "./RichText";
import type { Handlers } from "./types";

/** 部品の種類ごとの名前（部品の上に出す） */
const LABEL: Record<PartType, string> = {
    [PartType.FRAME]: "枠",
    [PartType.TEXT]: "文字",
    [PartType.SHAPE]: "図形",
    [PartType.ARROW]: "矢印",
};

/** 部品の見た目の class 名（index.css の .el.frame など） */
const CLS: Record<PartType, string> = {
    [PartType.FRAME]: "frame",
    [PartType.TEXT]: "text",
    [PartType.SHAPE]: "shape",
    [PartType.ARROW]: "arrow",
};

export const PartView = memo(function PartView({
    part: p,
    h,
    sel,
    wordRatio,
    setWordRatio,
}: {
    part: NotePart;
    h: Handlers;
    sel: boolean;
    wordRatio: number;
    setWordRatio: React.Dispatch<React.SetStateAction<number>>;
})
{
    const frame = p.partType === PartType.FRAME,
        text = p.partType === PartType.TEXT,
        shape = p.partType === PartType.SHAPE;

    const label = frame ? (FT[p.frameType as FrameType]?.n ?? LABEL[p.partType]) : LABEL[p.partType];
    const stop = (e: React.PointerEvent) => e.stopPropagation();
    const words = p.words,
        wordFrame = frame && p.frameType === "word";

    const setWord = (i: number, patch: Partial<Word>) =>
        h.upd(p.partId, { words: words.map((w, j) => (j === i ? new Word({ ...w, ...patch, updatedAt: now() }) : w)) });

    // ドラッグ開始時の情報を保持
    const wordDrag = useRef<{
        pointerId: number;
        startX: number;
        ratio: number;
        width: number;
    } | null>(null);

    // ドラッグ開始
    const startWordDrag = (e: React.PointerEvent<HTMLSpanElement>) =>
    {
        e.preventDefault();
        e.stopPropagation();

        const left = e.currentTarget.previousElementSibling;
        const right = e.currentTarget.nextElementSibling;

        const width = (left?.getBoundingClientRect().width ?? 0) + (right?.getBoundingClientRect().width ?? 0);

        if (width <= 0)
        {
            return;
        }

        wordDrag.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            ratio: wordRatio,
            width,
        };

        e.currentTarget.setPointerCapture(e.pointerId);
    };

    // ドラッグ中
    const moveWordDrag = (e: React.PointerEvent<HTMLSpanElement>) =>
    {
        const drag = wordDrag.current;
        if (!drag || drag.pointerId !== e.pointerId)
        {
            return;
        }

        const change = ((e.clientX - drag.startX) / drag.width) * 100;
        const next = Math.round(drag.ratio + change);

        setWordRatio(Math.max(20, Math.min(70, next)));
    };

    // ドラッグ終了
    const endWordDrag = (e: React.PointerEvent<HTMLSpanElement>) =>
    {
        if (wordDrag.current?.pointerId !== e.pointerId)
        {
            return;
        }

        wordDrag.current = null;

        if (e.currentTarget.hasPointerCapture(e.pointerId))
        {
            e.currentTarget.releasePointerCapture(e.pointerId);
        }
    };

    return (
        <div
            data-id={p.partId}
            className={`el ${CLS[p.partType]}${sel ? " sel" : ""}`}
            onPointerDownCapture={(e) =>
            {
                h.select(p.partId, e.shiftKey || e.ctrlKey || e.metaKey);
                blurEditor(e.target);
            }}
            style={{
                left: p.x,
                top: p.y,
                width: p.width,
                height: p.height,
                borderColor: p.color,
                background: frame ? p.color + "14" : undefined,
                borderRadius: shape && NotePart.shapeOf(p) === "ellipse" ? "50%" : undefined,
            }}
        >
            <div className="eh" style={{ color: p.color }} onPointerDown={e => h.start(e, p, "move")}>
                <span>{label}</span>

                {text && (
                    <select
                        value={p.headingLevel}
                        onPointerDown={stop}
                        onChange={e => h.upd(p.partId, { headingLevel: Number(e.target.value) })}
                    >
                        <option value={0}>本文</option>
                        <option value={1}>見出し1</option>
                        <option value={2}>見出し2</option>
                        <option value={3}>見出し3</option>
                    </select>
                )}

                {p.partType === PartType.ARROW &&
                    (() =>
                    {
                        const st = arrowStyleOf(p.text);
                        return (
                            <>
                                <select
                                    value={st.w}
                                    onPointerDown={stop}
                                    onChange={e =>
                                        h.upd(p.partId, {
                                            text: withArrowStyle(p.text, { w: e.target.value as keyof typeof ARROW_W }),
                                        })}
                                    aria-label="矢印の太さ"
                                    title="矢印の太さ"
                                >
                                    {(Object.keys(ARROW_W) as (keyof typeof ARROW_W)[]).map(k => (
                                        <option key={k} value={k}>
                                            {ARROW_W[k].n}
                                        </option>
                                    ))}
                                </select>

                                <button
                                    className={"dashb" + (st.dash ? " on" : "")}
                                    onPointerDown={stop}
                                    onClick={() =>
                                        h.upd(p.partId, { text: withArrowStyle(p.text, { dash: !st.dash }) })}
                                    aria-pressed={st.dash}
                                    aria-label="点線"
                                    title="点線にする・実線に戻す"
                                >
                                    ┄
                                </button>
                            </>
                        );
                    })()}

                {shape && (
                    <select
                        value={NotePart.shapeOf(p)}
                        onPointerDown={stop}
                        onChange={e => h.upd(p.partId, NotePart.shapePatch(e.target.value as ShapeKind))}
                    >
                        <option value="rect">四角</option>
                        <option value="ellipse">丸</option>
                    </select>
                )}

                <input
                    type="color"
                    value={p.color}
                    onPointerDown={stop}
                    onChange={e => h.upd(p.partId, { color: e.target.value })}
                    aria-label="色"
                />

                <button onPointerDown={stop} onClick={() => h.remove(p.partId)} aria-label="削除">
                    ×
                </button>
            </div>

            {wordFrame && (
                <div className="wl">
                    {words.map((w, i) => (
                        <div
                            className="wr"
                            key={w.wordId}
                            style={{
                                gridTemplateColumns: `minmax(0, ${wordRatio}fr) 10px minmax(0, ${100 - wordRatio}fr) 28px`,
                            }}
                        >
                            <input
                                placeholder="用語"
                                value={w.term}
                                onChange={e => setWord(i, { term: e.target.value })}
                            />

                            <span
                                className="word-divider"
                                role="separator"
                                tabIndex={0}
                                aria-label="単語と意味の幅を調整"
                                aria-orientation="vertical"
                                aria-valuemin={20}
                                aria-valuemax={70}
                                aria-valuenow={wordRatio}
                                title="ドラッグで幅を調整（ダブルクリックで初期化）"
                                onPointerDown={startWordDrag}
                                onPointerMove={moveWordDrag}
                                onPointerUp={endWordDrag}
                                onPointerCancel={endWordDrag}
                                onLostPointerCapture={endWordDrag}
                                onDoubleClick={() => setWordRatio(35)}
                                onKeyDown={(e) =>
                                {
                                    if (e.key === "ArrowLeft" || e.key === "ArrowRight")
                                    {
                                        e.preventDefault();
                                        setWordRatio(r =>
                                            Math.max(20, Math.min(70, r + (e.key === "ArrowRight" ? 5 : -5))));
                                    }
                                }}
                            />

                            <input
                                placeholder="意味"
                                value={w.meaning}
                                onChange={e => setWord(i, { meaning: e.target.value })}
                            />

                            <button
                                onClick={() => h.upd(p.partId, { words: words.filter((_, j) => j !== i) })}
                                aria-label="この単語を消す"
                            >
                                ×
                            </button>
                        </div>
                    ))}

                    <button
                        className="btn sm"
                        onClick={() => h.upd(p.partId, { words: [...words, newWord(p.partId)], height: p.height + 28 })}
                    >
                        ＋ 単語
                    </button>
                </div>
            )}

            {(text || (frame && !wordFrame)) && (
                <RichText part={p} h={h} placeholder={text ? "文字を入力" : "ここに書く"} />
            )}

            {p.partType === PartType.ARROW && <Arrow part={p} h={h} />}

            {p.partType !== PartType.ARROW && <span className="rs" onPointerDown={e => h.start(e, p, "size")} />}
        </div>
    );
});
