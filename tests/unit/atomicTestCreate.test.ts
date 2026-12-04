import { describe, expect, it } from "vitest";
import { validateAtomicTestCreate } from "../../src/lib/atomicTestCreate";
const at = "2026-11-30T00:00:00.123456Z";
const fixture = () => ({
    version: 1,
    tables: {
        test: [
            {
                test_id: "t1",
                item_id: "i1",
                test_type: "MEANING_TO_TERM",
                question_count: 1,
                created_at: at,
                last_taken_at: at as string | null,
            },
        ],
        question: [
            {
                question_id: "q1",
                test_id: "t1",
                number: 1,
                question_text: "Q",
                model_answer: "A",
                explanation: null as string | null,
            },
        ],
        attempt: [{ attempt_id: "a1", test_id: "t1", attempt_no: 2, taken_at: at }],
        answer: [
            {
                answer_id: "r1",
                attempt_id: "a1",
                question_id: "q1",
                student_answer: "",
                correct: false as boolean | null,
                answered_at: at,
            },
        ],
    },
});
describe("新規テストグラフの一括保存契約（未接続）", () =>
{
    it("完全な受験グラフを受理し入力を複製する", () =>
    {
        const f = fixture();
        const d = validateAtomicTestCreate(f);
        f.tables.answer[0].student_answer = "changed";
        expect(d.tables.answer[0].student_answer).toBe("");
    });
    it("未受験のテストを受理する", () =>
    {
        const f = fixture();
        f.tables.attempt = [];
        f.tables.answer = [];
        f.tables.test[0].last_taken_at = null;
        expect(validateAtomicTestCreate(f)).toEqual(f);
    });
    it("未知の版・余分な表・欠落表を拒否する", () =>
    {
        const f = fixture();
        expect(() => validateAtomicTestCreate({ ...f, version: 2 })).toThrow();
        expect(() => validateAtomicTestCreate({ ...f, tables: { ...f.tables, note: [] } })).toThrow();
        expect(() => validateAtomicTestCreate({ ...f, tables: { test: f.tables.test } })).toThrow();
    });
    it("所有者や遠隔版をクライアント入力に含めない", () =>
    {
        const f = fixture();
        expect(() =>
            validateAtomicTestCreate({ ...f, tables: { ...f.tables, test: [{ ...f.tables.test[0], student_id: "other" }] } })).toThrow();
        expect(() =>
            validateAtomicTestCreate({ ...f, tables: { ...f.tables, answer: [{ ...f.tables.answer[0], updated_at: at }] } })).toThrow();
    });
    it("問題数の不一致を拒否する", () =>
    {
        const f = fixture();
        f.tables.test[0].question_count = 2;
        expect(() => validateAtomicTestCreate(f)).toThrow();
    });
    it("問題の親不一致・番号重複を拒否する", () =>
    {
        const f = fixture();
        f.tables.question[0].test_id = "other";
        expect(() => validateAtomicTestCreate(f)).toThrow();
        const g = fixture();
        g.tables.test[0].question_count = 2;
        g.tables.question.push({ ...g.tables.question[0], question_id: "q2" });
        expect(() => validateAtomicTestCreate(g)).toThrow();
    });
    it("受験の親不一致・番号競合を拒否する", () =>
    {
        const f = fixture();
        f.tables.attempt[0].test_id = "other";
        expect(() => validateAtomicTestCreate(f)).toThrow();
        const g = fixture();
        g.tables.attempt.push({ ...g.tables.attempt[0], attempt_id: "a2" });
        expect(() => validateAtomicTestCreate(g)).toThrow();
    });
    it("別問題・別受験の解答を拒否する", () =>
    {
        const f = fixture();
        f.tables.answer[0].question_id = "q2";
        expect(() => validateAtomicTestCreate(f)).toThrow();
        const g = fixture();
        g.tables.answer[0].attempt_id = "a2";
        expect(() => validateAtomicTestCreate(g)).toThrow();
    });
    it("未送達の解答・同じ問題への重複解答を拒否する", () =>
    {
        const f = fixture();
        f.tables.answer = [];
        expect(() => validateAtomicTestCreate(f)).toThrow();
        const g = fixture();
        g.tables.answer.push({ ...g.tables.answer[0], answer_id: "r2" });
        expect(() => validateAtomicTestCreate(g)).toThrow();
    });
    it("テスト種別に反する採点値を拒否する", () =>
    {
        const f = fixture();
        f.tables.answer[0].correct = null;
        expect(() => validateAtomicTestCreate(f)).toThrow();
        f.tables.test[0].test_type = "ESSAY";
        expect(validateAtomicTestCreate(f)).toEqual(f);
        f.tables.answer[0].correct = true;
        expect(() => validateAtomicTestCreate(f)).toThrow();
    });
    it("最終受験日時のマイクロ秒不一致を拒否する", () =>
    {
        const f = fixture();
        f.tables.test[0].last_taken_at = "2026-11-30T00:00:00.123457Z";
        expect(() => validateAtomicTestCreate(f)).toThrow();
        f.tables.test[0].last_taken_at = "2026-11-30T09:00:00.123456+09:00";
        expect(validateAtomicTestCreate(f)).toEqual(f);
    });
    it("不正ID・整数範囲外・容量超過を拒否する", () =>
    {
        const f = fixture();
        f.tables.test[0].item_id = "a,b";
        expect(() => validateAtomicTestCreate(f)).toThrow();
        const g = fixture();
        g.tables.attempt[0].attempt_no = 2147483648;
        expect(() => validateAtomicTestCreate(g)).toThrow();
        const h = fixture();
        h.tables.question[0].question_text = "x".repeat(2097152);
        expect(() => validateAtomicTestCreate(h)).toThrow();
    });
});
