import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, put, get, replaceStudentData, clearStudentData, acknowledgePendingUpdate } from "../../src/dao/idb";
import { collectAtomicTestBaselines, atomicTestBaselineKey } from "../../src/lib/atomicTestBaseline";
import { loadAtomicTestBaseline, stageAtomicTestJournal, loadAtomicTestJournal } from "../../src/dao/AtomicTestJournal";
import { atomicSnapshotTables } from "../../src/lib/atomicSnapshot";
const sid = "student-a",
    other = "student-b",
    at = "2026-11-30T00:00:00.123456Z",
    rev = "a".repeat(32);
const fixture = () =>
{
    const test = {
        studentId: sid,
        testId: "t1",
        itemId: "i1",
        testType: "ESSAY",
        questionCount: 1,
        createdAt: at,
        lastTakenAt: at,
        updatedAt: at,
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
        attempts: [
            {
                studentId: sid,
                attemptId: "a1",
                testId: "t1",
                attemptNo: 1,
                takenAt: at,
                updatedAt: at,
                answers: [
                    {
                        studentId: sid,
                        answerId: "r1",
                        attemptId: "a1",
                        questionId: "q1",
                        studentAnswer: "A",
                        correct: null,
                        answeredAt: at,
                        updatedAt: at,
                    },
                ],
            },
        ],
    };
    const data = {
        subjects: [{ studentId: sid, subjectId: "s1", subjectName: "S", createdAt: at, updatedAt: at }],
        learningItems: [{ studentId: sid, itemId: "i1", subjectId: "s1", itemName: "I", createdAt: at, updatedAt: at }],
        prerequisites: [],
        notes: [],
        tests: [test],
    };
    const tables = Object.fromEntries(atomicSnapshotTables.map(t => [t, [] as Record<string, unknown>[]]));
    tables.subject.push({ student_id: sid, subject_id: "s1", subject_name: "S", created_at: at, updated_at: at });
    tables.learning_item.push({
        student_id: sid,
        item_id: "i1",
        subject_id: "s1",
        item_name: "I",
        created_at: at,
        updated_at: at,
    });
    tables.test.push({
        student_id: sid,
        test_id: "t1",
        item_id: "i1",
        test_type: "ESSAY",
        question_count: 1,
        created_at: at,
        last_taken_at: at,
        updated_at: at,
    });
    tables.question.push({
        student_id: sid,
        question_id: "q1",
        test_id: "t1",
        number: 1,
        question_text: "Q",
        model_answer: "A",
        explanation: null,
        updated_at: at,
    });
    tables.attempt.push({
        student_id: sid,
        attempt_id: "a1",
        test_id: "t1",
        attempt_no: 1,
        taken_at: at,
        updated_at: at,
    });
    tables.answer.push({
        student_id: sid,
        answer_id: "r1",
        attempt_id: "a1",
        question_id: "q1",
        student_answer: "A",
        correct: null,
        answered_at: at,
        updated_at: at,
    });
    return { data, raw: { version: 1, tables } };
};
const pending = { studentId: sid, store: "tests" as const, key: JSON.stringify("t1"), revision: rev };
const load = () => loadAtomicTestBaseline(sid, "t1");
const accept = async (f = fixture()) =>
{
    expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(true);
    return f;
};
const change = async () =>
{
    const f = fixture();
    f.data.tests[0].questions[0].questionText = "changed";
    await put("tests", f.data.tests[0]);
    await put("pendingUpdates", pending);
};
const body = (expected: NonNullable<Awaited<ReturnType<typeof load>>>) =>
{
    const desired = {
        version: 1,
        tables: Object.fromEntries(
            Object.entries(expected.tables).map(([k, rows]) => [k, rows.map(({ updated_at: _, ...r }) => r)]),
        ),
    };
    desired.tables.question[0].question_text = "changed";
    return { expected, desired };
};
beforeEach(async () =>
{
    const db = await openDb(),
        tx = db.transaction(
            [
                "subjects",
                "learningItems",
                "prerequisites",
                "notes",
                "tests",
                "materials",
                "deletions",
                "pendingUpdates",
                "meta",
            ],
            "readwrite",
        );
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
    });
    for (const s of Array.from(tx.objectStoreNames))
    {
        tx.objectStore(s).clear();
    }
    await done;
});
describe("完全遠隔基準（RPC未接続）", () =>
{
    it("受信原本の全4表・マイクロ秒を保存し端末編集後も原本を保持する", async () =>
    {
        const f = await accept();
        const b = await load();
        expect(b).toEqual(collectAtomicTestBaselines(sid, f.raw, f.data.tests).graphs[0]);
        expect(b?.tables.answer[0].updated_at).toBe(at);
        await change();
        expect(await load()).toEqual(b);
    });
    it("旧GETの受信だけでは完全基準を作らない", async () =>
    {
        expect(await replaceStudentData(sid, fixture().data)).toBe(true);
        expect(await load()).toBeUndefined();
    });
    it("旧GETによる置換は以前の完全基準を無効化する", async () =>
    {
        const f = await accept();
        expect(await replaceStudentData(sid, f.data)).toBe(true);
        expect(await load()).toBeUndefined();
    });
    it("受信原本とBean本文が違えば置換しない", async () =>
    {
        const f = fixture();
        f.data.tests[0].questions[0].questionText = "different";
        expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(false);
        expect(await get("tests", "t1")).toBeUndefined();
        expect(await load()).toBeUndefined();
    });
    it("更新日時のマイクロ秒差を拒否する", async () =>
    {
        const f = fixture();
        f.raw.tables.question[0].updated_at = "2026-11-30T00:00:00.123457Z";
        expect(() => collectAtomicTestBaselines(sid, f.raw, f.data.tests)).toThrow();
    });
    it("別所有者の行を拒否する", () =>
    {
        const f = fixture();
        f.raw.tables.answer[0].student_id = other;
        expect(() => collectAtomicTestBaselines(sid, f.raw, f.data.tests)).toThrow();
    });
    it("孤立行・重複行・別テスト問題参照を拒否する", () =>
    {
        const f = fixture();
        f.raw.tables.question.push({ ...f.raw.tables.question[0], question_id: "q2", test_id: "missing" });
        expect(() => collectAtomicTestBaselines(sid, f.raw, f.data.tests)).toThrow();
        const g = fixture();
        g.raw.tables.answer.push({ ...g.raw.tables.answer[0] });
        expect(() => collectAtomicTestBaselines(sid, g.raw, g.data.tests)).toThrow();
        const h = fixture();
        h.raw.tables.answer[0].question_id = "missing";
        expect(() => collectAtomicTestBaselines(sid, h.raw, h.data.tests)).toThrow();
    });
    it("受信原本の全テストをBeanへ反映しなければ拒否する", () =>
    {
        const f = fixture();
        expect(() => collectAtomicTestBaselines(sid, f.raw, [])).toThrow();
        f.raw.tables.learning_item = [];
        expect(() => collectAtomicTestBaselines(sid, f.raw, f.data.tests)).toThrow();
    });
    it("meta引数から完全基準を注入できない", async () =>
    {
        const f = fixture();
        expect(await replaceStudentData(sid, f.data, { [atomicTestBaselineKey(sid)]: {} })).toBe(false);
        expect(await load()).toBeUndefined();
    });
    it("端末に未送信版があれば新しい原本で基準を置換しない", async () =>
    {
        await accept();
        const before = await load();
        await change();
        const f = fixture();
        f.raw.tables.question[0].question_text = "remote";
        f.data.tests[0].questions[0].questionText = "remote";
        expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(false);
        expect(await load()).toEqual(before);
    });
    it("基準書込成功後のabortで受信データと基準を巻き戻す", async () =>
    {
        const f = fixture(),
            original = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
        )
        {
            const req = original.call(this, value, key);
            if (this.name === "meta" && key === atomicTestBaselineKey(sid))
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(replaceStudentData(sid, f.data, {}, undefined, f.raw)).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await get("tests", "t1")).toBeUndefined();
        expect(await load()).toBeUndefined();
    });
    it("旧経路のテストackで完全基準を無効化する", async () =>
    {
        await accept();
        await change();
        expect(await acknowledgePendingUpdate(pending)).toBe(true);
        expect(await load()).toBeUndefined();
    });
    it("本人端末消去で基準も消し別所有者の基準を維持する", async () =>
    {
        await accept();
        await put("meta", { studentId: other, graphs: [] }, atomicTestBaselineKey(other));
        await clearStudentData(sid);
        expect(await load()).toBeUndefined();
        expect(await get("meta", atomicTestBaselineKey(other))).toEqual({ studentId: other, graphs: [] });
    });
    it("保存済み完全基準と一致する更新だけを操作記録にする", async () =>
    {
        await accept();
        const b = (await load())!;
        await change();
        const r = await stageAtomicTestJournal(sid, rev, "update", body(b));
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    });
    it("基準が欠落・本文相違・所有者不一致なら操作記録を作らない", async () =>
    {
        const f = await accept(),
            b = (await load())!;
        await change();
        const wrong = structuredClone(b);
        wrong.tables.question[0].question_text = "not base";
        await expect(stageAtomicTestJournal(sid, rev, "update", body(wrong))).rejects.toThrow();
        await put("meta", { studentId: other, graphs: [b] }, atomicTestBaselineKey(sid));
        await expect(stageAtomicTestJournal(sid, rev, "update", body(b))).rejects.toThrow();
        await put("meta", undefined, atomicTestBaselineKey(sid));
        await expect(stageAtomicTestJournal(sid, rev, "update", body(b))).rejects.toThrow();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
        expect(f.data.tests[0].testId).toBe("t1");
    });
});
