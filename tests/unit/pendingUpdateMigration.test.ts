// SYNC-07f-a1: 独立workerのfake-indexeddbで旧スキーマを合成する。実移行は禁止。
import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { DB_NAME, openDb, get, getAll } from "../../src/dao/idb";

it("v2からv3への追加移行は旧9ストアの行を保持し、送達状態を推定しない", async () =>
{
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () =>
    {
        const db = req.result;
        const make = (name: string, keyPath: string | string[], indexes: [string, boolean?][]) =>
        {
            const store = db.createObjectStore(name, { keyPath });
            for (const [key, unique] of indexes)
            {
                store.createIndex(key, key, { unique: !!unique });
            }
        };
        make("subjects", "subjectId", [["studentId"]]);
        make("learningItems", "itemId", [["subjectId"], ["studentId"]]);
        make("prerequisites", ["itemId", "prereqItemId"], [["itemId"], ["studentId"]]);
        make("notes", "noteId", [["itemId", true], ["studentId"]]);
        make("tests", "testId", [["itemId"], ["studentId"]]);
        make("materials", "materialId", [["itemId"]]);
        db.createObjectStore("materialContents");
        make("deletions", ["table", "key"], [["studentId"]]);
        db.createObjectStore("meta");
    };
    const old = await new Promise<IDBDatabase>((resolve, reject) =>
    {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    const sid = "student-a",
        at = "2026-11-25T00:00:00.000Z";
    const fixtures = [
        ["subjects", { subjectId: "s1", studentId: sid, updatedAt: at }],
        ["learningItems", { itemId: "i1", subjectId: "s1", studentId: sid }],
        ["prerequisites", { itemId: "i1", prereqItemId: "i2", studentId: sid }],
        ["notes", { noteId: "n1", itemId: "i1", studentId: sid, parts: [{ text: "保持" }] }],
        ["tests", { testId: "t1", itemId: "i1", studentId: sid, attempts: [] }],
        ["materials", { materialId: "m1", itemId: "i1" }],
        ["materialContents", "旧資料", "m1"],
        ["deletions", { table: "test", key: "deleted", studentId: sid, at }],
        ["meta", at, "lastSyncedAt:" + sid],
    ] as const;
    try
    {
        const tx = old.transaction(
            fixtures.map(([store]) => store),
            "readwrite",
        );
        const done = new Promise<void>((resolve, reject) =>
        {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error ?? new Error("aborted"));
        });
        for (const [store, value, key] of fixtures)
        {
            if (key === undefined)
            {
                tx.objectStore(store).put(value);
            }
            else
            {
                tx.objectStore(store).put(value, key);
            }
        }
        await done;
    }
    finally
    {
        old.close();
    }
    const db = await openDb();
    expect(db.version).toBe(3);
    expect(Array.from(db.objectStoreNames).sort()).toEqual(
        [...fixtures.map(([store]) => store), "pendingUpdates"].sort(),
    );
    for (const [store, value] of fixtures)
    {
        expect(await getAll(store)).toEqual([value]);
    }
    expect(await get("meta", "lastSyncedAt:" + sid)).toBe(at);
    expect(await get("materialContents", "m1")).toBe("旧資料");
    const tx = db.transaction(["pendingUpdates", "notes"]);
    expect(tx.objectStore("pendingUpdates").keyPath).toEqual(["studentId", "store", "key"]);
    expect(tx.objectStore("pendingUpdates").index("studentId").keyPath).toBe("studentId");
    expect(tx.objectStore("notes").index("itemId").unique).toBe(true);
    expect(await getAll("pendingUpdates")).toEqual([]);
});
