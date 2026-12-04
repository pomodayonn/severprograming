import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/boundary/NeonAuthClient", () => ({
    neonAuthClient: { getAccessToken: vi.fn().mockResolvedValue("mock-token") },
}));
afterEach(() =>
{
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
});
async function setup()
{
    vi.resetModules();
    vi.stubEnv("VITE_API_URL", "https://example.invalid");
    vi.stubGlobal("navigator", { onLine: true });
    return import("../../src/services/api");
}
describe("AI APIの応答安全性", () =>
{
    it("HTTP成功時に不正JSONを有効な応答にしない", async () =>
    {
        const { request } = await setup();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("invalid JSON", { status: 200 })));
        await expect(request("GET", "/api/remaining")).rejects.toMatchObject({ code: "AI_UNAVAILABLE" });
    });
    it("未知のエラーコードはHTTPステータスで判定する", async () =>
    {
        const { request } = await setup();
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(new Response(JSON.stringify({ error: { code: "constructor" } }), { status: 429 })),
        );
        await expect(request("GET", "/api/remaining")).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    });
    it("ヘッダー受信後も本文を待つ間はタイムアウトが有効", async () =>
    {
        const { request } = await setup();
        vi.useFakeTimers();
        let bodyStarted!: () => void;
        const started = new Promise<void>((resolve) =>
        {
            bodyStarted = resolve;
        });
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init: RequestInit) => ({
                ok: true,
                status: 200,
                json: () =>
                    new Promise((_, reject) =>
                    {
                        init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                        bodyStarted();
                    }),
            })),
        );
        const result = request("GET", "/api/remaining");
        const checked = expect(result).rejects.toMatchObject({ code: "TIMEOUT" });
        await started;
        await vi.advanceTimersByTimeAsync(250_000);
        await checked;
        expect(vi.getTimerCount()).toBe(0);
    });
    it("正常なJSON応答は返し、タイマーも解除する", async () =>
    {
        const { request } = await setup();
        vi.useFakeTimers();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ remaining: 19, limit: 20 }))));
        await expect(request("GET", "/api/remaining")).resolves.toEqual({ remaining: 19, limit: 20 });
        expect(vi.getTimerCount()).toBe(0);
    });
});
