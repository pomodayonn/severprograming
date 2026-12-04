// 単体テスト：nodeLabel（関連図の丸の中に書く名前）
// 丸からはみ出さないように、4文字ずつ2行までにして、入らない分は「…」にする。11/26：5〜8文字は半分で分けて、2行の長さをそろえる
import { describe, expect, it } from "vitest";
import { nodeLabel } from "../../src/lib/logic";

describe("nodeLabel：関連図の丸の中の名前", () =>
{
    it("4文字までは1行のまま", () => expect(nodeLabel("光合成")).toEqual(["光合成"]));
    it("ちょうど4文字も1行", () => expect(nodeLabel("細胞分裂")).toEqual(["細胞分裂"]));
    it("5〜8文字は半分で2行に分ける", () => expect(nodeLabel("植物のつくり")).toEqual(["植物の", "つくり"]));
    it("5文字は3文字と2文字", () => expect(nodeLabel("勾配降下法")).toEqual(["勾配降", "下法"]));
    it("7文字は4文字と3文字", () => expect(nodeLabel("一二三四五六七")).toEqual(["一二三四", "五六七"]));
    it("ちょうど8文字は「…」を付けない", () => expect(nodeLabel("一二三四五六七八")).toEqual(["一二三四", "五六七八"]));
    it("9文字以上は2行目を3文字と「…」にする", () =>
        expect(nodeLabel("一二三四五六七八九")).toEqual(["一二三四", "五六七…"]));
    it("絵文字も1文字として数える（途中で切れない）", () =>
        expect(nodeLabel("🌱🌱🌱🌱🌱")).toEqual(["🌱🌱🌱", "🌱🌱"]));
});
