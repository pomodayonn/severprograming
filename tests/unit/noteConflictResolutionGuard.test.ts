// P0: 合成データ・fake-indexeddbのみ。実データや外部サービスは使用しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    put,
    get,
    getAll,
    putTracked,
    readTrackedPushSnapshot,
    commitNoteConflictResolution,
    type StoreName,
    type PendingUpdate,
} from "../../src/dao/idb";
import { Note } from "../../src/beans/Note";
import { NotePart } from "../../src/beans/NotePart";

const sid = "student-a",
    other = "student-b",
    noteId = "n1";
const old = "2026-11-25T00:00:00.000Z",
    version = "2026-11-26T00:00:00.000Z";
const baseKey = `noteBases:${sid}`,
    conflictKey = `noteConflicts:${sid}`;
const bases = { [noteId]: old, otherNote: old },
    conflicts = [noteId, "otherNote"];
const subject = { subjectId: "s1", studentId: sid };
const item = { itemId: "i1", subjectId: "s1", studentId: sid };
const local = new Note({
    noteId,
    itemId: item.itemId,
    studentId: sid,
    updatedAt: old,
    parts: [new NotePart({ partId: "p1", noteId, studentId: sid, text: "端末に残す内容" })],
});
const remote = new Note({
    ...local,
    updatedAt: version,
    parts: [new NotePart({ ...local.parts[0], text: "明示的に選んだ受信内容" })],
});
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
const all = () => Promise.all(stores.map(store => getAll(store)));
const pendingKey = [sid, "notes", JSON.stringify(noteId)];
const capture = () => readTrackedPushSnapshot(sid);
const commit = (before: Awaited<ReturnType<typeof capture>>, received?: Note) =>
    commitNoteConflictResolution(sid, before, bases, conflicts, noteId, version, received);
beforeEach(async () =>
{
    const db = await openDb(),
        tx = db.transaction(stores, "readwrite");
    const complete = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const store of stores)
    {
        tx.objectStore(store).clear();
    }
    await complete;
    await put("subjects", subject);
    await put("learningItems", item);
    await putTracked("notes", local);
    await put("meta", bases, baseKey);
    await put("meta", conflicts, conflictKey);
    await put("meta", { notes: [local] }, `verifiedSnapshot:${sid}`);
});
async function assertBlocked(before: Awaited<ReturnType<typeof capture>>, received?: Note)
{
    const current = await all();
    expect(await commit(before, received)).toBe(false);
    expect(await all()).toEqual(current);
}

describe("P0：競合解決時の原子的な端末保護", () =>
{
    it("端末を選んだとき本体を書き直さず版・基準・競合だけを変更する", async () =>
    {
        const before = await capture();
        expect(await commit(before)).toBe(true);
        expect(await get("notes", noteId)).toEqual(structuredClone(local));
        const next = await get<PendingUpdate>("pendingUpdates", pendingKey);
        expect(next).toMatchObject({
            studentId: sid,
            store: "notes",
            key: JSON.stringify(noteId),
            revision: expect.stringMatching(/^[a-f0-9]{32}$/),
        });
        expect(next?.revision).not.toBe(before.pendingUpdates[0].revision);
        expect(await get("meta", baseKey)).toEqual({ ...bases, [noteId]: version });
        expect(await get("meta", conflictKey)).toEqual(["otherNote"]);
    });
    it("明示的な遠隔選択では一致した旧版だけ置換し他の版と受信証跡は保持する", async () =>
    {
        const another = { studentId: other, store: "notes", key: "\"other\"", revision: "b".repeat(32) };
        await put("pendingUpdates", another);
        expect(await commit(await capture(), remote)).toBe(true);
        expect(await get("notes", noteId)).toEqual(structuredClone(remote));
        expect(await getAll("pendingUpdates")).toEqual([another]);
        expect(await get("meta", conflictKey)).toEqual(["otherNote"]);
        expect(await get("meta", `verifiedSnapshot:${sid}`)).toEqual({ notes: [structuredClone(local)] });
    });
    it("同一時刻の再編集があれば遠隔選択でも保護する", async () =>
    {
        const before = await capture();
        await putTracked(
            "notes",
            new Note({ ...local, parts: [new NotePart({ ...local.parts[0], text: "通信中の編集" })] }),
        );
        await assertBlocked(before, remote);
    });
    it("本体が同一でも新版なら端末選択を保留する", async () =>
    {
        const before = await capture();
        await putTracked("notes", local);
        await assertBlocked(before);
    });
    it("競合情報の変更を上書きしない", async () =>
    {
        const before = await capture();
        await put("meta", [noteId, "newConflict"], conflictKey);
        await assertBlocked(before, remote);
    });
    it("親の所有者が変われば置換しない", async () =>
    {
        const before = await capture();
        await put("learningItems", { ...item, studentId: other });
        await assertBlocked(before, remote);
    });
    it("通信中の削除ログを消費しない", async () =>
    {
        const before = await capture();
        await put("deletions", { table: "note", key: noteId, studentId: sid, at: version });
        await assertBlocked(before, remote);
    });
    it("別所有者の同一キー版があれば書込みしない", async () =>
    {
        const before = await capture();
        await put("pendingUpdates", {
            studentId: other,
            store: "notes",
            key: JSON.stringify(noteId),
            revision: "c".repeat(32),
        });
        await assertBlocked(before, remote);
    });
    it("異なる学習項目に属する受信ノートを置換しない", async () =>
    {
        await assertBlocked(await capture(), new Note({ ...remote, itemId: "otherItem" }));
    });
    it("meta書込後のabortで本体と版とmetaをすべて元に戻す", async () =>
    {
        const before = await capture(),
            saved = await all(),
            original = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
        )
        {
            const req = original.call(this, value, key);
            if (this.name === "meta" && key === conflictKey)
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(commit(before, remote)).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await all()).toEqual(saved);
    });
});
