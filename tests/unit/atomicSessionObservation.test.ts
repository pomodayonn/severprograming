import { afterEach, describe, expect, it, vi } from "vitest";
import {
    browserAtomicSessionObservation,
    runObservedAtomicSession,
    type AtomicSessionObservation,
} from "../../src/lib/atomicSessionObservation";
import type { AtomicTestReplayTransport } from "../../src/lib/atomicTestReplay";
const sid = "student-a",
    expected = { studentId: sid, sessionId: "session-a" };
const session = { ...expected, token: "synthetic-token" };
function setup()
{
    const auth = { getAtomicSyncSession: vi.fn(async (): Promise<typeof session | null> => ({ ...session })) };
    const rpc = { send: vi.fn(async () => ({})), readVerifiedSnapshot: vi.fn(async () => ({ raw: {}, tests: [] })) };
    let notify!: Parameters<AtomicSessionObservation["subscribe"]>[0];
    const cleanup = vi.fn();
    const source = {
        subscribe: vi.fn((fn: typeof notify) =>
        {
            notify = fn;
            return cleanup;
        }),
    };
    const run = (
        fn: (t: AtomicTestReplayTransport) => Promise<unknown>,
        sources: AtomicSessionObservation[] = [source],
    ) => runObservedAtomicSession(expected, auth, rpc, fn, sources);
    return { auth, rpc, source, cleanup, run, emit: (v: Parameters<typeof notify>[0]) => notify(v) };
}
afterEach(() =>
{
    vi.useRealTimers();
    vi.unstubAllGlobals();
});
describe("第35f3弾：認証観測と試行寿命（未接続）", () =>
{
    it("購読を初回認証より先に開始し、正常終了で解除する", async () =>
    {
        const s = setup();
        let saved!: AtomicTestReplayTransport;
        expect(
            await s.run(async (t) =>
            {
                saved = t;
                expect(t.invalidationSignal?.aborted).toBe(false);
                expect(s.source.subscribe.mock.invocationCallOrder[0]).toBeLessThan(
                    s.auth.getAtomicSyncSession.mock.invocationCallOrder[0],
                );
                return "acknowledged";
            }),
        ).toBe("acknowledged");
        expect(s.cleanup).toHaveBeenCalledOnce();
        expect(saved.invalidationSignal?.aborted).toBe(true);
        expect(await saved.getSession()).toBeNull();
    });
    it("同一世代の通知では中止しない", async () =>
    {
        const s = setup();
        expect(
            await s.run(async (t) =>
            {
                s.emit({ ...expected });
                expect(t.invalidationSignal?.aborted).toBe(false);
                return true;
            }),
        ).toBe(true);
    });
    it.each([
        null,
        { studentId: sid, sessionId: "session-b" },
        { studentId: "other", sessionId: "session-a" },
    ])("失効・世代変更・所有者変更を同期的に伝え復活しない %#", async (v) =>
    {
        const s = setup();
        await s.run(async (t) =>
        {
            s.emit(v);
            expect(t.invalidationSignal?.aborted).toBe(true);
            s.emit(expected);
            expect(await t.getSession()).toBeNull();
            return false;
        });
        expect(s.cleanup).toHaveBeenCalledOnce();
    });
    it("購読開始中の失効では初回認証も実行しない", async () =>
    {
        const s = setup(),
            fn = vi.fn();
        s.source.subscribe.mockImplementationOnce((cb) =>
        {
            cb(null);
            return s.cleanup;
        });
        expect(await s.run(fn)).toBe(false);
        expect(fn).not.toHaveBeenCalled();
        expect(s.auth.getAtomicSyncSession).not.toHaveBeenCalled();
        expect(s.cleanup).toHaveBeenCalledOnce();
    });
    it("購読設定失敗では先行購読を解除し実行しない", async () =>
    {
        const s = setup(),
            fn = vi.fn();
        expect(
            await s.run(fn, [
                s.source,
                {
                    subscribe()
                    {
                        throw new Error("source");
                    },
                },
            ]),
        ).toBe(false);
        expect(fn).not.toHaveBeenCalled();
        expect(s.cleanup).toHaveBeenCalledOnce();
    });
    it("購読源が空なら実行しない", async () =>
    {
        const s = setup(),
            fn = vi.fn();
        expect(await s.run(fn, [])).toBe(false);
        expect(fn).not.toHaveBeenCalled();
    });
    it("初回認証欠落では実行せず購読解除する", async () =>
    {
        const s = setup(),
            fn = vi.fn();
        s.auth.getAtomicSyncSession.mockResolvedValueOnce(null);
        expect(await s.run(fn)).toBe(false);
        expect(fn).not.toHaveBeenCalled();
        expect(s.cleanup).toHaveBeenCalledOnce();
    });
    it("定期照合で世代変更を検知しタイマーを停止する", async () =>
    {
        vi.useFakeTimers();
        const s = setup();
        await s.run(async (t) =>
        {
            s.auth.getAtomicSyncSession.mockResolvedValue({ ...session, sessionId: "session-b" });
            await vi.advanceTimersByTimeAsync(5000);
            expect(t.invalidationSignal?.aborted).toBe(true);
            expect(vi.getTimerCount()).toBe(0);
            return false;
        });
        expect(s.cleanup).toHaveBeenCalledOnce();
    });
    it("定期照合の多重実行を避け、終了後の遅延応答で再開しない", async () =>
    {
        vi.useFakeTimers();
        const s = setup();
        let release!: (value: typeof session) => void;
        await s.run(async () =>
        {
            s.auth.getAtomicSyncSession.mockImplementationOnce(
                () =>
                    new Promise((r) =>
                    {
                        release = r;
                    }),
            );
            await vi.advanceTimersByTimeAsync(15000);
            expect(s.auth.getAtomicSyncSession).toHaveBeenCalledTimes(2);
            return true;
        });
        release(session);
        await vi.advanceTimersByTimeAsync(15000);
        expect(s.auth.getAtomicSyncSession).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });
    it("処理例外でも購読・タイマーを解除する", async () =>
    {
        vi.useFakeTimers();
        const s = setup();
        await expect(
            s.run(async () =>
            {
                throw new Error("network");
            }),
        ).rejects.toThrow("network");
        expect(s.cleanup).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });
    it("解除例外で確定済み結果を覆さない", async () =>
    {
        const s = setup();
        s.cleanup.mockImplementationOnce(() =>
        {
            throw new Error("cleanup");
        });
        expect(await s.run(async () => "acknowledged")).toBe("acknowledged");
    });
});
describe("ブラウザ観測源", () =>
{
    function browser(state = "visible", online = true)
    {
        const w = new EventTarget(),
            d = Object.assign(new EventTarget(), { visibilityState: state });
        vi.stubGlobal("window", w);
        vi.stubGlobal("document", d);
        vi.stubGlobal("navigator", { onLine: online });
        return { w, d };
    }
    it("ページ離脱・オフライン・storage・表示変化を通知し解除後は通知しない", () =>
    {
        const { w, d } = browser(),
            fn = vi.fn();
        const cleanup = browserAtomicSessionObservation().subscribe(fn);
        for (const event of ["pagehide", "offline", "storage"])
        {
            w.dispatchEvent(new Event(event));
        }
        d.dispatchEvent(new Event("visibilitychange"));
        expect(fn.mock.calls).toEqual([[null], [null], [null], [null]]);
        cleanup();
        w.dispatchEvent(new Event("offline"));
        d.dispatchEvent(new Event("visibilitychange"));
        expect(fn).toHaveBeenCalledTimes(4);
    });
    it.each([
        ["hidden", true],
        ["visible", false],
    ] as const)("開始時に表示・通信状態が不明なら通知する %#", (state, online) =>
    {
        browser(state, online);
        const fn = vi.fn(),
            cleanup = browserAtomicSessionObservation().subscribe(fn);
        expect(fn).toHaveBeenCalledWith(null);
        cleanup();
    });
});
