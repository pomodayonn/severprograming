import { describe, expect, it } from "vitest";
import { restoreRoute } from "../../src/lib/routeResume";
import { Subject } from "../../src/beans/Subject";
import { LearningItem } from "../../src/beans/LearningItem";
import { Test } from "../../src/beans/Test";
import { Material } from "../../src/beans/Material";

const sid = "student-a";
const data = {
    subjects: [new Subject({ subjectId: "s1", studentId: sid }), new Subject({ subjectId: "s2", studentId: "other" })],
    items: [new LearningItem({ itemId: "i1", subjectId: "s1", studentId: sid })],
    tests: [new Test({ testId: "t1", itemId: "i1", studentId: sid })],
    materials: [new Material({ materialId: "m1", itemId: "i1", studentId: sid })],
};
const base = { subjectId: "s1", itemId: "i1" };
const restore = (r: unknown, owner = sid) => restoreRoute(JSON.stringify(r), owner, data);
describe("画面位置の安全な復元", () =>
{
    it("学習画面を復元する", () => expect(restore({ s: "G004", ...base })).toEqual({ s: "G004", ...base }));
    it("受験結果を閲覧モードで復元する", () =>
        expect(restore({ s: "G010", ...base, testId: "t1", mode: "new" })).toEqual({
            s: "G010",
            ...base,
            testId: "t1",
            mode: "list",
        }));
    it("テスト一覧を復元する", () => expect(restore({ s: "G011", ...base })).toEqual({ s: "G011", ...base }));
    it("本人の資料閲覧を復元する", () =>
        expect(restore({ s: "G005", ...base, materialId: "m1" })).toEqual({ s: "G005", ...base, materialId: "m1" }));
    it("他の所有者の科目や前のアカウントの画面を復元しない", () =>
    {
        expect(restore({ s: "G004", subjectId: "s2" })).toEqual({ s: "G003" });
        expect(restore({ s: "G010", ...base, testId: "t1" }, "other")).toEqual({ s: "G003" });
    });
    it("存在しないテストは一覧へ戻す", () =>
        expect(restore({ s: "G010", ...base, testId: "missing" })).toEqual({ s: "G011", ...base }));
    it("受験・編集中の入力を復元済みと扱わない", () =>
    {
        expect(restore({ s: "G009", ...base, testId: "t1" })).toEqual({ s: "G011", ...base });
        expect(restore({ s: "G008", ...base })).toEqual({ s: "G004", ...base });
    });
    it("不正な保存値を無視する", () =>
    {
        expect(restoreRoute("{", sid, data)).toEqual({ s: "G003" });
        expect(restore({ s: "G999", ...base })).toEqual({ s: "G003" });
    });
});
