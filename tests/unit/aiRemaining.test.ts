import { describe, expect, it, vi } from "vitest";
import {
    aiRemainingText,
    createAiRemainingReader,
    readAiRemaining,
    type AiRemainingState,
} from "../../src/lib/aiRemaining";

function deferred<T>()
{
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) =>
    {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}
function setup()
{
    const load = vi.fn<() => Promise<unknown>>();
    const states: AiRemainingState[] = [];
    const reader = createAiRemainingReader(
        load,
        s => states.push(s),
        e => String(e),
    );
    return { load, states, reader };
}
describe("AI利用回数の取得", () =>
{
    it("0回を有効な値として扱い、上限もサーバー応答に従う", () =>
    {
        expect(readAiRemaining({ remaining: 0, limit: 30 })).toEqual({ remaining: 0, limit: 30 });
        expect(aiRemainingText({ status: "ready", quota: { remaining: 0, limit: 30 } })).toBe("残り 0 / 30 回");
    });
    it("不正な形式・範囲を拒否する", () =>
    {
        for (const value of [
            null,
            [],
            {},
            { remaining: "1", limit: 20 },
            { remaining: -1, limit: 20 },
            { remaining: 21, limit: 20 },
            { remaining: 0.5, limit: 20 },
            { remaining: NaN, limit: 20 },
            { remaining: 1, limit: Infinity },
            { remaining: 0, limit: 0 },
        ])
        {
            expect(readAiRemaining(value)).toBeNull();
        }
    });
    it("取得中・失敗・正常を区別する", async () =>
    {
        const { load, states, reader } = setup();
        load.mockRejectedValueOnce("通信失敗").mockResolvedValueOnce({ remaining: 5, limit: 20 });
        await reader.refresh();
        expect(states).toEqual([{ status: "loading" }, { status: "error", message: "通信失敗" }]);
        expect(aiRemainingText(states[1])).not.toBe(aiRemainingText(states[0]));
        await reader.refresh();
        expect(states[states.length - 1]).toEqual({ status: "ready", quota: { remaining: 5, limit: 20 } });
    });
    it("不正な成功応答を回数として表示しない", async () =>
    {
        const { load, states, reader } = setup();
        load.mockResolvedValue({ remaining: -1, limit: 20 });
        await reader.refresh();
        expect(states[states.length - 1]?.status).toBe("error");
    });
    it("古い成功応答が新しい残数を上書きしない", async () =>
    {
        const { load, states, reader } = setup();
        const slow = deferred<unknown>();
        load.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ remaining: 3, limit: 20 });
        const first = reader.refresh();
        await reader.refresh();
        slow.resolve({ remaining: 20, limit: 20 });
        await first;
        expect(states[states.length - 1]).toEqual({ status: "ready", quota: { remaining: 3, limit: 20 } });
        expect(states).toHaveLength(3);
    });
    it("古い通信失敗が新しい成功応答を上書きしない", async () =>
    {
        const { load, states, reader } = setup();
        const slow = deferred<unknown>();
        load.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ remaining: 4, limit: 20 });
        const first = reader.refresh();
        await reader.refresh();
        slow.reject("古い失敗");
        await first;
        expect(states[states.length - 1]).toEqual({ status: "ready", quota: { remaining: 4, limit: 20 } });
    });
    it("画面破棄で取得を無効にすると遅延応答を反映しない", async () =>
    {
        const { load, states, reader } = setup();
        const slow = deferred<unknown>();
        load.mockReturnValueOnce(slow.promise);
        const first = reader.refresh();
        reader.invalidate();
        slow.resolve({ remaining: 7, limit: 20 });
        await first;
        expect(states).toEqual([{ status: "loading" }]);
    });
});
