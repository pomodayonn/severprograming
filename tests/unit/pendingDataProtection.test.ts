// P0: fake-indexeddbの合成データのみ。実環境のDBには接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import {
    openDb,
    get,
    getAll,
    put,
    putTracked,
    acknowledgePendingUpdate,
    readPushSnapshot,
    replaceStudentData,
    clearStudentData,
    type StoreName,
    type SyncedStore,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const subject = { subjectId: "s1", studentId: sid, subjectName: "端末", createdAt: at, updatedAt: at };
const metaKey = `lastSyncedAt:${sid}`;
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
const incoming = (): Record<SyncedStore, unknown[]> => ({
    subjects: [{ ...subject, subjectName: "受信" }],
    learningItems: [],
    prerequisites: [],
    notes: [],
    tests: [],
});
const snapshot = () => Promise.all(stores.map(store => getAll(store)));
const log = (studentId: unknown) => ({ table: "test", key: "deleted-test", studentId, at });
const pending = (studentId: unknown) => ({ studentId, store: "subjects", key: "\"s1\"", revision: "a".repeat(32) });
const complete = (tx: IDBTransaction) =>
    new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
beforeEach(async () =>
{
    const db = await openDb(),
        tx = db.transaction(stores, "readwrite"),
        done = complete(tx);
    for (const store of stores)
    {
        tx.objectStore(store).clear();
    }
    await done;
    await put("subjects", subject);
    await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
    await put("materials", { materialId: "m1", itemId: "i1", studentId: sid });
    await put("materialContents", "保持する資料", "m1");
    await put("meta", "old", metaKey);
});
async function assertReplaceBlocked(expected?: Awaited<ReturnType<typeof readPushSnapshot>>)
{
    const before = await snapshot();
    expect(await replaceStudentData(sid, incoming(), { [metaKey]: "new" }, expected)).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(await get("meta", metaKey)).toBe("old");
}
async function assertClearBlocked()
{
    const before = await snapshot();
    await expect(clearStudentData(sid)).rejects.toThrow("端末データを保持しました");
    expect(await snapshot()).toEqual(before);
    expect(await get("materialContents", "m1")).toBe("保持する資料");
    expect(await get("meta", metaKey)).toBe("old");
}

describe("P0：未送信記録を残したまま端末を置換・消去しない", () =>
{
    it("同じ時刻・同じ値でも未送信版があれば条件付き置換を拒否する", async () =>
    {
        await putTracked("subjects", subject);
        await assertReplaceBlocked(await readPushSnapshot(sid));
    });
    it("基準snapshotなしでも自分の未送信版を保護する", async () =>
    {
        await putTracked("subjects", subject);
        await assertReplaceBlocked();
    });
    it("本体がない孤立未送信版も黙って消費しない", async () =>
    {
        await put("pendingUpdates", { ...pending(sid), key: "\"missing\"" });
        await assertReplaceBlocked();
    });
    it("snapshot取得後に同じ内容で保存した版も保護する", async () =>
    {
        const before = await readPushSnapshot(sid);
        await putTracked("subjects", subject);
        await assertReplaceBlocked(before);
    });
    it("基準snapshotなしでも自分の削除ログを保護する", async () =>
    {
        await put("deletions", log(sid));
        await assertReplaceBlocked();
    });
    it("索引に載らない所有者欠損の削除ログを保護する", async () =>
    {
        await put("deletions", { table: "test", key: "unknown", at });
        await assertReplaceBlocked(await readPushSnapshot(sid));
        await assertClearBlocked();
    });
    it("数値の所有者を持つ異常な未送信記録を保護する", async () =>
    {
        await put("pendingUpdates", pending(123));
        await assertReplaceBlocked();
        await assertClearBlocked();
    });
    it("未送信版があれば端末消去を拒否し資料とmetaも保持する", async () =>
    {
        await putTracked("subjects", subject);
        await assertClearBlocked();
    });
    it("未処理の削除ログがあれば端末消去を拒否する", async () =>
    {
        await put("deletions", log(sid));
        await assertClearBlocked();
    });
    it("無関係な正常別所有者の記録は置換・消去で変更しない", async () =>
    {
        const otherPending = { ...pending(other), key: "\"other-subject\"" };
        const otherLog = log(other);
        await put("meta", await readPushSnapshot(sid), `verifiedSnapshot:${sid}`);
        await put("subjects", { ...subject, studentId: other, subjectId: "other-subject" });
        await put("pendingUpdates", otherPending);
        await put("deletions", otherLog);
        expect(await replaceStudentData(sid, incoming(), { [metaKey]: "new" }, await readPushSnapshot(sid))).toBe(true);
        await clearStudentData(sid);
        expect(await getAll("pendingUpdates")).toEqual([otherPending]);
        expect(await getAll("deletions")).toEqual([otherLog]);
        expect(await get("subjects", "other-subject")).toBeDefined();
        expect(await get("subjects", "s1")).toBeUndefined();
    });
    it("版の消費だけでは未追跡旧行の送達を証明できない", async () =>
    {
        const version = await putTracked("subjects", subject);
        expect(await acknowledgePendingUpdate(version)).toBe(true);
        await assertReplaceBlocked(await readPushSnapshot(sid));
        await assertClearBlocked();
    });
    it("先行する未送信書込txを後続置換と端末消去が見落とさない", async () =>
    {
        const before = await readPushSnapshot(sid);
        const db = await openDb(),
            tx = db.transaction("pendingUpdates", "readwrite"),
            done = complete(tx);
        tx.objectStore("pendingUpdates").put(pending(sid));
        const replaced = replaceStudentData(sid, incoming(), { [metaKey]: "new" }, before);
        await done;
        expect(await replaced).toBe(false);
        await assertClearBlocked();
        expect(await get("subjects", "s1")).toEqual(subject);
    });
});

describe("P0：送達不明の旧行と受信済み基準の保護", () =>
{
    const proofKey = `verifiedSnapshot:${sid}`;
    const same = (): Record<SyncedStore, unknown[]> => ({
        subjects: [subject],
        learningItems: [{ itemId: "i1", studentId: sid, subjectId: "s1" }],
        prerequisites: [],
        notes: [],
        tests: [],
    });
    it("未追跡の旧行は基準なしの置換・端末消去からも保護する", async () =>
    {
        await assertReplaceBlocked();
        await assertClearBlocked();
        expect(await get("meta", proofKey)).toBeUndefined();
    });
    it("内容一致とUTC表記差なら基準を作り、その後の正常な最新化を許可する", async () =>
    {
        const data = same();
        data.subjects = [{ ...subject, createdAt: "2026-11-25T00:00:00+00:00", updatedAt: "2026-11-26T00:00:00Z" }];
        expect(await replaceStudentData(sid, data, {}, await readPushSnapshot(sid))).toBe(true);
        expect(await get("meta", proofKey)).toEqual(data);
        expect(await replaceStudentData(sid, incoming(), {}, await readPushSnapshot(sid))).toBe(true);
        expect(await get("subjects", "s1")).toEqual(incoming().subjects[0]);
        await clearStudentData(sid);
        expect(await get("meta", proofKey)).toBeUndefined();
    });
    it("成功した受信で遠隔基準版を記録し、端末消去時に自分の基準だけを消去する", async () =>
    {
        const version = "2026-11-26T00:00:00.123456+00:00";
        const subjectKey = `rootSyncBases:${sid}:subjects`,
            itemKey = `rootSyncBases:${sid}:learningItems`;
        const otherKey = `rootSyncBases:${other}:subjects`;
        await put("meta", [{ key: "\"s1\"", version: at }], otherKey);
        const item = { itemId: "i1", studentId: sid, subjectId: "s1", updatedAt: at };
        await put("learningItems", item);
        const data = same();
        data.subjects = [{ ...subject, updatedAt: version }];
        data.learningItems = [{ ...item, updatedAt: version }];
        expect(await replaceStudentData(sid, data, {}, await readPushSnapshot(sid))).toBe(true);
        expect(await get("meta", subjectKey)).toEqual([{ key: "\"s1\"", version }]);
        expect(await get("meta", itemKey)).toEqual([{ key: "\"i1\"", version }]);
        await clearStudentData(sid);
        expect(await get("meta", subjectKey)).toBeUndefined();
        expect(await get("meta", itemKey)).toBeUndefined();
        expect(await get("meta", otherKey)).toEqual([{ key: "\"s1\"", version: at }]);
    });
    const testVersion = "2026-11-26T00:00:00.123456+00:00";
    const testGraph = () => ({
        testId: "t1",
        itemId: "i1",
        studentId: sid,
        updatedAt: testVersion,
        questions: [{ questionId: "q1", testId: "t1", studentId: sid, updatedAt: testVersion }],
        attempts: [
            {
                attemptId: "a1",
                testId: "t1",
                studentId: sid,
                updatedAt: testVersion,
                answers: [{ answerId: "x1", attemptId: "a1", questionId: "q1", studentId: sid, updatedAt: testVersion }],
            },
        ],
    });
    it("受信したテストと全子行の遠隔版を丸めず保存し、自分の基準だけ消去する", async () =>
    {
        const key = `testSyncBases:${sid}`,
            otherKey = `testSyncBases:${other}`;
        const data = same();
        data.tests = [testGraph()];
        await put("meta", ["other"], otherKey);
        expect(await replaceStudentData(sid, data)).toBe(true);
        expect(await get("meta", key)).toEqual([
            {
                testId: "t1",
                versions: [
                    { table: "test", id: "t1", version: testVersion },
                    { table: "question", id: "q1", version: testVersion },
                    { table: "attempt", id: "a1", version: testVersion },
                    { table: "answer", id: "x1", version: testVersion },
                ],
            },
        ]);
        await clearStudentData(sid);
        expect(await get("meta", key)).toBeUndefined();
        expect(await get("meta", otherKey)).toEqual(["other"]);
    });
    it.each([
        "version",
        "owner",
        "parent",
    ] as const)("子行の%sが不明な受信から部分的なテスト基準を作らない", async (mode) =>
    {
        const data = same(),
            t = testGraph(),
            x = t.attempts[0].answers[0];
        if (mode === "version")
        {
            x.updatedAt = "";
        }
        if (mode === "owner")
        {
            x.studentId = other;
        }
        if (mode === "parent")
        {
            x.questionId = "missing";
        }
        data.tests = [t];
        expect(await replaceStudentData(sid, data)).toBe(true);
        expect(await get("meta", `testSyncBases:${sid}`)).toEqual([]);
    });
    it("未送信版があるときはテストの受信基準も書き換えない", async () =>
    {
        const data = same(),
            t = testGraph(),
            key = `testSyncBases:${sid}`;
        data.tests = [t];
        expect(await replaceStudentData(sid, data)).toBe(true);
        const previous = await get("meta", key);
        await putTracked("tests", { ...t, updatedAt: at });
        expect(await replaceStudentData(sid, data)).toBe(false);
        expect(await get("meta", key)).toEqual(previous);
    });
    it("保留された受信は基準版を更新せず、不明な旧時刻から基準版を作らない", async () =>
    {
        const key = `rootSyncBases:${sid}:subjects`;
        const data = same();
        expect(await replaceStudentData(sid, data)).toBe(true);
        expect(await get("meta", key)).toEqual([{ key: "\"s1\"", version: at }]);
        expect(await get("meta", `rootSyncBases:${sid}:learningItems`)).toEqual([]);
        await putTracked("subjects", subject);
        await assertReplaceBlocked(await readPushSnapshot(sid));
        expect(await get("meta", key)).toEqual([{ key: "\"s1\"", version: at }]);
    });
    it("受信に存在しない旧行は同じ更新日時でも保護する", async () =>
    {
        const data = same();
        data.learningItems = [];
        const before = await snapshot();
        expect(await replaceStudentData(sid, data, {}, await readPushSnapshot(sid))).toBe(false);
        expect(await snapshot()).toEqual(before);
    });
    it("基準取得後の旧形式の直接編集も最新化・消去で失わない", async () =>
    {
        expect(await replaceStudentData(sid, same())).toBe(true);
        await put("subjects", { ...subject, subjectName: "基準後の編集" });
        await assertReplaceBlocked(await readPushSnapshot(sid));
        await assertClearBlocked();
    });
    it("端末にだけある入れ子の本文を時刻一致で消さない", async () =>
    {
        const note = {
            noteId: "n1",
            itemId: "i1",
            studentId: sid,
            updatedAt: at,
            parts: [{ partId: "p1", text: "保持する本文" }],
        };
        await put("notes", note);
        const data = same();
        data.notes = [{ ...note, parts: [] }];
        const before = await snapshot();
        expect(await replaceStudentData(sid, data, {}, await readPushSnapshot(sid))).toBe(false);
        expect(await snapshot()).toEqual(before);
    });
    it("端末から戻した競合ノートを受信済み基準に記録しない", async () =>
    {
        const data = same();
        const note = { noteId: "n1", itemId: "i1", studentId: sid, parts: [] };
        data.notes = [note];
        // 先に通常受信したノートを、競合保持で受信済みと誤認しない。
        expect(await replaceStudentData(sid, data)).toBe(true);
        expect(await replaceStudentData(sid, data, { [`noteConflicts:${sid}`]: ["n1"] })).toBe(true);
        expect(await get("meta", proofKey)).toMatchObject({ notes: [] });
        await assertClearBlocked();
    });
});

describe("図形の互換表現と旧データ保護", () =>
{
    it.each([
        { shape: null, text: "ellipse", allowed: true },
        { shape: "ellipse", text: "ellipse", allowed: true },
        { shape: null, text: "rect", allowed: false },
        { shape: "ellipse", text: "保持する本文", allowed: false },
    ])("受信図形 $shape / $text の同一性 $allowed", async ({ shape, text, allowed }) =>
    {
        const part = { partId: "p1", partType: "SHAPE", shape: "ellipse", text: "" };
        const note = { noteId: "n1", itemId: "i1", studentId: sid, parts: [part] };
        await put("notes", note);
        const data = {
            subjects: [subject],
            learningItems: [{ itemId: "i1", studentId: sid, subjectId: "s1" }],
            prerequisites: [],
            notes: [{ ...note, parts: [{ ...part, shape, text }] }],
            tests: [],
        };
        expect(await replaceStudentData(sid, data, {}, await readPushSnapshot(sid))).toBe(allowed);
        if (!allowed)
        {
            expect(await get("notes", "n1")).toEqual(note);
        }
    });
});
