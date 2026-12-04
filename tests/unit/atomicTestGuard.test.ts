import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import {
    openDb,
    put,
    get,
    getAll,
    del,
    clearStudentData,
    replaceStudentData,
    deleteSyncedLeaf,
    deleteTestBatch,
    deleteLearningItemTree,
    deleteSubjectTree,
    type StoreName,
} from "../../src/dao/idb";
import { stageAtomicTestJournal } from "../../src/dao/AtomicTestJournal";
const sid = "student-a",
    other = "student-b",
    revision = "a".repeat(32),
    at = "2026-11-30T00:00:00.123456Z";
const mk = (owner = sid) => `atomicTestJournal:v1:${JSON.stringify([owner, "t1"])}`;
const pk = [sid, "tests", JSON.stringify("t1")];
const body = () => ({
    version: 1,
    tables: {
        test: [
            { test_id: "t1", item_id: "i1", test_type: "ESSAY", question_count: 1, created_at: at, last_taken_at: null },
        ],
        question: [
            { question_id: "q1", test_id: "t1", number: 1, question_text: "Q", model_answer: "A", explanation: null },
        ],
        attempt: [],
        answer: [],
    },
});
const data = () => ({
    subjects: [{ studentId: sid, subjectId: "s1", subjectName: "S", createdAt: at, updatedAt: at }],
    learningItems: [{ studentId: sid, itemId: "i1", subjectId: "s1", itemName: "I", createdAt: at, updatedAt: at }],
    prerequisites: [],
    notes: [],
    tests: [
        {
            studentId: sid,
            testId: "t1",
            itemId: "i1",
            testType: "ESSAY",
            questionCount: 1,
            createdAt: at,
            lastTakenAt: null,
            questions: [
                {
                    studentId: sid,
                    questionId: "q1",
                    testId: "t1",
                    number: 1,
                    questionText: "Q",
                    modelAnswer: "A",
                    explanation: null,
                    updatedAt: at,
                },
            ],
            attempts: [],
            updatedAt: at,
        },
    ],
});
const empty = () => ({ subjects: [], learningItems: [], prerequisites: [], notes: [], tests: [] });
const stores: StoreName[] = [
    "subjects",
    "learningItems",
    "prerequisites",
    "notes",
    "tests",
    "materials",
    "materialContents",
    "deletions",
    "pendingUpdates",
    "meta",
];
const all = () => Promise.all(stores.map(s => getAll(s)));
async function staged()
{
    await put("pendingUpdates", { studentId: sid, store: "tests", key: JSON.stringify("t1"), revision });
    return stageAtomicTestJournal(sid, revision, "create", body());
}
async function journalWithoutPending()
{
    const r = await staged();
    // 故障注入: 旧経路などがpendingだけ消した状況。製品の通常操作ではない。
    const db = await openDb(),
        tx = db.transaction("pendingUpdates", "readwrite");
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
    });
    tx.objectStore("pendingUpdates").delete(pk);
    await done;
    return r;
}
beforeEach(async () =>
{
    const db = await openDb(),
        tx = db.transaction(stores, "readwrite");
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
    });
    for (const s of stores)
    {
        tx.objectStore(s).clear();
    }
    await done;
    expect(await replaceStudentData(sid, data())).toBe(true);
});
describe("未確定操作の端末破壊防止", () =>
{
    it("操作記録がない通常の最新化を維持する", async () =>
    {
        expect(await replaceStudentData(sid, empty())).toBe(true);
        expect(await get("tests", "t1")).toBeUndefined();
    });
    it("pendingが消えても操作記録があれば最新化しない", async () =>
    {
        await journalWithoutPending();
        const before = await all();
        expect(await replaceStudentData(sid, empty())).toBe(false);
        expect(await all()).toEqual(before);
    });
    it("pendingが消えても端末データ消去を拒否する", async () =>
    {
        await journalWithoutPending();
        const before = await all();
        await expect(clearStudentData(sid)).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("テスト単独削除を拒否する", async () =>
    {
        await staged();
        const before = await all();
        await expect(deleteSyncedLeaf("tests", "t1")).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("テスト一括削除を拒否する", async () =>
    {
        await staged();
        const before = await all();
        await expect(deleteTestBatch(["t1"])).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("学習項目からの連鎖削除を拒否する", async () =>
    {
        await staged();
        const before = await all();
        await expect(deleteLearningItemTree("i1")).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("科目からの連鎖削除を拒否する", async () =>
    {
        await staged();
        const before = await all();
        await expect(deleteSubjectTree("s1")).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("正常な別所有者の記録は本人の消去を妨げない", async () =>
    {
        const r = await journalWithoutPending();
        await del("meta", mk());
        const foreign = { ...r, studentId: other, operation: { ...r.operation, studentId: other } };
        await put("meta", foreign, mk(other));
        await clearStudentData(sid);
        expect(await get("tests", "t1")).toBeUndefined();
        expect(await get("meta", mk(other))).toEqual(foreign);
    });
    it("破損キーは全所有者について保留する", async () =>
    {
        await put("meta", {}, "atomicTestJournal:v1:broken");
        const before = await all();
        expect(await replaceStudentData(sid, empty())).toBe(false);
        await expect(clearStudentData(sid)).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("別所有者キーと値の不一致を保留する", async () =>
    {
        const r = await journalWithoutPending();
        await del("meta", mk());
        await put("meta", r, mk(other));
        const before = await all();
        await expect(deleteSyncedLeaf("tests", "t1")).rejects.toThrow();
        expect(await all()).toEqual(before);
    });
    it("最新化のmeta引数で操作記録を作成・上書きできない", async () =>
    {
        const before = await all();
        expect(await replaceStudentData(sid, data(), { [mk()]: {} })).toBe(false);
        expect(await all()).toEqual(before);
    });
    it("同時に操作登録と削除を開始しても両方は成功しない", async () =>
    {
        await put("pendingUpdates", { studentId: sid, store: "tests", key: JSON.stringify("t1"), revision });
        const results = await Promise.allSettled([
            stageAtomicTestJournal(sid, revision, "create", body()),
            deleteTestBatch(["t1"]),
        ]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        if (results[0].status === "fulfilled")
        {
            expect(await get("tests", "t1")).toBeDefined();
            expect(await get("meta", mk())).toEqual(results[0].value);
        }
        else
        {
            expect(await get("tests", "t1")).toBeUndefined();
            expect(await get("meta", mk())).toBeUndefined();
        }
    });
});
