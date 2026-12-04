// 第35h弾：受信原本を維持し、既存の全10表グラフ検査と完全テスト基準を通す。
import { decodeAtomicSnapshot } from "./atomicSnapshot";
import { validateReceivedGraphRows } from "./receivedGraph";
import { collectAtomicTestBaselines } from "./atomicTestBaseline";
import type { Test } from "../beans/Test";
import type { TestType } from "../enums/TestType";
type Row = Record<string, unknown>;
const fail = (): never =>
{
    throw new Error("一括受信データの整合性を確認できません。端末の変更は保持されています");
};
const text = (v: unknown): v is string => typeof v === "string" && !v.includes("\0");
const id = (v: unknown): boolean => text(v) && !!v.trim();
const date = (v: unknown): boolean =>
    text(v) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
    Number.isFinite(Date.parse(v));
const int = (v: unknown): boolean =>
    typeof v === "number" && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;
const positive = (v: unknown): boolean => int(v) && (v as number) > 0;
const nullable = (check: (v: unknown) => boolean) => (v: unknown) => v === null || check(v);
const oneOf =
    (...values: unknown[]) =>
        (v: unknown) =>
            values.includes(v);
const name = (v: unknown): boolean => text(v) && [...v].length >= 1 && [...v].length <= 50;
const shapes: Record<string, Record<string, (v: unknown) => boolean>> = {
    subject: { subject_id: id, subject_name: name, created_at: date },
    learning_item: { item_id: id, subject_id: id, item_name: name, created_at: date },
    prerequisite: { item_id: id, prereq_item_id: id },
    note: { note_id: id, item_id: id, last_saved_at: nullable(date) },
    note_part: {
        part_id: id,
        note_id: id,
        part_type: oneOf("FRAME", "TEXT", "SHAPE", "ARROW"),
        frame_type: nullable(text),
        shape: oneOf(null, "rect", "ellipse"),
        x: int,
        y: int,
        width: positive,
        height: positive,
        color: nullable(text),
        text,
        heading_level: oneOf(0, 1, 2, 3),
        style: text,
    },
    word: { word_id: id, part_id: id, term: text, meaning: text },
};
function group(rows: Row[], key: string)
{
    const result = new Map<unknown, Row[]>();
    for (const row of rows)
    {
        const list = result.get(row[key]) ?? [];
        list.push(row);
        result.set(row[key], list);
    }
    return result;
}
export function verifyAtomicSnapshot(raw: unknown, sid: string): { raw: unknown; tests: Test[] }
{
    const original = structuredClone(raw);
    const tables = decodeAtomicSnapshot(original, sid);
    for (const [table, shape] of Object.entries(shapes))
    {
        const fields = { ...shape, student_id: id, updated_at: date };
        for (const r of tables[table as keyof typeof tables])
        {
            if (
                Object.keys(r).length !== Object.keys(fields).length ||
                !Object.entries(fields).every(([k, check]) => Object.prototype.hasOwnProperty.call(r, k) && check(r[k]))
            )
            {
                fail();
            }
        }
    }
    if (
        new Set(tables.note.map(r => r.item_id)).size !== tables.note.length ||
            tables.note_part.some(
                r => (r.part_type !== "FRAME" && r.frame_type !== null) || (r.part_type !== "SHAPE" && r.shape !== null),
            )
    )
    {
        fail();
    }
    validateReceivedGraphRows(tables, fail);
    const qBy = group(tables.question, "test_id"),
        aBy = group(tables.attempt, "test_id"),
        ansBy = group(tables.answer, "attempt_id");
    // 型注釈のみ。変換・補完は一切せず、後段の完全基準検査で全値と型を検証する。
    const tests: Test[] = tables.test.map(r => ({
        studentId: sid,
        testId: r.test_id as string,
        itemId: r.item_id as string,
        testType: r.test_type as TestType,
        questionCount: r.question_count as number,
        createdAt: r.created_at as string,
        lastTakenAt: r.last_taken_at as string | null,
        updatedAt: r.updated_at as string,
        questions: (qBy.get(r.test_id) ?? [])
            .map(q => ({
                studentId: sid,
                questionId: q.question_id as string,
                testId: q.test_id as string,
                number: q.number as number,
                questionText: q.question_text as string,
                modelAnswer: q.model_answer as string,
                explanation: q.explanation as string | null,
                updatedAt: q.updated_at as string,
            }))
            .sort((a, b) => a.number - b.number),
        attempts: (aBy.get(r.test_id) ?? [])
            .map(a => ({
                studentId: sid,
                attemptId: a.attempt_id as string,
                testId: a.test_id as string,
                attemptNo: a.attempt_no as number,
                takenAt: a.taken_at as string,
                updatedAt: a.updated_at as string,
                answers: (ansBy.get(a.attempt_id) ?? []).map(x => ({
                    studentId: sid,
                    answerId: x.answer_id as string,
                    attemptId: x.attempt_id as string,
                    questionId: x.question_id as string,
                    studentAnswer: x.student_answer as string,
                    correct: x.correct as boolean | null,
                    answeredAt: x.answered_at as string,
                    updatedAt: x.updated_at as string,
                })),
            }))
            .sort((a, b) => a.attemptNo - b.attemptNo),
    }));
    collectAtomicTestBaselines(sid, original, tests);
    return { raw: original, tests };
}
