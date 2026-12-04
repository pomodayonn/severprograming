import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    replayStagedAtomicTest,
    replayStagedAtomicTestExclusive,
    createOrReplayAtomicTestExclusive,
    updateOrReplayAtomicTestExclusive,
    resolveStagedAtomicTestExclusive,
} from "../../src/lib/atomicTestReplay";
import type { Test } from "../../src/beans/Test";
import {
    openDb,
    put,
    get,
    replaceStudentData,
    getAll,
    readTrackedPushSnapshot,
    acknowledgePendingUpdate,
    commitTestConflictResolution,
    commitTestHistoryMerge,
    planTestHistoryMerge,
    type PendingUpdate,
} from "../../src/dao/idb";
import { stageAtomicTestJournal, loadAtomicTestJournal, type AtomicTestJournal } from "../../src/dao/AtomicTestJournal";
import { atomicTestTables } from "../../src/lib/atomicTestCreate";
import { atomicSnapshotTables } from "../../src/lib/atomicSnapshot";
import { withSyncExclusive, SYNC_EXCLUSIVE_LOCK } from "../../src/lib/syncExclusive";
import type { AtomicTestRequest } from "../../src/lib/atomicTestOperation";
import { createSessionBoundAtomicTransport } from "../../src/lib/atomicSessionTransport";
import { createAtomicHttpRpc } from "../../src/lib/atomicRpcHttp";
import { ATOMIC_OPERATION_MAX_AGE_MS } from "../../src/lib/atomicOperationLifetime";
import { runObservedAtomicSession, type AtomicSessionObservation } from "../../src/lib/atomicSessionObservation";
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
const pending: PendingUpdate = { studentId: sid, store: "tests", key: JSON.stringify("t1"), revision: rev };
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
const snapshot = () => Promise.all([getAll("tests"), getAll("pendingUpdates"), getAll("meta"), getAll("deletions")]);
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
const adapter = (r: AtomicTestJournal) =>
{
    const f = remote();
    return {
        getSession: vi.fn(
            async (): Promise<{ studentId: string; sessionId: string } | null> => ({
                studentId: sid,
                sessionId: "session-a",
            }),
        ),
        send: vi.fn(async (_request: unknown): Promise<unknown> => receipt(r)),
        readVerifiedSnapshot: vi.fn(async () => ({ raw: f.raw, tests: f.data.tests })),
    };
};
async function captured()
{
    const f = fixture();
    expect(await replaceStudentData(sid, f.data)).toBe(true);
    await put("pendingUpdates", pending);
    const before = await readTrackedPushSnapshot(sid);
    const r = await stageAtomicTestJournal(sid, rev, "create", payload(f));
    return { f, before, r };
}
const versions = atomicTestTables.map((table, i) => ({ table, id: ["t1", "q1", "a1", "r1"][i], version: nextAt }));

describe("共通排他つき再送試作", () =>
{
    it("ロック非対応では保存済み操作を送信しない", async () =>
    {
        const r = await create(),
            t = adapter(r);
        vi.stubGlobal("navigator", {});
        try
        {
            await expect(replayStagedAtomicTestExclusive(sid, "t1", t)).rejects.toThrow("利用できません");
            expect(t.send).not.toHaveBeenCalled();
            expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
        }
        finally
        {
            vi.unstubAllGlobals();
        }
    });
    it("ロックを確保してから再送しack完了まで保持する", async () =>
    {
        const r = await create(),
            t = adapter(r);
        let held = false;
        const request = vi.fn(
            async (name: string, _options: unknown, cb: (lock: { name: string; mode: string }) => Promise<unknown>) =>
            {
                held = true;
                try
                {
                    return await cb({ name, mode: "exclusive" });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        t.send.mockImplementation(async () =>
        {
            expect(held).toBe(true);
            return receipt(r);
        });
        try
        {
            expect(await replayStagedAtomicTestExclusive(sid, "t1", t)).toBe("acknowledged");
            expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
            expect(request).toHaveBeenCalledOnce();
            expect(held).toBe(false);
        }
        finally
        {
            vi.unstubAllGlobals();
        }
    });
});

describe("旧経路の保護と保存済み操作の再送接続（未接続）", () =>
{
    it("操作記録がなければ旧スナップショットを取得できる", async () =>
    {
        expect((await readTrackedPushSnapshot(sid)).tests).toEqual([]);
    });
    it("本人の操作記録があれば旧スナップショットを拒否する", async () =>
    {
        await create();
        await expect(readTrackedPushSnapshot(sid)).rejects.toThrow("未確定");
    });
    it("正常な他所有者の記録では本人の旧スナップショットを妨げない", async () =>
    {
        await create();
        expect((await readTrackedPushSnapshot(other)).pendingUpdates).toEqual([]);
    });
    it("破損キーでは旧スナップショットを拒否する", async () =>
    {
        await put("meta", {}, "atomicTestJournal:v1:broken");
        await expect(readTrackedPushSnapshot(sid)).rejects.toThrow();
    });
    it("旧汎用ackでは本人の未確定操作のpendingを消さない", async () =>
    {
        await create();
        const before = await snapshot();
        expect(await acknowledgePendingUpdate(pending)).toBe(false);
        expect(await snapshot()).toEqual(before);
    });
    it("旧テスト専用ackでも操作記録・基準・pendingを変更しない", async () =>
    {
        await create();
        const before = await snapshot();
        expect(
            await acknowledgePendingUpdate(pending, undefined, undefined, {
                local: fixture().data.tests[0],
                bases: [],
                versions,
            }),
        ).toBe(false);
        expect(await snapshot()).toEqual(before);
    });
    it("操作登録前に取得した本文競合も確定txで拒否する", async () =>
    {
        const { before } = await captured();
        const state = await snapshot();
        expect(
            await commitTestConflictResolution(
                pending,
                before,
                versions,
                [{ table: "question", id: "q1", field: "questionText", mine: "Q", theirs: "remote" }],
                "theirs",
            ),
        ).toBe(false);
        expect(await snapshot()).toEqual(state);
    });
    it("操作登録前に取得した受験履歴統合も確定txで拒否する", async () =>
    {
        const { f, before } = await captured();
        const local = f.data.tests[0] as unknown as Test;
        const remote = structuredClone(local);
        const a = structuredClone(remote.attempts[0]);
        a.attemptId = "a2";
        a.attemptNo = 2;
        a.takenAt = nextAt;
        a.answers[0].attemptId = "a2";
        a.answers[0].answerId = "r2";
        a.answers[0].answeredAt = nextAt;
        remote.attempts.push(a);
        remote.lastTakenAt = nextAt;
        expect(planTestHistoryMerge(sid, local, remote, before.testSyncBases)).not.toBeNull();
        const state = await snapshot();
        expect(await commitTestHistoryMerge(pending, before, remote)).toBe(false);
        expect(await snapshot()).toEqual(state);
    });
    it("保存済みの同じ要求だけを送りreceipt取得後の原本で確定する", async () =>
    {
        const r = await create(),
            t = adapter(r);
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe("acknowledged");
        expect(t.send).toHaveBeenCalledTimes(1);
        expect(t.send).toHaveBeenCalledWith(r.operation.request, r.createdAtMs);
        expect(t.send.mock.invocationCallOrder[0]).toBeLessThan(t.readVerifiedSnapshot.mock.invocationCallOrder[0]);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("通信エラー後も記録を保持し同じ操作IDで再送する", async () =>
    {
        const r = await create(),
            t = adapter(r);
        t.send.mockRejectedValueOnce(new Error("network"));
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow("network");
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe("acknowledged");
        expect(t.send.mock.calls).toEqual([
            [r.operation.request, r.createdAtMs],
            [r.operation.request, r.createdAtMs],
        ]);
    });
    it("誤ったreceiptでは遠隔再取得もackも行わない", async () =>
    {
        const r = await create(),
            t = adapter(r);
        t.send.mockResolvedValueOnce({ ...receipt(r), operationId: "f".repeat(32) });
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow();
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    });
    it("送信中に同一学生のログイン世代が変われば確定しない", async () =>
    {
        const r = await create(),
            t = adapter(r);
        t.getSession
            .mockResolvedValueOnce({ studentId: sid, sessionId: "session-a" })
            .mockResolvedValueOnce({ studentId: sid, sessionId: "session-a" })
            .mockResolvedValueOnce({ studentId: sid, sessionId: "session-b" });
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe(false);
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    });
    it("遠隔再取得中の別所有者への切替では確定しない", async () =>
    {
        const r = await create(),
            t = adapter(r);
        for (let i = 0; i < 3; i++)
        {
            t.getSession.mockResolvedValueOnce({ studentId: sid, sessionId: "session-a" });
        }
        t.getSession.mockResolvedValueOnce({ studentId: other, sessionId: "session-b" });
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe(false);
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    });
    it("操作記録がない場合は新規IDを作らず通信しない", async () =>
    {
        const t = adapter({} as AtomicTestJournal);
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe(false);
        expect(t.send).not.toHaveBeenCalled();
    });
});

describe("第35e2弾：新規送信の事前検査と連続排他（未接続）", () =>
{
    const fresh = () =>
    {
        const f = fixture();
        f.data.tests = [];
        for (const t of atomicTestTables)
        {
            f.raw.tables[t] = [];
        }
        return f;
    };
    const prepare = async () =>
    {
        const f = fixture(),
            initial = fresh();
        expect(await replaceStudentData(sid, initial.data, {}, undefined, initial.raw)).toBe(true);
        await put("tests", f.data.tests[0]);
        await put("pendingUpdates", pending);
        return f;
    };
    const lock = () =>
    {
        let held = false;
        const request = vi.fn(
            async (name: string, _options: unknown, cb: (l: { name: string; mode: string } | null) => Promise<unknown>) =>
            {
                expect(name).toBe(SYNC_EXCLUSIVE_LOCK);
                if (held)
                {
                    return cb(null);
                }
                held = true;
                try
                {
                    return await cb({ name, mode: "exclusive" });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        return { request, held: () => held };
    };
    const transport = () =>
    {
        const initial = fresh(),
            final = remote();
        return {
            getSession: vi.fn(
                async (): Promise<{ studentId: string; sessionId: string } | null> => ({
                    studentId: sid,
                    sessionId: "session-a",
                }),
            ),
            readVerifiedSnapshot: vi
                .fn(async () => ({ raw: final.raw, tests: final.data.tests }))
                .mockResolvedValueOnce({ raw: initial.raw, tests: initial.data.tests }),
            send: vi.fn(async (r: AtomicTestRequest) => ({
                version: 1,
                operationId: r.operationId,
                kind: r.kind,
                testId: "t1",
                status: "created",
            })),
        };
    };
    const send = (f: ReturnType<typeof fixture>, t: ReturnType<typeof transport>) =>
        createOrReplayAtomicTestExclusive(sid, "t1", rev, payload(f), t);
    const untouched = async (t: ReturnType<typeof transport>) =>
    {
        expect(t.send).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
        expect(await get("pendingUpdates", [sid, "tests", JSON.stringify("t1")])).toBeDefined();
    };
    afterEach(() => vi.unstubAllGlobals());
    it("遠隔検査から登録・通信・ackまで一回のロックで囲む", async () =>
    {
        const f = await prepare(),
            l = lock(),
            t = transport(),
            initial = fresh();
        t.readVerifiedSnapshot
            .mockReset()
            .mockImplementationOnce(async () =>
            {
                expect(l.held()).toBe(true);
                await expect(withSyncExclusive(async () =>
                {}, false)).rejects.toThrow("保留");
                expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
                return { raw: initial.raw, tests: initial.data.tests };
            })
            .mockImplementationOnce(async () =>
            {
                expect(l.held()).toBe(true);
                const r = remote();
                return { raw: r.raw, tests: r.data.tests };
            });
        t.send.mockImplementation(async (r) =>
        {
            expect(l.held()).toBe(true);
            expect((await loadAtomicTestJournal(sid, "t1"))?.operation.request).toEqual(r);
            return { version: 1, operationId: r.operationId, kind: r.kind, testId: "t1", status: "created" };
        });
        expect(await send(f, t)).toBe("acknowledged");
        expect(l.request).toHaveBeenCalledTimes(2);
        expect(t.send).toHaveBeenCalledOnce();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
        expect(l.held()).toBe(false);
    });
    it("ロック非対応なら遠隔検査も登録もしない", async () =>
    {
        const f = await prepare(),
            t = transport();
        vi.stubGlobal("navigator", {});
        await expect(send(f, t)).rejects.toThrow("利用できません");
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        await untouched(t);
    });
    it("競合中は新規検査も登録もしない", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        await withSyncExclusive(async () =>
        {
            await expect(send(f, t)).rejects.toThrow("保留");
        });
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        await untouched(t);
    });
    it("遠隔に同じテストがあれば新規登録しない", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockResolvedValue({ raw: f.raw, tests: f.data.tests });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("別の遠隔テストに同じ子IDがあっても拒否する", async () =>
    {
        const f = await prepare(),
            t = transport(),
            r = fixture();
        lock();
        r.raw.tables.test[0].test_id = "t2";
        r.raw.tables.question[0].test_id = "t2";
        r.raw.tables.attempt[0].test_id = "t2";
        r.data.tests[0].testId = "t2";
        r.data.tests[0].questions[0].testId = "t2";
        r.data.tests[0].attempts[0].testId = "t2";
        t.readVerifiedSnapshot.mockReset().mockResolvedValue({ raw: r.raw, tests: r.data.tests });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("遠隔取得エラーを不存在に変換しない", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockRejectedValue(new Error("network"));
        await expect(send(f, t)).rejects.toThrow("network");
        await untouched(t);
    });
    it("不完全な遠隔応答を拒否する", async () =>
    {
        const f = await prepare(),
            t = transport(),
            r = fresh();
        lock();
        delete r.raw.tables.question;
        t.readVerifiedSnapshot.mockReset().mockResolvedValue({ raw: r.raw, tests: r.data.tests });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("遠隔の親が存在しなければ拒否する", async () =>
    {
        const f = await prepare(),
            t = transport(),
            r = fresh();
        lock();
        r.raw.tables.learning_item = [];
        t.readVerifiedSnapshot.mockReset().mockResolvedValue({ raw: r.raw, tests: r.data.tests });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("端末の親が遠隔と異なれば登録txで拒否する", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        await put("learningItems", { ...f.data.learningItems[0], subjectId: "s2" });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("既知の削除ログがあれば登録しない", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        await put("deletions", { table: "test", key: "t1", studentId: sid, at: "2026-11-30T00:00:00.000Z" });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("所有者不明の削除ログも拒否する", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        await put("deletions", { table: "test", key: "t9", at: "2026-11-30T00:00:00.000Z" });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("別所有者の親削除ログと衝突すれば拒否する", async () =>
    {
        const f = await prepare(),
            t = transport();
        lock();
        await put("deletions", { table: "subject", key: "s1", studentId: other, at: "2026-11-30T00:00:00.000Z" });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("遠隔検査中の端末編集を登録txで拒否する", async () =>
    {
        const f = await prepare(),
            t = transport(),
            r = fresh();
        lock();
        t.readVerifiedSnapshot.mockReset().mockImplementationOnce(async () =>
        {
            await put("pendingUpdates", { ...pending, revision: "b".repeat(32) });
            return { raw: r.raw, tests: r.data.tests };
        });
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("以前の遠隔基準があれば新規作成へ降格しない", async () =>
    {
        const f = fixture(),
            t = transport();
        lock();
        expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(true);
        await put("pendingUpdates", pending);
        await expect(send(f, t)).rejects.toThrow();
        await untouched(t);
    });
    it("事前検査中のログイン世代変更では登録しない", async () =>
    {
        const f = await prepare(),
            t = transport(),
            r = fresh();
        lock();
        t.readVerifiedSnapshot.mockReset().mockImplementationOnce(async () =>
        {
            t.getSession.mockResolvedValue({ studentId: sid, sessionId: "session-b" });
            return { raw: r.raw, tests: r.data.tests };
        });
        expect(await send(f, t)).toBe(false);
        await untouched(t);
    });
    it("通信失敗後は不存在検査を繰り返さず同じ要求を再送する", async () =>
    {
        const f = await prepare(),
            t = transport(),
            l = lock();
        t.send.mockRejectedValueOnce(new Error("network"));
        await expect(send(f, t)).rejects.toThrow("network");
        const staged = await loadAtomicTestJournal(sid, "t1");
        expect(staged).toBeDefined();
        expect(l.held()).toBe(false);
        const changed = payload(f);
        changed.tables.question[0].question_text = "changed";
        expect(await createOrReplayAtomicTestExclusive(sid, "t1", "b".repeat(32), changed, t)).toBe("acknowledged");
        expect(t.send.mock.calls).toEqual([
            [staged?.operation.request, staged?.createdAtMs],
            [staged?.operation.request, staged?.createdAtMs],
        ]);
        expect(t.readVerifiedSnapshot).toHaveBeenCalledTimes(2);
    });
});

describe("第35e3弾：既存テストの初回update前検査（未接続）", () =>
{
    const pk = [sid, "tests", JSON.stringify("t1")];
    const basisKey = "atomicTestBaselines:v1:" + JSON.stringify(sid);
    const base = () =>
    {
        const f = fixture();
        return {
            version: 1,
            tables: Object.fromEntries(atomicTestTables.map(t => [t, f.raw.tables[t].map(({ student_id: _, ...r }) => r)])),
        };
    };
    const edited = () =>
    {
        const f = fixture();
        f.raw.tables.question[0].question_text = "edited";
        f.data.tests[0].questions[0].questionText = "edited";
        return f;
    };
    const delivered = () =>
    {
        const f = remote();
        f.raw.tables.question[0].question_text = "edited";
        f.data.tests[0].questions[0].questionText = "edited";
        return f;
    };
    const prepare = async () =>
    {
        const f = fixture();
        expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(true);
        await put("tests", edited().data.tests[0]);
        await put("pendingUpdates", pending);
        return { expected: base(), desired: payload(edited()) };
    };
    const lock = () =>
    {
        let held = false;
        const request = vi.fn(
            async (name: string, _opts: unknown, cb: (l: { name: string; mode: string } | null) => Promise<unknown>) =>
            {
                expect(name).toBe(SYNC_EXCLUSIVE_LOCK);
                if (held)
                {
                    return cb(null);
                }
                held = true;
                try
                {
                    return await cb({ name, mode: "exclusive" });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        return { request, held: () => held };
    };
    const asSnapshot = (f: ReturnType<typeof fixture>) => ({ raw: f.raw, tests: f.data.tests });
    const transport = () => ({
        getSession: vi.fn(
            async (): Promise<{ studentId: string; sessionId: string } | null> => ({
                studentId: sid,
                sessionId: "session-a",
            }),
        ),
        readVerifiedSnapshot: vi.fn(async () => asSnapshot(delivered())).mockResolvedValueOnce(asSnapshot(fixture())),
        send: vi.fn(async (r: AtomicTestRequest) => ({
            version: 1,
            operationId: r.operationId,
            kind: r.kind,
            testId: "t1",
            status: "updated",
        })),
    });
    const send = (b: unknown, t: ReturnType<typeof transport>) => updateOrReplayAtomicTestExclusive(sid, "t1", rev, b, t);
    const rejected = async (b: unknown, t: ReturnType<typeof transport>) =>
    {
        const before = await snapshot();
        await expect(send(b, t)).rejects.toThrow();
        expect(t.send).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    };
    afterEach(() => vi.unstubAllGlobals());
    it("遠隔基準の一致からackまで同じロックを保持する", async () =>
    {
        const b = await prepare(),
            l = lock(),
            t = transport();
        t.readVerifiedSnapshot
            .mockReset()
            .mockImplementationOnce(async () =>
            {
                expect(l.held()).toBe(true);
                expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
                await expect(withSyncExclusive(async () =>
                {}, false)).rejects.toThrow("保留");
                return asSnapshot(fixture());
            })
            .mockImplementationOnce(async () =>
            {
                expect(l.held()).toBe(true);
                return asSnapshot(delivered());
            });
        t.send.mockImplementation(async (r) =>
        {
            expect(l.held()).toBe(true);
            expect((await loadAtomicTestJournal(sid, "t1"))?.operation.request).toEqual(r);
            return { version: 1, operationId: r.operationId, kind: r.kind, testId: "t1", status: "updated" };
        });
        expect(await send(b, t)).toBe("acknowledged");
        expect(l.request).toHaveBeenCalledTimes(2);
        expect(l.held()).toBe(false);
        expect(await get("pendingUpdates", pk)).toBeUndefined();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("遠隔不存在をcreateへ降格しない", async () =>
    {
        const b = await prepare(),
            t = transport(),
            f = fixture();
        lock();
        f.data.tests = [];
        for (const k of atomicTestTables)
        {
            f.raw.tables[k] = [];
        }
        t.readVerifiedSnapshot.mockReset().mockResolvedValue(asSnapshot(f));
        await rejected(b, t);
    });
    it("遠隔の本文が異なれば登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockResolvedValue(asSnapshot(edited()));
        await rejected(b, t);
    });
    it("遠隔の版だけが異なっても登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockResolvedValue(asSnapshot(remote()));
        await rejected(b, t);
    });
    it("遠隔取得エラーでは登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockRejectedValue(new Error("network"));
        await rejected(b, t);
    });
    it("別所有者の遠隔行を拒否する", async () =>
    {
        const b = await prepare(),
            t = transport(),
            f = fixture();
        lock();
        f.raw.tables.question[0].student_id = other;
        t.readVerifiedSnapshot.mockReset().mockResolvedValue(asSnapshot(f));
        await rejected(b, t);
    });
    it("追加受験のIDが他テストと衝突したら拒否する", async () =>
    {
        const b = await prepare(),
            t = transport(),
            f = fixture(),
            otherTest = fixture();
        lock();
        const u = otherTest.data.tests[0];
        u.testId = "t2";
        u.questions[0].testId = "t2";
        u.questions[0].questionId = "q2";
        u.attempts[0].testId = "t2";
        u.attempts[0].attemptId = "a2";
        u.attempts[0].answers[0].attemptId = "a2";
        u.attempts[0].answers[0].questionId = "q2";
        u.attempts[0].answers[0].answerId = "r2";
        otherTest.raw.tables.test[0].test_id = "t2";
        otherTest.raw.tables.question[0].test_id = "t2";
        otherTest.raw.tables.question[0].question_id = "q2";
        otherTest.raw.tables.attempt[0].test_id = "t2";
        otherTest.raw.tables.attempt[0].attempt_id = "a2";
        otherTest.raw.tables.answer[0].attempt_id = "a2";
        otherTest.raw.tables.answer[0].question_id = "q2";
        otherTest.raw.tables.answer[0].answer_id = "r2";
        for (const k of atomicTestTables)
        {
            f.raw.tables[k].push(...otherTest.raw.tables[k]);
        }
        f.data.tests.push(u);
        b.desired.tables.attempt.push({ ...b.desired.tables.attempt[0], attempt_id: "a2", attempt_no: 2 });
        b.desired.tables.answer.push({ ...b.desired.tables.answer[0], answer_id: "r3", attempt_id: "a2" });
        const local = edited().data.tests[0];
        const attempt = structuredClone(local.attempts[0]);
        attempt.attemptId = "a2";
        attempt.attemptNo = 2;
        attempt.answers[0].attemptId = "a2";
        attempt.answers[0].answerId = "r3";
        local.attempts.push(attempt);
        await put("tests", local);
        t.readVerifiedSnapshot.mockReset().mockResolvedValue(asSnapshot(f));
        await rejected(b, t);
    });
    it("完全基準が欠ければ登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        await put("meta", { studentId: sid, graphs: [] }, basisKey);
        await rejected(b, t);
    });
    it("端末の基準版一覧が一致しなければ拒否する", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        await put("meta", [], "testSyncBases:" + sid);
        await rejected(b, t);
    });
    it("過去受信の基準が一致しなければ拒否する", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        await put("meta", { tests: edited().data.tests }, "verifiedSnapshot:" + sid);
        await rejected(b, t);
    });
    it("本人の削除ログがあれば登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        await put("deletions", { table: "test", key: "t1", studentId: sid, at: "2026-11-30T00:00:00.000Z" });
        await rejected(b, t);
    });
    it("遠隔検査中にpendingが変われば登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockImplementationOnce(async () =>
        {
            await put("pendingUpdates", { ...pending, revision: "b".repeat(32) });
            return asSnapshot(fixture());
        });
        await expect(send(b, t)).rejects.toThrow();
        expect(t.send).not.toHaveBeenCalled();
        expect(await get("pendingUpdates", pk)).toEqual({ ...pending, revision: "b".repeat(32) });
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("Web Locks非対応では遠隔検査しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        vi.stubGlobal("navigator", {});
        await rejected(b, t);
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
    });
    it("遠隔検査中にログイン世代が変われば登録しない", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        t.readVerifiedSnapshot.mockReset().mockImplementationOnce(async () =>
        {
            t.getSession.mockResolvedValue({ studentId: sid, sessionId: "session-b" });
            return asSnapshot(fixture());
        });
        const before = await snapshot();
        expect(await send(b, t)).toBe(false);
        expect(t.send).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
    });
    it("失敗後は新しい基準を作らず保存済みupdateのみ再送する", async () =>
    {
        const b = await prepare(),
            t = transport();
        lock();
        t.send.mockRejectedValueOnce(new Error("network"));
        await expect(send(b, t)).rejects.toThrow("network");
        const j = await loadAtomicTestJournal(sid, "t1");
        expect(j).toBeDefined();
        expect(await updateOrReplayAtomicTestExclusive(sid, "t1", "b".repeat(32), {}, t)).toBe("acknowledged");
        expect(t.send.mock.calls).toEqual([
            [j?.operation.request, j?.createdAtMs],
            [j?.operation.request, j?.createdAtMs],
        ]);
        expect(t.readVerifiedSnapshot).toHaveBeenCalledTimes(2);
    });
    it("保存済みcreateをupdate入口で送らない", async () =>
    {
        const j = await create(),
            t = transport();
        lock();
        await expect(send({}, t)).rejects.toThrow();
        expect(t.send).not.toHaveBeenCalled();
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(j);
    });
});

describe("第35f2弾：認証世代固定と観測済み失効（未接続）", () =>
{
    const session = (sessionId = "session-a", token = "token-a", studentId = sid) => ({ studentId, sessionId, token });
    const setup = () =>
    {
        const lifetime = new AbortController(),
            expected = { studentId: sid, sessionId: "session-a" };
        const auth = { getAtomicSyncSession: vi.fn(async (): Promise<ReturnType<typeof session> | null> => session()) };
        const final = remote();
        const rpc = {
            send: vi.fn(async (r: AtomicTestRequest, _s: Readonly<ReturnType<typeof session>>, _signal: AbortSignal) => ({
                version: 1,
                operationId: r.operationId,
                kind: r.kind,
                testId: "t1",
                status: "created",
            })),
            readVerifiedSnapshot: vi.fn(async (_s: Readonly<ReturnType<typeof session>>, _signal: AbortSignal) => ({
                raw: final.raw,
                tests: final.data.tests,
            })),
        };
        const t = createSessionBoundAtomicTransport(expected, auth, rpc, lifetime);
        return { lifetime, expected, auth, rpc, t };
    };
    it("同一世代のJWT更新を許容し通信時のJWTを使用する", async () =>
    {
        const r = await create(),
            { auth, rpc, t, lifetime } = setup();
        auth.getAtomicSyncSession.mockResolvedValueOnce(session()).mockResolvedValue(session("session-a", "token-b"));
        expect(await t.getSession()).toEqual({ studentId: sid, sessionId: "session-a" });
        await t.send(r.operation.request, r.createdAtMs);
        expect(rpc.send).toHaveBeenCalledWith(r.operation.request, session("session-a", "token-b"), lifetime.signal);
    });
    it.each([
        session("session-b"),
        session("session-a", "token-a", other),
        null,
    ])("別世代・別学生・欠落を拒否し復活しない %#", async (changed) =>
    {
        const r = await create(),
            { auth, rpc, t, lifetime } = setup();
        auth.getAtomicSyncSession.mockResolvedValueOnce(changed);
        await expect(t.send(r.operation.request, r.createdAtMs)).rejects.toThrow();
        expect(lifetime.signal.aborted).toBe(true);
        expect(await t.getSession()).toBeNull();
        expect(rpc.send).not.toHaveBeenCalled();
    });
    it("認証取得例外では通信せず失効扱いにする", async () =>
    {
        const r = await create(),
            { auth, rpc, t, lifetime } = setup();
        auth.getAtomicSyncSession.mockRejectedValueOnce(new Error("network"));
        await expect(t.send(r.operation.request, r.createdAtMs)).rejects.toThrow();
        expect(lifetime.signal.aborted).toBe(true);
        expect(rpc.send).not.toHaveBeenCalled();
    });
    it("開始前に失効通知済みなら認証読取も通信もしない", async () =>
    {
        const r = await create(),
            { auth, rpc, t, lifetime } = setup();
        lifetime.abort();
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe(false);
        expect(auth.getAtomicSyncSession).not.toHaveBeenCalled();
        expect(rpc.send).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    });
    it("送信中の失効通知では成功応答でも確定しない", async () =>
    {
        const r = await create(),
            { rpc, t, lifetime } = setup();
        rpc.send.mockImplementationOnce(async (req) =>
        {
            lifetime.abort();
            return { version: 1, operationId: req.operationId, kind: req.kind, testId: "t1", status: "created" };
        });
        const before = await snapshot();
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow();
        expect(rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
    });
    it("送信後に同一学生の別世代になれば確定しない", async () =>
    {
        const r = await create(),
            { auth, rpc, t } = setup();
        rpc.send.mockImplementationOnce(async (req) =>
        {
            auth.getAtomicSyncSession.mockResolvedValue(session("session-b"));
            return { version: 1, operationId: req.operationId, kind: req.kind, testId: "t1", status: "created" };
        });
        const before = await snapshot();
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow();
        expect(rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
    });
    it("遠隔再取得中の失効通知でackしない", async () =>
    {
        await create();
        const { rpc, t, lifetime } = setup();
        rpc.readVerifiedSnapshot.mockImplementationOnce(async () =>
        {
            lifetime.abort();
            const f = remote();
            return { raw: f.raw, tests: f.data.tests };
        });
        const before = await snapshot();
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow();
        expect(await snapshot()).toEqual(before);
    });
    it("固定した同一世代の再送は既存の送達検査とackを通る", async () =>
    {
        const r = await create(),
            { rpc, t, lifetime, expected } = setup();
        expected.sessionId = "changed-after-construction";
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe("acknowledged");
        expect(rpc.send).toHaveBeenCalledWith(r.operation.request, session(), lifetime.signal);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
});

describe("第35f3弾：観測寿命と再送・ackの連携（未接続）", () =>
{
    const setup = () =>
    {
        const identity = { studentId: sid, sessionId: "session-a" };
        const auth = { getAtomicSyncSession: vi.fn(async () => ({ ...identity, token: "synthetic-token" })) };
        const final = remote();
        const rpc = {
            send: vi.fn(async (r: AtomicTestRequest) => ({
                version: 1,
                operationId: r.operationId,
                kind: r.kind,
                testId: "t1",
                status: "created",
            })),
            readVerifiedSnapshot: vi.fn(async () => ({ raw: final.raw, tests: final.data.tests })),
        };
        let invalidate!: () => void;
        const cleanup = vi.fn();
        const source: AtomicSessionObservation = {
            subscribe(listener)
            {
                invalidate = () => listener(null);
                return cleanup;
            },
        };
        let held = false;
        const request = vi.fn(
            async (name: string, _options: unknown, cb: (lock: { name: string } | null) => Promise<unknown>) =>
            {
                expect(name).toBe(SYNC_EXCLUSIVE_LOCK);
                if (held)
                {
                    return cb(null);
                }
                held = true;
                try
                {
                    return await cb({ name });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        return {
            rpc,
            cleanup,
            request,
            held: () => held,
            invalidate: () => invalidate(),
            run: () =>
                runObservedAtomicSession(identity, auth, rpc, t => replayStagedAtomicTestExclusive(sid, "t1", t), [source]),
        };
    };
    afterEach(() => vi.unstubAllGlobals());
    it("一回の共通ロックで確定し完了後に購読解除する", async () =>
    {
        const r = await create(),
            s = setup();
        s.rpc.send.mockImplementationOnce(async (req) =>
        {
            expect(s.held()).toBe(true);
            return receipt(r);
        });
        expect(await s.run()).toBe("acknowledged");
        expect(s.request).toHaveBeenCalledOnce();
        expect(s.cleanup).toHaveBeenCalledOnce();
        expect(s.held()).toBe(false);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("外部通知が未確定ack中に届けば全変更を巻き戻して購読解除する", async () =>
    {
        await create();
        const s = setup(),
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
                req.addEventListener("success", () => s.invalidate(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(s.run()).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
        expect(s.cleanup).toHaveBeenCalledOnce();
        expect(s.held()).toBe(false);
    });
});

describe("第35g1弾：端末側の再送時刻上限（未接続）", () =>
{
    const setClock = (r: AtomicTestJournal, delta: number) =>
        vi.spyOn(Date, "now").mockReturnValue(r.createdAtMs + delta);
    const assertHeld = async (r: AtomicTestJournal, before: Awaited<ReturnType<typeof snapshot>>) =>
    {
        expect(await snapshot()).toEqual(before);
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    };
    afterEach(() =>
    {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("上限ちょうどで再送せず全端末記録を保持する", async () =>
    {
        const r = await create(),
            t = adapter(r),
            before = await snapshot();
        setClock(r, ATOMIC_OPERATION_MAX_AGE_MS);
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow("再送期限");
        expect(t.send).not.toHaveBeenCalled();
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        await assertHeld(r, before);
    });
    it("端末時刻が作成時刻より前なら再送しない", async () =>
    {
        const r = await create(),
            t = adapter(r),
            before = await snapshot();
        setClock(r, -1);
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow("再送期限");
        expect(t.send).not.toHaveBeenCalled();
        await assertHeld(r, before);
    });
    it("上限の1ms前なら既存の送達検査を通して確定する", async () =>
    {
        const r = await create(),
            t = adapter(r);
        setClock(r, ATOMIC_OPERATION_MAX_AGE_MS - 1);
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe("acknowledged");
        expect(t.send).toHaveBeenCalledWith(r.operation.request, r.createdAtMs);
    });
    it("再送直前の認証取得中に期限を越えたら送らない", async () =>
    {
        const r = await create(),
            t = adapter(r),
            before = await snapshot(),
            clock = setClock(r, 0);
        t.getSession.mockResolvedValueOnce({ studentId: sid, sessionId: "session-a" }).mockImplementationOnce(async () =>
        {
            clock.mockReturnValue(r.createdAtMs + ATOMIC_OPERATION_MAX_AGE_MS);
            return { studentId: sid, sessionId: "session-a" };
        });
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow("再送期限");
        expect(t.send).not.toHaveBeenCalled();
        await assertHeld(r, before);
    });
    it("応答不明の後に期限を越えても操作ID・作成時刻を更新しない", async () =>
    {
        const r = await create(),
            t = adapter(r),
            before = await snapshot(),
            clock = setClock(r, 0);
        t.send.mockRejectedValueOnce(new Error("network"));
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow("network");
        clock.mockReturnValue(r.createdAtMs + ATOMIC_OPERATION_MAX_AGE_MS);
        await expect(replayStagedAtomicTest(sid, "t1", t)).rejects.toThrow("再送期限");
        expect(t.send).toHaveBeenCalledOnce();
        await assertHeld(r, before);
    });
    it("世代固定アダプター内部の認証待機中に期限へ到達してもRPCを呼ばない", async () =>
    {
        const r = await create(),
            before = await snapshot(),
            clock = setClock(r, 0),
            identity = { studentId: sid, sessionId: "session-a" },
            lifetime = new AbortController();
        const auth = {
            getAtomicSyncSession: vi.fn(async () =>
            {
                clock.mockReturnValue(r.createdAtMs + ATOMIC_OPERATION_MAX_AGE_MS);
                return { ...identity, token: "synthetic-token" };
            }),
        };
        const rpc = {
            send: vi.fn(async () => receipt(r)),
            readVerifiedSnapshot: vi.fn(async () => ({ raw: {}, tests: [] })),
        };
        const t = createSessionBoundAtomicTransport(identity, auth, rpc, lifetime);
        await expect(t.send(r.operation.request, r.createdAtMs)).rejects.toThrow();
        expect(rpc.send).not.toHaveBeenCalled();
        await assertHeld(r, before);
    });
    it("期限切れの既存createを新しい操作へ作り直さない", async () =>
    {
        const r = await create(),
            t = adapter(r),
            before = await snapshot();
        setClock(r, ATOMIC_OPERATION_MAX_AGE_MS);
        vi.stubGlobal("navigator", {
            locks: {
                request: async (name: string, _opts: unknown, cb: (l: { name: string }) => Promise<unknown>) => cb({ name }),
            },
        });
        await expect(createOrReplayAtomicTestExclusive(sid, "t1", rev, payload(fixture()), t)).rejects.toThrow("再送期限");
        expect(t.send).not.toHaveBeenCalled();
        expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();
        await assertHeld(r, before);
    });
    it("送信開始後に期限に到達しても有効なreceiptと遠隔検査を経たackは可能", async () =>
    {
        const r = await create(),
            t = adapter(r),
            clock = setClock(r, 0);
        t.send.mockImplementationOnce(async () =>
        {
            clock.mockReturnValue(r.createdAtMs + ATOMIC_OPERATION_MAX_AGE_MS);
            return receipt(r);
        });
        expect(await replayStagedAtomicTest(sid, "t1", t)).toBe("acknowledged");
        expect(t.send).toHaveBeenCalledOnce();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
});

describe("第35g2b弾：保存済み操作の照会専用解決（未接続）", () =>
{
    const setup = (r: AtomicTestJournal) =>
    {
        const identity = { studentId: sid, sessionId: "session-a" };
        const lifetime = new AbortController();
        const auth = {
            getAtomicSyncSession: vi.fn(
                async (): Promise<{ studentId: string; sessionId: string; token: string } | null> => ({
                    ...identity,
                    token: "synthetic-token",
                }),
            ),
        };
        const f = remote();
        let held = false;
        const lock = vi.fn(
            async (name: string, _options: unknown, cb: (l: { name: string } | null) => Promise<unknown>) =>
            {
                expect(name).toBe(SYNC_EXCLUSIVE_LOCK);
                if (held)
                {
                    return cb(null);
                }
                held = true;
                try
                {
                    return await cb({ name });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request: lock } });
        const rpc = {
            send: vi.fn(async (_req: AtomicTestRequest): Promise<unknown> =>
            {
                throw new Error("write forbidden in recovery");
            }),
            lookupReceipt: vi.fn(async (_req: AtomicTestRequest): Promise<unknown> =>
            {
                expect(held).toBe(true);
                return receipt(r);
            }),
            readVerifiedSnapshot: vi.fn(async () =>
            {
                expect(held).toBe(true);
                return { raw: f.raw, tests: f.data.tests };
            }),
        };
        const t = createSessionBoundAtomicTransport(identity, auth, rpc, lifetime);
        return {
            identity,
            auth,
            rpc,
            t,
            lifetime,
            lock,
            held: () => held,
            run: () => resolveStagedAtomicTestExclusive(sid, "t1", t),
        };
    };
    const unchanged = async (
        s: ReturnType<typeof setup>,
        action: () => Promise<unknown>,
        expected: "false" | "reject" = "false",
    ) =>
    {
        const before = await snapshot();
        if (expected === "reject")
        {
            await expect(action()).rejects.toThrow();
        }
        else
        {
            expect(await action()).toBe(false);
        }
        expect(await snapshot()).toEqual(before);
        expect(s.rpc.send).not.toHaveBeenCalled();
        expect(s.held()).toBe(false);
    };
    afterEach(() =>
    {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("期限到達後も書込みせず元の要求の照会と全表検査で確定する", async () =>
    {
        const r = await create(),
            s = setup(r);
        vi.spyOn(Date, "now").mockReturnValue(r.createdAtMs + ATOMIC_OPERATION_MAX_AGE_MS);
        expect(await s.run()).toBe("acknowledged");
        expect(s.rpc.lookupReceipt).toHaveBeenCalledWith(
            r.operation.request,
            { ...s.identity, token: "synthetic-token" },
            s.lifetime.signal,
        );
        expect(s.rpc.send).not.toHaveBeenCalled();
        expect(s.lock).toHaveBeenCalledOnce();
        expect(s.held()).toBe(false);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("時計が作成時刻より前でも照会のみ可能", async () =>
    {
        const r = await create(),
            s = setup(r);
        vi.spyOn(Date, "now").mockReturnValue(r.createdAtMs - 1);
        expect(await s.run()).toBe("acknowledged");
        expect(s.rpc.send).not.toHaveBeenCalled();
    });
    it("JSON nullは保留し遠隔再取得も新規操作も行わない", async () =>
    {
        const r = await create(),
            s = setup(r);
        s.rpc.lookupReceipt.mockResolvedValueOnce(null);
        await unchanged(s, s.run);
        expect(s.rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toEqual(r);
    });
    it.each([
        undefined,
        [],
        {},
        { version: 1, operationId: "f".repeat(32), kind: "create", testId: "t1", status: "created" },
    ])("不正な照会応答を拒否 %#", async (bad) =>
    {
        const r = await create(),
            s = setup(r);
        s.rpc.lookupReceipt.mockResolvedValueOnce(bad);
        await unchanged(s, s.run, "reject");
        expect(s.rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
    });
    it("通信失敗・競合エラーでも記録を保持し書込みへ切り替えない", async () =>
    {
        const r = await create(),
            s = setup(r);
        s.rpc.lookupReceipt.mockRejectedValueOnce(new Error("busy"));
        await unchanged(s, s.run, "reject");
        expect(s.rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
    });
    it("照会成功でも遠隔本文が変更されていたら確定しない", async () =>
    {
        const r = await create(),
            s = setup(r),
            f = remote();
        f.raw.tables.question[0].question_text = "changed";
        f.data.tests[0].questions[0].questionText = "changed";
        s.rpc.readVerifiedSnapshot.mockResolvedValueOnce({ raw: f.raw, tests: f.data.tests });
        await unchanged(s, s.run);
    });
    it("照会成功でも遠隔対象が不存在なら確定しない", async () =>
    {
        const r = await create(),
            s = setup(r),
            f = remote();
        f.data.tests = [];
        for (const table of atomicTestTables)
        {
            f.raw.tables[table] = [];
        }
        s.rpc.readVerifiedSnapshot.mockResolvedValueOnce({ raw: f.raw, tests: f.data.tests });
        await unchanged(s, s.run);
    });
    it("同一学生の別世代への切替を照会後に拒否する", async () =>
    {
        const r = await create(),
            s = setup(r);
        s.rpc.lookupReceipt.mockImplementationOnce(async () =>
        {
            s.auth.getAtomicSyncSession.mockResolvedValue({ ...s.identity, sessionId: "new", token: "synthetic-token" });
            return receipt(r);
        });
        await unchanged(s, s.run, "reject");
        expect(s.rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
    });
    it("照会中の失効通知で結果を破棄する", async () =>
    {
        const r = await create(),
            s = setup(r);
        s.rpc.lookupReceipt.mockImplementationOnce(async () =>
        {
            s.lifetime.abort();
            return receipt(r);
        });
        await unchanged(s, s.run, "reject");
        expect(s.rpc.readVerifiedSnapshot).not.toHaveBeenCalled();
    });
    it("未確定ack中の失効で全変更を巻き戻す", async () =>
    {
        const r = await create(),
            s = setup(r),
            original = IDBObjectStore.prototype.delete;
        const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
            this: IDBObjectStore,
            k: IDBValidKey | IDBKeyRange,
        )
        {
            const req = original.call(this, k);
            if (this.name === "meta" && k === mk)
            {
                req.addEventListener("success", () => s.lifetime.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await unchanged(s, s.run, "reject");
        }
        finally
        {
            spy.mockRestore();
        }
    });
    it("照会未接続では認証・遠隔通信も行わない", async () =>
    {
        const r = await create(),
            s = setup(r);
        const t = createSessionBoundAtomicTransport(
            s.identity,
            s.auth,
            { send: s.rpc.send, readVerifiedSnapshot: s.rpc.readVerifiedSnapshot },
            s.lifetime,
        );
        await unchanged(s, () => resolveStagedAtomicTestExclusive(sid, "t1", t));
        expect(s.auth.getAtomicSyncSession).not.toHaveBeenCalled();
        expect(s.rpc.lookupReceipt).not.toHaveBeenCalled();
    });
    it("共通ロック競合中は照会しない", async () =>
    {
        const r = await create(),
            s = setup(r),
            before = await snapshot();
        await withSyncExclusive(async () =>
        {
            await expect(s.run()).rejects.toThrow();
            expect(s.held()).toBe(true);
        });
        expect(s.rpc.lookupReceipt).not.toHaveBeenCalled();
        expect(s.rpc.send).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
    });
    it("後続編集を残し旧操作だけを確定する", async () =>
    {
        const r = await create(),
            s = setup(r),
            f = fixture();
        f.data.tests[0].questions[0].questionText = "new local";
        await put("tests", f.data.tests[0]);
        await put("pendingUpdates", { ...pending, revision: "b".repeat(32) });
        expect(await s.run()).toBe("newer-pending");
        expect(await get("tests", "t1")).toEqual(f.data.tests[0]);
        expect(await get("pendingUpdates", [sid, "tests", JSON.stringify("t1")])).toEqual({
            ...pending,
            revision: "b".repeat(32),
        });
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
        expect(s.rpc.send).not.toHaveBeenCalled();
    });
    it("既存updateの完全基準も照合して確定する", async () =>
    {
        const f = fixture();
        expect(await replaceStudentData(sid, f.data, {}, undefined, f.raw)).toBe(true);
        const expected = {
            version: 1,
            tables: Object.fromEntries(
                atomicTestTables.map(table => [table, f.raw.tables[table].map(({ student_id: _, ...row }) => row)]),
            ),
        };
        f.data.tests[0].questions[0].questionText = "edited";
        f.raw.tables.question[0].question_text = "edited";
        await put("tests", f.data.tests[0]);
        await put("pendingUpdates", pending);
        const r = await stageAtomicTestJournal(sid, rev, "update", { expected, desired: payload(f) }),
            s = setup(r),
            result = remote();
        result.data.tests[0].questions[0].questionText = "edited";
        result.raw.tables.question[0].question_text = "edited";
        s.rpc.readVerifiedSnapshot.mockResolvedValueOnce({ raw: result.raw, tests: result.data.tests });
        expect(await s.run()).toBe("acknowledged");
        expect(s.rpc.send).not.toHaveBeenCalled();
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
});

describe("第35h弾：HTTP境界から共通排他・journal・ackまで（合成通信）", () =>
{
    function setup(r: AtomicTestJournal)
    {
        const identity = { studentId: sid, sessionId: "session-http" },
            auth = { getAtomicSyncSession: vi.fn(async () => ({ ...identity, token: "synthetic-token" })) };
        const f = remote(),
            ctl = new AbortController();
        const fetcher = vi.fn<typeof fetch>();
        const response = (value: unknown) =>
            new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
        const rpc = createAtomicHttpRpc("https://example.invalid/rest/v1", fetcher);
        const t = createSessionBoundAtomicTransport(identity, auth, rpc, ctl);
        vi.stubGlobal("navigator", {
            locks: {
                request: async (name: string, _opts: unknown, cb: (l: { name: string }) => Promise<unknown>) => cb({ name }),
            },
        });
        return { f, ctl, fetcher, response, t, receipt: receipt(r) };
    }
    afterEach(() =>
    {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("保存済み要求のHTTP送信と検証済み一括受信でackする", async () =>
    {
        const r = await create(),
            s = setup(r);
        s.fetcher.mockResolvedValueOnce(s.response(s.receipt)).mockResolvedValueOnce(s.response(s.f.raw));
        expect(await replayStagedAtomicTestExclusive(sid, "t1", s.t)).toBe("acknowledged");
        expect(s.fetcher.mock.calls.map(c => c[0])).toEqual([
            "https://example.invalid/rest/v1/rpc/sync_test_operation_v1",
            "https://example.invalid/rest/v1/rpc/sync_read_snapshot_v1",
        ]);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("期限切れ照会は書込みRPCに切り替えずackする", async () =>
    {
        const r = await create(),
            s = setup(r);
        vi.spyOn(Date, "now").mockReturnValue(r.createdAtMs + ATOMIC_OPERATION_MAX_AGE_MS);
        s.fetcher.mockResolvedValueOnce(s.response(s.receipt)).mockResolvedValueOnce(s.response(s.f.raw));
        expect(await resolveStagedAtomicTestExclusive(sid, "t1", s.t)).toBe("acknowledged");
        expect(s.fetcher.mock.calls.map(c => c[0])).toEqual([
            "https://example.invalid/rest/v1/rpc/sync_test_operation_receipt_v1",
            "https://example.invalid/rest/v1/rpc/sync_read_snapshot_v1",
        ]);
    });
    it("初回createも一括受信・保存・書込み・再受信の順序を守る", async () =>
    {
        const f = fixture(),
            initial = fixture();
        initial.data.tests = [];
        for (const table of atomicTestTables)
        {
            initial.raw.tables[table] = [];
        }
        expect(await replaceStudentData(sid, initial.data, {}, undefined, initial.raw)).toBe(true);
        await put("tests", f.data.tests[0]);
        await put("pendingUpdates", pending);
        const identity = { studentId: sid, sessionId: "session-http" },
            auth = { getAtomicSyncSession: vi.fn(async () => ({ ...identity, token: "synthetic-token" })) },
            ctl = new AbortController(),
            fetcher = vi.fn<typeof fetch>(),
            t = createSessionBoundAtomicTransport(
                identity,
                auth,
                createAtomicHttpRpc("https://example.invalid/rest/v1", fetcher),
                ctl,
            );
        vi.stubGlobal("navigator", {
            locks: {
                request: async (name: string, _opts: unknown, cb: (l: { name: string }) => Promise<unknown>) => cb({ name }),
            },
        });
        const response = (v: unknown) =>
            new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
        fetcher
            .mockResolvedValueOnce(response(initial.raw))
            .mockImplementationOnce(async (_url, init) =>
            {
                const saved = await loadAtomicTestJournal(sid, "t1");
                expect(saved).toBeDefined();
                expect(JSON.parse(init!.body as string)).toEqual({ request: saved!.operation.request });
                return response(receipt(saved!));
            })
            .mockResolvedValueOnce(response(remote().raw));
        expect(await createOrReplayAtomicTestExclusive(sid, "t1", rev, payload(f), t)).toBe("acknowledged");
        expect(fetcher.mock.calls.map(c => String(c[0]).split("/").pop())).toEqual([
            "sync_read_snapshot_v1",
            "sync_test_operation_v1",
            "sync_read_snapshot_v1",
        ]);
        expect(await loadAtomicTestJournal(sid, "t1")).toBeUndefined();
    });
    it("HTTP成功でも一括受信に孤立ノートがあればjournal・pendingを保持する", async () =>
    {
        const r = await create(),
            s = setup(r),
            before = await snapshot();
        s.f.raw.tables.note.push({
            student_id: sid,
            note_id: "n1",
            item_id: "absent",
            last_saved_at: null,
            updated_at: at,
        });
        s.fetcher.mockResolvedValueOnce(s.response(s.receipt)).mockResolvedValueOnce(s.response(s.f.raw));
        await expect(replayStagedAtomicTestExclusive(sid, "t1", s.t)).rejects.toThrow();
        expect(await snapshot()).toEqual(before);
        expect(s.fetcher).toHaveBeenCalledTimes(2);
    });
});
