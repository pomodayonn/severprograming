import { describe, expect, it } from "vitest";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";
import { Attempt } from "../../src/beans/Attempt";
import { Answer } from "../../src/beans/Answer";
import { TestType } from "../../src/enums/TestType";
import { historyAnswers, historyScore, resultEditBasis, requireResultEditBasis } from "../../src/lib/testHistory";
import { lastScore } from "../../src/lib/select";
function sample()
{
    const questions = [1, 2].map(
        n => new Question({ questionId: "q" + n, number: n, testId: "t", studentId: "s", modelAnswer: "A" }),
    );
    const attempt = new Attempt({
        attemptId: "a",
        attemptNo: 1,
        testId: "t",
        studentId: "s",
        answers: questions.map(
            (q, i) =>
                new Answer({
                    answerId: "ans" + i,
                    questionId: q.questionId,
                    attemptId: "a",
                    studentId: "s",
                    correct: i === 0,
                    studentAnswer: "A",
                }),
        ),
    });
    return new Test({
        testId: "t",
        studentId: "s",
        testType: TestType.MEANING_TO_TERM,
        questionCount: 2,
        questions,
        attempts: [attempt],
    });
}
describe("受験結果の参照整合性", () =>
{
    it("正常な記録は一覧と結果で同じ保存済み点数になる", () =>
    {
        const t = sample();
        expect(historyScore(t, t.attempts[0])).toEqual({ ok: 1, total: 2, attemptNo: 1 });
        expect(lastScore(t)).toEqual(historyScore(t, t.attempts[0]));
        t.questions[0].modelAnswer = "別の答え";
        expect(lastScore(t)?.ok).toBe(1);
    });
    it.each([
        (t: Test) =>
        {
            t.attempts[0].answers.pop();
        },
        (t: Test) =>
        {
            t.attempts[0].answers[1].questionId = "q1";
        },
        (t: Test) =>
        {
            t.attempts[0].answers[1].questionId = "missing";
        },
        (t: Test) =>
        {
            t.attempts[0].answers[1].correct = null;
        },
        (t: Test) =>
        {
            t.attempts[0].answers[1].studentId = "other";
        },
        (t: Test) =>
        {
            t.attempts[0].answers[1].attemptId = "other";
        },
        (t: Test) =>
        {
            t.attempts[0].answers[1].answerId = t.attempts[0].answers[0].answerId;
        },
        (t: Test) =>
        {
            t.questions[1].number = 1;
        },
        (t: Test) =>
        {
            t.questionCount = 3;
        },
        (t: Test) =>
        {
            t.attempts.push(new Attempt({ ...t.attempts[0], attemptId: "other" }));
        },
    ])("不整合な受験は点数を表示しない（%#）", (mutate) =>
    {
        const t = sample();
        mutate(t);
        const before = structuredClone(t);
        expect(historyAnswers(t, t.attempts[0])).toBeNull();
        expect(lastScore(t)).toBeNull();
        expect(structuredClone(t)).toEqual(before);
    });
    it("編集基準が一致する場合だけ編集を許す", () =>
    {
        const t = sample(),
            b = resultEditBasis(t, "q1")!;
        expect(b).not.toBeNull();
        expect(() => requireResultEditBasis(t, "q1", b)).not.toThrow();
        t.questions[0].modelAnswer = "changed";
        expect(() => requireResultEditBasis(t, "q1", b)).toThrow();
    });
    it("別受験の追加中に古い問題編集を許さない", () =>
    {
        const t = sample(),
            b = resultEditBasis(t, "q1")!;
        t.attempts.push(new Attempt({ attemptId: "a2" }));
        expect(() => requireResultEditBasis(t, "q1", b)).toThrow();
    });
    it("同一解答への遅延編集を拒否する", () =>
    {
        const t = sample(),
            b = resultEditBasis(t, "q1", "a")!;
        expect(b).not.toBeNull();
        t.attempts[0].answers[0].studentAnswer = "new";
        expect(() => requireResultEditBasis(t, "q1", b, "a")).toThrow();
    });
});
