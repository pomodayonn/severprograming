import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, put, get, replaceStudentData, getAll } from "../../src/dao/idb";
import { collectAtomicTestBaselines, atomicTestBaselineKey } from "../../src/lib/atomicTestBaseline";
import {
    loadAtomicTestBaseline,
    stageAtomicTestJournal,
    loadAtomicTestJournal,
    acknowledgeAtomicTestJournal,
    type AtomicTestJournal,
} from "../../src/dao/AtomicTestJournal";
import { atomicTestTables } from "../../src/lib/atomicTestCreate";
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
const pending = { studentId: sid, store: "tests", key: JSON.stringify("t1"), revision: rev };
const pk = [sid, "tests", JSON.stringify("t1")];
const mk = `atomicTestJournal:v1:${JSON.stringify([sid, "t1"])}`;
const nextAt = "2026-11-30T00:00:01.123457+00:00";
const payload = (f: ReturnType<typeof fixture>) => ({
    version: 1,
    tables: Object.fromEntries(
        atomicTestTables.map(t => [t, f.raw.tables[t].map(({ student_id: _, updated_at: __, ...r }) => r)]),
    ),
});
const receipt = (r: AtomicTestJournal) => ({
    version: 1,
    operationId: r.operation.request.operationId,
    kind: r.operation.request.kind,
    testId: r.testId,
    status: r.operation.request.kind === "create" ? "created" : "updated",
});
const remote = () =>
{
    const f = fixture();
    for (const t of atomicTestTables)
    {
        for (const r of f.raw.tables[t])
        {
            r.updated_at = nextAt;
        }
    }
    const t = f.data.tests[0];
    t.updatedAt = nextAt;
    t.questions[0].updatedAt = nextAt;
    t.attempts[0].updatedAt = nextAt;
    t.attempts[0].answers[0].updatedAt = nextAt;
    return f;
};
const create = async () =>
{
    const f = fixture(),
        initial = fixture();
    initial.data.tests = [];
    for (const t of atomicTestTables)
    {
        initial.raw.tables[t] = [];
    }
    expect(await replaceStudentData(sid, initial.data, {}, undefined, initial.raw)).toBe(true);
    await put("tests", f.data.tests[0]);
    await put("pendingUpdates", pending);
    return stageAtomicTestJournal(sid, rev, "create", payload(f));
};
const update = async () =>
{
    const f = fixture();
    expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(true);
    const expected = (await loadAtomicTestBaseline(sid, "t1"))!;
    f.data.tests[0].questions[0].questionText = "edited";
    f.raw.tables.question[0].question_text = "edited";
    await put("tests", f.data.tests[0]);
    await put("pendingUpdates", pending);
    return stageAtomicTestJournal(sid, rev, "update", { expected, desired: payload(f) });
};
const ack = (r: AtomicTestJournal, f = remote(), response: unknown = receipt(r), owner = sid) =>
    acknowledgeAtomicTestJournal(owner, r, response, f.raw, f.data.tests);
const snapshot = () => Promise.all([getAll("tests"), getAll("pendingUpdates"), getAll("meta"), getAll("deletions")]);
const unchanged = async (action: () => Promise<unknown>) =>
{
    const before = await snapshot();
    expect(await action()).toBe(false);
    expect(await snapshot()).toEqual(before);
};
const stores = [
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
] as const;
beforeEach(async () =>
{
    const db = await openDb(),
        tx = db.transaction([...stores], "readwrite");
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
});
describe("操作記録の送達確認と原子的ack（未接続）", () =>
{
    it("新規操作の全行一致で基準と確認済み本文を保存しpendingとjournalを解除する", async () =>
    {
        const r = await create(),
            local = await get("tests", "t1");
        expect(await ack(r)).toBe("acknowledged");
        expect(await get("tests", "t1")).toEqual(local);
        expect(await get("pendingUpdates", pk)).toBeUndefined();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
        expect(await loadAtomicTestBaseline(sid, "t1")).toEqual(
            collectAtomicTestBaselines(sid, remote().raw, remote().data.tests).graphs[0],
        );
        expect(await get("meta", `testSyncBases:${sid}`)).toEqual([
            {
                testId: "t1",
                versions: atomicTestTables.map((table, i) => ({ table, id: ["t1", "q1", "a1", "r1"][i], version: nextAt })),
            },
        ]);
        expect(await get("meta", `verifiedSnapshot:${sid}`)).toMatchObject({ tests: [local] });
    });
    it("receiptだけでは対象が存在しない場合を確定できない", async () =>
    {
        const r = await create(),
            f = remote();
        f.data.tests = [];
        for (const t of atomicTestTables)
        {
            f.raw.tables[t] = [];
        }
        await unchanged(() => ack(r, f));
    });
    it("別の操作ID・種別・テストIDのreceiptを拒否する", async () =>
    {
        const r = await create();
        for (const bad of [
            { ...receipt(r), operationId: "f".repeat(32) },
            { ...receipt(r), kind: "update" },
            { ...receipt(r), testId: "other" },
        ])
        {
            await unchanged(() => ack(r, remote(), bad));
        }
    });
    it("受信原本とBeanの不一致を拒否する", async () =>
    {
        const r = await create(),
            f = remote();
        f.raw.tables.question[0].question_text = "different";
        await unchanged(() => ack(r, f));
    });
    it("保存後の別端末による本文変更を拒否する", async () =>
    {
        const r = await create(),
            f = remote();
        f.raw.tables.answer[0].student_answer = "other";
        f.data.tests[0].attempts[0].answers[0].studentAnswer = "other";
        await unchanged(() => ack(r, f));
    });
    it("UTC表記差だけを許容し秒以下の精度を維持する", async () =>
    {
        const r = await create(),
            f = remote();
        f.raw.tables.test[0].created_at = at.replace("Z", "+00:00");
        f.data.tests[0].createdAt = at.replace("Z", "+00:00");
        expect(await ack(r, f)).toBe("acknowledged");
    });
    it("マイクロ秒が異なる本文日時は拒否する", async () =>
    {
        const r = await create(),
            f = remote();
        f.raw.tables.test[0].created_at = "2026-11-30T00:00:00.123457Z";
        f.data.tests[0].createdAt = "2026-11-30T00:00:00.123457Z";
        await unchanged(() => ack(r, f));
    });
    it("同じpending版なのにローカル本文が異なれば拒否する", async () =>
    {
        const r = await create(),
            f = fixture();
        f.data.tests[0].questions[0].questionText = "untracked";
        await put("tests", f.data.tests[0]);
        await unchanged(() => ack(r));
    });
    it("後続編集はpendingと本体を維持し旧操作だけ確定する", async () =>
    {
        const r = await create(),
            f = fixture();
        f.data.tests[0].questions[0].questionText = "new local";
        await put("tests", f.data.tests[0]);
        const next = { ...pending, revision: "b".repeat(32) };
        await put("pendingUpdates", next);
        expect(await ack(r)).toBe("newer-pending");
        expect(await get("tests", "t1")).toEqual(f.data.tests[0]);
        expect(await get("pendingUpdates", pk)).toEqual(next);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
        expect((await loadAtomicTestBaseline(sid, "t1"))?.tables.question[0].question_text).toBe("Q");
    });
    it("欠落pending・破損journalは確定しない", async () =>
    {
        const r = await create();
        const db = await openDb(),
            tx = db.transaction("pendingUpdates", "readwrite");
        const done = new Promise<void>((resolve, reject) =>
        {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
        tx.objectStore("pendingUpdates").delete(pk);
        await done;
        await unchanged(() => ack(r));
        await put("pendingUpdates", pending);
        await put("meta", { broken: true }, mk);
        await unchanged(() => ack(r));
    });
    it("別所有者のセッション・受信データは拒否する", async () =>
    {
        const r = await create();
        await unchanged(() => ack(r, remote(), receipt(r), other));
        const f = remote();
        f.raw.tables.answer[0].student_id = other;
        await unchanged(() => ack(r, f));
    });
    it("削除ログまたは親の所有者不一致があれば確定しない", async () =>
    {
        const r = await create();
        await put("deletions", { table: "test", key: "t1", studentId: sid, at: "2026-11-30T00:00:00.000Z", revision: rev });
        await unchanged(() => ack(r));
        const db = await openDb(),
            tx = db.transaction("deletions", "readwrite");
        const done = new Promise<void>((resolve, reject) =>
        {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
        tx.objectStore("deletions").clear();
        await done;
        await put("learningItems", { ...fixture().data.learningItems[0], studentId: other });
        await unchanged(() => ack(r));
    });
    it("更新操作は完全基準と旧版の一致を要求する", async () =>
    {
        const r = await update(),
            f = remote();
        f.data.tests[0].questions[0].questionText = "edited";
        f.raw.tables.question[0].question_text = "edited";
        expect(await ack(r, f)).toBe("acknowledged");
        expect((await loadAtomicTestBaseline(sid, "t1"))?.tables.question[0].question_text).toBe("edited");
    });
    it("更新基準が途中で失われた場合は確定しない", async () =>
    {
        const r = await update(),
            f = remote();
        f.data.tests[0].questions[0].questionText = "edited";
        f.raw.tables.question[0].question_text = "edited";
        await put("meta", { studentId: sid, graphs: [] }, atomicTestBaselineKey(sid));
        await unchanged(() => ack(r, f));
    });
    it("journal削除後のabortで基準・pending・記録・本体をすべて巻き戻す", async () =>
    {
        const r = await create(),
            before = await snapshot(),
            original = IDBObjectStore.prototype.delete;
        const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
            this: IDBObjectStore,
            k: IDBValidKey | IDBKeyRange,
        )
        {
            const req = original.call(this, k);
            if (this.name === "meta" && k === mk)
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(ack(r)).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    it("同じ記録を同時にackしても一方だけが確定する", async () =>
    {
        const r = await create();
        expect((await Promise.all([ack(r), ack(r)])).sort()).toEqual(["acknowledged", false].sort());
    });
});

describe("第35f2弾：ack中の観測済み認証失効", () =>
{
    it("失効済みの信号では端末確定を開始しない", async () =>
    {
        const r = await create(),
            f = remote(),
            c = new AbortController();
        c.abort();
        await unchanged(() => acknowledgeAtomicTestJournal(sid, r, receipt(r), f.raw, f.data.tests, c.signal));
    });
    it("journal削除要求成功後でも未commitなら失効で全変更を巻き戻す", async () =>
    {
        const r = await create(),
            f = remote(),
            c = new AbortController(),
            before = await snapshot(),
            original = IDBObjectStore.prototype.delete;
        const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
            this: IDBObjectStore,
            k: IDBValidKey | IDBKeyRange,
        )
        {
            const req = original.call(this, k);
            if (this.name === "meta" && k === mk)
            {
                req.addEventListener("success", () => c.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(acknowledgeAtomicTestJournal(sid, r, receipt(r), f.raw, f.data.tests, c.signal)).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(c.signal.aborted).toBe(true);
        expect(await snapshot()).toEqual(before);
    });
    it("正常確定後は失効リスナーを解除し後日の失効では確定済み変更を戻さない", async () =>
    {
        const r = await create(),
            f = remote(),
            c = new AbortController(),
            remove = vi.spyOn(c.signal, "removeEventListener");
        try
        {
            expect(await acknowledgeAtomicTestJournal(sid, r, receipt(r), f.raw, f.data.tests, c.signal)).toBe(
                "acknowledged",
            );
            expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
            const before = await snapshot();
            c.abort();
            expect(await snapshot()).toEqual(before);
        }
        finally
        {
            remove.mockRestore();
        }
    });
});
