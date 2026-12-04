// SYNC-07f-a5b1: 保存時の直接削除ログ保護。fake-indexeddbの合成データのみ。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    get,
    getAll,
    put,
    putTracked,
    editStoredTest,
    acknowledgePendingUpdate,
    type Deletion,
    type PendingUpdate,
    type SyncedStore,
    type StoreName,
} from "../../src/dao/idb";
import type { Test } from "../../src/beans/Test";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const cases: [SyncedStore, string, string | string[], Record<string, unknown>][] = [
    ["subjects", "subject", "s1", { subjectId: "s1", studentId: sid }],
    ["learningItems", "learning_item", "i1", { itemId: "i1", subjectId: "s1", studentId: sid }],
    ["prerequisites", "prerequisite", ["i1", "i2"], { itemId: "i1", prereqItemId: "i2", studentId: sid }],
    ["notes", "note", "n1", { noteId: "n1", itemId: "i1", studentId: sid, parts: [] }],
    ["tests", "test", "t1", { testId: "t1", itemId: "i1", studentId: sid, questions: [], attempts: [] }],
];
const stores: StoreName[] = [
    "subjects",
    "learningItems",
    "prerequisites",
    "notes",
    "tests",
    "deletions",
    "pendingUpdates",
];
const snapshot = () => Promise.all(stores.map(s => getAll(s)));
const log = (table: string, rawKey: string | string[], studentId = sid): Deletion => ({
    table,
    key: Array.isArray(rawKey) ? rawKey.join("|") : rawKey,
    studentId,
    at,
    revision: "a".repeat(32),
});
const pendingKey = (store: SyncedStore, key: string | string[]) => [sid, store, JSON.stringify(key)];
const testRow = cases[4][3];
const editTest = (row: Test) => ({ test: { ...row, lastTakenAt: at } as Test, result: "saved" });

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
});

async function abortPendingPut(action: () => Promise<unknown>)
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
        if (this.name === "pendingUpdates")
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
        await expect(action()).rejects.toThrow();
    }
    finally
    {
        spy.mockRestore();
    }
    expect(observed).toBe(true);
    expect(await snapshot()).toEqual(before);
}

describe.each(cases)("SYNC-07f-a5b1: %s", (store, table, rawKey, row) =>
{
    it("別所有者ログがある新規保存と既存行の更新を拒否する", async () =>
    {
        await put("deletions", log(table, rawKey, other));
        let before = await snapshot();
        await expect(putTracked(store, row)).rejects.toThrow("削除ログの所有者が一致しません");
        expect(await snapshot()).toEqual(before);
        // 不整合を再現するため、この合成行だけ追跡なしのputで投入する。
        await put(store, row);
        await put("pendingUpdates", {
            studentId: sid,
            store,
            key: JSON.stringify(rawKey),
            revision: "b".repeat(32),
        } satisfies PendingUpdate);
        before = await snapshot();
        await expect(putTracked(store, { ...row, updatedAt: at })).rejects.toThrow("削除ログの所有者が一致しません");
        expect(await snapshot()).toEqual(before);
    });
    it("所有者不明のログを変更せず保存を拒否する", async () =>
    {
        for (const studentId of [undefined, "", " "])
        {
            await put("deletions", { ...log(table, rawKey), studentId });
            const before = await snapshot();
            await expect(putTracked(store, row)).rejects.toThrow("削除ログの所有者が一致しません");
            expect(await snapshot()).toEqual(before);
        }
    });
    it("同じ所有者の旧ログと対象外ログを保持し、再作成と更新を別版にする", async () =>
    {
        const old = log(table, rawKey);
        await put("deletions", old);
        await put("deletions", log(table, store === "prerequisites" ? ["other1", "other2"] : "unrelated", other));
        const logs = await getAll("deletions");
        const first = await putTracked(store, row);
        const changed = { ...row, updatedAt: at };
        const second = await putTracked(store, changed);
        expect(second.revision).not.toBe(first.revision);
        expect(await get(store, rawKey)).toEqual(changed);
        expect(await get("pendingUpdates", pendingKey(store, rawKey))).toEqual(second);
        expect(await getAll("deletions")).toEqual(logs);
        expect(await acknowledgePendingUpdate(first)).toBe(false);
        expect(await get("pendingUpdates", pendingKey(store, rawKey))).toEqual(second);
    });
});

it("テスト編集も別所有者・所有者不明ログがあればコールバック前に拒否する", async () =>
{
    await putTracked("tests", testRow);
    for (const studentId of [other, "", " ", undefined])
    {
        await put("deletions", { ...log("test", "t1"), studentId });
        const before = await snapshot();
        const edit = vi.fn(editTest);
        await expect(editStoredTest("t1", edit)).rejects.toThrow("削除ログの所有者が一致しません");
        expect(edit).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
    }
});
it("同じ所有者のログを保持してテストを更新し、結果と新版を返す", async () =>
{
    const first = await putTracked("tests", testRow);
    const old = log("test", "t1");
    await put("deletions", old);
    expect(await editStoredTest("t1", editTest)).toBe("saved");
    expect(await get("tests", "t1")).toMatchObject({ lastTakenAt: at });
    const current = await get<PendingUpdate>("pendingUpdates", pendingKey("tests", "t1"));
    expect(current!.revision).not.toBe(first.revision);
    expect(await get("deletions", ["test", "t1"])).toEqual(old);
    expect(await acknowledgePendingUpdate(first)).toBe(false);
    expect(await get("pendingUpdates", pendingKey("tests", "t1"))).toEqual(current);
});
it("再作成時の書込後abortでも旧削除ログを保持する", async () =>
{
    await put("deletions", log("test", "t1"));
    await abortPendingPut(() => putTracked("tests", testRow));
});
it("テスト編集の書込後abortでも元の行・版・削除ログを保持する", async () =>
{
    await putTracked("tests", testRow);
    await put("deletions", log("test", "t1"));
    await abortPendingPut(() => editStoredTest("t1", editTest));
});
