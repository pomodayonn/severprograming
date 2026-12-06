import { afterEach, describe, expect, it, vi } from "vitest";
import { SYNC_EXCLUSIVE_LOCK, withSyncExclusive } from "../../src/lib/syncExclusive";

function simulateLocks()
{
    let held = false;
    const request = vi.fn(
        async (
            name: string,
            _options: unknown,
            callback: (lock: { name: string; mode: string } | null) => Promise<unknown>,
        ) =>
        {
            if (held)
            {
                return callback(null);
            }
            held = true;
            try
            {
                return await callback({ name, mode: "exclusive" });
            }
            finally
            {
                held = false;
            }
        },
    );
    vi.stubGlobal("navigator", { locks: { request } });
    return { request, held: () => held };
}
afterEach(() =>
{
    vi.unstubAllGlobals();
});

describe("同一オリジン同期の共通排他", () =>
{
    it("旧経路と新経路は固定名の排他ロックを要求する", async () =>
    {
        const fake = simulateLocks(),
            run = vi.fn(async () => "ok");
        expect(await withSyncExclusive(run, false)).toBe("ok");
        expect(await withSyncExclusive(run)).toBe("ok");
        expect(fake.request).toHaveBeenCalledTimes(2);
        for (const [name, options] of fake.request.mock.calls)
        {
            expect(name).toBe(SYNC_EXCLUSIVE_LOCK);
            expect(options).toEqual({ mode: "exclusive", ifAvailable: true });
        }
    });
    it("通信と確定が終わるまで他の同期を拒否する", async () =>
    {
        const fake = simulateLocks();
        let release!: () => void, started!: () => void;
        const gate = new Promise<void>((r) =>
        {
            release = r;
        });
        const ready = new Promise<void>((r) =>
        {
            started = r;
        });
        const first = withSyncExclusive(async () =>
        {
            started();
            await gate;
            expect(fake.held()).toBe(true);
            return "ack";
        }, false);
        const second = vi.fn(async () => "wrong");
        try
        {
            await ready;
            await expect(withSyncExclusive(second)).rejects.toThrow("保留");
            expect(second).not.toHaveBeenCalled();
        }
        finally
        {
            release();
            await first;
        }
        expect(fake.held()).toBe(false);
        expect(await withSyncExclusive(second)).toBe("wrong");
    });
    it("新経路の実行中も旧経路を開始しない", async () =>
    {
        simulateLocks();
        const old = vi.fn(async () =>
        {});
        await withSyncExclusive(async () =>
        {
            await expect(withSyncExclusive(old, false)).rejects.toThrow("保留");
        });
        expect(old).not.toHaveBeenCalled();
    });
    it("処理の例外で解放し次回実行できる", async () =>
    {
        const fake = simulateLocks();
        await expect(
            withSyncExclusive(async () =>
            {
                throw new Error("network");
            }),
        ).rejects.toThrow("network");
        expect(fake.held()).toBe(false);
        expect(await withSyncExclusive(async () => 42)).toBe(42);
    });
    it("Web Locksがない環境の新経路は通信しない", async () =>
    {
        vi.stubGlobal("navigator", {});
        const run = vi.fn(async () => 1);
        await expect(withSyncExclusive(run)).rejects.toThrow("利用できません");
        expect(run).not.toHaveBeenCalled();
    });
    it("未対応環境では旧経路だけ従来動作を維持する", async () =>
    {
        vi.stubGlobal("navigator", undefined);
        const run = vi.fn(async () => 1);
        expect(await withSyncExclusive(run, false)).toBe(1);
        expect(run).toHaveBeenCalledOnce();
    });
    it("取得自体が失敗した場合は旧経路でも迂回しない", async () =>
    {
        const request = vi.fn(async () =>
        {
            throw new Error("lock failed");
        });
        vi.stubGlobal("navigator", { locks: { request } });
        const run = vi.fn(async () => 1);
        await expect(withSyncExclusive(run, false)).rejects.toThrow("lock failed");
        expect(run).not.toHaveBeenCalled();
    });
    it("処理の例外を旧経路への再実行に変換しない", async () =>
    {
        simulateLocks();
        const run = vi.fn(async () =>
        {
            throw new Error("ack failed");
        });
        await expect(withSyncExclusive(run, false)).rejects.toThrow("ack failed");
        expect(run).toHaveBeenCalledOnce();
    });
});
