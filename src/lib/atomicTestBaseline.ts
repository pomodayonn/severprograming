// 第35b弾: RPCの受信原本からのみ作る完全遠隔基準。認証・通信は呼出側の責務。
import { decodeAtomicSnapshot } from "./atomicSnapshot";
import { atomicTestTables, type AtomicTestCreate } from "./atomicTestCreate";
import { validateAtomicTestUpdate } from "./atomicTestUpdate";
type Row = Record<string, unknown>;
type Table = (typeof atomicTestTables)[number];
export type AtomicTestBaselines = { studentId: string; graphs: AtomicTestCreate[] };
export const atomicTestBaselinePrefix = "atomicTestBaselines:v1:";
export const atomicTestBaselineKey = (sid: string) => atomicTestBaselinePrefix + JSON.stringify(sid);
const fail = (): never =>
{
    throw new Error("テストの完全遠隔基準を確認できません");
};
const obj = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const keys = { test: "test_id", question: "question_id", attempt: "attempt_id", answer: "answer_id" } as const;
const blank = (): AtomicTestCreate => ({ version: 1, tables: { test: [], question: [], attempt: [], answer: [] } });
function canonical(v: unknown): string
{
    if (Array.isArray(v))
    {
        return "[" + v.map(canonical).join(",") + "]";
    }
    if (obj(v))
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
/** 全列（updated_atを含む）を検証。値の補完・日時の精度切捨てはしない。 */
function checked(value: unknown): AtomicTestCreate
{
    if (!obj(value) || !obj(value.tables))
    {
        return fail();
    }
    const stripped = blank();
    for (const t of atomicTestTables)
    {
        const rows = value.tables[t];
        if (!Array.isArray(rows) || !rows.every(obj))
        {
            return fail();
        }
        stripped.tables[t] = rows.map(({ updated_at: _, ...row }) => row);
    }
    const graph = validateAtomicTestUpdate({ expected: value, desired: stripped }).expected;
    for (const t of atomicTestTables)
    {
        graph.tables[t].sort((a, b) =>
        {
            const x = a[keys[t]] as string,
                y = b[keys[t]] as string;
            return x < y ? -1 : x > y ? 1 : 0;
        });
    }
    return graph;
}
function unique(rows: Row[], key: string): Map<string, Row>
{
    const result = new Map<string, Row>();
    for (const r of rows)
    {
        const k = r[key];
        if (!id(k) || result.has(k))
        {
            return fail();
        }
        result.set(k, r);
    }
    return result;
}
function receivedBeans(value: unknown, sid: string): AtomicTestCreate
{
    if (!obj(value) || value.studentId !== sid || !Array.isArray(value.questions) || !Array.isArray(value.attempts))
    {
        return fail();
    }
    const g = blank();
    g.tables.test.push({
        test_id: value.testId,
        item_id: value.itemId,
        test_type: value.testType,
        question_count: value.questionCount,
        created_at: value.createdAt,
        last_taken_at: value.lastTakenAt,
        updated_at: value.updatedAt,
    });
    for (const q of value.questions)
    {
        if (!obj(q) || q.studentId !== sid)
        {
            return fail();
        }
        g.tables.question.push({
            question_id: q.questionId,
            test_id: q.testId,
            number: q.number,
            question_text: q.questionText,
            model_answer: q.modelAnswer,
            explanation: q.explanation,
            updated_at: q.updatedAt,
        });
    }
    for (const a of value.attempts)
    {
        if (!obj(a) || a.studentId !== sid || !Array.isArray(a.answers))
        {
            return fail();
        }
        g.tables.attempt.push({
            attempt_id: a.attemptId,
            test_id: a.testId,
            attempt_no: a.attemptNo,
            taken_at: a.takenAt,
            updated_at: a.updatedAt,
        });
        for (const x of a.answers)
        {
            if (!obj(x) || x.studentId !== sid || x.attemptId !== a.attemptId)
            {
                return fail();
            }
            g.tables.answer.push({
                answer_id: x.answerId,
                attempt_id: x.attemptId,
                question_id: x.questionId,
                student_answer: x.studentAnswer,
                correct: x.correct,
                answered_at: x.answeredAt,
                updated_at: x.updatedAt,
            });
        }
    }
    return checked(g);
}
/** 原本の全テスト行を分配し、孤立・重複・交差参照を隠さず受信Bean全件と照合する。
 * RPCを実際に認証済みで呼んだことの証明ではない。既存の全10表グラフ検査を省略してはならない。
 */
export function collectAtomicTestBaselines(sid: string, raw: unknown, received: unknown[]): AtomicTestBaselines
{
    const tables = decodeAtomicSnapshot(raw, sid);
    const subjects = unique(tables.subject, "subject_id"),
        items = unique(tables.learning_item, "item_id");
    const roots = unique(tables.test, "test_id"),
        questions = unique(tables.question, "question_id"),
        attempts = unique(tables.attempt, "attempt_id"),
        answers = unique(tables.answer, "answer_id");
    const graphs = new Map<string, AtomicTestCreate>();
    const add = (tid: unknown, table: Table, r: Row) =>
    {
        const g = id(tid) ? graphs.get(tid) : undefined;
        if (!g)
        {
            return fail();
        }
        const { student_id: _, ...fields } = r;
        g.tables[table].push(fields);
    };
    for (const [tid, r] of roots)
    {
        const item = id(r.item_id) ? items.get(r.item_id) : undefined;
        if (!item || !id(item.subject_id) || !subjects.has(item.subject_id))
        {
            return fail();
        }
        graphs.set(tid, blank());
        add(tid, "test", r);
    }
    for (const q of questions.values())
    {
        add(q.test_id, "question", q);
    }
    for (const a of attempts.values())
    {
        add(a.test_id, "attempt", a);
    }
    for (const a of answers.values())
    {
        const parent = id(a.attempt_id) ? attempts.get(a.attempt_id) : undefined;
        const question = id(a.question_id) ? questions.get(a.question_id) : undefined;
        if (!parent || !question || parent.test_id !== question.test_id)
        {
            return fail();
        }
        add(parent.test_id, "answer", a);
    }
    if (!Array.isArray(received) || received.length !== graphs.size)
    {
        return fail();
    }
    const seen = new Set<string>();
    for (const bean of received)
    {
        const g = receivedBeans(bean, sid),
            tid = g.tables.test[0].test_id as string;
        const remote = graphs.get(tid);
        if (seen.has(tid) || !remote || canonical(g) !== canonical(checked(remote)))
        {
            return fail();
        }
        seen.add(tid);
    }
    return { studentId: sid, graphs: Array.from(graphs.values(), checked) };
}
/** 保存値は全件検査する。旧版・破損・別所有者・欠落を完全基準へ昇格させない。 */
export function selectAtomicTestBaseline(raw: unknown, sid: string, tid: string): AtomicTestCreate | undefined
{
    if (typeof sid !== "string" || !sid.trim() || !id(tid))
    {
        return fail();
    }
    if (raw === undefined)
    {
        return undefined;
    }
    if (!obj(raw) || Object.keys(raw).length !== 2 || raw.studentId !== sid || !Array.isArray(raw.graphs))
    {
        return fail();
    }
    const seen = new Set<string>();
    let result: AtomicTestCreate | undefined;
    for (const value of raw.graphs)
    {
        const graph = checked(value),
            testId = graph.tables.test[0].test_id as string;
        if (seen.has(testId))
        {
            return fail();
        }
        seen.add(testId);
        if (testId === tid)
        {
            result = graph;
        }
    }
    return result;
}
export function sameAtomicTestBaseline(saved: AtomicTestCreate | undefined, expected: unknown): boolean
{
    return saved !== undefined && canonical(checked(saved)) === canonical(checked(expected));
}
