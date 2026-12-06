import { describe, expect, it } from "vitest";
import { validateAtomicTestUpdate } from "../../src/lib/atomicTestUpdate";
const at = "2026-11-30T00:00:00.123456Z";
const later = "2026-11-30T00:00:01.123456Z";
const fixture = () =>
{
    const desired = {
        version: 1,
        tables: {
            test: [
                {
                    test_id: "t1",
                    item_id: "i1",
                    test_type: "ESSAY",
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
            attempt: [{ attempt_id: "a1", test_id: "t1", attempt_no: 1, taken_at: at }],
            answer: [
                {
                    answer_id: "r1",
                    attempt_id: "a1",
                    question_id: "q1",
                    student_answer: "old",
                    correct: null as boolean | null,
                    answered_at: at,
                },
            ],
        },
    };
    const expected = {
        version: 1,
        tables: {
            test: desired.tables.test.map(r => ({ ...r, updated_at: at })),
            question: desired.tables.question.map(r => ({ ...r, updated_at: at })),
            attempt: desired.tables.attempt.map(r => ({ ...r, updated_at: at })),
            answer: desired.tables.answer.map(r => ({ ...r, updated_at: at })),
        },
    };
    return { expected, desired };
};
const append = (f: ReturnType<typeof fixture>) =>
{
    f.desired.tables.attempt.push({ attempt_id: "a2", test_id: "t1", attempt_no: 2, taken_at: later });
    f.desired.tables.answer.push({
        answer_id: "r2",
        attempt_id: "a2",
        question_id: "q1",
        student_answer: "new",
        correct: null,
        answered_at: later,
    });
    f.desired.tables.test[0].last_taken_at = later;
};
const scored = (f: ReturnType<typeof fixture>) =>
{
    f.expected.tables.test[0].test_type = f.desired.tables.test[0].test_type = "MEANING_TO_TERM";
    f.expected.tables.answer[0].correct = f.desired.tables.answer[0].correct = false;
};
describe("既存テストの完全基準付き一括更新契約（未接続）", () =>
{
    it("変更なしを許容し基準と入力を複製する", () =>
    {
        const f = fixture();
        const r = validateAtomicTestUpdate(f);
        f.expected.tables.test[0].updated_at = later;
        f.desired.tables.question[0].question_text = "changed";
        expect(r.expected.tables.test[0].updated_at).toBe(at);
        expect(r.desired.tables.question[0].question_text).toBe("Q");
    });
    it("記述問題・模範解答・解説の編集を受理する", () =>
    {
        const f = fixture();
        Object.assign(f.desired.tables.question[0], { question_text: "Q2", model_answer: "A2", explanation: "E" });
        expect(validateAtomicTestUpdate(f)).toEqual(f);
    });
    it("未採点の解答編集を受理する", () =>
    {
        const f = fixture();
        f.desired.tables.answer[0].student_answer = "new";
        expect(validateAtomicTestUpdate(f)).toEqual(f);
    });
    it("完全な新規受験の追加を受理する", () =>
    {
        const f = fixture();
        append(f);
        expect(validateAtomicTestUpdate(f)).toEqual(f);
    });
    it("既存受験が消える変更を拒否する", () =>
    {
        const f = fixture();
        f.desired.tables.attempt = [];
        f.desired.tables.answer = [];
        f.desired.tables.test[0].last_taken_at = null;
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("問題IDの置換を拒否する", () =>
    {
        const f = fixture();
        f.desired.tables.question[0].question_id = "q2";
        f.desired.tables.answer[0].question_id = "q2";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("既存受験番号の変更を拒否する", () =>
    {
        const f = fixture();
        f.desired.tables.attempt[0].attempt_no = 3;
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("既存解答IDの置換を拒否する", () =>
    {
        const f = fixture();
        f.desired.tables.answer[0].answer_id = "r2";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("採点済み解答の本文・判定を変更しない", () =>
    {
        const f = fixture();
        scored(f);
        f.desired.tables.answer[0].student_answer = "new";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
        f.desired.tables.answer[0].student_answer = "old";
        f.desired.tables.answer[0].correct = true;
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("単語問題本文は固定し解説のみの変更を許す", () =>
    {
        const f = fixture();
        scored(f);
        f.desired.tables.question[0].explanation = "E";
        expect(validateAtomicTestUpdate(f)).toEqual(f);
        f.desired.tables.question[0].model_answer = "changed";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("親・種別・作成日時の変更を拒否する", () =>
    {
        const f = fixture();
        f.desired.tables.test[0].item_id = "i2";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
        f.desired.tables.test[0].item_id = "i1";
        f.desired.tables.test[0].test_type = "TERM_TO_MEANING";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
        f.desired.tables.test[0].test_type = "ESSAY";
        f.desired.tables.test[0].created_at = later;
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("基準版の欠落・不正を拒否する", () =>
    {
        const f = fixture();
        f.expected.tables.answer[0].updated_at = "unknown";
        expect(() => validateAtomicTestUpdate(f)).toThrow();
        const g = fixture();
        delete (g.expected.tables.test[0] as Partial<(typeof g.expected.tables.test)[number]>).updated_at;
        expect(() => validateAtomicTestUpdate(g)).toThrow();
    });
    it("日時の表記差は許すがマイクロ秒差を拒否する", () =>
    {
        const f = fixture();
        f.desired.tables.attempt[0].taken_at = "2026-11-30T09:00:00.123456+09:00";
        expect(validateAtomicTestUpdate(f)).toEqual(f);
        f.desired.tables.attempt[0].taken_at = "2026-11-30T00:00:00.123457Z";
        f.desired.tables.test[0].last_taken_at = f.desired.tables.attempt[0].taken_at;
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
    it("基準・変更案に所有者を混入できない", () =>
    {
        const f = fixture();
        Object.assign(f.expected.tables.question[0], { student_id: "other" });
        expect(() => validateAtomicTestUpdate(f)).toThrow();
        const g = fixture();
        Object.assign(g.desired.tables.answer[0], { student_id: "other" });
        expect(() => validateAtomicTestUpdate(g)).toThrow();
    });
    it("新規受験の欠落解答を拒否する", () =>
    {
        const f = fixture();
        append(f);
        f.desired.tables.answer.pop();
        expect(() => validateAtomicTestUpdate(f)).toThrow();
    });
});
