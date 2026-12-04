// SYNC-07f-a4: 削除時の未送信版整理。fake-indexeddbの合成データのみ。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    getAll,
    put,
    putTracked,
    deleteSyncedLeaf,
    deleteTestBatch,
    deleteLearningItemTree,
    deleteSubjectTree,
    type PendingUpdate,
    type SyncedStore,
    type StoreName,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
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
type Target = [SyncedStore, string | string[]];
const fixtures: [SyncedStore, Record<string, unknown>][] = [
    ["subjects", { subjectId: "s1", studentId: sid }],
    ["learningItems", { itemId: "i1", subjectId: "s1", studentId: sid }],
    ["learningItems", { itemId: "i2", subjectId: "s1", studentId: sid }],
    ["prerequisites", { itemId: "i2", prereqItemId: "i1", studentId: sid }],
    ["notes", { noteId: "n1", itemId: "i1", studentId: sid, parts: [] }],
    ["tests", { testId: "t1", itemId: "i1", studentId: sid, questions: [], attempts: [] }],
    ["tests", { testId: "t2", itemId: "i2", studentId: sid, questions: [], attempts: [] }],
    ["subjects", { subjectId: "s2", studentId: other }],
    ["learningItems", { itemId: "i3", subjectId: "s2", studentId: other }],
    ["tests", { testId: "t3", itemId: "i3", studentId: other, questions: [], attempts: [] }],
    ["subjects", { subjectId: "s3", studentId: sid }],
];
const foreign: PendingUpdate = {
    studentId: other,
    store: "tests",
    key: JSON.stringify("t1"),
    revision: "a".repeat(32),
};
const orphan: PendingUpdate = {
    studentId: sid,
    store: "tests",
    key: JSON.stringify("missing"),
    revision: "b".repeat(32),
};
const pending = () => getAll<PendingUpdate>("pendingUpdates");
const identity = (store: SyncedStore, key: string | string[]) => JSON.stringify([sid, store, JSON.stringify(key)]);
const identityOf = (p: PendingUpdate) => JSON.stringify([p.studentId, p.store, p.key]);

beforeEach(async () =>
{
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
    for (const [store, row] of fixtures)
    {
        await putTracked(store, row);
    }
    // 孤立した別所有者・欠落行の記録を勝手に消さない。
    await put("pendingUpdates", foreign);
    await put("pendingUpdates", orphan);
    await put("materials", { materialId: "m1", itemId: "i1", studentId: sid });
    await put("materialContents", "合成資料", "m1");
    await put("meta", "unchanged", "lastSyncedAt:" + sid);
    await put("deletions", { table: "test", key: "unrelated", studentId: other, at: "2026-11-25T00:00:00.000Z" });
});

const itemTargets: Target[] = [
    ["learningItems", "i1"],
    ["prerequisites", ["i2", "i1"]],
    ["notes", "n1"],
    ["tests", "t1"],
];
const cases: { name: string; action: () => Promise<unknown>; targets: Target[]; logs: string[][] }[] = [
    {
        name: "単独テスト",
        action: () => deleteSyncedLeaf("tests", "t1"),
        targets: [["tests", "t1"]],
        logs: [["test", "t1"]],
    },
    {
        name: "単独前提関係",
        action: () => deleteSyncedLeaf("prerequisites", ["i2", "i1"]),
        targets: [["prerequisites", ["i2", "i1"]]],
        logs: [["prerequisite", "i2|i1"]],
    },
    {
        name: "複数テスト",
        action: () => deleteTestBatch(["t1", "t2"]),
        targets: [
            ["tests", "t1"],
            ["tests", "t2"],
        ],
        logs: [
            ["test", "t1"],
            ["test", "t2"],
        ],
    },
    {
        name: "学習項目",
        action: () => deleteLearningItemTree("i1"),
        targets: itemTargets,
        logs: [["learning_item", "i1"]],
    },
    {
        name: "科目",
        action: () => deleteSubjectTree("s1"),
        targets: [...itemTargets, ["subjects", "s1"], ["learningItems", "i2"], ["tests", "t2"]],
        logs: [
            ["subject", "s1"],
            ["learning_item", "i1"],
            ["learning_item", "i2"],
        ],
    },
];

describe.each(cases)("SYNC-07f-a4：$name の削除", (c) =>
{
    it("対象行の版だけを整理し、削除ログを残す", async () =>
    {
        const before = await pending();
        const removed = new Set(c.targets.map(([store, key]) => identity(store, key)));
        expect(before.filter(p => removed.has(identityOf(p)))).toHaveLength(c.targets.length);
        await c.action();
        expect(await pending()).toEqual(before.filter(p => !removed.has(identityOf(p))));
        const logs = await getAll("deletions");
        expect(logs).toHaveLength(c.logs.length + 1);
        for (const [table, key] of c.logs)
        {
            expect(logs).toContainEqual(
                expect.objectContaining({ table, key, studentId: sid, revision: expect.stringMatching(/^[a-f0-9]{32}$/) }),
            );
        }
        expect(logs).toContainEqual(expect.objectContaining({ table: "test", key: "unrelated", studentId: other }));
    });
    it("未送信版削除後のログ書込でabortすると全ストアを巻き戻す", async () =>
    {
        const before = await snapshot();
        const original = IDBObjectStore.prototype.put;
        let observed = false;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
        )
        {
            const req = original.call(this, value, key);
            if (this.name === "deletions")
            {
                req.addEventListener(
                    "success",
                    () =>
                    {
                        observed = true;
                        this.transaction.abort();
                    },
                    { once: true },
                );
            }
            return req;
        });
        try
        {
            await expect(c.action()).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(observed).toBe(true);
        expect(await snapshot()).toEqual(before);
    });
});

it("欠落した単独テストの記録を推測で消さない", async () =>
{
    const before = await snapshot();
    await deleteSyncedLeaf("tests", "missing");
    expect(await snapshot()).toEqual(before);
});
it("欠落を含む一括削除は全件保持する", async () =>
{
    const before = await snapshot();
    expect(await deleteTestBatch(["t1", "missing"])).toBe(false);
    expect(await snapshot()).toEqual(before);
});
it("欠落した科目の未送信記録も保持する", async () =>
{
    await put("pendingUpdates", {
        studentId: sid,
        store: "subjects",
        key: JSON.stringify("missing"),
        revision: "c".repeat(32),
    } satisfies PendingUpdate);
    const before = await snapshot();
    await deleteSubjectTree("missing");
    expect(await snapshot()).toEqual(before);
});
it("別所有者の既存削除ログとの衝突時に未送信版を保持する", async () =>
{
    await put("deletions", { table: "test", key: "t1", studentId: other, at: "2026-11-25T00:00:00.000Z" });
    const before = await snapshot();
    await expect(deleteSyncedLeaf("tests", "t1")).rejects.toThrow("所有者が一致しません");
    expect(await snapshot()).toEqual(before);
});
