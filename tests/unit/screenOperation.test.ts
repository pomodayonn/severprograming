import { describe, expect, it } from "vitest";
import { createOperationGate } from "../../src/lib/screenOperation";

describe("画面処理の排他と寿命", () =>
{
    it("画面がマウントされる前は実行しない", () =>
    {
        expect(createOperationGate().begin()).toBeNull();
    });
    it("同一イベントループでも二重実行を拒否する", () =>
    {
        const gate = createOperationGate();
        gate.activate();
        const token = gate.begin()!;
        expect(gate.active(token)).toBe(true);
        expect(gate.begin()).toBeNull();
        expect(gate.finish(token)).toBe(true);
        expect(gate.begin()).not.toBeNull();
    });
    it("以前の処理は新しい処理を解除しない", () =>
    {
        const gate = createOperationGate();
        gate.activate();
        const old = gate.begin()!;
        gate.finish(old);
        const current = gate.begin()!;
        expect(gate.finish(old)).toBe(false);
        expect(gate.active(current)).toBe(true);
        expect(gate.begin()).toBeNull();
    });
    it("画面破棄後は古い応答を採用しない", () =>
    {
        const gate = createOperationGate();
        gate.activate();
        const old = gate.begin()!;
        gate.deactivate();
        expect(gate.active(old)).toBe(false);
        expect(gate.finish(old)).toBe(false);
        expect(gate.begin()).toBeNull();
    });
    it("再活性化でも古い応答を採用しない", () =>
    {
        const gate = createOperationGate();
        gate.activate();
        const old = gate.begin()!;
        gate.deactivate();
        gate.activate();
        const current = gate.begin()!;
        expect(gate.active(old)).toBe(false);
        expect(gate.finish(old)).toBe(false);
        expect(gate.active(current)).toBe(true);
    });
});
