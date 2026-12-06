import { afterEach, describe, expect, it, vi } from "vitest";
import { createAtomicHttpRpc } from "../../src/lib/atomicRpcHttp";
import { atomicSnapshotTables } from "../../src/lib/atomicSnapshot";
import { prepareAtomicTestOperation } from "../../src/lib/atomicTestOperation";
const sid = "student-a",
    at = "2026-11-30T00:00:00.123456Z";
const session = { studentId: sid, sessionId: "generation-a", token: "synthetic-token" };
const base = "https://example.invalid/rest/v1";
const fixture = () =>
{
    const tables = Object.fromEntries(atomicSnapshotTables.map(t => [t, [] as Record<string, unknown>[]]));
    const own = { student_id: sid, updated_at: at };
    tables.subject.push({ ...own, subject_id: "s1", subject_name: "S", created_at: at });
    tables.learning_item.push({ ...own, item_id: "i1", subject_id: "s1", item_name: "I", created_at: at });
    tables.note.push({ ...own, note_id: "n1", item_id: "i1", last_saved_at: null });
    tables.note_part.push({
        ...own,
        part_id: "p1",
        note_id: "n1",
        part_type: "TEXT",
        frame_type: null,
        shape: null,
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        color: null,
        text: "text",
        heading_level: 0,
        style: "",
    });
    tables.word.push({ ...own, word_id: "w1", part_id: "p1", term: "t", meaning: "m" });
    tables.test.push({
        ...own,
        test_id: "t1",
        item_id: "i1",
        test_type: "ESSAY",
        question_count: 1,
        created_at: at,
        last_taken_at: at,
    });
    tables.question.push({
        ...own,
        question_id: "q1",
        test_id: "t1",
        number: 1,
        question_text: "Q",
        model_answer: "A",
        explanation: null,
    });
    tables.attempt.push({ ...own, attempt_id: "a1", test_id: "t1", attempt_no: 1, taken_at: at });
    tables.answer.push({
        ...own,
        answer_id: "r1",
        attempt_id: "a1",
        question_id: "q1",
        student_answer: "A",
        correct: null,
        answered_at: at,
    });
    return { version: 1, tables };
};
const createRequest = () =>
    prepareAtomicTestOperation(sid, {
        version: 1,
        operationId: "a".repeat(32),
        kind: "create",
        body: {
            version: 1,
            tables: Object.fromEntries(
                ["test", "question", "attempt", "answer"].map(t => [
                    t,
                    fixture().tables[t].map(({ student_id: _, updated_at: __, ...r }) => r),
                ]),
            ),
        },
    }).request;
const updateRequest = () =>
{
    const req = createRequest();
    return prepareAtomicTestOperation(sid, {
        ...req,
        kind: "update",
        body: {
            expected: {
                version: 1,
                tables: Object.fromEntries(
                    ["test", "question", "attempt", "answer"].map(t => [
                        t,
                        fixture().tables[t].map(({ student_id: _, ...r }) => r),
                    ]),
                ),
            },
            desired: req.body,
        },
    }).request;
};
const receipt = (r = createRequest()) => ({
    version: 1,
    operationId: r.operationId,
    kind: r.kind,
    testId: "t1",
    status: r.kind === "create" ? "created" : "updated",
});
const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
function setup()
{
    const fetcher = vi.fn<typeof fetch>();
    const rpc = createAtomicHttpRpc(base + "/", fetcher);
    const ctl = new AbortController();
    return {
        fetcher,
        rpc,
        ctl,
        send: (r = createRequest()) => rpc.send(r, session, ctl.signal),
        lookup: (r = createRequest()) => rpc.lookupReceipt(r, session, ctl.signal),
        read: () => rpc.readVerifiedSnapshot(session, ctl.signal),
    };
}
afterEach(() =>
{
    vi.useRealTimers();
    vi.restoreAllMocks();
});
describe("第35h弾：認証済みRPC HTTP境界（未接続）", () =>
{
    it("createの固定パス・引数・JWT・通信設定を守る", async () =>
    {
        const s = setup(),
            r = createRequest();
        s.fetcher.mockResolvedValueOnce(json(receipt(r)));
        expect(await s.send(r)).toEqual(receipt(r));
        expect(s.fetcher).toHaveBeenCalledWith(
            base + "/rpc/sync_test_operation_v1",
            expect.objectContaining({
                method: "POST",
                headers: {
                    "Authorization": "Bearer synthetic-token",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                body: JSON.stringify({ request: r }),
                redirect: "error",
                credentials: "omit",
                cache: "no-store",
                referrerPolicy: "no-referrer",
                signal: expect.any(AbortSignal),
            }),
        );
    });
    it("リダイレクト・部分応答ヘッダ・異なる応答URLを拒否する", async () =>
    {
        const wrong = json(receipt());
        Object.defineProperty(wrong, "url", { value: "https://other.invalid/rpc" });
        for (const response of [
            Response.redirect("https://other.invalid"),
            new Response(JSON.stringify(receipt()), {
                headers: { "content-type": "application/json", "content-range": "0-0/1" },
            }),
            wrong,
        ])
        {
            const s = setup();
            s.fetcher.mockResolvedValueOnce(response);
            await expect(s.send()).rejects.toThrow();
            expect(s.fetcher).toHaveBeenCalledOnce();
        }
    });
    it("過大な宣言サイズと不正UTF-8を拒否する", async () =>
    {
        for (const response of [
            new Response("null", { headers: { "content-type": "application/json", "content-length": "65537" } }),
            new Response(new Uint8Array([0xff]), { headers: { "content-type": "application/json" } }),
        ])
        {
            const s = setup();
            s.fetcher.mockResolvedValueOnce(response);
            await expect(s.lookup()).rejects.toThrow();
        }
    });
    it("updateも完全基準と要求を変えずに送る", async () =>
    {
        const s = setup(),
            r = updateRequest();
        s.fetcher.mockResolvedValueOnce(json(receipt(r)));
        expect(await s.send(r)).toEqual(receipt(r));
        expect(JSON.parse(s.fetcher.mock.calls[0][1]!.body as string)).toEqual({ request: r });
    });
    it("照会は専用RPCだけを呼びnullを保留用に返す", async () =>
    {
        const s = setup(),
            r = createRequest();
        s.fetcher.mockResolvedValueOnce(json(null));
        expect(await s.lookup(r)).toBeNull();
        expect(s.fetcher).toHaveBeenCalledOnce();
        expect(s.fetcher.mock.calls[0][0]).toBe(base + "/rpc/sync_test_operation_receipt_v1");
        expect(JSON.parse(s.fetcher.mock.calls[0][1]!.body as string)).toEqual({ request: r });
    });
    it("照会の一致したreceiptを返す", async () =>
    {
        const s = setup();
        s.fetcher.mockResolvedValueOnce(json(receipt()));
        expect(await s.lookup()).toEqual(receipt());
    });
    it("一括受信は全10表原本とマイクロ秒を保存したBeanを返す", async () =>
    {
        const s = setup(),
            raw = fixture();
        s.fetcher.mockResolvedValueOnce(json(raw));
        const v = await s.read();
        expect(v.raw).toEqual(raw);
        expect(v.tests).toMatchObject([
            {
                studentId: sid,
                testId: "t1",
                createdAt: at,
                questions: [{ questionId: "q1", updatedAt: at }],
                attempts: [{ attemptId: "a1", answers: [{ answerId: "r1", correct: null, answeredAt: at }] }],
            },
        ]);
        expect(s.fetcher).toHaveBeenCalledOnce();
        expect(s.fetcher.mock.calls[0][0]).toBe(base + "/rpc/sync_read_snapshot_v1");
        expect(s.fetcher.mock.calls[0][1]!.body).toBe("{}");
    });
    it("全表が正当に空の応答を許容する", async () =>
    {
        const s = setup(),
            raw = { version: 1, tables: Object.fromEntries(atomicSnapshotTables.map(t => [t, []])) };
        s.fetcher.mockResolvedValueOnce(json(raw));
        expect(await s.read()).toEqual({ raw, tests: [] });
    });
    it.each([
        "http://example.invalid",
        "https://user:pass@example.invalid",
        "https://example.invalid?x=1",
        "https://example.invalid#fragment",
        "/rest/v1",
    ])("不正なData API URLを拒否 %s", (url) =>
    {
        const f = vi.fn<typeof fetch>();
        expect(() => createAtomicHttpRpc(url, f)).toThrow();
        expect(f).not.toHaveBeenCalled();
    });
    it.each([401, 403, 404, 409, 429, 500, 206])("HTTP %sを成功・不存在に変換せず再試行しない", async (status) =>
    {
        const s = setup();
        s.fetcher.mockResolvedValueOnce(json({ message: "secret-body" }, status));
        await expect(s.lookup()).rejects.toThrow("端末の変更は保持");
        expect(s.fetcher).toHaveBeenCalledOnce();
    });
    it.each([null, [], { ...receipt(), operationId: "b".repeat(32) }])("不正な書込みreceiptを拒否 %#", async (bad) =>
    {
        const s = setup();
        s.fetcher.mockResolvedValueOnce(json(bad));
        await expect(s.send()).rejects.toThrow();
        expect(s.fetcher).toHaveBeenCalledOnce();
    });
    it("HTML・空本文・破損JSONを拒否する", async () =>
    {
        for (const response of [
            new Response("<html>bad</html>", { headers: { "content-type": "text/html" } }),
            new Response(null, { status: 204 }),
            new Response("{", { headers: { "content-type": "application/json" } }),
        ])
        {
            const s = setup();
            s.fetcher.mockResolvedValueOnce(response);
            await expect(s.lookup()).rejects.toThrow();
            expect(s.fetcher).toHaveBeenCalledOnce();
        }
    });
    it("不正な要求・認証情報・失効済み信号では通信しない", async () =>
    {
        const s = setup();
        await expect(s.send({ ...createRequest(), operationId: "bad" })).rejects.toThrow();
        await expect(s.rpc.send(createRequest(), { ...session, token: "bad\r\nheader" }, s.ctl.signal)).rejects.toThrow();
        s.ctl.abort();
        await expect(s.send()).rejects.toThrow();
        expect(s.fetcher).not.toHaveBeenCalled();
    });
    it("ネットワーク例外の秘密情報を返さず再送しない", async () =>
    {
        const s = setup();
        s.fetcher.mockRejectedValueOnce(new Error("secret-token"));
        await expect(s.send()).rejects.toThrow(/^一括同期の通信または応答を確認できません。端末の変更は保持されています$/);
        expect(s.fetcher).toHaveBeenCalledOnce();
    });
    it("認証失効で通信を中断し遅い応答を成功にしない", async () =>
    {
        const s = setup();
        let finish!: (r: Response) => void;
        s.fetcher.mockImplementationOnce(
            () =>
                new Promise<Response>((resolve) =>
                {
                    finish = resolve;
                }),
        );
        const promise = s.send();
        const rejected = expect(promise).rejects.toThrow();
        s.ctl.abort();
        await rejected;
        expect(s.fetcher.mock.calls[0][1]!.signal!.aborted).toBe(true);
        finish(json(receipt()));
        expect(s.fetcher).toHaveBeenCalledOnce();
    });
    it("本文読取中も60秒のタイムアウトを維持する", async () =>
    {
        vi.useFakeTimers();
        const s = setup();
        const stream = new ReadableStream<Uint8Array>({ start()
        {} });
        s.fetcher.mockResolvedValueOnce(new Response(stream, { headers: { "content-type": "application/json" } }));
        const p = s.lookup();
        const rejected = expect(p).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(60000);
        await rejected;
        expect(s.fetcher.mock.calls[0][1]!.signal!.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
    it("過大receiptの本文を拒否する", async () =>
    {
        const s = setup();
        s.fetcher.mockResolvedValueOnce(json("x".repeat(65536)));
        await expect(s.lookup()).rejects.toThrow();
    });
    it("別所有者・欠落表・重複PK・孤立行・不正な列・交差参照を拒否する", async () =>
    {
        for (const mutate of [
            (r: ReturnType<typeof fixture>) =>
            {
                r.tables.word[0].student_id = "other";
            },
            (r: ReturnType<typeof fixture>) =>
            {
                delete r.tables.word;
            },
            (r: ReturnType<typeof fixture>) =>
            {
                r.tables.note.push({ ...r.tables.note[0] });
            },
            (r: ReturnType<typeof fixture>) =>
            {
                r.tables.word[0].part_id = "missing";
            },
            (r: ReturnType<typeof fixture>) =>
            {
                delete r.tables.note_part[0].style;
            },
            (r: ReturnType<typeof fixture>) =>
            {
                r.tables.answer[0].question_id = "missing";
            },
            (r: ReturnType<typeof fixture>) =>
            {
                r.tables.question[0].explanation = 42;
            },
            (r: ReturnType<typeof fixture>) =>
            {
                r.tables.test[0].question_count = "1";
            },
        ])
        {
            const s = setup(),
                raw = fixture();
            mutate(raw);
            s.fetcher.mockResolvedValueOnce(json(raw));
            await expect(s.read()).rejects.toThrow();
            expect(s.fetcher).toHaveBeenCalledOnce();
        }
    });
});
