// SYNC-07f-a3: 既存の特殊トランザクションと未送信記録。fake-indexeddbのみ。
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, get, getAll, editStoredTest, type PendingUpdate, type StoreName } from "../../src/dao/idb";
import { TestDAO } from "../../src/dao/TestDAO";
import { PrerequisiteDAO } from "../../src/dao/PrerequisiteDAO";
import { Test } from "../../src/beans/Test";
import { TestType } from "../../src/enums/TestType";
import { Question } from "../../src/beans/Question";
import { Attempt } from "../../src/beans/Attempt";
import { Answer } from "../../src/beans/Answer";
import { Prerequisite } from "../../src/beans/Prerequisite";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const dao = new TestDAO(),
    links = new PrerequisiteDAO();
const stores: StoreName[] = [
    "subjects",
    "learningItems",
    "prerequisites",
    "notes",
    "tests",
    "materials",
    "materialContents",
    "deletions",
    "meta",
    "pendingUpdates",
];
const snapshot = () => Promise.all(stores.map(s => getAll(s)));
const testKey = [sid, "tests", JSON.stringify("t1")];
const linkKey = (item: string, pre: string, owner = sid) => [owner, "prerequisites", JSON.stringify([item, pre])];
const testPending = () => get<PendingUpdate>("pendingUpdates", testKey);
const oldLink = { itemId: "i1", prereqItemId: "i2" };
const newLink = { itemId: "i1", prereqItemId: "i3" };
const seedLink = (owner = sid) => links.insert(new Prerequisite({ ...oldLink, studentId: owner }));
const seedTest = () =>
    dao.insert(
        new Test({
            testId: "t1",
            studentId: sid,
            itemId: "i1",
            testType: TestType.ESSAY,
            questions: [new Question({ questionId: "q1", number: 1, questionText: "問題", modelAnswer: "解答" })],
        }),
    );

beforeEach(async () =>
{
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at));
    const db = await openDb();
    const tx = db.transaction(stores, "readwrite");
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const s of stores)
    {
        tx.objectStore(s).clear();
    }
    await done;
});
afterEach(() =>
{
    vi.useRealTimers();
});

// 各書込の成功後に強制abortし、呼出側が拒否された時点で全件保持されることを確認する。
async function abortPendingPut(action: () => Promise<unknown>)
{
    const before = await snapshot();
    const original = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
    )
    {
        const req = original.call(this, value, key);
        if (this.name === "pendingUpdates")
        {
            req.addEventListener("success", () => this.transaction.abort(), { once: true });
        }
        return req;
    });
    try
    {
        await expect(action()).rejects.toThrow();
    }
    finally
    {
        spy.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
}

describe("SYNC-07f-a3：特殊txの未送信記録", () =>
{
    it("問題・解説・受験・解答・最終受験日時の各更新を同時刻でも別版にする", async () =>
    {
        await seedTest();
        const initial = await testPending();
        expect(initial).toBeDefined();
        const revisions = new Set([initial!.revision]);
        for (const action of [
            () => dao.updateQuestion("t1", "q1", "新問題", "新解答"),
            () => dao.updateExplanation("t1", "q1", "解説"),
            () =>
                dao.insertAttempt(
                    "t1",
                    () =>
                        new Attempt({
                            attemptId: "a1",
                            takenAt: at,
                            answers: [new Answer({ answerId: "ans1", questionId: "q1", studentAnswer: "回答" })],
                        }),
                ),
            () => dao.updateAnswer("t1", "a1", "q1", "再回答"),
            () => dao.updateLastTaken("t1", "2026-11-24T00:00:00.000Z"),
        ])
        {
            await action();
            const entry = await testPending();
            expect(entry).toEqual({
                studentId: sid,
                store: "tests",
                key: JSON.stringify("t1"),
                revision: expect.stringMatching(/^[a-f0-9]{32}$/),
            });
            expect(revisions.has(entry!.revision)).toBe(false);
            revisions.add(entry!.revision);
        }
        expect(await getAll("pendingUpdates")).toHaveLength(1);
        expect(await get("tests", "t1")).toMatchObject({
            updatedAt: at,
            lastTakenAt: "2026-11-24T00:00:00.000Z",
            questions: [{ questionId: "q1", questionText: "新問題", modelAnswer: "新解答", explanation: "解説" }],
            attempts: [{ attemptId: "a1", attemptNo: 1, answers: [{ studentAnswer: "再回答" }] }],
        });
    });
    it("テストの未送信版書込後のabortで元の問題と版を保持する", async () =>
    {
        await seedTest();
        await abortPendingPut(() => dao.updateExplanation("t1", "q1", "変更"));
    });
    it.each(["studentId", "testId"] as const)("コールバックによる%sの変更は拒否する", async (field) =>
    {
        await seedTest();
        const before = await snapshot();
        await expect(
            editStoredTest("t1", (row) =>
            {
                row[field] = "changed";
                return { test: row, result: undefined };
            }),
        ).rejects.toThrow("所有者またはキー");
        expect(await snapshot()).toEqual(before);
    });
    it("欠落テストの更新では記録を作らない", async () =>
    {
        const before = await snapshot();
        await expect(dao.updateExplanation("missing", "q1", "変更")).rejects.toThrow("テストが見つかりません");
        expect(await snapshot()).toEqual(before);
    });
    it("前提関係の追加・削除・削除ログ・版の切替を同じtxで確定する", async () =>
    {
        await seedLink();
        await links.insert(new Prerequisite({ itemId: "other1", prereqItemId: "other2", studentId: other }));
        const unrelatedKey = linkKey("other1", "other2", other);
        const unrelated = await get("pendingUpdates", unrelatedKey);
        const db = await openDb();
        const original = db.transaction.bind(db);
        const spy = vi.spyOn(db, "transaction");
        let committed = false;
        spy.mockImplementation((...args) =>
        {
            const tx = original(...args);
            tx.addEventListener("complete", () =>
            {
                committed = true;
            });
            return tx;
        });
        try
        {
            await links.editLinks(() => ({ studentId: sid, add: [newLink], remove: [oldLink] }));
            expect(committed).toBe(true);
            expect(spy).toHaveBeenCalledOnce();
            expect(spy).toHaveBeenCalledWith(["learningItems", "prerequisites", "deletions", "pendingUpdates"], "readwrite");
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await get("prerequisites", ["i1", "i2"])).toBeUndefined();
        expect(await get("pendingUpdates", linkKey("i1", "i2"))).toBeUndefined();
        expect(await get("deletions", ["prerequisite", "i1|i2"])).toMatchObject({ studentId: sid, at });
        expect(await get("prerequisites", ["i1", "i3"])).toMatchObject({ studentId: sid, updatedAt: at });
        expect(await get("pendingUpdates", linkKey("i1", "i3"))).toMatchObject({
            studentId: sid,
            revision: expect.stringMatching(/^[a-f0-9]{32}$/),
        });
        expect(await get("pendingUpdates", unrelatedKey)).toEqual(unrelated);
        expect(await getAll("pendingUpdates")).toHaveLength(2);
    });
    it("変更なしの一括編集では元の版を維持する", async () =>
    {
        await seedLink();
        const before = await snapshot();
        await links.editLinks(() => ({ studentId: sid, add: [], remove: [] }));
        expect(await snapshot()).toEqual(before);
    });
    it("前提関係の未送信版書込後のabortで削除ログを含め巻き戻す", async () =>
    {
        await seedLink();
        await abortPendingPut(() => links.editLinks(() => ({ studentId: sid, add: [newLink], remove: [oldLink] })));
    });
    it("削除だけの編集も未送信版の削除後にabortすれば全件保持する", async () =>
    {
        await seedLink();
        const before = await snapshot();
        const original = IDBObjectStore.prototype.delete;
        const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
            this: IDBObjectStore,
            key: IDBValidKey | IDBKeyRange,
        )
        {
            const req = original.call(this, key);
            if (this.name === "pendingUpdates")
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(links.editLinks(() => ({ studentId: sid, add: [], remove: [oldLink] }))).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    it.each(["add", "remove"] as const)("別所有者の前提関係を%sする計画を拒否する", async (action) =>
    {
        await seedLink(other);
        const before = await snapshot();
        await expect(
            links.editLinks(() => ({
                studentId: sid,
                add: action === "add" ? [oldLink] : [],
                remove: action === "remove" ? [oldLink] : [],
            })),
        ).rejects.toThrow("所有者が一致しません");
        expect(await snapshot()).toEqual(before);
    });
    it("不正な追加キーなら先行する削除と版の消費も巻き戻す", async () =>
    {
        await seedLink();
        const before = await snapshot();
        await expect(
            links.editLinks(() => ({ studentId: sid, remove: [oldLink], add: [{ itemId: "i|1", prereqItemId: "i3" }] })),
        ).rejects.toThrow("キーが不正");
        expect(await snapshot()).toEqual(before);
    });
});
