// R6: 受験開始時の問題と保存時の問題を照合する。実DBには接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, get, editStoredTest } from "../../src/dao/idb";
import { TestDAO } from "../../src/dao/TestDAO";
import { TestManager } from "../../src/managers/TestManager";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";
import { TestType } from "../../src/enums/TestType";
vi.mock("../../src/services/ai", () => ({ explain: vi.fn(), regenerateQuestion: vi.fn(), makeEssay: vi.fn() }));
const sid = "student-1",
    tid = "test-1";
const dao = new TestDAO();
const sync = { pushChanges: vi.fn().mockResolvedValue(undefined) };
const manager = new TestManager(dao, { getWords: vi.fn().mockResolvedValue([]) }, sync);
const state = async () => ({
    test: await dao.findById(tid),
    pending: await get("pendingUpdates", [sid, "tests", JSON.stringify(tid)]),
});
const basis = async () => (await dao.findById(tid))!;
const edit = (f: (row: Test) => void) =>
    editStoredTest(tid, (row) =>
    {
        f(row);
        return { test: row, result: undefined };
    });
beforeEach(async () =>
{
    sync.pushChanges.mockClear();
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
            testType: TestType.MEANING_TO_TERM,
            questions: [
                new Question({ questionId: "q1", number: 1, questionText: "通信プロトコル", modelAnswer: "HTTP" }),
                new Question({ questionId: "q2", number: 2, questionText: "マークアップ言語", modelAnswer: "HTML" }),
            ],
        }),
    );
});

describe("受験開始時の問題と解答の対応", () =>
{
    it("正常な受験は出題順に保存・採点する（空解答は許容）", async () =>
    {
        const saved = await manager.submitAnswers(tid, ["HTTP", ""], await basis());
        expect(saved.answers.map(a => [a.questionId, a.studentAnswer, a.correct])).toEqual([
            ["q1", "HTTP", true],
            ["q2", "", false],
        ]);
        expect((await basis()).attempts).toHaveLength(1);
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
    it.each([
        {
            name: "問題文",
            change: (t: Test) =>
            {
                t.questions[0].questionText = "別の問題";
            },
        },
        {
            name: "模範解答",
            change: (t: Test) =>
            {
                t.questions[0].modelAnswer = "HTTPS";
            },
        },
        {
            name: "問題番号",
            change: (t: Test) =>
            {
                t.questions[0].number = 2;
                t.questions[1].number = 1;
            },
        },
        {
            name: "問題ID",
            change: (t: Test) =>
            {
                t.questions[0].questionId = "new-q";
            },
        },
        {
            name: "問題数",
            change: (t: Test) =>
            {
                t.questions.pop();
                t.questionCount = 1;
            },
        },
        {
            name: "テスト種類",
            change: (t: Test) =>
            {
                t.testType = TestType.ESSAY;
            },
        },
    ])("$name が変化したら受験・pendingを追加しない", async ({ change }) =>
    {
        const original = await basis();
        await edit(change);
        const changed = await state();
        await expect(manager.submitAnswers(tid, ["HTTP", "HTML"], original)).rejects.toThrow(
            "受験中にテストの問題が変更されました",
        );
        expect(await state()).toEqual(changed);
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it.each(
        [["HTTP"], ["HTTP", "HTML", "extra"], ["HTTP", null], Array(2)].map(answers => ({ answers })),
    )("不正な解答配列 %j を拒否する", async ({ answers }) =>
    {
        const before = await state();
        await expect(manager.submitAnswers(tid, answers as string[], await basis())).rejects.toThrow("解答の数または形式");
        expect(await state()).toEqual(before);
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it("解説の変更だけなら提出可能で変更を保持する", async () =>
    {
        const original = await basis();
        await dao.updateExplanation(tid, "q1", "新しい解説");
        await manager.submitAnswers(tid, ["HTTP", "HTML"], original);
        expect((await basis()).questions[0].explanation).toBe("新しい解説");
    });
    it("同じ出題内容への並行受験はそれぞれ保存する", async () =>
    {
        const original = await basis();
        await Promise.all([
            manager.submitAnswers(tid, ["HTTP", "HTML"], original),
            manager.submitAnswers(tid, ["", "HTML"], original),
        ]);
        expect((await basis()).attempts.map(a => a.attemptNo)).toEqual([1, 2]);
    });
    it("異なる所有者の出題情報を拒否する", async () =>
    {
        const original = await basis();
        original.studentId = "other-student";
        const before = await state();
        await expect(manager.submitAnswers(tid, ["HTTP", "HTML"], original)).rejects.toThrow(
            "受験中にテストの問題が変更されました",
        );
        expect(await state()).toEqual(before);
    });
    it("空の問題集合を拒否する", async () =>
    {
        await edit((t) =>
        {
            t.questions = [];
            t.questionCount = 0;
        });
        const before = await state();
        await expect(manager.submitAnswers(tid, [], await basis())).rejects.toThrow("受験中にテストの問題が変更されました");
        expect(await state()).toEqual(before);
    });
});
