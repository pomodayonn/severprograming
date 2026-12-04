// 学習画面（G004）の右の欄：関連図と目次のタブ（12/1 に Study.tsx から分けた。見た目と動きは前と同じ）
// 関連図の上の「＋ つなぐ」で、つながりの設定の窓（LinkDialog）を開く
import { useState } from "react";
import type { LearningItem } from "../../beans/LearningItem";
import type { Prerequisite } from "../../beans/Prerequisite";
import { RelationGraph } from "../RelationGraph";
import { Tabs } from "../Tabs";

const RTABS = [
    ["graph", "関連図"],
    ["toc", "目次"],
] as const;

export function StudySide({
    items,
    prerequisites,
    item,
    canLink,
    onLink,
    onOpen,
    toc,
    onJump,
}: {
    /** この科目の学習項目 */
    items: LearningItem[];
    prerequisites: readonly Prerequisite[];
    /** 開いている学習項目 */
    item: LearningItem | undefined;
    canLink: boolean;
    onLink: () => void;
    onOpen: (itemId: string) => void;
    /** 目次（見出しと枠を上から順に） */
    toc: readonly { partId: string; label: string }[];
    onJump: (partId: string) => void;
})
{
    const [rtab, setR] = useState<"graph" | "toc">("graph");
    return (
        <>
            <Tabs tabs={RTABS} value={rtab} onChange={setR} />
            {/* 11/26：関連図の上に「つなぐ」ボタンと、線の色の見方を置いた */}
            {rtab === "graph" ? (
                <>
                    <div className="gtop">
                        <span className="mute">先に学ぶ → あとで学ぶ</span>
                        <span className="sp" />
                        <button
                            className="btn sm"
                            disabled={!canLink}
                            onClick={onLink}
                            title={
                                canLink
                                    ? `「${item!.itemName}」の前・次に学ぶ項目を選ぶ`
                                    : "学習項目が2つ以上あるとつなげます"
                            }
                        >
                            ＋ つなぐ
                        </button>
                    </div>
                    <RelationGraph items={items} prerequisites={prerequisites} selId={item?.itemId} onOpen={onOpen} />
                    {item && items.length > 1 && (
                        <div className="glg">
                            <span>
                                <i className="sw b" />
                                前に学ぶ項目から
                            </span>
                            <span>
                                <i className="sw a" />
                                次に学ぶ項目へ
                            </span>
                        </div>
                    )}
                </>
            ) : (
                <div className="col">
                    {toc.map(e => (
                        <button key={e.partId} className="toc" onClick={() => onJump(e.partId)}>
                            {e.label}
                        </button>
                    ))}
                    {!toc.length && <p className="mute">見出しと枠がまだありません。</p>}
                </div>
            )}
        </>
    );
}
