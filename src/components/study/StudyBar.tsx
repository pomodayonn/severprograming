// 学習画面（G004）の下のボタンの行（12/1 に Study.tsx から分けた。見た目と動きは前と同じ）
// 保存・元に戻す・やり直す・資料・AIでノートを整理・テスト一覧・テスト作成
import { useState } from "react";
import type { Material } from "../../beans/Material";
import { mod, redoKey } from "../../lib/keys";
import { toast } from "../toast";

export function StudyBar({
    canUndo,
    canRedo,
    mats,
    onSave,
    onStep,
    onOpenMat,
    onAi,
    onTests,
    onCreateTest,
}: {
    canUndo: boolean;
    canRedo: boolean;
    /** 開いている学習項目の資料 */
    mats: Material[];
    onSave: () => void;
    /** true なら元に戻す、false ならやり直す */
    onStep: (back: boolean) => void;
    onOpenMat: (materialId: string) => void;
    onAi: () => void;
    onTests: () => void;
    onCreateTest: () => void;
})
{
    const [menu, setMenu] = useState(false); // 資料が2つ以上あるときの、資料を選ぶメニュー
    return (
        <div className="bar2 stick">
            <span className="row">
                <button className="btn pri lg" onClick={onSave} title={`保存（${mod("S")}）`}>
                    保存
                </button>
                <button
                    className="btn undo"
                    disabled={!canUndo}
                    onClick={() => onStep(true)}
                    title={`元に戻す（${mod("Z")}）`}
                    aria-label="元に戻す"
                >
                    ↶
                </button>
                <button
                    className="btn undo"
                    disabled={!canRedo}
                    onClick={() => onStep(false)}
                    title={`やり直す（${redoKey()}）`}
                    aria-label="やり直す"
                >
                    ↷
                </button>
            </span>
            <span style={{ position: "relative" }}>
                <button
                    className="btn"
                    onClick={() =>
                        mats.length === 0
                            ? toast("資料がまだありません")
                            : mats.length === 1
                              ? onOpenMat(mats[0].materialId)
                              : setMenu(!menu)
                    }
                >
                    資料
                </button>
                {menu && (
                    <div
                        className="pop"
                        style={{ position: "absolute", bottom: "110%", left: 0, minWidth: 180, zIndex: 5 }}
                    >
                        {mats.map(m => (
                            <div
                                key={m.materialId}
                                className="ind mat"
                                style={{ margin: "3px 0" }}
                                onClick={() => onOpenMat(m.materialId)}
                            >
                                {m.fileName}
                            </div>
                        ))}
                    </div>
                )}
            </span>
            <button className="btn ai" onClick={onAi}>
                AIでノートを整理
            </button>
            <button className="btn" onClick={onTests}>
                テスト一覧
            </button>
            <button className="btn" onClick={onCreateTest}>
                テスト作成
            </button>
        </div>
    );
}
