// TestDAO（DAO／フロントエンド）：テストを問題・受験・解答ごと端末（IndexedDB）に保存・読み込みする
//
// テストは「問題・受験・解答」を中に持ったまま1件として保存する。中のどれかが変わったらテストの更新日時も変える（同期で送るため）
//
// 【このファイルで何が起きているか】
// テスト（中の問題・受験・解答ごと1件にまとめて）を、端末の IndexedDB（dao/idb.ts）に保存したり読み出したりする係（DAO）です。
// DAO は「しまう・取り出す」だけをして、名前が正しいかなどの確認は Manager（TestManager）がする。
// 流れ：画面 → Controller → TestManager → ここ → IndexedDB
// 保存すると updatedAt（更新日時）が新しくなり、SyncManager がそれを見て Neon（クラウド）に送る
// Neon では test・question・attempt・answer の4つの表に分かれる
import { Test } from "../beans/Test";
import { Question } from "../beans/Question";
import { Attempt } from "../beans/Attempt";
import { Answer } from "../beans/Answer";
import { now } from "../beans/DateTime";
import { TestType } from "../enums/TestType";
import { requireResultEditBasis } from "../lib/testHistory";
import { get, getAllBy, putTracked, deleteSyncedLeaf, deleteTestBatch, editStoredTest } from "./idb";

const toTest = (r: Test): Test =>
    new Test({
        ...r,
        questions: (r.questions ?? []).map(q => new Question(q)).sort((a, b) => a.number - b.number),
        attempts: (r.attempts ?? [])
            .map(a => new Attempt({ ...a, answers: (a.answers ?? []).map(x => new Answer(x)) }))
            .sort((a, b) => a.attemptNo - b.attemptNo),
    });

/** AIを呼んだ時点の問題と、書き込む直前の問題を同一tx内で照合する。 */
function requireAiQuestionBasis(current: Test, expected: Test, questionId: string): Question
{
    const reject = (): never =>
    {
        throw new Error("AI処理中に問題または解説が変更されました。最新の内容で再試行してください");
    };
    if (
        current.testId !== expected.testId ||
        current.studentId !== expected.studentId ||
        current.itemId !== expected.itemId ||
        current.testType !== expected.testType ||
        current.createdAt !== expected.createdAt
    )
    {
        return reject();
    }
    const before = expected.questions.filter(q => q.questionId === questionId);
    const after = current.questions.filter(q => q.questionId === questionId);
    if (before.length !== 1 || after.length !== 1)
    {
        return reject();
    }
    const a = before[0],
        b = after[0];
    if (
        !current.studentId ||
        a.studentId !== current.studentId ||
        b.studentId !== current.studentId ||
        a.testId !== current.testId ||
        b.testId !== current.testId ||
        a.number !== b.number ||
        a.questionText !== b.questionText ||
        a.modelAnswer !== b.modelAnswer ||
        a.explanation !== b.explanation ||
        a.updatedAt !== b.updatedAt
    )
    {
        return reject();
    }
    return b;
}

/** 編集対象が一意であり同じ所有者・テストに属するかを保存tx内で検証する。 */
function requireQuestion(test: Test, questionId: string): Question
{
    const found = test.questions.filter(q => q.questionId === questionId);
    if (
        !questionId ||
        !test.studentId ||
        found.length !== 1 ||
        found[0].studentId !== test.studentId ||
        found[0].testId !== test.testId
    )
    {
        throw new Error("編集する問題を確認できません。テストを開き直してください");
    }
    return found[0];
}

export class TestDAO
{
    /** その学習項目のテストを、新しい順に返す */
    async findByItem(itemId: string): Promise<Test[]>
    {
        const rows = await getAllBy<Test>("tests", "itemId", itemId);
        return rows.map(toTest).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    /** テストを1つ返す（なければ null） */
    async findById(testId: string): Promise<Test | null>
    {
        const r = await get<Test>("tests", testId);
        return r ? toTest(r) : null;
    }

    /** テストを問題ごと保存する */
    async insert(test: Test): Promise<void>
    {
        const t = now();
        await putTracked(
            "tests",
            new Test({
                ...test,
                createdAt: test.createdAt || t,
                updatedAt: t,
                questionCount: test.questions.length,
                questions: test.questions.map(
                    q => new Question({ ...q, studentId: test.studentId, testId: test.testId, updatedAt: t }),
                ),
                attempts: [],
            }),
        );
    }

    /**
   * 受験番号を確定し、受験履歴と最終受験日時を
   * 同時に保存する。
   */
    async insertAttempt(testId: string, build: (test: Test, t: string) => Attempt): Promise<Attempt>
    {
        return this.change(testId, (test, t) =>
        {
            const attempt = build(test, t);

            const nextNo = Math.max(0, ...test.attempts.map(a => a.attemptNo)) + 1;

            const saved = new Attempt({
                ...attempt,
                testId,
                studentId: test.studentId,
                attemptNo: nextNo,
                updatedAt: t,

                answers: attempt.answers.map(
                    x =>
                        new Answer({
                            ...x,
                            studentId: test.studentId,
                            attemptId: attempt.attemptId,
                            updatedAt: t,
                        }),
                ),
            });

            test.attempts = [...test.attempts, saved];

            test.lastTakenAt = saved.takenAt;

            return saved;
        });
    }

    /** そのテストの受験をすべて読み込む（1回目から順に） */
    async findAttempts(testId: string): Promise<Attempt[]>
    {
        return (await this.findById(testId))?.attempts ?? [];
    }

    /** 解説を保存する（作ったとき・直したとき） */
    async updateExplanation(testId: string, questionId: string, explanation: string, expected?: string): Promise<void>
    {
        if (typeof explanation !== "string")
        {
            throw new Error("解説の形式が正しくありません");
        }
        await this.change(testId, (test, t) =>
        {
            requireResultEditBasis(test, questionId, expected);
            const target = requireQuestion(test, questionId);
            test.questions = test.questions.map(q => (q === target ? new Question({ ...q, explanation, updatedAt: t }) : q));
        });
    }

    /**
   * 直した問題文と模範解答を保存する。
   * 内容が変更された場合は、古い解説を初期化する。
   */
    async updateQuestion(
        testId: string,
        questionId: string,
        questionText: string,
        modelAnswer: string,
        expected?: string,
    ): Promise<void>
    {
        if (
            typeof questionText !== "string" ||
            typeof modelAnswer !== "string" ||
            !questionText.trim() ||
            !modelAnswer.trim()
        )
        {
            throw new Error("問題文と模範解答を入力してください");
        }
        await this.change(testId, (test, t) =>
        {
            if (test.testType !== TestType.ESSAY)
            {
                throw new Error("単語テストの問題は、ノートの単語枠で直してください");
            }
            requireResultEditBasis(test, questionId, expected);
            const target = requireQuestion(test, questionId);
            test.questions = test.questions.map((q) =>
            {
                if (q !== target)
                {
                    return q;
                }

                const changed = q.questionText !== questionText || q.modelAnswer !== modelAnswer;

                return new Question({
                    ...q,
                    questionText,
                    modelAnswer,
                    explanation: changed ? null : q.explanation, // 内容が変わったら解説を初期化する
                    updatedAt: t,
                });
            });
        });
    }

    /** AIの返答が古くなっていないことを確認してから問題を保存する。 */
    async applyGeneratedQuestion(
        expected: Test,
        questionId: string,
        questionText: string,
        modelAnswer: string,
        basis?: string,
    ): Promise<Question>
    {
        if (!questionText.trim() || !modelAnswer.trim())
        {
            throw new Error("有効な問題を生成できませんでした");
        }
        return this.change(expected.testId, (test, t) =>
        {
            requireResultEditBasis(test, questionId, basis);
            const q = requireAiQuestionBasis(test, expected, questionId);
            const changed = q.questionText !== questionText || q.modelAnswer !== modelAnswer;
            const saved = new Question({
                ...q,
                questionText,
                modelAnswer,
                explanation: changed ? null : q.explanation,
                updatedAt: t,
            });
            test.questions = test.questions.map(x => (x === q ? saved : x));
            return saved;
        });
    }

    /** 新しい手動編集・別AIの結果を古い解説で上書きしない。 */
    async applyGeneratedExplanation(expected: Test, questionId: string, explanation: string): Promise<string>
    {
        if (!explanation.trim())
        {
            throw new Error("有効な解説を生成できませんでした");
        }
        return this.change(expected.testId, (test, t) =>
        {
            const q = requireAiQuestionBasis(test, expected, questionId);
            test.questions = test.questions.map(x => (x === q ? new Question({ ...q, explanation, updatedAt: t }) : x));
            return explanation;
        });
    }

    /** 直した自分の解答を保存する */
    async updateAnswer(
        testId: string,
        attemptId: string,
        questionId: string,
        studentAnswer: string,
        expected?: string,
    ): Promise<void>
    {
        if (typeof studentAnswer !== "string")
        {
            throw new Error("解答の形式が正しくありません");
        }
        await this.change(testId, (test, t) =>
        {
            if (test.testType !== TestType.ESSAY && test.testType !== TestType.TERM_TO_MEANING)
            {
                throw new Error("このテストの解答は編集できません");
            }
            requireResultEditBasis(test, questionId, expected, attemptId);
            requireQuestion(test, questionId);
            const attempts = test.attempts.filter(a => a.attemptId === attemptId);
            const a = attempts[0];
            if (!attemptId || attempts.length !== 1 || a.studentId !== test.studentId || a.testId !== test.testId)
            {
                throw new Error("編集する受験を確認できません。テストを開き直してください");
            }
            const answers = a.answers.filter(x => x.questionId === questionId);
            const target = answers[0];
            if (
                answers.length !== 1 ||
                !target.answerId ||
                target.studentId !== test.studentId ||
                target.attemptId !== a.attemptId ||
                target.correct !== null
            )
            {
                throw new Error("編集する解答を確認できません。テストを開き直してください");
            }
            test.attempts = test.attempts.map(x =>
                x !== a
                    ? x
                    : new Attempt({
                            ...a,
                            updatedAt: t,
                            answers: a.answers.map(y => (y === target ? new Answer({ ...y, studentAnswer, updatedAt: t }) : y)),
                        }));
        });
    }

    /** 最終受験日時を更新する */
    async updateLastTaken(testId: string, at: string = now()): Promise<void>
    {
        await this.change(testId, (test) =>
        {
            test.lastTakenAt = at;
        });
    }

    /** テストを1つ、問題・受験・解答ごと消す（11/23）。Neon では test を消すと question・attempt・answer も一緒に消える */
    async delete(testId: string): Promise<void>
    {
        await deleteSyncedLeaf("tests", testId);
    }

    /** 選択された全テストと削除ログを同じtxで処理する。欠落時はfalse。 */
    async deleteMany(testIds: readonly string[]): Promise<boolean>
    {
        return deleteTestBatch(testIds);
    }

    /** テストの読み込み・変更・保存を一括処理する */
    private async change<T>(testId: string, f: (test: Test, t: string) => T): Promise<T>
    {
        return editStoredTest(testId, (row) =>
        {
            const test = toTest(row);
            const t = now();

            const result = f(test, t);

            test.updatedAt = t;

            return {
                test,
                result,
            };
        });
    }
}
