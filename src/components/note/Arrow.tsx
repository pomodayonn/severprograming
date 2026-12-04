// 矢印の部品の中身（11/25〜。12/1 に NoteCanvas.tsx から分けた）
import type { NotePart } from "../../beans/NotePart";
import { ARROW_W, arrowPoints, arrowStyleOf } from "../../lib/logic";
import type { Handlers } from "./types";

/** 矢印（11/25 夕）：始まりの点から先の点へ。両はしの丸をドラッグすると、向きと長さが変わる */
export function Arrow({ part: p, h }: { part: NotePart; h: Handlers })
{
    const { x1, y1, x2, y2 } = arrowPoints(p),
        len = Math.hypot(x2 - x1, y2 - y1) || 1,
        ux = (x2 - x1) / len,
        uy = (y2 - y1) / len;
    const st = arrowStyleOf(p.text),
        w = ARROW_W[st.w]; // 11/25 夜：太さ（細い・ふつう・太い）と点線
    const hx = x2 - ux * w.len,
        hy = y2 - uy * w.len; // 矢じりの根もと
    const head = `${x2},${y2} ${hx - uy * w.half},${hy + ux * w.half} ${hx + uy * w.half},${hy - ux * w.half}`;
    return (
        <>
            <svg className="aw" width={p.width} height={p.height} aria-hidden="true">
                <line
                    x1={x1}
                    y1={y1}
                    x2={hx}
                    y2={hy}
                    stroke={p.color}
                    strokeWidth={w.line}
                    strokeLinecap="round"
                    strokeDasharray={st.dash ? `${w.line * 2.5} ${w.line * 2}` : undefined}
                />
                <polygon points={head} fill={p.color} />
            </svg>
            <span
                className="ah"
                style={{ left: x1, top: y1 }}
                onPointerDown={e => h.start(e, p, "p1")}
                title="ドラッグで始まりの位置を変える"
            />
            <span
                className="ah tip"
                style={{ left: x2, top: y2 }}
                onPointerDown={e => h.start(e, p, "p2")}
                title="ドラッグで矢印の向きと長さを変える"
            />
        </>
    );
}
