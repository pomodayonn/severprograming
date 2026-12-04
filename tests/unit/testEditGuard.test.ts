// 端末内の編集対象を保存tx内で確認する。実クラウドには接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, get, editStoredTest } from "../../src/dao/idb";
import { TestDAO } from "../../src/dao/TestDAO";
import { TestManager } from "../../src/managers/TestManager";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";
import { TestType } from "../../src/enums/TestType";
import { resultEditBasis } from "../../src/lib/testHistory";
vi.mock("../../src/services/ai", () => ({ explain: vi.fn(), regenerateQuestion: vi.fn(), makeEssay: vi.fn() }));
const sid = "student-1",
    tid = "test-1",
    qid = "q1";
const dao = new TestDAO();
const sync = { pushChanges: vi.fn().mockResolvedValue(undefined) };
const manager = new TestManager(dao, { getWords: vi.fn().mockResolvedValue([]) }, sync);
const state = async () => ({
    test: await dao.findById(tid),
    pending: await get("pendingUpdates", [sid, "tests", JSON.stringify(tid)]),
});
const edit = (f: (row: Test) => void) =>
    editStoredTest(tid, (row) =>
    {
        f(row);
        return { test: row, result: undefined };
    });
let aid: string;
beforeEach(async () =>
{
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
            questions: [new Question({ questionId: qid, number: 1, questionText: "問題", modelAnswer: "解答" })],
        }),
    );
    aid = (await manager.submitAnswers(tid, ["元の解答"])).attemptId;
    sync.pushChanges.mockClear();
});
async function rejectWithoutChange(work: () => Promise<unknown>)
{
    const before = await state();
    await expect(work()).rejects.toThrow();
    expect(await state()).toEqual(before);
    expect(sync.pushChanges).not.toHaveBeenCalled();
}
describe("手動編集の対象と所有者の検証", () =>
{
    it("存在しない問題を編集した場合は保存しない", async () =>
    {
        await rejectWithoutChange(() => manager.editQuestion(tid, "missing", "新問", "新答"));
    });
    it("存在しない解説対象を保存しない", async () =>
    {
        await rejectWithoutChange(() => manager.editExplanation(tid, "missing", "解説"));
    });
    it("存在しない受験を編集した場合は保存しない", async () =>
    {
        await rejectWithoutChange(() => manager.editAnswer(tid, "missing", qid, "新答"));
    });
    it("解答が欠落している受験を編集した場合は保存しない", async () =>
    {
        await edit((t) =>
        {
            t.attempts[0].answers = [];
        });
        await rejectWithoutChange(() => manager.editAnswer(tid, aid, qid, "新答"));
    });
    it("問題IDが重複する旧行は編集しない", async () =>
    {
        await edit((t) =>
        {
            t.questions.push(new Question(t.questions[0]));
        });
        await rejectWithoutChange(() => manager.editExplanation(tid, qid, "解説"));
    });
    it("別所有者の問題は編集しない", async () =>
    {
        await edit((t) =>
        {
            t.questions[0].studentId = "other";
        });
        await rejectWithoutChange(() => manager.editExplanation(tid, qid, "解説"));
    });
    it("採点ありの解答はDAO直接呼出しでも変更しない", async () =>
    {
        await edit((t) =>
        {
            t.testType = TestType.MEANING_TO_TERM;
        });
        await rejectWithoutChange(() => dao.updateAnswer(tid, aid, qid, "新答"));
    });
    it("単語テストの問題はDAO直接呼出しでも変更しない", async () =>
    {
        await edit((t) =>
        {
            t.testType = TestType.TERM_TO_MEANING;
        });
        await rejectWithoutChange(() => dao.updateQuestion(tid, qid, "新問", "新答"));
    });
    it("正常な解答の空文字編集を許可し、他の受験を保持する", async () =>
    {
        const other = await manager.submitAnswers(tid, ["別の解答"]);
        sync.pushChanges.mockClear();
        await manager.editAnswer(tid, aid, qid, "");
        const saved = (await state()).test!;
        expect(saved.attempts[0].answers[0].studentAnswer).toBe("");
        expect(saved.attempts[1]).toEqual(other);
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
});

describe("編集開始時点の版の検証", () =>
{
    it("古い問題編集は保存txで拒否し、受験と未送信版を保持する", async () =>
    {
        const basis = resultEditBasis((await state()).test!, qid)!;
        await dao.updateQuestion(tid, qid, "別の端末の問題", "別の解答");
        await rejectWithoutChange(() => manager.editQuestion(tid, qid, "古い編集", "古い解答", basis));
    });
    it("古い解答編集は先に保存された解答と版を保持する", async () =>
    {
        const basis = resultEditBasis((await state()).test!, qid, aid)!;
        await dao.updateAnswer(tid, aid, qid, "新しい解答");
        await rejectWithoutChange(() => manager.editAnswer(tid, aid, qid, "古い解答", basis));
    });
    it("AI待機中に新規受験が保存された場合は問題を置き換えない", async () =>
    {
        const expected = (await state()).test!;
        const basis = resultEditBasis(expected, qid)!;
        await manager.submitAnswers(tid, ["追加受験"]);
        sync.pushChanges.mockClear();
        await rejectWithoutChange(() => dao.applyGeneratedQuestion(expected, qid, "新問題", "新解答", basis));
    });
});
