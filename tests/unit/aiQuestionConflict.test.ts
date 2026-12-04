// R6: AIの遅延応答から端末の新しい編集を保護する。実通信・実DBは使用しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, get, editStoredTest } from "../../src/dao/idb";
import { TestDAO } from "../../src/dao/TestDAO";
import { TestManager } from "../../src/managers/TestManager";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";
import { TestType } from "../../src/enums/TestType";
import { explain, regenerateQuestion } from "../../src/services/ai";
vi.mock("../../src/services/ai", () => ({ explain: vi.fn(), regenerateQuestion: vi.fn(), makeEssay: vi.fn() }));
const sid = "student-1",
    tid = "test-1",
    qid = "question-1";
const dao = new TestDAO();
const sync = { pushChanges: vi.fn() };
const manager = new TestManager(dao, { getWords: vi.fn().mockResolvedValue([]) }, sync);
const pending = () => get("pendingUpdates", [sid, "tests", JSON.stringify(tid)]);
const state = async () => ({ test: await dao.findById(tid), pending: await pending() });
const regenerate = () => manager.regenerateQuestion(tid, qid, "");
const explanation = () => manager.regenerateExplanation(tid, qid, "");
beforeEach(async () =>
{
    vi.resetAllMocks();
    sync.pushChanges.mockResolvedValue(undefined);
    const db = await openDb();
    await new Promise<void>((resolve, reject) =>
    {
        const tx = db.transaction(["tests", "pendingUpdates", "deletions"], "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        for (const name of ["tests", "pendingUpdates", "deletions"])
        {
            tx.objectStore(name).clear();
        }
    });
    await dao.insert(
        new Test({
            testId: tid,
            studentId: sid,
            itemId: "item-1",
            testType: TestType.ESSAY,
            questions: [
                new Question({
                    questionId: qid,
                    number: 1,
                    questionText: "元の問題",
                    modelAnswer: "元の模範解答",
                    explanation: "元の解説",
                }),
                new Question({ questionId: "question-2", number: 2, questionText: "別の問題", modelAnswer: "別の解答" }),
            ],
        }),
    );
});

describe("AI問題・解説の保存競合", () =>
{
    it("正常な問題再生成を保存し、古い解説を初期化する", async () =>
    {
        const before = await state();
        vi.mocked(regenerateQuestion).mockResolvedValue({ q: " 新しい問題 ", a: " 新しい解答 " });
        const saved = await regenerate();
        expect(saved).toMatchObject({
            questionId: qid,
            questionText: "新しい問題",
            modelAnswer: "新しい解答",
            explanation: null,
        });
        const after = await state();
        expect(after.test?.questions[0]).toEqual(saved);
        expect(after.test?.questions[1]).toEqual(before.test?.questions[1]);
        expect(after.pending).not.toEqual(before.pending);
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
    it("正常な解説を保存して返す", async () =>
    {
        vi.mocked(explain).mockResolvedValue(" 新しい解説 ");
        expect(await explanation()).toBe("新しい解説");
        expect((await dao.findById(tid))?.questions[0].explanation).toBe("新しい解説");
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
    it.each([
        { mode: "question", change: "question" },
        { mode: "question", change: "explanation" },
        { mode: "explanation", change: "question" },
        { mode: "explanation", change: "explanation" },
    ])("$mode の応答待ちに $change が変更されたら保存しない", async ({ mode, change }) =>
    {
        let changed: Awaited<ReturnType<typeof state>> | undefined;
        const edit = async () =>
        {
            if (change === "question")
            {
                await dao.updateQuestion(tid, qid, "手動で編集した問題", "手動の解答");
            }
            else
            {
                await dao.updateExplanation(tid, qid, "手動の解説");
            }
            changed = await state();
        };
        vi.mocked(regenerateQuestion).mockImplementation(async () =>
        {
            await edit();
            return { q: "遅い問題", a: "遅い解答" };
        });
        vi.mocked(explain).mockImplementation(async () =>
        {
            await edit();
            return "遅い解説";
        });
        await expect(mode === "question" ? regenerate() : explanation()).rejects.toThrow(
            "AI処理中に問題または解説が変更されました",
        );
        expect(changed).toBeDefined();
        expect(await state()).toEqual(changed);
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it("別問題の編集は保持したまま対象の解説を保存できる", async () =>
    {
        vi.mocked(explain).mockImplementation(async () =>
        {
            await dao.updateQuestion(tid, "question-2", "別問題の新しい本文", "別問題の新しい解答");
            return "新しい解説";
        });
        await expect(explanation()).resolves.toBe("新しい解説");
        const saved = await dao.findById(tid);
        expect(saved?.questions[0].explanation).toBe("新しい解説");
        expect(saved?.questions[1].questionText).toBe("別問題の新しい本文");
    });
    it("対象問題が消えた場合は復活させず、未送信記録も変更しない", async () =>
    {
        let changed: Awaited<ReturnType<typeof state>> | undefined;
        vi.mocked(explain).mockImplementation(async () =>
        {
            await editStoredTest(tid, row => ({
                test: new Test({ ...row, questions: row.questions.filter(q => q.questionId !== qid), questionCount: 1 }),
                result: undefined,
            }));
            changed = await state();
            return "遅い解説";
        });
        await expect(explanation()).rejects.toThrow("AI処理中に問題または解説が変更されました");
        expect(changed).toBeDefined();
        expect(await state()).toEqual(changed);
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it.each(["", " \n ", null, 42])("無効な解説 %s では保存しない", async (value) =>
    {
        const before = await state();
        vi.mocked(explain).mockResolvedValue(value as string);
        await expect(explanation()).rejects.toThrow("有効な解説を生成できませんでした");
        expect(await state()).toEqual(before);
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it("同じ問題への2つのAI要求は先に保存された結果を保持する", async () =>
    {
        let signal!: () => void, release!: (text: string) => void;
        const started = new Promise<void>((resolve) =>
        {
            signal = resolve;
        });
        vi.mocked(explain)
            .mockImplementationOnce(
                () =>
                    new Promise<string>((resolve) =>
                    {
                        release = resolve;
                        signal();
                    }),
            )
            .mockResolvedValueOnce("先に保存された解説");
        const slow = explanation();
        await started;
        await expect(explanation()).resolves.toBe("先に保存された解説");
        const before = await state();
        const rejected = expect(slow).rejects.toThrow("AI処理中に問題または解説が変更されました");
        release("遅い解説");
        await rejected;
        expect(await state()).toEqual(before);
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
});
