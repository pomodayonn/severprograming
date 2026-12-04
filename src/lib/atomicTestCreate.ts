// 第29弾: 新規テストグラフ専用の試作契約。現行の同期経路には接続しない。
type Row = Record<string, unknown>;
export const atomicTestTables = ["test", "question", "attempt", "answer"] as const;
type Table = (typeof atomicTestTables)[number];
export type AtomicTestCreate = { version: 1; tables: Record<Table, Row[]> };
const shapes: Record<Table, Record<string, string>> = {
    test: {
        test_id: "id",
        item_id: "id",
        test_type: "kind",
        question_count: "integer",
        created_at: "date",
        last_taken_at: "date?",
    },
    question: {
        question_id: "id",
        test_id: "id",
        number: "integer",
        question_text: "text",
        model_answer: "text",
        explanation: "text?",
    },
    attempt: { attempt_id: "id", test_id: "id", attempt_no: "integer", taken_at: "date" },
    answer: {
        answer_id: "id",
        attempt_id: "id",
        question_id: "id",
        student_answer: "text",
        correct: "boolean?",
        answered_at: "date",
    },
};
const object = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v: Row, expected: readonly string[]) =>
    Object.keys(v).length === expected.length && expected.every(k => Object.prototype.hasOwnProperty.call(v, k));
const date = (v: unknown): v is string =>
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
    Number.isFinite(Date.parse(v));
const subMillis = (v: string) => Number((v.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3));
const compareDate = (a: string, b: string) => Date.parse(a) - Date.parse(b) || subMillis(a) - subMillis(b);
function field(v: unknown, kind: string): boolean
{
    if (kind.endsWith("?"))
    {
        return v === null || field(v, kind.slice(0, -1));
    }
    switch (kind)
    {
        case "id":
            return typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
        case "kind":
            return v === "ESSAY" || v === "MEANING_TO_TERM" || v === "TERM_TO_MEANING";
        case "integer":
            return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 2147483647;
        case "date":
            return date(v);
        case "text":
            return typeof v === "string" && !v.includes("\0");
        case "boolean":
            return typeof v === "boolean";
        default:
            return false;
    }
}
/** ローカルの事前検査。認証・RLS・親の存在・DBトランザクションの代用ではない。 */
export function validateAtomicTestCreate(value: unknown): AtomicTestCreate
{
    const fail = (): never =>
    {
        throw new Error("新規テストの一括保存契約を確認できません");
    };
    if (
        !object(value) ||
        !keys(value, ["version", "tables"]) ||
        value.version !== 1 ||
        !object(value.tables) ||
        !keys(value.tables, atomicTestTables)
    )
    {
        return fail();
    }
    const tables = {} as Record<Table, Row[]>;
    for (const table of atomicTestTables)
    {
        const rows = value.tables[table],
            shape = shapes[table];
        if (
            !Array.isArray(rows) ||
            !rows.every(
                row =>
                    object(row) &&
                    keys(row, Object.keys(shape)) &&
                    Object.entries(shape).every(([key, kind]) => field(row[key], kind)),
            )
        )
        {
            return fail();
        }
        tables[table] = rows;
    }
    const { test, question, attempt, answer } = tables;
    if (
        test.length !== 1 ||
        question.length < 1 ||
        question.length > 20 ||
        attempt.length > 1000 ||
        answer.length > 20000
    )
    {
        return fail();
    }
    if (new TextEncoder().encode(JSON.stringify(value)).length > 2097152)
    {
        return fail();
    }
    const root = test[0],
        tid = root.test_id;
    if (root.question_count !== question.length)
    {
        return fail();
    }
    const qids = new Set<unknown>(),
        qnos = new Set<unknown>();
    for (const q of question)
    {
        if (q.test_id !== tid || qids.has(q.question_id) || qnos.has(q.number) || (q.number as number) > question.length)
        {
            return fail();
        }
        qids.add(q.question_id);
        qnos.add(q.number);
    }
    const aids = new Set<unknown>(),
        anos = new Set<unknown>();
    for (const a of attempt)
    {
        if (a.test_id !== tid || aids.has(a.attempt_id) || anos.has(a.attempt_no))
        {
            return fail();
        }
        aids.add(a.attempt_id);
        anos.add(a.attempt_no);
    }
    const answerIds = new Set<unknown>(),
        pairs = new Set<string>();
    for (const a of answer)
    {
        const pair = JSON.stringify([a.attempt_id, a.question_id]);
        if (!aids.has(a.attempt_id) || !qids.has(a.question_id) || answerIds.has(a.answer_id) || pairs.has(pair))
        {
            return fail();
        }
        if (root.test_type === "MEANING_TO_TERM" ? typeof a.correct !== "boolean" : a.correct !== null)
        {
            return fail();
        }
        answerIds.add(a.answer_id);
        pairs.add(pair);
    }
    if (answer.length !== attempt.length * question.length)
    {
        return fail();
    }
    const dates = attempt.map(a => a.taken_at as string).sort(compareDate);
    const latest = dates[dates.length - 1];
    if (
        latest === undefined
            ? root.last_taken_at !== null
            : typeof root.last_taken_at !== "string" || compareDate(root.last_taken_at, latest) !== 0
    )
    {
        return fail();
    }
    return structuredClone({ version: 1, tables });
}
