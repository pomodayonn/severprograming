// SYNC-07f-a5a: 前提関係の削除ログ保護。合成データのみ。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    get,
    getAll,
    put,
    putTracked,
    editPrerequisites,
    acknowledgePendingUpdate,
    type Deletion,
    type PendingUpdate,
    type StoreName,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const a = { itemId: "i1", prereqItemId: "i2" };
const b = { itemId: "i1", prereqItemId: "i3" };
const stores: StoreName[] = ["learningItems", "prerequisites", "deletions", "pendingUpdates"];
const snapshot = () => Promise.all(stores.map(s => getAll(s)));
const log = (key: string, studentId = sid): Deletion => ({
    table: "prerequisite",
    key,
    studentId,
    at,
    revision: "a".repeat(32),
});
const readLog = (key: string) => get<Deletion>("deletions", ["prerequisite", key]);
const readPending = () => get<PendingUpdate>("pendingUpdates", [sid, "prerequisites", JSON.stringify(["i1", "i2"])]);
const edit = (add: (typeof a)[], remove: (typeof a)[]) => editPrerequisites(() => ({ studentId: sid, add, remove }));
const seed = () => putTracked("prerequisites", { ...a, studentId: sid, updatedAt: at });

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
});

describe("SYNC-07f-a5a: prerequisite deletion log protection", () =>
{
    it("別所有者の削除ログを上書きしない", async () =>
    {
        await seed();
        await put("deletions", log("i1|i2", other));
        const before = await snapshot();
        await expect(edit([], [a])).rejects.toThrow("削除ログの所有者が一致しません");
        expect(await snapshot()).toEqual(before);
    });
    it("追加先の別所有者ログとの衝突で先行削除も巻き戻す", async () =>
    {
        await seed();
        await put("deletions", log("i1|i3", other));
        const before = await snapshot();
        await expect(edit([b], [a])).rejects.toThrow("削除ログの所有者が一致しません");
        expect(await snapshot()).toEqual(before);
    });
    it("所有者不明の削除ログがある追加先を変更しない", async () =>
    {
        await put("deletions", log("i1|i2", ""));
        const before = await snapshot();
        await expect(edit([a], [])).rejects.toThrow("削除ログの所有者が一致しません");
        expect(await snapshot()).toEqual(before);
    });
    it("同じ所有者の既存ログは削除時に新版へ更新する", async () =>
    {
        await seed();
        await put("deletions", log("i1|i2"));
        await edit([], [a]);
        expect(await get("prerequisites", ["i1", "i2"])).toBeUndefined();
        expect(await readPending()).toBeUndefined();
        expect(await readLog("i1|i2")).toMatchObject({ studentId: sid, revision: expect.stringMatching(/^[a-f0-9]{32}$/) });
        expect((await readLog("i1|i2"))!.revision).not.toBe(log("i1|i2").revision);
    });
    it("再追加では旧削除ログを保持し、新版を記録する", async () =>
    {
        const first = await seed();
        await edit([], [a]);
        const deletion = await readLog("i1|i2");
        expect(deletion).toBeDefined();
        await edit([a], []);
        const current = await readPending();
        expect(current).toMatchObject({ studentId: sid, revision: expect.stringMatching(/^[a-f0-9]{32}$/) });
        expect(current!.revision).not.toBe(first.revision);
        expect(await readLog("i1|i2")).toEqual(deletion);
        expect(await acknowledgePendingUpdate(first)).toBe(false);
        expect(await readPending()).toEqual(current);
        expect(await get("prerequisites", ["i1", "i2"])).toMatchObject({ studentId: sid });
    });
    it("再追加の保存失敗でも既存ログを保持する", async () =>
    {
        await put("deletions", log("i1|i2"));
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
            await expect(edit([a], [])).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    it("変更対象外の別所有者ログは変更せず処理を継続する", async () =>
    {
        await put("deletions", log("i1|i3", other));
        await put("deletions", { ...log("i1|i2", other), table: "test" });
        const before = await getAll("deletions");
        await edit([a], []);
        expect(await readPending()).toBeDefined();
        expect(await getAll("deletions")).toEqual(before);
    });
});
