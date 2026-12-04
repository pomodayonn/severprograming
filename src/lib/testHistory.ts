import type { Test } from "../beans/Test";
import type { Attempt } from "../beans/Attempt";
import type { Answer } from "../beans/Answer";
import { TestType } from "../enums/TestType";

/** 現在の問題と保存済み解答の参照関係だけを確認する。受験当時の問題文の証明ではない。 */
export function historyAnswers(test: Test, attempt: Attempt | undefined): Map<string, Answer> | null
{
    if (
        !attempt ||
        !test.studentId ||
        !test.testId ||
        !attempt.attemptId ||
        attempt.studentId !== test.studentId ||
        attempt.testId !== test.testId ||
        !Number.isSafeInteger(attempt.attemptNo) ||
        attempt.attemptNo < 1 ||
        test.attempts.filter(a => a.attemptId === attempt.attemptId).length !== 1 ||
        test.attempts.filter(a => a.attemptNo === attempt.attemptNo).length !== 1 ||
        !test.questions.length ||
        test.questions.length !== test.questionCount ||
        attempt.answers.length !== test.questions.length
    )
    {
        return null;
    }
    const ids = new Set<string>(),
        numbers = new Set<number>();
    for (const q of test.questions)
    {
        if (
            !q.questionId ||
            ids.has(q.questionId) ||
            q.studentId !== test.studentId ||
            q.testId !== test.testId ||
            !Number.isSafeInteger(q.number) ||
            q.number < 1 ||
            q.number > test.questionCount ||
            numbers.has(q.number)
        )
        {
            return null;
        }
        ids.add(q.questionId);
        numbers.add(q.number);
    }
    const result = new Map<string, Answer>(),
        answerIds = new Set<string>();
    for (const a of attempt.answers)
    {
        if (
            !a.answerId ||
            answerIds.has(a.answerId) ||
            !ids.has(a.questionId) ||
            result.has(a.questionId) ||
            a.studentId !== test.studentId ||
            a.attemptId !== attempt.attemptId ||
            typeof a.studentAnswer !== "string" ||
            (test.testType === TestType.MEANING_TO_TERM ? typeof a.correct !== "boolean" : a.correct !== null)
        )
        {
            return null;
        }
        answerIds.add(a.answerId);
        result.set(a.questionId, a);
    }
    return result;
}

/** 採点は保存済みの正誤を使用する。現在の模範解答で過去の点数を再計算しない。 */
export function historyScore(
    test: Test,
    attempt: Attempt | undefined,
): { ok: number; total: number; attemptNo: number } | null
{
    if (test.testType !== TestType.MEANING_TO_TERM || !attempt)
    {
        return null;
    }
    const answers = historyAnswers(test, attempt);
    return answers
        ? {
                ok: [...answers.values()].filter(a => a.correct === true).length,
                total: answers.size,
                attemptNo: attempt.attemptNo,
            }
        : null;
}

/** 編集開始時の対象を保持し、読込・確認・保存の間に変わった内容で上書きしない。 */
export function resultEditBasis(test: Test, questionId: string, attemptId?: string): string | null
{
    const qs = test.questions.filter(q => q.questionId === questionId);
    const q = qs[0];
    if (
        !test.studentId ||
        !test.testId ||
        !questionId ||
        qs.length !== 1 ||
        q.studentId !== test.studentId ||
        q.testId !== test.testId
    )
    {
        return null;
    }
    const common = [
        test.testId,
        test.studentId,
        test.itemId,
        test.testType,
        test.createdAt,
        q.questionId,
        q.number,
        q.questionText,
        q.modelAnswer,
        q.explanation,
        q.updatedAt,
    ];
    if (attemptId === undefined)
    {
        return JSON.stringify([...common, test.attempts.map(a => a.attemptId).sort()]);
    }
    const attempt = test.attempts.find(a => a.attemptId === attemptId);
    const a = historyAnswers(test, attempt)?.get(questionId);
    if (!attempt || !a)
    {
        return null;
    }
    return JSON.stringify([
        ...common,
        attempt.attemptId,
        attempt.attemptNo,
        attempt.takenAt,
        a.answerId,
        a.studentAnswer,
        a.correct,
        a.answeredAt,
        a.updatedAt,
    ]);
}

export const RESULT_EDIT_CHANGED =
    "編集開始後に問題または受験記録が変わりました。最新の内容を確認して編集を開き直してください";
export function requireResultEditBasis(test: Test, questionId: string, expected?: string, attemptId?: string): void
{
    if (
        expected !== undefined &&
        (typeof expected !== "string" || resultEditBasis(test, questionId, attemptId) !== expected)
    )
    {
        throw new Error(RESULT_EDIT_CHANGED);
    }
}
