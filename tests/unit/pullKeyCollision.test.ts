// SYNC-07e: fake-indexeddbの合成データのみ。実サービスには接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { openDb, get, getAll, put, readPushSnapshot, replaceStudentData, type SyncedStore } from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const metaKey = "lastPulledAt:" + sid;
const stores = [
    "subjects",
    "learningItems",
    "prerequisites",
    "notes",
    "tests",
    "materials",
    "materialContents",
    "deletions",
    "meta",
] as const;
const empty = (): Record<SyncedStore, unknown[]> => ({
    subjects: [],
    learningItems: [],
    prerequisites: [],
    notes: [],
    tests: [],
});
const incoming = () => ({ ...empty(), subjects: [{ subjectId: "s1", studentId: sid, subjectName: "受信" }] });
const snapshot = () => Promise.all(stores.map(s => getAll(s)));

beforeEach(async () =>
{
    const db = await openDb();
    const tx = db.transaction([...stores], "readwrite");
    const complete = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const name of stores)
    {
        tx.objectStore(name).clear();
    }
    await complete;
    await put("subjects", { subjectId: "s1", studentId: sid, subjectName: "端末" });
    await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
    await put("materials", { materialId: "legacy", itemId: "i1" });
    await put("materialContents", "資料を保持", "legacy");
    await put("deletions", { table: "test", key: "other-test", studentId: other, at: "2026-11-25T00:00:00.000Z" });
    await put("meta", "old", metaKey);
    // この既存回帰試験の初期行は合成の受信済みデータとして登録する。
    await put("meta", await readPushSnapshot(sid), `verifiedSnapshot:${sid}`);
});

async function assertConflict(data: Record<SyncedStore, unknown[]>, guarded = true)
{
    const before = await snapshot();
    const expected = guarded ? await readPushSnapshot(sid) : undefined;
    await expect(replaceStudentData(sid, data, { [metaKey]: "new" }, expected)).rejects.toMatchObject({
        name: "ConstraintError",
    });
    // 自分の既存行、相手の行、旧資料の所有者補完、資料本体、削除ログ、metaも元のまま。
    expect(await snapshot()).toEqual(before);
    expect(await get("meta", metaKey)).toBe("old");
    expect(await get("materialContents", "legacy")).toBe("資料を保持");
}

const cases: [SyncedStore, Record<string, unknown>][] = [
    ["subjects", { subjectId: "collision" }],
    ["learningItems", { itemId: "collision", subjectId: "s1" }],
    ["prerequisites", { itemId: "a", prereqItemId: "b" }],
    ["notes", { noteId: "collision", itemId: "other-item", parts: [] }],
    ["tests", { testId: "collision", itemId: "other-item", questions: [], attempts: [] }],
];

describe("SYNC-07e：受信時のキー衝突保護", () =>
{
    it.each(cases)("%s の別所有者と同じ主キーなら全体を戻す", async (store, fields) =>
    {
        await put(store, { ...fields, studentId: other });
        const data: Record<SyncedStore, unknown[]> = incoming();
        data[store].push({ ...fields, studentId: sid });
        await assertConflict(data);
    });
    it("別所有者のノートとitemIdのunique索引が衝突しても全体を戻す", async () =>
    {
        await put("notes", { noteId: "other-note", itemId: "i1", studentId: other, parts: [] });
        const data: Record<SyncedStore, unknown[]> = incoming();
        data.notes.push({ noteId: "new-note", itemId: "i1", studentId: sid, parts: [] });
        await assertConflict(data);
    });
    it("所有者不明の行と主キーが衝突しても上書きしない", async () =>
    {
        await put("subjects", { subjectId: "unknown" });
        const data = incoming();
        data.subjects.push({ subjectId: "unknown", studentId: sid, subjectName: "受信" });
        await assertConflict(data);
    });
    it("同じ受信キーが重複しても後勝ちで上書きしない", async () =>
    {
        const data = incoming();
        data.subjects.push({ ...data.subjects[0], subjectName: "重複" });
        await assertConflict(data);
    });
    it("expectedを渡さない置換でも別所有者を保護する", async () =>
    {
        await put("subjects", { subjectId: "collision", studentId: other });
        const data = incoming();
        data.subjects.push({ subjectId: "collision", studentId: sid, subjectName: "受信" });
        await assertConflict(data, false);
    });
    it("別所有者が基準スナップショット取得後に追加されても保護する", async () =>
    {
        const expected = await readPushSnapshot(sid);
        await put("subjects", { subjectId: "late", studentId: other });
        const before = await snapshot();
        const data = incoming();
        data.subjects.push({ subjectId: "late", studentId: sid, subjectName: "受信" });
        await expect(replaceStudentData(sid, data, { [metaKey]: "new" }, expected)).rejects.toMatchObject({
            name: "ConstraintError",
        });
        expect(await snapshot()).toEqual(before);
        expect(await get("meta", metaKey)).toBe("old");
    });
    it("同じ所有者の既存キーは正常に置換し、無関係な他所有者を保持する", async () =>
    {
        const unrelated = { subjectId: "other", studentId: other };
        await put("subjects", unrelated);
        await put("notes", { noteId: "old-note", itemId: "i1", studentId: sid, parts: [] });
        const expected = await readPushSnapshot(sid);
        await put(
            "meta",
            { ...expected, subjects: expected.subjects.filter(row => row.studentId === sid) },
            `verifiedSnapshot:${sid}`,
        );
        const data: Record<SyncedStore, unknown[]> = incoming();
        data.learningItems.push({ itemId: "i1", studentId: sid, subjectId: "s1" });
        data.notes.push({ noteId: "new-note", itemId: "i1", studentId: sid, parts: [] });
        expect(await replaceStudentData(sid, data, { [metaKey]: "new" }, expected)).toBe(true);
        expect(await get("subjects", "s1")).toEqual(data.subjects[0]);
        expect(await get("subjects", "other")).toEqual(unrelated);
        expect(await get("notes", "old-note")).toBeUndefined();
        expect(await get("notes", "new-note")).toEqual(data.notes[0]);
        expect(await get("materials", "legacy")).toMatchObject({ studentId: sid });
        expect(await get("materialContents", "legacy")).toBe("資料を保持");
        expect(await get("meta", metaKey)).toBe("new");
    });
});
