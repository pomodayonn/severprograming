// 単体テスト：uiScale（画面の広さから、画面全体の表示の倍率を決める）11/26
import { describe, expect, it } from "vitest";
import { uiScale } from "../../src/lib/logic";

describe("uiScale：画面の広さに合わせた表示の倍率", () =>
{
    it("ふつうのノートPC（1440×790、Mac の 13〜14インチなど）は 1", () => expect(uiScale(1440, 790)).toBe(1));
    it("Windows の 125% 表示（1536×750）は 1", () => expect(uiScale(1536, 750)).toBe(1));
    it("低い画面（1366×657、Windows の 1366×768）は 0.9", () => expect(uiScale(1366, 657)).toBe(0.9));
    it("せまい画面（1100×800）は 0.9", () => expect(uiScale(1100, 800)).toBe(0.9));
    it("フルHD のモニター（1920×950）は 1.15", () => expect(uiScale(1920, 950)).toBe(1.15));
    it("2560×1300（27インチなど）は 1.3", () => expect(uiScale(2560, 1300)).toBe(1.3));
    it("幅が広くても低い画面（2560×800）は大きくしない", () => expect(uiScale(2560, 800)).toBe(1));
    it("境目：1200×700 は 1、1199×700 は 0.9", () =>
    {
        expect(uiScale(1200, 700)).toBe(1);
        expect(uiScale(1199, 700)).toBe(0.9);
    });
    it("境目：1800×880 は 1.15、1800×879 は 1", () =>
    {
        expect(uiScale(1800, 880)).toBe(1.15);
        expect(uiScale(1800, 879)).toBe(1);
    });
    it("スマホの幅（900px 以下）は 1 のまま", () => expect(uiScale(800, 600)).toBe(1));
});
