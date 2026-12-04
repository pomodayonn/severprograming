// ノートのキャンバス：枠・文字・図形・矢印を置いて、動かす・大きさを変える・色を変える
// 1つの部品を動かしても、ほかの部品は描き直さない（PartView を memo）。ドラッグは1フレームに1回だけ反映する。
// 11/12：部品が大きくなったら（大きさの変更・単語の追加・文字があふれたとき）、NoteManager.adjustOverlap で下の部品をずらす（A）
//
// 【このファイルで何が起きているか】
// ノートを書く白い紙の部分です。部品（枠・文字・図形・矢印）を置いて、つかんで動かしたり、右下をつかんで大きさを変えたりする。
// ・PartView：部品1つを描く。中の文字を変えたら h.upd で知らせる
// ・NoteCanvas：部品を並べて、ドラッグ（動かす・大きさを変える）を処理する
// 変えた結果は onChange で Study.tsx に渡し、Study.tsx が下書き（drafts）に入れる。ここでは保存しない
// 11/21 道B：部品は画面用の形（El）ではなく、beans の NotePart をそのまま使う。
//   名前の対応：kind → partType（PartType）、ft → frameType、w・h → width・height、head → headingLevel、at → updatedAt
//   部品を変えたら、新しい NotePart を作って updatedAt を今の時刻にする（同期でその部品が送られる）
// 12/1：ファイルが長くなったので、部品ごとに components/note/ に分けた（動きは変えていない）
//   PartView.tsx（部品1つ）・RichText.tsx（書式つきの欄）・Arrow.tsx（矢印）・FormatBar.tsx（上のボタン）・
//   FindBar.tsx（検索）・printNote.ts（印刷）・editing.ts（書式を直す道具）・types.ts（型）
import { useCallback, useEffect, useRef, useState } from "react";
import type { FrameType } from "../types";
import { NotePart } from "../beans/NotePart";
import { now } from "../beans/DateTime";
import type { PartType } from "../enums/PartType";
import {
    arrowFromPoints,
    arrowPoints,
    arrowStyleOf,
    withArrowStyle,
    canvasWidth,
    copyPart,
    moveLayers,
    stepZoom,
} from "../lib/logic";
import { parseRich, stringifyRich, type Align } from "../lib/rich";
import { controller } from "../controller/Controller";
import { mod } from "../lib/keys";
import { ui } from "../lib/uiZoom";
import { FindBar } from "./note/FindBar";
import { FormatBar } from "./note/FormatBar";
import { PartView } from "./note/PartView";
import { printNote } from "./note/printNote";
import type { Handlers, Mode } from "./note/types";

/** partId の部品が old より高くなっていたら、下の部品をずらす（保存はしない。ノートの下書きを変えるだけ） */
const grow = (parts: NotePart[], partId: string, old: number): NotePart[] =>
{
    const p = parts.find(x => x.partId === partId);
    return p && p.height > old ? controller.adjustNoteParts(parts, partId) : parts;
};

/** Ctrl＋C で覚えた部品（このタブの中だけ。別の学習項目のノートにも貼れる） */
let clip: NotePart[] = [];

/** ノートの大きさは、次に開いたときも同じにする（この端末だけ。保存できないブラウザでは毎回 100%） */
const ZOOM_KEY = "runndesu:noteZoom";
function loadZoom(): number | "fit"
{
    try
    {
        const v = localStorage.getItem(ZOOM_KEY);
        if (v === "fit")
        {
            return v;
        }
        const n = Number(v);
        return n >= 0.5 && n <= 1.5 ? n : 1;
    }
    catch
    {
        return 1;
    }
}
function saveZoom(v: number | "fit")
{
    try
    {
        localStorage.setItem(ZOOM_KEY, String(v));
    }
    catch
    {
        /* 保存できなくても大きさは変えられる */
    }
}

export function NoteCanvas({
    parts,
    onChange,
    onAdd,
    wordRatio,
    setWordRatio,
    title = "ノート",
}: {
    parts: NotePart[];
    onChange: (parts: NotePart[]) => void;
    onAdd?: (type: PartType, ft?: FrameType) => NotePart | void;
    wordRatio: number;
    setWordRatio: React.Dispatch<React.SetStateAction<number>>;
    title?: string;
})
{
    const ref = useRef({ parts, onChange });
    ref.current = { parts, onChange };
    const drag = useRef<{
        id: string;
        mode: Mode;
        sx: number;
        sy: number;
        x: number;
        y: number;
        w: number;
        h: number;
        cx: number;
        cy: number;
        raf: number;
        z: number;
        w0: number;
        text: string;
        group?: Map<string, { x: number; y: number }>;
    } | null>(null);
    // 11/23：全画面で右のほうに置いた部品が、ふつうの画面で切れて見えなくなっていた。
    // ノートの幅を「いちばん右の部品」まで広げて横にスクロールできるようにし、「縮小して全体を見る」も選べるようにした
    // 11/25：「−」「＋」でノートの大きさを変えられるようにした。"fit" は「欄の幅に全体を合わせる」。選んだ大きさは次に開いたときも同じ
    const wrap = useRef<HTMLDivElement>(null),
        [cw, setCw] = useState(0),
        [zm, setZm] = useState<number | "fit">(loadZoom),
        [, setTick] = useState(0);
    // 11/25：選んでいる部品（書式・複製・重なり順の相手）。部品を押すか、中の文字を押すと選ばれる
    // 11/25 夜：Shift（か Ctrl）を押しながら押すと、いくつも選べる。書式のボタンは最後に選んだ部品（selPart）に効く。
    //           動かす・複製・削除・重なり順は、選んでいる部品ぜんぶに効く
    const [selIds, setSelIds] = useState<string[]>([]),
        selRef = useRef(selIds);
    selRef.current = selIds;
    const selId = selIds[selIds.length - 1] ?? null,
        setSelId = (id: string | null) => setSelIds(id ? [id] : []);
    const selPart = parts.find(x => x.partId === selId),
        selParts = parts.filter(x => selIds.includes(x.partId));
    const [finding, setFinding] = useState(false),
        findInput = useRef<HTMLInputElement>(null);
    /** 全画面を開いているときは、全画面のノートだけがキーボードの操作を受ける（うしろのノートが同じ操作を二重にしないように） */
    const isTop = () =>
    {
        const fs = document.querySelector(".fs");
        return !fs || !!wrap.current?.closest(".fs");
    };
    const changeZoom = (v: number | "fit") =>
    {
        setZm(v);
        saveZoom(v);
    };
    useEffect(() =>
    {
        const el = wrap.current;
        if (!el)
        {
            return;
        }
        const ro = new ResizeObserver(() => setCw(el.clientWidth));
        ro.observe(el);
        setCw(el.clientWidth);
        return () => ro.disconnect();
    }, []);
    // ドラッグ中は幅を縮めない（縮小表示の倍率がドラッグの途中で変わると、部品がマウスからずれるため）
    const W = Math.max(canvasWidth(parts), drag.current?.w0 ?? 0),
        over = cw > 0 && W > cw;
    const z = zm === "fit" ? (over ? cw / W : 1) : zm;
    const zoom = useRef(z);
    zoom.current = z;
    const width = useRef(W);
    width.current = W;

    // 部品に渡す関数は最初に1回だけ作る（いつも最新の els / onChange を ref から読む）
    const h = useRef<Handlers | null>(null);
    const apply = useCallback(() =>
    {
        const d = drag.current;
        if (!d)
        {
            return;
        }
        d.raf = 0;
        const dx = (d.cx - d.sx) / d.z,
            dy = (d.cy - d.sy) / d.z,
            r = ref.current; // 縮小して表示しているときは、マウスの動きを元の大きさに直す
        r.onChange(
            r.parts
                .map((x) =>
                {
                    if (x.partId !== d.id)
                    {
                        return x;
                    }
                    if (d.mode === "p1" || d.mode === "p2")
                    {
                        // 矢印の点：動かしていないほうの点はそのままで、部品の位置と大きさを作り直す
                        const a = arrowPoints({ width: d.w, height: d.h, text: d.text }),
                            ax = d.x + a.x1,
                            ay = d.y + a.y1,
                            bx = d.x + a.x2,
                            by = d.y + a.y2;
                        const n =
                            d.mode === "p1"
                                ? arrowFromPoints(ax + dx, ay + dy, bx, by)
                                : arrowFromPoints(ax, ay, bx + dx, by + dy);
                        return new NotePart({
                            ...x,
                            ...n,
                            text: withArrowStyle(n.text, arrowStyleOf(d.text)),
                            updatedAt: now(),
                        }); // 太さ・点線はそのまま
                    }
                    return new NotePart(
                        d.mode === "move"
                            ? { ...x, x: Math.max(0, d.x + dx), y: Math.max(0, d.y + dy), updatedAt: now() }
                            : { ...x, width: Math.max(60, d.w + dx), height: Math.max(30, d.h + dy), updatedAt: now() },
                    );
                })
                .map((x) =>
                {
                    // いくつも選んで動かすときは、ほかの選んだ部品も同じだけ動かす
                    const g = d.group?.get(x.partId);
                    if (!g || x.partId === d.id)
                    {
                        return x;
                    }
                    return new NotePart({ ...x, x: Math.max(0, g.x + dx), y: Math.max(0, g.y + dy), updatedAt: now() });
                }),
        );
    }, []);
    const mv = useCallback(
        (e: PointerEvent) =>
        {
            const d = drag.current;
            if (!d)
            {
                return;
            }
            d.cx = e.clientX;
            d.cy = e.clientY;
            if (!d.raf)
            {
                d.raf = requestAnimationFrame(apply);
            }
        },
        [apply],
    );
    const up = useCallback(() =>
    {
        const d = drag.current;
        if (d?.raf)
        {
            cancelAnimationFrame(d.raf);
            apply();
        } // 最後の位置は必ず反映
        if (d?.mode === "size")
        {
            const r = ref.current,
                n = grow(r.parts, d.id, d.h);
            if (n !== r.parts)
            {
                r.onChange(n);
            }
        } // 大きくしたら下をずらす
        drag.current = null;
        window.removeEventListener("pointermove", mv);
        window.removeEventListener("pointerup", up);
        setTick(t => t + 1); // ドラッグが終わったら、幅と倍率を部品に合わせて直す
    }, [apply, mv]);
    if (!h.current)
    {
        h.current = {
            upd: (id, patch) =>
            {
                const r = ref.current,
                    old = r.parts.find(x => x.partId === id)?.height ?? 0;
                const n = r.parts.map(x => (x.partId === id ? new NotePart({ ...x, ...patch, updatedAt: now() }) : x));
                r.onChange(patch.height !== undefined ? grow(n, id, old) : n); // 高くなったら下の部品をずらす（単語の追加・文字があふれたとき）
            },
            remove: (id) =>
            {
                const r = ref.current;
                r.onChange(r.parts.filter(x => x.partId !== id));
            },
            select: (id, add) =>
                setSelIds(s =>
                    add
                        ? s.includes(id)
                            ? s.filter(x => x !== id)
                            : [...s, id]
                        : s.includes(id)
                            ? [...s.filter(x => x !== id), id]
                            : [id]),
            start: (e, part, mode) =>
            {
                e.preventDefault();
                e.stopPropagation();
                drag.current = {
                    id: part.partId,
                    mode,
                    sx: e.clientX,
                    sy: e.clientY,
                    x: part.x,
                    y: part.y,
                    w: part.width,
                    h: part.height,
                    cx: e.clientX,
                    cy: e.clientY,
                    raf: 0,
                    z: zoom.current * ui(), // 12/2：画面全体の拡大・縮小（lib/uiZoom.ts）も合わせて、マウスの動きを部品の位置に直す
                    w0: width.current,
                    text: part.text,
                    group:
                        mode === "move" && selRef.current.length > 1 && selRef.current.includes(part.partId)
                            ? new Map(
                                    ref.current.parts
                                        .filter(x => selRef.current.includes(x.partId))
                                        .map(x => [x.partId, { x: x.x, y: x.y }]),
                                )
                            : undefined,
                };
                window.addEventListener("pointermove", mv);
                window.addEventListener("pointerup", up);
            },
        };
    }
    useEffect(() => () => up(), [up]); // ドラッグ中に画面を離れても、イベントを残さない

    // 11/25：複製・貼り付け・重なり順
    const paste = (src: readonly NotePart[]) =>
    {
        if (!src.length)
        {
            return;
        }
        const r = ref.current,
            c = src.map(x => copyPart(x));
        r.onChange([...r.parts, ...c]);
        setSelIds(c.map(x => x.partId));
    };
    const layer = (to: "front" | "back") =>
    {
        const ids = selRef.current;
        if (ids.length)
        {
            const r = ref.current;
            r.onChange(moveLayers(r.parts, ids, to));
        }
    };
    const removeSel = () =>
    {
        const ids = selRef.current;
        if (ids.length)
        {
            const r = ref.current;
            r.onChange(r.parts.filter(x => !ids.includes(x.partId)));
            setSelIds([]);
        }
    };
    const setAlign = (a: Align) =>
    {
        const p = selPart;
        if (p)
        {
            h.current!.upd(p.partId, { style: stringifyRich({ ...parseRich(p.style), align: a }, p.text.length) });
        }
    };
    // Ctrl＋C・Ctrl＋V：文字を書いているとき（入力欄の中）は、ふつうの文字のコピー・貼り付けにする。部品を選んでいるときだけ部品をコピーする
    useEffect(() =>
    {
        const onKey = (e: KeyboardEvent) =>
        {
            if (document.querySelector(".ov") || !isTop())
            {
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f")
            {
                e.preventDefault();
                setFinding(true);
                setTimeout(() => findInput.current?.select(), 0);
                return;
            } // ノートの中を検索
            const a = document.activeElement as HTMLElement | null;
            if (a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable))
            {
                return;
            }
            if (!e.ctrlKey && !e.metaKey)
            {
                // 11/25 夜：Delete で選んだ部品を消す（Ctrl＋Z で戻せる）。Esc で選ぶのをやめる
                if ((e.key === "Delete" || e.key === "Backspace") && selRef.current.length)
                {
                    e.preventDefault();
                    removeSel();
                }
                else if (e.key === "Escape" && selRef.current.length)
                {
                    setSelIds([]);
                }
                return;
            }
            const k = e.key.toLowerCase();
            if (k === "c")
            {
                const ps = ref.current.parts.filter(x => selRef.current.includes(x.partId));
                if (ps.length)
                {
                    clip = ps;
                    e.preventDefault();
                }
            }
            else if (k === "v" && clip.length)
            {
                e.preventDefault();
                paste(clip);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    let H = 520;
    for (const p of parts)
    {
        H = Math.max(H, p.y + p.height + 160);
    }
    return (
        <div className="cwrap">
            <div className="cover zbar">
                <FormatBar
                    sel={selPart}
                    count={selParts.length}
                    onAdd={
                        onAdd &&
                        ((t, f) =>
                        {
                            const n = onAdd(t, f);
                            if (n)
                            {
                                setSelId(n.partId);
                            }
                        })
                    }
                    onAlign={setAlign}
                    onCopy={() => paste(selParts)}
                    onLayer={layer}
                    onRemove={removeSel}
                    onPrint={() =>
                    {
                        const c = wrap.current?.querySelector<HTMLElement>(".canvas");
                        if (c)
                        {
                            printNote(c, Math.max(W, 400), title);
                        }
                    }}
                />
                {over && z * W > cw + 1 && (
                    <span className="mute">
                        ノートの右側に続きがあります。横スクロールまたは「全体」で確認できます。
                    </span>
                )}
                <span className="sp" />
                {finding ? (
                    <FindBar
                        parts={parts}
                        root={() => wrap.current}
                        inputRef={findInput}
                        onPick={id => setSelIds([id])}
                        onClose={() => setFinding(false)}
                    />
                ) : (
                    <button
                        className="btn sm line"
                        onClick={() =>
                        {
                            setFinding(true);
                            setTimeout(() => findInput.current?.focus(), 0);
                        }}
                        title={`ノートの中を検索（${mod("F")}）`}
                    >
                        検索
                    </button>
                )}
                <button
                    className="btn sm line"
                    onClick={() => changeZoom(stepZoom(z, -1))}
                    disabled={z <= 0.5}
                    aria-label="ノートを小さく"
                    title="小さく"
                >
                    −
                </button>
                <button className="link zval" onClick={() => changeZoom(1)} title="100% に戻す">
                    {Math.round(z * 100)}
                    %
                </button>
                <button
                    className="btn sm line"
                    onClick={() => changeZoom(stepZoom(z, 1))}
                    disabled={z >= 1.5}
                    aria-label="ノートを大きく"
                    title="大きく"
                >
                    ＋
                </button>
                <button
                    className={"btn sm line" + (zm === "fit" ? " on" : "")}
                    onClick={() => changeZoom(zm === "fit" ? 1 : "fit")}
                    title="欄の幅に全体を合わせる"
                >
                    全体
                </button>
            </div>
            <div className="cscroll" ref={wrap}>
                <div
                    className="canvas"
                    id="note-canvas"
                    style={{ height: H, width: cw ? Math.max(W, cw / z) : undefined, zoom: z === 1 ? undefined : z }}
                    onPointerDown={(e) =>
                    {
                        if (e.target === e.currentTarget)
                        {
                            setSelIds([]);
                        }
                    }}
                >
                    {/* 何もない所を押すと、選ぶのをやめる */}
                    {parts.map(p => (
                        <PartView
                            key={p.partId}
                            part={p}
                            h={h.current!}
                            sel={selIds.includes(p.partId)}
                            wordRatio={wordRatio}
                            setWordRatio={setWordRatio}
                        />
                    ))}
                </div>
            </div>
        </div>
    );
}
