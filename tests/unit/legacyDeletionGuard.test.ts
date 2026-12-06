// SYNC-07f-a5b2: 旧直接削除経路の閉鎖。fake-indexeddbの合成データのみ。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import * as idb from "../../src/dao/idb";
import { NoteDAO } from "../../src/dao/NoteDAO";
import { PrerequisiteDAO } from "../../src/dao/PrerequisiteDAO";
import { TestDAO } from "../../src/dao/TestDAO";
import type { StoreName } from "../../src/dao/idb";

const { openDb, get, getAll, put, del } = idb;
const sid = "student-a";
const cases: [Exclude<StoreName, "meta">, IDBValidKey, unknown, IDBValidKey?][] = [
    ["subjects", "s1", { subjectId: "s1", studentId: sid }],
    ["learningItems", "i1", { itemId: "i1", studentId: sid }],
    ["prerequisites", ["i1", "i2"], { itemId: "i1", prereqItemId: "i2", studentId: sid }],
    ["notes", "n1", { noteId: "n1", itemId: "i1", studentId: sid }],
    ["tests", "t1", { testId: "t1", studentId: sid }],
    ["materials", "m1", { materialId: "m1", itemId: "i1", studentId: sid }],
    ["materialContents", "m1", "合成資料", "m1"],
    [
        "deletions",
        ["test", "t2"],
        { table: "test", key: "t2", studentId: sid, at: "2026-11-25T00:00:00.000Z", revision: "a".repeat(32) },
    ],
    [
        "pendingUpdates",
        [sid, "tests", JSON.stringify("t1")],
        { studentId: sid, store: "tests", key: JSON.stringify("t1"), revision: "b".repeat(32) },
    ],
];
const stores: StoreName[] = [...cases.map(([store]) => store), "meta"];
const snapshot = () => Promise.all(stores.map(store => getAll(store)));

beforeEach(async () =>
{
    const db = await openDb();
    const tx = db.transaction(stores, "readwrite");
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const store of stores)
    {
        tx.objectStore(store).clear();
    }
    await done;
    for (const [store, , row, explicitKey] of cases)
    {
        await put(store, row, explicitKey);
    }
    await put("meta", "keep", "keep");
    await put("meta", "remove", "remove");
});

describe("SYNC-07f-a5b2: 旧削除経路の閉鎖", () =>
{
    it.each(cases)("%s の直接削除を実行時にも拒否して全行を保持する", async (store, key, row) =>
    {
        expect(await get(store, key)).toEqual(row);
        const before = await snapshot();
        // JavaScriptなど型検査を通らない呼出を意図的に再現する。
        await expect(del(store as "meta", key)).rejects.toThrow("meta以外の直接削除はできません");
        expect(await snapshot()).toEqual(before);
    });
    it("metaの指定キーだけ削除でき、同期行・資料・ログ・別metaは保持する", async () =>
    {
        const before = await Promise.all(cases.map(([store]) => getAll(store)));
        await del("meta", "remove");
        expect(await get("meta", "remove")).toBeUndefined();
        expect(await get("meta", "keep")).toBe("keep");
        expect(await Promise.all(cases.map(([store]) => getAll(store)))).toEqual(before);
    });
    it("旧DAOメソッドと単独ログ登録APIを公開しない", () =>
    {
        expect("deleteByItem" in NoteDAO.prototype).toBe(false);
        expect("deleteByItem" in PrerequisiteDAO.prototype).toBe(false);
        expect("deleteTestFolder" in TestDAO.prototype).toBe(false);
        expect("recordDeletion" in idb).toBe(false);
    });
});
