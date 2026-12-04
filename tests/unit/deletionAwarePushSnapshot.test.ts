// SYNC-07f-b2b2a: fake-indexeddbのみ。実ブラウザ・外部サービスに接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    put,
    putTracked,
    getAll,
    readPushSnapshot,
    readTrackedPushSnapshot,
    type StoreName,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const stores: StoreName[] = [
    "subjects",
    "learningItems",
    "prerequisites",
    "notes",
    "tests",
    "deletions",
    "pendingUpdates",
    "meta",
];
const log = { table: "subject", key: "s1", studentId: sid, at, revision: "a".repeat(32) };
const snapshotAll = () => Promise.all(stores.map(store => getAll(store)));

beforeEach(async () =>
{
    const db = await openDb();
    const tx = db.transaction(stores, "readwrite");
    const completed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const store of stores)
    {
        tx.objectStore(store).clear();
    }
    await completed;
});

describe("SYNC-07f-b2b2a: 全削除ログの一貫した読取", () =>
{
    it("同じreadonly txで所有者不明・索引外を含む全ログと指定学生のログを取得する", async () =>
    {
        const logs = [
            log,
            { ...log, key: "foreign", studentId: other },
            { table: "subject", key: "missing-owner", at },
            { ...log, key: "null-owner", studentId: null },
            { ...log, key: "numeric-owner", studentId: 7 },
            { ...log, key: "empty-owner", studentId: "" },
            { ...log, key: "blank-owner", studentId: " " },
            { ...log, table: "invalid-table", key: "invalid-key", revision: "bad" },
        ];
        for (const row of logs)
        {
            await put("deletions", row);
        }
        const own = await putTracked("subjects", { subjectId: "own", studentId: sid });
        await putTracked("subjects", { subjectId: "other", studentId: other });
        const before = await snapshotAll();
        const db = await openDb();
        const original = db.transaction.bind(db);
        let completed = false;
        const spy = vi.spyOn(db, "transaction").mockImplementation((...args) =>
        {
            const tx = original(...args);
            tx.addEventListener("complete", () =>
            {
                completed = true;
            });
            return tx;
        });
        try
        {
            const s = await readTrackedPushSnapshot(sid);
            expect(completed).toBe(true);
            expect(spy).toHaveBeenCalledOnce();
            expect(spy).toHaveBeenCalledWith(stores, "readonly");
            expect(s.allDeletions).toHaveLength(logs.length);
            expect(s.allDeletions).toEqual(expect.arrayContaining(logs));
            expect(s.deletions).toHaveLength(2);
            expect(s.deletions).toEqual(expect.arrayContaining([logs[0], logs[7]]));
            expect(s.pendingUpdates).toEqual([own]);
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshotAll()).toEqual(before);
    });

    it("指定学生のログが空でも別所有者と所有者不明のログを取得する", async () =>
    {
        const foreign = { ...log, studentId: other };
        const unknown = { table: "subject", key: "legacy", at };
        await put("deletions", foreign);
        await put("deletions", unknown);
        const s = await readTrackedPushSnapshot(sid);
        expect(s.deletions).toEqual([]);
        expect(s.allDeletions).toHaveLength(2);
        expect(s.allDeletions).toEqual(expect.arrayContaining([foreign, unknown]));
    });

    it("先行読取の2種類のログに後続の新版を混入させない", async () =>
    {
        await put("deletions", log);
        const next = { ...log, revision: "b".repeat(32) };
        const reading = readTrackedPushSnapshot(sid);
        await Promise.resolve();
        const [s] = await Promise.all([reading, put("deletions", next)]);
        expect(s.deletions).toEqual([log]);
        expect(s.allDeletions).toEqual([log]);
        const after = await readTrackedPushSnapshot(sid);
        expect(after.deletions).toEqual([next]);
        expect(after.allDeletions).toEqual([next]);
    });

    it("先行書込後は2種類のログに同じ新版が入る", async () =>
    {
        await put("deletions", log);
        const next = { ...log, revision: "c".repeat(32) };
        const writing = put("deletions", next);
        await Promise.resolve();
        const [, s] = await Promise.all([writing, readTrackedPushSnapshot(sid)]);
        expect(s.deletions).toEqual([next]);
        expect(s.allDeletions).toEqual([next]);
    });

    it("全ログの読取成功後でもtxがabortすれば結果を返さない", async () =>
    {
        await put("deletions", log);
        const before = await snapshotAll();
        const original = IDBObjectStore.prototype.getAll;
        let observed = false;
        const spy = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (
            this: IDBObjectStore,
            ...args: Parameters<IDBObjectStore["getAll"]>
        )
        {
            const req = original.apply(this, args);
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
            await expect(readTrackedPushSnapshot(sid)).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(observed).toBe(true);
        expect(await snapshotAll()).toEqual(before);
    });

    it("現行6ストアAPIは指定学生のログだけを返し全ログを公開しない", async () =>
    {
        await put("deletions", log);
        await put("deletions", { ...log, key: "other", studentId: other });
        const s = await readPushSnapshot(sid);
        expect(s.deletions).toEqual([log]);
        expect(s).not.toHaveProperty("allDeletions");
        expect(s).not.toHaveProperty("pendingUpdates");
    });
});
