// SYNC-07d-3: fake-indexeddbの合成データのみ。実サービスに接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, get, getAll, put, type Deletion } from "../../src/dao/idb";
import { TestDAO } from "../../src/dao/TestDAO";
import { TestManager, TestError } from "../../src/managers/TestManager";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";
import { Attempt } from "../../src/beans/Attempt";
import { Answer } from "../../src/beans/Answer";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const stores = ["tests", "deletions", "meta"] as const;
const row = (id: string, owner = sid) =>
    new Test({
        testId: id,
        studentId: owner,
        itemId: "i1",
        questionCount: 1,
        questions: [new Question({ questionId: "q-" + id, studentId: owner, testId: id, number: 1 })],
        attempts: [
            new Attempt({
                attemptId: "a-" + id,
                studentId: owner,
                testId: id,
                attemptNo: 1,
                answers: [new Answer({ answerId: "x-" + id, studentId: owner, attemptId: "a-" + id, questionId: "q-" + id })],
            }),
        ],
    });
const oldLog = (key: string, studentId = sid): Deletion => ({
    table: "test",
    key,
    studentId,
    at,
    revision: "a".repeat(32),
});
const sync = { pushChanges: vi.fn<() => Promise<void>>() };
const dao = new TestDAO();
const manager = new TestManager(dao, { getWords: async () => [] }, sync);
const snapshot = () => Promise.all(stores.map(s => getAll(s)));

beforeEach(async () =>
{
    sync.pushChanges.mockReset().mockResolvedValue(undefined);
    const db = await openDb();
    const tx = db.transaction([...stores], "readwrite");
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
    for (const id of ["t1", "t2", "t3"])
    {
        await put("tests", row(id));
    }
    await put("tests", row("other", other));
    await put("deletions", oldLog("unrelated", other));
    await put("meta", "old", "lastSyncedAt:" + sid);
});

async function rejectUnchanged(ids: string[], message?: string)
{
    const before = await snapshot();
    await expect(manager.deleteTests(ids)).rejects.toThrow(message);
    expect(await snapshot()).toEqual(before);
    expect(sync.pushChanges).not.toHaveBeenCalled();
}

describe("SYNC-07d-3：テスト一括削除", () =>
{
    it("全選択を単一txで削除し、コミット後に一度だけ同期する", async () =>
    {
        const db = await openDb();
        const original = db.transaction.bind(db);
        const spy = vi.spyOn(db, "transaction");
        let committed = false,
            observedAtSync = false;
        spy.mockImplementation((...args) =>
        {
            const tx = original(...args);
            tx.addEventListener("complete", () =>
            {
                committed = true;
            });
            return tx;
        });
        sync.pushChanges.mockImplementation(async () =>
        {
            observedAtSync = committed;
        });
        try
        {
            await manager.deleteTests(["t1", "t2"]);
            expect(spy).toHaveBeenCalledOnce();
            expect(spy).toHaveBeenCalledWith(["tests", "deletions", "pendingUpdates", "meta"], "readwrite");
        }
        finally
        {
            spy.mockRestore();
        }
        expect(observedAtSync).toBe(true);
        expect(sync.pushChanges).toHaveBeenCalledOnce();
        expect(await getAll<Test>("tests")).toEqual([row("other", other), row("t3")]);
        const logs = await getAll<Deletion>("deletions");
        expect(logs).toEqual([
            ...["t1", "t2"].map(key =>
                expect.objectContaining({
                    table: "test",
                    key,
                    studentId: sid,
                    revision: expect.stringMatching(/^[a-f0-9]{32}$/),
                })),
            oldLog("unrelated", other),
        ]);
        expect(new Set(logs.slice(0, 2).map(l => l.revision)).size).toBe(2);
        expect(await get("meta", "lastSyncedAt:" + sid)).toBe("old");
    });
    it("同じIDが重複しても一度だけ削除ログを作る", async () =>
    {
        await manager.deleteTests(["t1", "t1"]);
        expect(await get("tests", "t1")).toBeUndefined();
        expect((await getAll<Deletion>("deletions")).filter(l => l.key === "t1")).toHaveLength(1);
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
    it("存在しないIDが含まれていれば全件保持する", async () =>
    {
        const before = await snapshot();
        const result = manager.deleteTests(["t1", "missing"]);
        await expect(result).rejects.toBeInstanceOf(TestError);
        await expect(result).rejects.toThrow("テストが見つかりません");
        expect(await snapshot()).toEqual(before);
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it("空の選択ではDAOもManagerも削除しない", async () =>
    {
        await rejectUnchanged([], "消すテストを選んでください");
        const before = await snapshot();
        await expect(dao.deleteMany([])).rejects.toThrow("消すテストを選んでください");
        expect(await snapshot()).toEqual(before);
    });
    it("不正なIDが混ざっても削除しない", async () =>
    {
        await put("tests", row("bad id"));
        await rejectUnchanged(["t1", "bad id"], "キーが不正");
    });
    it("先頭の所有者が不明なら削除しない", async () =>
    {
        await put("tests", row("t1", ""));
        await rejectUnchanged(["t1", "t2"], "所有者を確認できません");
    });
    it("選択されたテストの所有者が異なる場合は削除しない", async () =>
    {
        await rejectUnchanged(["t1", "other"], "所有者が一致しません");
    });
    it("後続の削除ログが別所有者なら全件保持する", async () =>
    {
        await put("deletions", oldLog("t2", other));
        await rejectUnchanged(["t1", "t2"], "deletions");
    });
    it("入れ子の解答が別所有者なら全件保持する", async () =>
    {
        const t = row("t2");
        t.attempts[0].answers[0].studentId = other;
        await put("tests", t);
        await rejectUnchanged(["t1", "t2"], "answer");
    });
    it("入れ子の解答が別問題を参照していれば全件保持する", async () =>
    {
        const t = row("t2");
        t.attempts[0].answers[0].questionId = "q-t1";
        await put("tests", t);
        await rejectUnchanged(["t1", "t2"], "answer → question");
    });
    it("最後のログ書込後のabortで全選択と旧ログを巻き戻す", async () =>
    {
        await put("deletions", oldLog("t1"));
        const original = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
        )
        {
            const req = original.call(this, value, key);
            if (this.name === "deletions" && (value as Deletion).key === "t2")
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await rejectUnchanged(["t1", "t2"]);
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await get("deletions", ["test", "t1"])).toEqual(oldLog("t1"));
    });
    it("同じ所有者の既存ログを新版に更新する", async () =>
    {
        await put("deletions", oldLog("t1"));
        await put("deletions", oldLog("t2"));
        await manager.deleteTests(["t1", "t2"]);
        for (const id of ["t1", "t2"])
        {
            const log = await get<Deletion>("deletions", ["test", id]);
            expect(log?.revision).toMatch(/^[a-f0-9]{32}$/);
            expect(log?.revision).not.toBe(oldLog(id).revision);
        }
    });
    it("重複する並行一括削除では一方だけ成功し、失敗側の残りを保持する", async () =>
    {
        const results = await Promise.allSettled([manager.deleteTests(["t1", "t2"]), manager.deleteTests(["t2", "t3"])]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
        const remaining = results[0].status === "fulfilled" ? "t3" : "t1";
        expect(await getAll<Test>("tests")).toEqual([row("other", other), row(remaining)]);
        expect(await get("deletions", ["test", remaining])).toBeUndefined();
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
});
