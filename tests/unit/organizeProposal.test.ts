// AI-04: AIノートまとめの提案全体の検証。実AI・Neon・HTTP通信は行わない。
import { afterEach, describe, expect, it, vi } from "vitest";
import { readOrganize } from "../../server/src/service/AiPrompts.js";
import { AiService } from "../../server/src/boundary/AiService.js";
import { ApiController } from "../../server/src/controller/ApiController.js";
import type { FrameType } from "../../src/types";

vi.mock("../../src/boundary/NeonAuthClient", () => ({
    neonAuthClient: { getAccessToken: vi.fn().mockResolvedValue("mock-token") },
}));
afterEach(() =>
{
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
});

const types: FrameType[] = ["summary", "word"];
const frames: { id: string; ft: FrameType }[] = [{ id: "frame-1", ft: "summary" }];
const summary = { ft: "summary", text: "要約" };
const word = { ft: "word", text: "", words: [{ term: "集合時刻", meaning: "12:30" }] };
const invalidEntries = [
    null,
    { ft: "formula", text: "選んでいない枠" },
    { ft: "toString", text: "未知の枠" },
    { ft: "summary", text: " " },
    { ft: "summary", text: 42 },
    { ft: "summary", text: "文章", words: [{ term: "用語", meaning: "意味" }] },
    { ft: "word", text: "", words: [] },
    {
        ft: "word",
        text: "",
        words: [
            { term: "用語", meaning: "意味" },
            { term: "欠落", meaning: "" },
        ],
    },
    { ft: "word", text: "余分な本文", words: word.words },
];
const reply = (proposals: unknown) => JSON.stringify({ proposals });
const parse = (proposals: unknown) => readOrganize(reply(proposals), types, frames);

function serviceOf(...replies: string[])
{
    const providers = replies.map((r, i) => ({
        name: `ai-${i}`,
        canAccept: () => true,
        send: vi.fn().mockResolvedValue(r),
    }));
    vi.spyOn(console, "warn").mockImplementation(() =>
    {});
    vi.spyOn(console, "log").mockImplementation(() =>
    {});
    return {
        providers,
        service: new AiService(providers, [{ name: "test", maxChars: 100000, providers: providers.map(p => p.name) }]),
    };
}

describe("AIノートまとめのサーバー側検証", () =>
{
    it("正常な同種提案を結合し、AIが指定したtargetIdは使用しない", () =>
    {
        expect(parse([{ ...summary, targetId: "wrong" }, word, { ...summary, text: "続き" }])).toEqual([
            { ft: "summary", text: "要約\n続き", targetId: "frame-1" },
            word,
        ]);
    });
    it("該当する内容なしの空配列を許容する", () => expect(parse([])).toEqual([]));
    it("配列でない応答を拒否する", () => expect(() => parse({})).toThrow("proposals"));
    it.each(invalidEntries.map(entry => ({ entry })))("正常な提案と混在する不正項目を全体ごと拒否する: $entry", ({
        entry,
    }) =>
    {
        expect(() => parse([summary, entry])).toThrow("提案形式が不正");
    });
    it("途中の不正項目を捨てて成功とせず、次のAIに切り替える", async () =>
    {
        const { providers, service } = serviceOf(reply([summary, invalidEntries[7]]), reply([summary, word]));
        const result = await service.send("まとめてください", r => readOrganize(r, types, frames));
        expect(result).toEqual([{ ...summary, targetId: "frame-1" }, word]);
        expect(providers.every(p => p.send.mock.calls.length === 1)).toBe(true);
    });
    it("すべてのAIが不正な提案を返した場合、503と利用回数返却処理になる", async () =>
    {
        const { service } = serviceOf(reply([summary, null]), reply([invalidEntries[7]]));
        const usage = {
            getRemaining: vi.fn().mockResolvedValue(20),
            reserve: vi.fn().mockResolvedValue({ useDate: "2026-11-29", remaining: 19 }),
            release: vi.fn().mockResolvedValue(undefined),
        };
        const controller = new ApiController({ verify: vi.fn().mockResolvedValue("student-1") }, usage, service);
        const res = { status: vi.fn(), json: vi.fn() };
        res.status.mockReturnValue(res);
        await controller.organize(
            { headers: { authorization: "Bearer mock-token" }, body: { text: "資料", frameTypes: types, frames } },
            res,
        );
        expect(usage.reserve).toHaveBeenCalledWith("student-1", 1);
        expect(usage.release).toHaveBeenCalledWith("student-1", "2026-11-29", 1);
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledOnce();
        expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({ error: expect.objectContaining({ code: "AI_UNAVAILABLE" }) }),
        );
    });
    it("継承プロパティ名を枠種類として受け付けず、予約もしない", async () =>
    {
        const { service, providers } = serviceOf(reply([summary]));
        const usage = { getRemaining: vi.fn(), reserve: vi.fn(), release: vi.fn() };
        const controller = new ApiController({ verify: vi.fn().mockResolvedValue("student-1") }, usage, service);
        const res = { status: vi.fn(), json: vi.fn() };
        res.status.mockReturnValue(res);
        await controller.organize({ headers: {}, body: { text: "資料", frameTypes: ["toString"], frames: [] } }, res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(usage.reserve).not.toHaveBeenCalled();
        expect(providers[0].send).not.toHaveBeenCalled();
    });
});

async function frontend(proposals: unknown)
{
    vi.stubEnv("DEV", false);
    vi.stubEnv("PROD", true);
    vi.stubEnv("VITE_API_URL", "https://example.invalid");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(reply(proposals), { status: 200 })));
    const ai = await import("../../src/services/ai");
    return ai.organize("資料", types, frames);
}
const targeted = { ...summary, targetId: "frame-1" };
describe("AIノートまとめのフロント側検証", () =>
{
    it("正常な提案だけをID付きで返す", async () =>
    {
        expect(await frontend([targeted, word])).toEqual([
            { ...targeted, id: expect.any(String) },
            { ...word, id: expect.any(String) },
        ]);
    });
    it("空配列を許容する", async () => expect(await frontend([])).toEqual([]));
    it.each([
        { entries: [targeted, null] },
        { entries: [targeted, invalidEntries[7]] },
        { entries: [{ ...targeted, targetId: "other-frame" }] },
        { entries: [summary] },
        { entries: [targeted, targeted] },
        { entries: [{ ...word, targetId: "frame-1" }] },
        { entries: {} },
    ])("HTTP 200でも不正な提案は画面に渡さない: $entries", async ({ entries }) =>
    {
        await expect(frontend(entries)).rejects.toMatchObject({ code: "AI_UNAVAILABLE" });
    });
});
