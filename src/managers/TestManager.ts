// TestManager（Entity Manager／フロントエンド）：テストの作成・解答・採点・解説・直す機能を担当する
// 担当：（作成：11/10）
// 記述テストと解説だけ、services/ai.ts（ApiController）に頼んでAIを使う。保存したら SyncManager で同期する
//
// 【このファイルで何が起きているか】
// 模擬テストの係です（Manager）。流れはこう。
// 1. 作る ：単語テストはノートの単語枠から（createWordTest）、記述テストはAIに頼んで（createEssayTest）作る
// 2. 解く ：解答を受け取り、新しい「受験」として保存する（submitAnswers）。解き直すと 2回目、3回目…と増える
// 3. 採点 ：「意味→用語」のテストだけ、答えが合っているかを確かめる（gradeMeaningToTerm）
// 4. 解説 ：「解説」を押したときだけ、AIに作ってもらって保存する（explain）
// 5. 直す ：問題・自分の解答・解説を書き直す。AIで作り直すこともできる（editQuestion など）
// 保存はすべて TestDAO がして、そのあと sync() で Neon に送る。
// 11/21 道B：画面も beans の Test（問題・受験・解答）をそのまま使うので、画面の形への変換（toScreenTest など）はなくした。
//   画面が問題ID・受験IDを持っているので、「何番目の問題か」から問題IDを探し直すこともしない
import { Test } from "../beans/Test";
import { Question } from "../beans/Question";
import { Attempt } from "../beans/Attempt";
import { Answer } from "../beans/Answer";
import type { SendContent } from "../beans/SendContent";
import { now } from "../beans/DateTime";
import { TestType } from "../enums/TestType";
import type { TestDAO } from "../dao/TestDAO";
import type { Word } from "../beans/Word";
import { explain as aiExplain, makeEssay, regenerateQuestion as aiRegenerate } from "../services/ai";
import { AppError, SEND_LIMIT, newId, pushQuietly, type ChangePusher } from "./common";
import { clampQuestionCount, isCorrect, shuffle } from "../lib/logic";
import { wordQuestions } from "../lib/wordTest";
import { resultEditBasis, RESULT_EDIT_CHANGED } from "../lib/testHistory";

/** 画面に出す文を持ったエラー */
export class TestError extends AppError
{}

/** 問題を番号の順に並べたもの */
const inOrder = (test: Test): Question[] => [...test.questions].sort((a, b) => a.number - b.number);

/** NoteManager のうち、TestManager が使う部分（単語テストの単語を受け取る） */
interface WordSource {
    getWords(itemId: string, partIds?: string[]): Promise<Word[]>;
}

/** 出題時点の問題集合と保存時の問題集合を比較する。解説や受験履歴は採点に影響しない。 */
function requireAttemptBasis(current: Test, expected: Test, answers: readonly string[]): void
{
    const reject = (): never =>
    {
        throw new TestError("受験中にテストの問題が変更されました。解答を控えて、テスト一覧から開き直してください");
    };
    if (
        !expected ||
        current.testId !== expected.testId ||
        !current.studentId ||
        current.studentId !== expected.studentId ||
        current.itemId !== expected.itemId ||
        current.testType !== expected.testType ||
        current.createdAt !== expected.createdAt ||
        !Array.isArray(expected.questions) ||
        current.questionCount !== expected.questionCount
    )
    {
        reject();
    }
    const before = inOrder(expected),
        after = inOrder(current);
    if (
        !after.length ||
        before.length !== after.length ||
        after.length !== current.questionCount ||
        new Set(after.map(q => q.questionId)).size !== after.length
    )
    {
        reject();
    }
    for (let i = 0; i < after.length; i++)
    {
        const a = before[i],
            b = after[i];
        if (
            !a ||
            !b ||
            !b.questionId ||
            a.questionId !== b.questionId ||
            a.number !== b.number ||
            b.number !== i + 1 ||
            a.testId !== current.testId ||
            b.testId !== current.testId ||
            a.studentId !== current.studentId ||
            b.studentId !== current.studentId ||
            a.questionText !== b.questionText ||
            a.modelAnswer !== b.modelAnswer
        )
        {
            reject();
        }
    }
    if (
        !Array.isArray(answers) ||
        answers.length !== after.length ||
        Array.from(answers).some(a => typeof a !== "string")
    )
    {
        throw new TestError("解答の数または形式が正しくありません。テストを開き直してください");
    }
}

export class TestManager
{
    constructor(
        private readonly testDAO: TestDAO,
        private readonly noteManager: WordSource,
        private readonly syncManager: ChangePusher | null = null,
    )
    {}

    /**
   * AIを使わず単語枠から単語テストを作る。単語が足りなければある分だけ出題する（足りない数は shortage で分かる）。
   * partIds を渡したときは、その枠の単語だけを使う（G008 の「枠を選ぶ」）
   */
    async createWordTest(
        itemId: string,
        studentId: string,
        type: TestType.MEANING_TO_TERM | TestType.TERM_TO_MEANING,
        count: number,
        partIds?: string[],
    ): Promise<{ test: Test; shortage: number }>
    {
        const words = await this.noteManager.getWords(itemId, partIds);
        if (!studentId || words.some(w => w?.studentId !== studentId))
        {
            throw new TestError("単語の所有者を確認できません。テストを作成できません");
        }
        const candidates = wordQuestions(words, type);
        if (!candidates.length)
        {
            throw new TestError(
                "出題できる単語がありません。用語と意味の入力、同じ問題に異なる答えがないかを確認してください",
            );
        }
        const n = clampQuestionCount(count),
            picked = shuffle(candidates).slice(0, n);
        const testId = newId();
        const questions = picked.map(
            (w, i) =>
                new Question({
                    questionId: newId(),
                    testId,
                    studentId,
                    number: i + 1,
                    questionText: w.questionText,
                    modelAnswer: w.modelAnswer,
                }),
        );
        const test = new Test({
            testId,
            studentId,
            itemId,
            testType: type,
            questionCount: questions.length,
            createdAt: now(),
            questions,
        });
        await this.testDAO.insert(test);
        await this.sync();
        return { test: (await this.testDAO.findById(testId))!, shortage: Math.max(0, n - candidates.length) };
    }

    /** AIで指定された問題数の記述テストを作る */
    async createEssayTest(itemId: string, studentId: string, content: SendContent, count: number): Promise<Test>
    {
        if (!content.text.trim())
        {
            throw new TestError("先に「内容編集」で、送る内容を決めてください");
        }

        const requested = clampQuestionCount(count);

        const qs = await makeEssay(content.text, requested);

        // 不完全なテストを保存しない。
        if (
            !Array.isArray(qs) ||
            qs.length !== requested ||
            qs.some(q => typeof q?.q !== "string" || typeof q?.a !== "string" || !q.q.trim() || !q.a.trim())
        )
        {
            throw new TestError("指定された問題数の有効な問題を生成できませんでした。送る内容を見直してください");
        }

        const testId = newId();

        const test = new Test({
            testId,
            studentId,
            itemId,
            testType: TestType.ESSAY,
            questionCount: qs.length,
            createdAt: now(),

            questions: qs.map(
                (q, i) =>
                    new Question({
                        questionId: newId(),
                        testId,
                        studentId,
                        number: i + 1,
                        questionText: q.q.trim(),
                        modelAnswer: q.a.trim(),
                    }),
            ),
        });

        await this.testDAO.insert(test);
        await this.sync();

        return (await this.testDAO.findById(testId))!;
    }

    /** テスト一覧を返す（G011、新しい順） */
    async getTests(itemId: string): Promise<Test[]>
    {
        return this.testDAO.findByItem(itemId);
    }

    /** テストを1つ返す（結果表示用） */
    async getTest(testId: string): Promise<Test>
    {
        const t = await this.testDAO.findById(testId);
        if (!t)
        {
            throw new TestError("テストが見つかりません");
        }
        return t;
    }

    /** テストを消す（G011 の「削除」、11/23）。中の問題・受験・解答も一緒に消える。まとめて消しても、Neon に送るのは最後に1回 */
    async deleteTests(testIds: readonly string[]): Promise<void>
    {
        if (!testIds.length)
        {
            throw new TestError("消すテストを選んでください");
        }
        if (!(await this.testDAO.deleteMany(testIds)))
        {
            throw new TestError("テストが見つかりません");
        }
        await this.sync();
    }

    /**
   * 解答を採点し、新しい受験として保存する。
   * 受験番号と最終受験日時は保存時に確定する。
   */
    async submitAnswers(testId: string, answers: string[], expected?: Test): Promise<Attempt>
    {
    // 画面からは必ず出題時のTestを渡す。既存の直接呼出しも読取り時点との比較を行う。
        const basis = expected === undefined ? await this.getTest(testId) : structuredClone(expected);
        const submitted = Array.isArray(answers) ? [...answers] : answers;
        const attemptId = newId();

        const attempt = await this.testDAO.insertAttempt(testId, (test, t) =>
        {
            requireAttemptBasis(test, basis, submitted);
            return new Attempt({
                attemptId,
                testId,
                studentId: test.studentId,
                takenAt: t,

                answers: inOrder(test).map(
                    (q, i) =>
                        new Answer({
                            answerId: newId(),
                            attemptId,
                            questionId: q.questionId,
                            studentId: test.studentId,
                            studentAnswer: submitted[i],
                            answeredAt: t,

                            correct:
                                test.testType === TestType.MEANING_TO_TERM
                                    ? this.gradeMeaningToTerm(submitted[i], q.modelAnswer)
                                    : null,
                        }),
                ),
            });
        });

        await this.sync();

        return attempt;
    }

    /** そのテストの過去の受験をすべて返す（1回目から順に） */
    async getAttempts(testId: string): Promise<Attempt[]>
    {
        return this.testDAO.findAttempts(testId);
    }

    /** 「解説」ボタンを押したときだけAIで解説を作り、保存する。すでにあればそれを返す */
    async explain(testId: string, questionId: string): Promise<string>
    {
        const q = await this.question(testId, questionId);
        if (q.explanation)
        {
            return q.explanation;
        }
        return this.regenerateExplanation(testId, questionId, "");
    }

    // ---------- 1問ずつ直す（G010 と、G011 から開いた過去の結果） ----------

    /** 問題文と模範解答を手で書き直す（記述テストだけ。単語テストの間違いはノートの単語枠で直す） */
    async editQuestion(
        testId: string,
        questionId: string,
        questionText: string,
        modelAnswer: string,
        basis?: string,
    ): Promise<void>
    {
        const test = await this.getTest(testId);
        if (test.testType !== TestType.ESSAY)
        {
            throw new TestError("単語テストの問題は、ノートの単語枠で直してください");
        }
        if (!questionText.trim() || !modelAnswer.trim())
        {
            throw new TestError("問題文と模範解答を入力してください");
        }
        await this.testDAO.updateQuestion(testId, questionId, questionText.trim(), modelAnswer.trim(), basis);
        await this.sync();
    }

    /** AIに1問を作り直してもらう（記述テストだけ・1回分）。追加の指示が空なら、その問題を最初から作り直す */
    async regenerateQuestion(testId: string, questionId: string, extra: string, basis?: string): Promise<Question>
    {
        const test = await this.getTest(testId);

        if (test.testType !== TestType.ESSAY)
        {
            throw new TestError("AIで作り直せるのは記述テストだけです");
        }

        if (basis !== undefined && resultEditBasis(test, questionId) !== basis)
        {
            throw new TestError(RESULT_EDIT_CHANGED);
        }
        const q = this.questionIn(test, questionId);

        checkLength(q.questionText + q.modelAnswer + extra);

        const r = await aiRegenerate(
            {
                q: q.questionText,
                a: q.modelAnswer,
            },
            extra.trim(),
        );

        // AIの応答に問題文や模範解答がない場合は保存しない。
        if (typeof r?.q !== "string" || typeof r?.a !== "string" || !r.q.trim() || !r.a.trim())
        {
            throw new TestError("有効な問題を生成できませんでした");
        }

        // AI呼出前の問題と同じ内容か、保存tx内で照合する。
        const saved = await this.testDAO.applyGeneratedQuestion(test, questionId, r.q.trim(), r.a.trim(), basis);

        await this.sync();

        return saved;
    }

    /** 保存済みの自分の解答を、受験を指定して書き直す。採点がある「意味→用語」のテストでは使えない */
    async editAnswer(
        testId: string,
        attemptId: string,
        questionId: string,
        studentAnswer: string,
        basis?: string,
    ): Promise<void>
    {
        const test = await this.getTest(testId);
        if (!this.canEditAnswer(test.testType))
        {
            throw new TestError("「意味→用語」のテストは採点があるので、解答は直せません");
        }
        await this.testDAO.updateAnswer(testId, attemptId, questionId, studentAnswer, basis);
        await this.sync();
    }

    /** 解説を手で書き直す（すべてのテスト） */
    async editExplanation(testId: string, questionId: string, explanation: string, basis?: string): Promise<void>
    {
        await this.testDAO.updateExplanation(testId, questionId, explanation.trim(), basis);
        await this.sync();
    }

    /** AIに解説を作り直してもらう（1回分）。追加の指示が空なら最初から作り直す */
    async regenerateExplanation(testId: string, questionId: string, extra: string, basis?: string): Promise<string>
    {
        const test = await this.getTest(testId);
        if (basis !== undefined && resultEditBasis(test, questionId) !== basis)
        {
            throw new TestError(RESULT_EDIT_CHANGED);
        }
        const q = this.questionIn(test, questionId);
        checkLength(q.questionText + q.modelAnswer + extra);
        const text = await aiExplain({ q: q.questionText, a: q.modelAnswer }, extra.trim());
        if (typeof text !== "string" || !text.trim())
        {
            throw new TestError("有効な解説を生成できませんでした");
        }
        const saved = await this.testDAO.applyGeneratedExplanation(test, questionId, text.trim());
        await this.sync();
        return saved;
    }

    // ---------- private ----------

    /** 単語テストの「意味→用語」のときだけ使う。全角半角・大文字小文字・前後の空白を区別せず、完全一致で正誤を判定する */
    private gradeMeaningToTerm(input: string, modelAnswer: string): boolean
    {
        return isCorrect(input, modelAnswer);
    }

    /** 解答を直せる種類か。意味→用語なら false */
    private canEditAnswer(type: TestType): boolean
    {
        return type !== TestType.MEANING_TO_TERM;
    }

    private async question(testId: string, questionId: string): Promise<Question>
    {
        return this.questionIn(await this.getTest(testId), questionId);
    }

    private questionIn(test: Test, questionId: string): Question
    {
        const questions = test.questions.filter(x => x.questionId === questionId);
        if (questions.length !== 1)
        {
            throw new TestError("問題が見つかりません");
        }
        return questions[0];
    }

    private sync()
    {
        return pushQuietly(this.syncManager);
    }
}

const checkLength = (s: string) =>
{
    if ([...s].length > SEND_LIMIT)
    {
        throw new TestError("追加の指示が長すぎます（問題と合わせて1万文字まで）");
    }
};
