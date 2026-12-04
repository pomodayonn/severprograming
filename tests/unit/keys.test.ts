// 単体テスト：mod・redoKey・isMacLike（11/26）
// 画面に出すショートカットの名前を、Mac と Windows で出し分ける
import { describe, expect, it } from "vitest";
import { isMacLike, mod, redoKey } from "../../src/lib/keys";

describe("isMacLike：Mac かどうか", () => {
    it("MacIntel は Mac", () => expect(isMacLike("MacIntel")).toBe(true));
    it("macOS（userAgentData）は Mac", () => expect(isMacLike("macOS")).toBe(true));
    it("Win32 は Mac ではない", () => expect(isMacLike("Win32")).toBe(false));
    it("Windows も Mac ではない", () => expect(isMacLike("Windows")).toBe(false));
});

describe("mod：Ctrl（⌘）と組み合わせるキーの名前", () => {
    it("Windows は Ctrl＋S", () => expect(mod("S", false)).toBe("Ctrl＋S"));
    it("Mac は ⌘S", () => expect(mod("S", true)).toBe("⌘S"));
    it("Enter も同じ形", () => expect(mod("Enter", true)).toBe("⌘Enter"));
});

describe("redoKey：やり直すキーの名前", () => {
    it("Windows は Ctrl＋Y", () => expect(redoKey(false)).toBe("Ctrl＋Y"));
    it("Mac は ⌘⇧Z", () => expect(redoKey(true)).toBe("⌘⇧Z"));
});
