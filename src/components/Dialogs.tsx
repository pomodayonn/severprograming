// 確認の窓と、名前を入れる窓（12/1 に state/app.tsx から分けた。見た目と動きは前と同じ）
// 出す・閉じるの管理は app.tsx の ask・askName が行い、ここは見た目だけを受け持つ
import type { Btn } from "../state/app";

/** ask の確認の窓：メッセージと、選ぶボタン（削除・保存しないで移る など） */
export function AskDialog({ msg, buttons, onPick }: { msg: string; buttons: Btn[]; onPick: (value: string) => void })
{
    return (
        <div className="ov">
            <div className="dlg" role="dialog">
                <p
                    style={{
                        whiteSpace: "pre-wrap",
                        maxHeight: "calc(55vh / var(--ui, 1))",
                        overflow: "auto",
                        overflowWrap: "anywhere",
                    }}
                >
                    {msg}
                </p>
                <div className="row">
                    {buttons.map(b => (
                        <button
                            key={b.value}
                            className={"btn" + (b.danger ? " danger" : b.primary ? " pri" : " line")}
                            onClick={() => onPick(b.value)}
                        >
                            {b.label}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}

/** askName の窓：科目名・学習項目名などを入れる（Enter か「決定」で確定、「キャンセル」でやめる） */
export function NameDialog({
    title,
    value,
    error,
    onChange,
    onSubmit,
    onCancel,
}: {
    title: string;
    value: string;
    error: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    onCancel: () => void;
})
{
    return (
        <div className="ov">
            <div className="dlg" role="dialog">
                <h3>{title}</h3>
                <input
                    autoFocus
                    className="inp"
                    value={value}
                    onChange={e => onChange(e.target.value)}
                    onKeyDown={(e) =>
                    {
                        if (e.key === "Enter")
                        {
                            onSubmit();
                        }
                    }}
                    placeholder="50文字まで"
                />
                {error && <div className="err">{error}</div>}
                <div className="row">
                    <button className="btn line" onClick={onCancel}>
                        キャンセル
                    </button>
                    <button className="btn pri" onClick={onSubmit}>
                        決定
                    </button>
                </div>
            </div>
        </div>
    );
}
