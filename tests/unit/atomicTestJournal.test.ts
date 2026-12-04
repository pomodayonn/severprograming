import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, put, get } from "../../src/dao/idb";
import { stageAtomicTestJournal, loadAtomicTestJournal } from "../../src/dao/AtomicTestJournal";
const sid = "student-a",
    other = "student-b",
    rev = "a".repeat(32),
    at = "2026-11-30T00:00:00.123456Z";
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
const local = (studentId = sid) => ({
    studentId,
    testId: "t1",
    itemId: "i1",
    testType: "ESSAY",
    questionCount: 1,
    createdAt: at,
    lastTakenAt: null,
    questions: [
        { studentId, questionId: "q1", testId: "t1", number: 1, questionText: "Q", modelAnswer: "A", explanation: null },
    ],
    attempts: [],
    updatedAt: at,
});
const pk = (studentId = sid) => [studentId, "tests", JSON.stringify("t1")];
const pending = (studentId = sid, revision = rev) => ({
    studentId,
    store: "tests",
    key: JSON.stringify("t1"),
    revision,
});
const mk = (studentId = sid) => `atomicTestJournal:v1:${JSON.stringify([studentId, "t1"])}`;
const stage = (b: unknown = body()) => stageAtomicTestJournal(sid, rev, "create", b);
const load = () => loadAtomicTestJournal(sid, "t1");
beforeEach(async () =>
{
    const db = await openDb(),
        tx = db.transaction(["tests", "pendingUpdates", "meta"], "readwrite");
    const end = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
    });
    for (const s of ["tests", "pendingUpdates", "meta"])
    {
        tx.objectStore(s).clear();
    }
    await end;
    await put("tests", local());
    await put("pendingUpdates", pending());
});
describe("一括保存操作の端末永続化（未接続）", () =>
{
    it("保存完了後に同じ操作ID・要求・pending版を取得する", async () =>
    {
        const r = await stage();
        expect(r.operation.request.operationId).toMatch(/^[a-f0-9]{32}$/);
        expect(await load()).toEqual(r);
        expect(await get("meta", mk())).toEqual(r);
    });
    it("既存の本体とpendingを変更しない", async () =>
    {
        await stage();
        expect(await get("tests", "t1")).toEqual(local());
        expect(await get("pendingUpdates", pk())).toEqual(pending());
    });
    it("欠落時に操作を自動作成しない", async () =>
    {
        expect(await load()).toBeUndefined();
        expect(await get("meta", mk())).toBeUndefined();
    });
    it("古いpending版では保存しない", async () =>
    {
        await put("pendingUpdates", pending(sid, "b".repeat(32)));
        await expect(stage()).rejects.toThrow();
        expect(await load()).toBeUndefined();
    });
    it("ローカル本体と要求の相違を拒否する", async () =>
    {
        const b = body();
        b.tables.question[0].question_text = "changed";
        await expect(stage(b)).rejects.toThrow();
        expect(await load()).toBeUndefined();
    });
    it("別所有者の本体・子行を拒否する", async () =>
    {
        await put("tests", local(other));
        await expect(stage()).rejects.toThrow();
        const row = local();
        row.questions[0].studentId = other;
        await put("tests", row);
        await expect(stage()).rejects.toThrow();
        expect(await load()).toBeUndefined();
    });
    it("既存の記録を上書きしない", async () =>
    {
        const r = await stage();
        await expect(stage()).rejects.toThrow();
        expect(await load()).toEqual(r);
    });
    it("同時開始は一方だけが記録を確定する", async () =>
    {
        const results = await Promise.allSettled([stage(), stage()]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        const ok = results.find(r => r.status === "fulfilled");
        expect(await load()).toEqual(ok?.status === "fulfilled" ? ok.value : undefined);
    });
    it("後続編集後も元の要求と版を再読込する", async () =>
    {
        const r = await stage();
        const row = local();
        row.questions[0].questionText = "new";
        await put("tests", row);
        await put("pendingUpdates", pending(sid, "b".repeat(32)));
        expect(await load()).toEqual(r);
        await expect(stage()).rejects.toThrow();
    });
    it("別アカウントのキーに置かれた記録を拒否する", async () =>
    {
        const r = await stage();
        expect(await loadAtomicTestJournal(other, "t1")).toBeUndefined();
        await put("meta", r, mk(other));
        await expect(loadAtomicTestJournal(other, "t1")).rejects.toThrow();
    });
    it("破損記録を拒否して上書きしない", async () =>
    {
        await put("meta", { broken: true }, mk());
        await expect(load()).rejects.toThrow();
        await expect(stage()).rejects.toThrow();
        expect(await get("meta", mk())).toEqual({ broken: true });
    });
    it("add成功後のabortでは記録が残らず本体・pendingは保持される", async () =>
    {
        const original = IDBObjectStore.prototype.add;
        const spy = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
        )
        {
            const req = original.call(this, value, key);
            if (this.name === "meta")
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(stage()).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await load()).toBeUndefined();
        expect(await get("tests", "t1")).toEqual(local());
        expect(await get("pendingUpdates", pk())).toEqual(pending());
    });
    it("保存済み完全基準と同じ更新要求を記録する", async () =>
    {
        const desired = body(),
            expected = {
                version: 1,
                tables: {
                    test: desired.tables.test.map(r => ({ ...r, updated_at: at })),
                    question: desired.tables.question.map(r => ({ ...r, updated_at: at })),
                    attempt: [],
                    answer: [],
                },
            };
        await put("meta", { studentId: sid, graphs: [expected] }, `atomicTestBaselines:v1:${JSON.stringify(sid)}`);
        const r = await stageAtomicTestJournal(sid, rev, "update", { expected, desired });
        expect(await load()).toEqual(r);
        expect(r.operation.request.kind).toBe("update");
    });
});

describe("第35g1弾：操作記録の作成時刻（未接続）", () =>
{
    it("作成時刻を操作IDと同じ記録に固定し再読込で更新しない", async () =>
    {
        const clock = vi.spyOn(Date, "now").mockReturnValue(1800000000000);
        try
        {
            const r = await stage();
            expect(r.createdAtMs).toBe(1800000000000);
            clock.mockReturnValue(1800000000001);
            expect(await load()).toEqual(r);
            expect(await get("meta", mk())).toEqual(r);
        }
        finally
        {
            clock.mockRestore();
        }
    });
    it("作成時刻のない旧記録を新規作成へ変換しない", async () =>
    {
        const r = await stage();
        const { createdAtMs: _, ...legacy } = r;
        await put("meta", legacy, mk());
        await expect(load()).rejects.toThrow();
        await expect(stage()).rejects.toThrow();
        expect(await get("meta", mk())).toEqual(legacy);
        expect(await get("pendingUpdates", pk())).toEqual(pending());
    });
    it.each([0, -1, 1.5, NaN, Infinity, "1800000000000"])("不正な保存時刻を拒否し記録を上書きしない %#", async (value) =>
    {
        const r = await stage(),
            bad = { ...r, createdAtMs: value };
        await put("meta", bad, mk());
        await expect(load()).rejects.toThrow();
        await expect(stage()).rejects.toThrow();
        expect(await get("meta", mk())).toEqual(bad);
    });
});
