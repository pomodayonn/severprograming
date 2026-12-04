// ノートの上の操作のボタン（11/25〜。12/1 に NoteCanvas.tsx から分けた）
// ・FormatBar：ボタンの行　・Menu：▾ で開く小さなメニュー　・PtBox：文字の大きさ（pt）の欄
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FrameType } from "../../types";
import type { NotePart } from "../../beans/NotePart";
import { PartType } from "../../enums/PartType";
import { FT } from "../../lib/logic";
import {
    FONTS,
    PT_MAX,
    PT_MIN,
    PT_SIZES,
    clampPt,
    clearFmt,
    parseRich,
    toggleList,
    type Align,
    type FontKey,
} from "../../lib/rich";
import { mod } from "../../lib/keys";
import { currentPt, editSel, exec, setPt } from "./editing";

/** 書式のボタンで選べる色（文字の色・マーカー） */
const INK = ["#2a2740", "#cf3f5b", "#2e7d6d", "#2f6fb5", "#d98a1f", "#7b4bb7"];
const MARK = ["#fff3a3", "#ffd6e0", "#d4f5e3", "#d6e8ff"];

/** 文字の大きさ（pt）の入力欄（11/25 夕）。一覧から選ぶか、数を打って Enter。今カーソルのある所の大きさを出しておく */
function PtBox({ disabled }: { disabled: boolean })
{
    const [v, setV] = useState(""),
        editing = useRef(false);
    useEffect(() =>
    {
        const on = () =>
        {
            if (!editing.current)
            {
                const pt = currentPt();
                setV(pt === null ? "" : String(pt));
            }
        };
        document.addEventListener("selectionchange", on);
        return () => document.removeEventListener("selectionchange", on);
    }, []);
    const apply = (raw: string) =>
    {
        const pt = clampPt(raw);
        editing.current = false;
        if (pt !== undefined)
        {
            setV(String(pt));
            setPt(pt);
        }
    };
    return (
        <span className="ptbox" title={`文字の大きさ（${PT_MIN}〜${PT_MAX}pt）`}>
            <input
                className="fsel pt"
                list="pt-sizes"
                inputMode="decimal"
                disabled={disabled}
                value={v}
                placeholder="大きさ"
                aria-label="文字の大きさ（ポイント）"
                onFocus={() =>
                {
                    editing.current = true;
                }}
                onBlur={() =>
                {
                    editing.current = false;
                }}
                onChange={(e) =>
                {
                    setV(e.target.value);
                    if (
                        (e.nativeEvent as InputEvent).inputType === "insertReplacementText" ||
                        PT_SIZES.some(n => String(n) === e.target.value && !(e.nativeEvent as InputEvent).inputType)
                    )
                    {
                        apply(e.target.value);
                    }
                }}
                onKeyDown={(e) =>
                {
                    if (e.key === "Enter")
                    {
                        e.preventDefault();
                        apply(v);
                    }
                }}
            />
            <span className="mute">pt</span>
            <datalist id="pt-sizes">
                {PT_SIZES.map(n => (
                    <option key={n} value={n} />
                ))}
            </datalist>
        </span>
    );
}

/**
 * 小さなメニュー（11/25 夜）。ボタンを押すと下に開き、外を押すか、中のボタンを押すと閉じる。
 * 中のボタンを押しても文字の選択が外れないように、mousedown は止める
 */
function Menu({
    label,
    title,
    disabled,
    children,
    cls = "",
}: {
    label: React.ReactNode;
    title: string;
    disabled?: boolean;
    children: (close: () => void) => React.ReactNode;
    cls?: string;
})
{
    const [open, setOpen] = useState(false),
        box = useRef<HTMLSpanElement>(null),
        pop = useRef<HTMLSpanElement>(null);
    // 開いたメニューが真ん中の欄の右からはみ出すときは、ボタンの右はしにそろえて開く
    useLayoutEffect(() =>
    {
        const el = pop.current;
        if (!open || !el)
        {
            return;
        }
        el.style.left = "";
        el.style.right = "";
        const edge = (el.closest(".ct, .fs")?.getBoundingClientRect().right ?? window.innerWidth) - 8; // 真ん中の欄（全画面なら画面）の右はし
        if (el.getBoundingClientRect().right > edge)
        {
            el.style.left = "auto";
            el.style.right = "0";
        }
    }, [open]);
    useEffect(() =>
    {
        if (!open)
        {
            return;
        }
        const off = (e: PointerEvent) =>
        {
            if (!box.current?.contains(e.target as Node))
            {
                setOpen(false);
            }
        };
        const esc = (e: KeyboardEvent) =>
        {
            if (e.key === "Escape")
            {
                setOpen(false);
            }
        };
        document.addEventListener("pointerdown", off);
        document.addEventListener("keydown", esc);
        return () =>
        {
            document.removeEventListener("pointerdown", off);
            document.removeEventListener("keydown", esc);
        };
    }, [open]);
    return (
        <span className="fmenu" ref={box}>
            <button
                className={"fb " + cls + (open ? " on" : "")}
                disabled={disabled}
                onMouseDown={e => e.preventDefault()}
                onClick={() => setOpen(!open)}
                title={title}
                aria-label={title}
                aria-expanded={open}
            >
                {label}
                <span className="caret">▾</span>
            </button>
            {open && (
                <span className="fpop" ref={pop} role="menu" onMouseDown={e => e.preventDefault()}>
                    {children(() => setOpen(false))}
                </span>
            )}
        </span>
    );
}

/**
 * ノートの上の操作のボタン（11/25 夜：4行あったものを1行にまとめた）。よく使うものは並べ、あまり使わないものは ▾・⋯ の中にしまう。
 *   ＋置く▾（枠・文字・図形・矢印）｜文字の種類・大きさ（pt）・太字・斜体・下線｜文字の色▾・マーカー▾｜そろえ方▾｜箇条書き・番号｜⋯（書式を消す・複製・前面へ・背面へ・削除・印刷）
 */
export function FormatBar({
    sel,
    count,
    onAdd,
    onAlign,
    onCopy,
    onLayer,
    onRemove,
    onPrint,
}: {
    sel: NotePart | undefined;
    count: number;
    onAdd?: (type: PartType, ft?: FrameType) => void;
    onAlign: (a: Align) => void;
    onCopy: () => void;
    onLayer: (to: "front" | "back") => void;
    onRemove: () => void;
    onPrint: () => void;
})
{
    const keep = (e: React.MouseEvent) => e.preventDefault(); // ボタンを押しても、文字の選択を外さない
    const canText =
        !!sel && (sel.partType === PartType.TEXT || (sel.partType === PartType.FRAME && sel.frameType !== "word"));
    const align = sel ? (parseRich(sel.style).align ?? "left") : "left";
    const B = ({
        cmd,
        v,
        label,
        title,
        cls = "",
        after,
    }: {
        cmd: string;
        v?: string;
        label: React.ReactNode;
        title: string;
        cls?: string;
        after?: () => void;
    }) => (
        <button
            className={"fb " + cls}
            disabled={!canText}
            onMouseDown={keep}
            onClick={() =>
            {
                exec(cmd, v);
                after?.();
            }}
            title={title}
            aria-label={title}
        >
            {label}
        </button>
    );
    const AL = { left: ["⇤", "左にそろえる"], center: ["≡", "中央揃え"], right: ["⇥", "右にそろえる"] } as const;
    const item = (
        label: string,
        onClick: () => void,
        close: () => void,
        opt: { disabled?: boolean; cls?: string; title?: string } = {},
    ) => (
        <button
            className={"fitem " + (opt.cls ?? "")}
            role="menuitem"
            disabled={opt.disabled}
            onMouseDown={keep}
            onClick={() =>
            {
                close();
                onClick();
            }}
            title={opt.title}
        >
            {label}
        </button>
    );
    return (
        <div className="fbar" role="toolbar" aria-label="ノートの操作">
            {onAdd && (
                <Menu label="＋ 追加" title="ノートに部品を追加" cls="put">
                    {close => (
                        <>
                            <span className="fhead">枠</span>
                            {(Object.keys(FT) as FrameType[]).map(k => (
                                <button
                                    key={k}
                                    className="fitem"
                                    role="menuitem"
                                    onClick={() =>
                                    {
                                        close();
                                        onAdd(PartType.FRAME, k);
                                    }}
                                >
                                    <i className="fdot" style={{ background: FT[k].c }} />
                                    {FT[k].n}
                                </button>
                            ))}
                            <span className="fhead">そのほか</span>
                            {item("文字", () => onAdd(PartType.TEXT), close, {
                                title: "文字を置く（見出しにもできます）",
                            })}
                            {item("図形", () => onAdd(PartType.SHAPE), close, { title: "図形（四角・丸）を置く" })}
                            {item("矢印", () => onAdd(PartType.ARROW), close, {
                                title: "矢印を置く（両はしの丸をドラッグして向きを変えます）",
                            })}
                        </>
                    )}
                </Menu>
            )}
            <span className="fsep" />
            <select
                className="fsel"
                disabled={!canText}
                value=""
                onChange={(e) =>
                {
                    exec("fontName", FONTS[e.target.value as FontKey].css);
                    e.target.value = "";
                }}
                aria-label="文字の種類"
                title="文字の種類"
            >
                <option value="" disabled>
                    種類
                </option>
                {(Object.keys(FONTS) as FontKey[]).map(k => (
                    <option key={k} value={k}>
                        {FONTS[k].n}
                    </option>
                ))}
            </select>
            <PtBox disabled={!canText} />
            <B cmd="bold" label={<b>B</b>} title={`太字（${mod("B")}）`} />
            <B cmd="italic" label={<i>I</i>} title={`斜体（${mod("I")}）`} />
            <B cmd="underline" label={<u>U</u>} title={`下線（${mod("U")}）`} />
            <Menu label={<span className="ink">A</span>} title="文字の色" disabled={!canText}>
                {close => (
                    <span className="fpal">
                        {INK.map(c => (
                            <B
                                key={c}
                                cmd="foreColor"
                                v={c}
                                cls="sw"
                                label={<span style={{ background: c }} />}
                                title={`文字の色 ${c}`}
                                after={close}
                            />
                        ))}
                    </span>
                )}
            </Menu>
            <Menu label={<span className="hl">A</span>} title="マーカー" disabled={!canText}>
                {close => (
                    <span className="fpal">
                        {MARK.map(c => (
                            <B
                                key={c}
                                cmd="hiliteColor"
                                v={c}
                                cls="sw mk"
                                label={<span style={{ background: c }} />}
                                title={`マーカー ${c}`}
                                after={close}
                            />
                        ))}
                        <button
                            className="fb sw mk none"
                            onMouseDown={keep}
                            onClick={() =>
                            {
                                editSel((_t, r, a, b) => ({ rich: { ...r, runs: clearFmt(r.runs, a, b, ["bg"]) } }));
                                close();
                            }}
                            title="選んだ文字のマーカーを消す"
                            aria-label="マーカーを消す"
                        >
                            <span />
                        </button>
                    </span>
                )}
            </Menu>
            <Menu label={AL[align][0]} title="そろえ方" disabled={!canText}>
                {close => (
                    <span className="fpal">
                        {(["left", "center", "right"] as Align[]).map(a => (
                            <button
                                key={a}
                                className={"fb" + (align === a ? " on" : "")}
                                onMouseDown={keep}
                                onClick={() =>
                                {
                                    onAlign(a);
                                    close();
                                }}
                                title={AL[a][1]}
                                aria-label={AL[a][1]}
                            >
                                {AL[a][0]}
                            </button>
                        ))}
                    </span>
                )}
            </Menu>
            {(["ul", "ol"] as const).map(k => (
                <button
                    key={k}
                    className="fb"
                    disabled={!canText}
                    onMouseDown={keep}
                    onClick={() =>
                        editSel((t, r, a, b) =>
                        {
                            const x = toggleList(t, r.runs, a, b, k);
                            return { text: x.text, rich: { ...r, runs: x.runs }, sel: x.sel };
                        })}
                    title={k === "ul" ? "箇条書き（・）を付ける・外す" : "番号（1. 2. …）を付ける・外す"}
                    aria-label={k === "ul" ? "箇条書き" : "番号付きリスト"}
                >
                    {k === "ul" ? "・≡" : "1."}
                </button>
            ))}
            {count > 1 && (
                <span className="fcount">
                    {count}
                    個を選択中
                </span>
            )}
            <Menu label="⋯" title="そのほかの操作" cls="more">
                {close => (
                    <>
                        {item(
                            "書式をクリア",
                            () => editSel((_t, r, a, b) => ({ rich: { ...r, runs: clearFmt(r.runs, a, b) } })),
                            close,
                            { disabled: !canText, title: "選択した文字の書式を解除" },
                        )}
                        <span className="fhead">
                            選んでいる部品
                            {count > 1 ? `（${count}個）` : ""}
                        </span>
                        {item("複製", onCopy, close, {
                            disabled: !count,
                            title: `${mod("C")} → ${mod("V")} でもできます`,
                        })}
                        {item("前面へ", () => onLayer("front"), close, { disabled: !count })}
                        {item("背面へ", () => onLayer("back"), close, { disabled: !count })}
                        {item("削除", onRemove, close, {
                            disabled: !count,
                            cls: "del",
                            title: `Delete キーでもできます。${mod("Z")} で戻せます`,
                        })}
                        <span className="fhead">ノート</span>
                        {item("印刷・PDF", onPrint, close, {
                            title: "ノートだけを印刷します。PDF にするときは、印刷の画面で「PDF に保存」を選んでください",
                        })}
                    </>
                )}
            </Menu>
        </div>
    );
}
