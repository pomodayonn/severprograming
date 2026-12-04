// SYNC-07f-b1: fake-indexeddbのみ。実ブラウザ・外部サービスに接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    put,
    putTracked,
    getAll,
    acknowledgePendingUpdate,
    deleteSyncedLeaf,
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
const subject = { subjectId: "s1", studentId: sid, subjectName: "合成科目", updatedAt: at };
const test = { testId: "t1", studentId: sid, itemId: "i1", questions: [], attempts: [], updatedAt: at };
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

describe("SYNC-07f-b1: 版付き送信スナップショット", () =>
{
    it("8ストアを1つのreadonly txで取得し、指定学生のログと版だけ返す", async () =>
    {
        const entries = [
            await putTracked("subjects", subject),
            await putTracked("learningItems", { itemId: "i1", subjectId: "s1", studentId: sid }),
            await putTracked("prerequisites", { itemId: "i1", prereqItemId: "i2", studentId: sid }),
            await putTracked("notes", { noteId: "n1", itemId: "i1", studentId: sid, parts: [] }),
            await putTracked("tests", test),
        ];
        await putTracked("subjects", { ...subject, studentId: other, subjectId: "other" });
        await put("subjects", { ...subject, subjectId: "legacy" });
        const log = { table: "test", key: "deleted", studentId: sid, at };
        await put("deletions", log);
        await put("deletions", { ...log, key: "other", studentId: other });
        const before = await snapshotAll();
        const db = await openDb();
        const original = db.transaction.bind(db);
        let committed = false;
        const spy = vi.spyOn(db, "transaction").mockImplementation((...args) =>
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
            const s = await readTrackedPushSnapshot(sid);
            expect(committed).toBe(true);
            expect(spy).toHaveBeenCalledOnce();
            expect(spy).toHaveBeenCalledWith(stores, "readonly");
            expect(s.subjects.map(row => row.subjectId)).toEqual(["legacy", "other", "s1"]);
            expect(s.learningItems.map(row => row.itemId)).toEqual(["i1"]);
            expect(s.prerequisites).toEqual([expect.objectContaining({ itemId: "i1", prereqItemId: "i2" })]);
            expect(s.notes.map(row => row.noteId)).toEqual(["n1"]);
            expect(s.tests).toEqual([test]);
            expect(s.deletions).toEqual([log]);
            expect(s.pendingUpdates).toHaveLength(5);
            expect(s.pendingUpdates).toEqual(expect.arrayContaining(entries));
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshotAll()).toEqual(before);
    });

    it("送信本体・未送信版・遠隔基準版を同じ読取txで固定する", async () =>
    {
        const key = `rootSyncBases:${sid}:subjects`;
        const version = "2026-11-26T00:00:00.123456+00:00";
        const entry = await putTracked("subjects", subject);
        await put("meta", [{ key: entry.key, version: at }], key);
        await put("meta", [{ key: entry.key, version }], `rootSyncBases:${other}:subjects`);
        const reading = readTrackedPushSnapshot(sid);
        await Promise.resolve();
        const [before, ack] = await Promise.all([reading, acknowledgePendingUpdate(entry, version)]);
        expect(ack).toBe(true);
        expect(before.pendingUpdates).toEqual([entry]);
        expect(before.rootSyncBases?.subjects).toEqual([{ key: entry.key, version: at }]);
        const after = await readTrackedPushSnapshot(sid);
        expect(after.pendingUpdates).toEqual([]);
        expect(after.rootSyncBases?.subjects).toEqual([{ key: entry.key, version }]);
    });
    it("テストの遠隔基準版も本体・未送信版と同じtxで固定する", async () =>
    {
        const key = `testSyncBases:${sid}`;
        const basis = [{ testId: "t1", versions: [{ table: "test", id: "t1", version: at }] }];
        const entry = await putTracked("tests", test);
        await put("meta", basis, key);
        await put("meta", [], `testSyncBases:${other}`);
        const reading = readTrackedPushSnapshot(sid);
        await Promise.resolve();
        const [before] = await Promise.all([reading, put("meta", [], key)]);
        expect(before.tests).toEqual([test]);
        expect(before.pendingUpdates).toEqual([entry]);
        expect(before.testSyncBases).toEqual(basis);
        expect((await readTrackedPushSnapshot(sid)).testSyncBases).toEqual([]);
    });
    it("同じ時刻の再編集と時計後退でも現在の版と本体を取得する", async () =>
    {
        const first = await putTracked("subjects", subject);
        const second = await putTracked("subjects", { ...subject, subjectName: "同時刻" });
        const row = { ...subject, subjectName: "時計後退", updatedAt: "2020-01-01T00:00:00.000Z" };
        const third = await putTracked("subjects", row);
        const s = await readTrackedPushSnapshot(sid);
        expect(new Set([first.revision, second.revision, third.revision]).size).toBe(3);
        expect(s.subjects).toEqual([row]);
        expect(s.pendingUpdates).toEqual([third]);
    });

    it("先に開始した読取には後続の保存と新版が混入しない", async () =>
    {
        const first = await putTracked("subjects", subject);
        const row = { ...subject, subjectName: "後続の編集" };
        const reading = readTrackedPushSnapshot(sid);
        await Promise.resolve();
        const [before, second] = await Promise.all([reading, putTracked("subjects", row)]);
        expect(before.subjects).toEqual([subject]);
        expect(before.pendingUpdates).toEqual([first]);
        const after = await readTrackedPushSnapshot(sid);
        expect(after.subjects).toEqual([row]);
        expect(after.pendingUpdates).toEqual([second]);
        expect(before.pendingUpdates).toEqual([first]);
    });

    it("先行する保存txが完了した本体と版をまとめて取得する", async () =>
    {
        await putTracked("subjects", subject);
        const row = { ...subject, subjectName: "先行の編集" };
        const writing = putTracked("subjects", row);
        await Promise.resolve();
        const [entry, s] = await Promise.all([writing, readTrackedPushSnapshot(sid)]);
        expect(s.subjects).toEqual([row]);
        expect(s.pendingUpdates).toEqual([entry]);
    });

    it("削除tx完了後は本体と未送信版がなく、削除ログが存在する", async () =>
    {
        await putTracked("tests", test);
        const deleting = deleteSyncedLeaf("tests", "t1");
        await Promise.resolve();
        const [, s] = await Promise.all([deleting, readTrackedPushSnapshot(sid)]);
        expect(s.tests).toEqual([]);
        expect(s.pendingUpdates).toEqual([]);
        expect(s.deletions).toEqual([
            expect.objectContaining({
                table: "test",
                key: "t1",
                studentId: sid,
                revision: expect.stringMatching(/^[a-f0-9]{32}$/),
            }),
        ]);
    });

    it("旧行と孤立・不正な未送信記録を勝手に除去しない", async () =>
    {
        await put("subjects", subject);
        const invalid = { studentId: sid, store: "invalid", key: "bad", revision: "invalid" };
        const orphan = { studentId: sid, store: "tests", key: JSON.stringify("missing"), revision: "a".repeat(32) };
        await put("pendingUpdates", invalid);
        await put("pendingUpdates", orphan);
        const before = await snapshotAll();
        const s = await readTrackedPushSnapshot(sid);
        expect(s.subjects).toEqual([subject]);
        expect(s.pendingUpdates).toHaveLength(2);
        expect(s.pendingUpdates).toEqual(expect.arrayContaining([invalid, orphan]));
        expect(await snapshotAll()).toEqual(before);
    });

    it("空または空白の所有者では読取txを開始しない", async () =>
    {
        const db = await openDb();
        const spy = vi.spyOn(db, "transaction");
        try
        {
            for (const owner of ["", " "])
            {
                await expect(readTrackedPushSnapshot(owner)).rejects.toThrow("所有者");
            }
            expect(spy).not.toHaveBeenCalled();
        }
        finally
        {
            spy.mockRestore();
        }
    });

    it("最後の読取成功後でもtxがabortすれば結果を返さない", async () =>
    {
        await putTracked("subjects", subject);
        const before = await snapshotAll();
        // 遠隔基準版も読み取るため、最後に登録されたmetaのget成功後にabortする。
        const original = IDBObjectStore.prototype.get;
        let observed = false;
        const spy = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
            this: IDBObjectStore,
            ...args: Parameters<IDBObjectStore["get"]>
        )
        {
            const req = original.apply(this, args);
            if (this.name === "meta" && args[0] === `testSyncBases:${sid}`)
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
            await expect(readTrackedPushSnapshot(sid)).rejects.toThrow("送信スナップショット");
        }
        finally
        {
            spy.mockRestore();
        }
        expect(observed).toBe(true);
        expect(await snapshotAll()).toEqual(before);
    });

    it("現行の6ストア読取APIを変更しない", async () =>
    {
        await putTracked("subjects", subject);
        const db = await openDb();
        const spy = vi.spyOn(db, "transaction");
        try
        {
            const s = await readPushSnapshot(sid);
            expect(spy).toHaveBeenCalledOnce();
            expect(spy).toHaveBeenCalledWith(stores.slice(0, 6), "readonly");
            expect(s.subjects).toEqual([subject]);
            expect(s).not.toHaveProperty("pendingUpdates");
        }
        finally
        {
            spy.mockRestore();
        }
    });
});
