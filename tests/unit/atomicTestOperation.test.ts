import { describe, expect, it } from "vitest";
import {
    prepareAtomicTestOperation,
    resumeAtomicTestOperation,
    decodeAtomicTestReceipt,
} from "../../src/lib/atomicTestOperation";
const sid = "student-a",
    op = "a".repeat(32),
    at = "2026-11-30T00:00:00.123456Z";
const graph = () => ({
    version: 1,
    tables: {
        test: [
            { test_id: "t1", item_id: "i1", test_type: "ESSAY", question_count: 1, created_at: at, last_taken_at: null },
        ],
        question: [
            { question_id: "q1", test_id: "t1", number: 1, question_text: "Q", model_answer: "A", explanation: null },
        ],
        attempt: [],
        answer: [],
    },
});
const create = () => ({ version: 1, operationId: op, kind: "create", body: graph() });
const update = () =>
{
    const desired = graph();
    const expected = {
        version: 1,
        tables: {
            test: desired.tables.test.map(r => ({ ...r, updated_at: at })),
            question: desired.tables.question.map(r => ({ ...r, updated_at: at })),
            attempt: [],
            answer: [],
        },
    };
    return { version: 1, operationId: op, kind: "update", body: { expected, desired } };
};
const receipt = () => ({ version: 1, operationId: op, kind: "create", testId: "t1", status: "created" });
describe("一括保存の操作ID・再送契約（未接続）", () =>
{
    it("新規要求を本人の記録として複製する", () =>
    {
        const f = create();
        const s = prepareAtomicTestOperation(sid, f);
        f.body.tables.question[0].question_text = "changed";
        expect(s).toEqual({ studentId: sid, request: create() });
    });
    it("更新要求を完全基準ごと複製する", () =>
    {
        const f = update();
        const s = prepareAtomicTestOperation(sid, f);
        f.body.expected.tables.question[0].updated_at = "invalid";
        expect(s).toEqual({ studentId: sid, request: update() });
    });
    it("不正な操作IDを拒否する", () =>
    {
        for (const operationId of ["", "A".repeat(32), "a".repeat(31), 3])
        {
            expect(() => prepareAtomicTestOperation(sid, { ...create(), operationId })).toThrow();
        }
    });
    it("未知の版・種別・余分な項目を拒否する", () =>
    {
        for (const f of [
            { ...create(), version: 2 },
            { ...create(), kind: "delete" },
            { ...create(), studentId: sid },
        ])
        {
            expect(() => prepareAtomicTestOperation(sid, f)).toThrow();
        }
    });
    it("空の所有者と不正グラフを拒否する", () =>
    {
        expect(() => prepareAtomicTestOperation("", create())).toThrow();
        const f = create();
        f.body.tables.test[0].question_count = 2;
        expect(() => prepareAtomicTestOperation(sid, f)).toThrow();
    });
    it("永続化された同じ要求を再取得する", () =>
    {
        const s = prepareAtomicTestOperation(sid, create());
        expect(resumeAtomicTestOperation(JSON.parse(JSON.stringify(s)), sid)).toEqual(s);
    });
    it("別アカウントの記録を拒否する", () =>
        expect(() => resumeAtomicTestOperation(prepareAtomicTestOperation(sid, create()), "student-b")).toThrow());
    it("破損した保存記録を拒否する", () =>
    {
        expect(() => resumeAtomicTestOperation({ studentId: sid }, sid)).toThrow();
        expect(() => resumeAtomicTestOperation({ studentId: sid, request: create(), extra: true }, sid)).toThrow();
    });
    it("同じ操作IDで変更された本文を拒否する", () =>
    {
        const f = create();
        const s = prepareAtomicTestOperation(sid, f);
        f.body.tables.question[0].question_text = "new";
        expect(() => resumeAtomicTestOperation(s, sid, f)).toThrow();
    });
    it("操作IDや種別を変更した再送を拒否する", () =>
    {
        const s = prepareAtomicTestOperation(sid, create());
        expect(() => resumeAtomicTestOperation(s, sid, { ...create(), operationId: "b".repeat(32) })).toThrow();
        expect(() => resumeAtomicTestOperation(s, sid, update())).toThrow();
    });
    it("JSONオブジェクトのキー順だけの差は受理する", () =>
    {
        const f = create();
        const s = prepareAtomicTestOperation(sid, f);
        const q = f.body.tables.question[0];
        f.body.tables.question[0] = {
            explanation: q.explanation,
            model_answer: q.model_answer,
            question_text: q.question_text,
            number: q.number,
            test_id: q.test_id,
            question_id: q.question_id,
        };
        expect(resumeAtomicTestOperation(s, sid, f)).toEqual(s);
    });
    it("更新基準のマイクロ秒差を別要求と扱う", () =>
    {
        const f = update();
        const s = prepareAtomicTestOperation(sid, f);
        f.body.expected.tables.question[0].updated_at = "2026-11-30T00:00:00.123457Z";
        expect(() => resumeAtomicTestOperation(s, sid, f)).toThrow();
    });
    it("一致する操作結果を読み取る", () =>
    {
        const s = prepareAtomicTestOperation(sid, create());
        expect(decodeAtomicTestReceipt(receipt(), s, sid)).toEqual(receipt());
        const u = prepareAtomicTestOperation(sid, update());
        const r = { ...receipt(), kind: "update", status: "updated" };
        expect(decodeAtomicTestReceipt(r, u, sid)).toEqual(r);
    });
    it("誤った操作・テスト・種別・状態・所有者の結果を拒否する", () =>
    {
        const s = prepareAtomicTestOperation(sid, create());
        for (const r of [
            { ...receipt(), operationId: "b".repeat(32) },
            { ...receipt(), testId: "t2" },
            { ...receipt(), kind: "update" },
            { ...receipt(), status: "updated" },
            { ...receipt(), version: 2 },
            { ...receipt(), extra: true },
            null,
        ])
        {
            expect(() => decodeAtomicTestReceipt(r, s, sid)).toThrow();
        }
        expect(() => decodeAtomicTestReceipt(receipt(), s, "student-b")).toThrow();
    });
});
