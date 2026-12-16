// 行データ（Neon の行や IndexedDB の値）を扱うときの、共通の小さな関数と定数（12/8）
// ・同じものが atomicTest 系・AtomicTestJournal・SyncManager に何度もコピーされていたので、ここにまとめた

type Row = Record<string, unknown>;

/** 値が「配列ではない普通のオブジェクト」か（null と配列は false） */
export const isRecord = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);

/** オブジェクトのキーが expected とちょうど同じか（多すぎても少なすぎても false） */
export const hasExactKeys = (v: Row, expected: readonly string[]): boolean =>
    Object.keys(v).length === expected.length && expected.every(k => Object.prototype.hasOwnProperty.call(v, k));

/** キーの順番をそろえて文字列にする。2つの値の中身が同じかを比べるときに使う */
export function canonical(v: unknown): string
{
    if (Array.isArray(v))
    {
        return "[" + v.map(canonical).join(",") + "]";
    }
    if (isRecord(v))
    {
        return (
            "{" +
            Object.keys(v)
                .sort()
                .map(k => JSON.stringify(k) + ":" + canonical(v[k]))
                .join(",") +
                "}"
        );
    }
    return JSON.stringify(v);
}

/** テスト関係の表ごとの、行を見分ける列（主キー）の名前 */
export const TEST_ROW_ID_KEYS = { test: "test_id", question: "question_id", attempt: "attempt_id", answer: "answer_id" } as const;

/** テスト関係の表で、日時が入る列（サーバーが付ける updated_at は含まない） */
export const TEST_DATE_FIELDS: ReadonlySet<string> = new Set(["created_at", "last_taken_at", "taken_at", "answered_at"]);
