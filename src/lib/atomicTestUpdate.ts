// 第30弾: 既存テストの完全な遠隔基準と変更案の検査。実行経路には接続しない。
import { atomicTestTables, validateAtomicTestCreate, type AtomicTestCreate } from "./atomicTestCreate";
type Row = Record<string, unknown>;
export type AtomicTestUpdate = { expected: AtomicTestCreate; desired: AtomicTestCreate };
const object = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v: Row, expected: readonly string[]) =>
    Object.keys(v).length === expected.length && expected.every(k => Object.prototype.hasOwnProperty.call(v, k));
const date = (v: unknown): v is string =>
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
    Number.isFinite(Date.parse(v));
const micros = (v: string) => (v.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3);
const dates = new Set(["created_at", "last_taken_at", "taken_at", "answered_at"]);
const same = (k: string, a: unknown, b: unknown) =>
    dates.has(k) && a !== null && b !== null
        ? date(a) && date(b) && Date.parse(a) === Date.parse(b) && micros(a) === micros(b)
        : a === b;
const fields = (a: Row, b: Row, mutable: readonly string[] = []) =>
    Object.keys(a).every(k => mutable.includes(k) || same(k, a[k], b[k]));
const rowKeys = { test: "test_id", question: "question_id", attempt: "attempt_id", answer: "answer_id" } as const;
/** expected は実際に取得・検証済みの全行（updated_at込み）。端末の現在値から推定しない。
 * ここでの検査は基準の真正性、サーバーCAS、認証、RLSの代用ではない。
 */
export function validateAtomicTestUpdate(value: unknown): AtomicTestUpdate
{
    const fail = (): never =>
    {
        throw new Error("既存テストの一括更新契約を確認できません");
    };
    if (
        !object(value) ||
        !keys(value, ["expected", "desired"]) ||
        !object(value.expected) ||
        !keys(value.expected, ["version", "tables"]) ||
        value.expected.version !== 1 ||
        !object(value.expected.tables) ||
        !keys(value.expected.tables, atomicTestTables)
    )
    {
        return fail();
    }
    const expected = value.expected;
    const rawTables = expected.tables as Row;
    const stripped = {} as AtomicTestCreate["tables"];
    for (const table of atomicTestTables)
    {
        const rows = rawTables[table];
        if (
            !Array.isArray(rows) ||
            !rows.every(r => object(r) && Object.prototype.hasOwnProperty.call(r, "updated_at") && date(r.updated_at))
        )
        {
            return fail();
        }
        stripped[table] = rows.map(({ updated_at: _, ...r }) => r);
    }
    const base = validateAtomicTestCreate({ version: 1, tables: stripped });
    const next = validateAtomicTestCreate(value.desired);
    if (new TextEncoder().encode(JSON.stringify(value)).length > 4194304)
    {
        return fail();
    }
    const oldRoot = base.tables.test[0],
        newRoot = next.tables.test[0];
    if (!fields(oldRoot, newRoot, ["last_taken_at"]) || base.tables.question.length !== next.tables.question.length)
    {
        return fail();
    }
    for (const table of ["question", "attempt", "answer"] as const)
    {
        const old = new Map(base.tables[table].map(r => [r[rowKeys[table]], r]));
        const proposed = new Map(next.tables[table].map(r => [r[rowKeys[table]], r]));
        for (const [id, row] of old)
        {
            const n = proposed.get(id);
            const mutable =
                table === "question"
                    ? oldRoot.test_type === "ESSAY"
                        ? ["question_text", "model_answer", "explanation"]
                        : ["explanation"]
                    : table === "answer" && row.correct === null
                        ? ["student_answer"]
                        : [];
            if (!n || !fields(row, n, mutable))
            {
                return fail();
            }
        }
        // 既存受験に別IDの解答を足さない。完全なグラフ検査も前段で行う。
        if (table === "answer")
        {
            const oldAttempts = new Set(base.tables.attempt.map(r => r.attempt_id));
            for (const r of next.tables.answer)
            {
                if (!old.has(r.answer_id) && oldAttempts.has(r.attempt_id))
                {
                    return fail();
                }
            }
        }
    }
    return structuredClone({ expected: expected as unknown as AtomicTestCreate, desired: next });
}
