// R6: 単語テストの重複・曖昧な出題と選択肢。実DB・実AIは使用しない。
import { describe, expect, it, vi } from "vitest";
import { wordQuestions, wordChoices } from "../../src/lib/wordTest";
import { norm } from "../../src/lib/logic";
import { TestType } from "../../src/enums/TestType";
import { Word } from "../../src/beans/Word";
import { Test } from "../../src/beans/Test";
import { TestManager } from "../../src/managers/TestManager";
import type { TestDAO } from "../../src/dao/TestDAO";
vi.mock("../../src/services/ai", () => ({ explain: vi.fn(), regenerateQuestion: vi.fn(), makeEssay: vi.fn() }));
const M = TestType.MEANING_TO_TERM,
    T = TestType.TERM_TO_MEANING;
const word = (term: string, meaning: string, studentId = "student-1") => new Word({ term, meaning, studentId });

describe("単語テストの出題候補", () =>
{
    it("意味→用語の正常な単語を出題する", () =>
    {
        expect(wordQuestions([word("HTTP", "通信規約")], M)).toEqual([{ questionText: "通信規約", modelAnswer: "HTTP" }]);
    });
    it("用語→意味では向きが逆になる", () =>
    {
        expect(wordQuestions([word("HTTP", "通信規約")], T)).toEqual([{ questionText: "HTTP", modelAnswer: "通信規約" }]);
    });
    it("同じ単語が複数枠にあっても重複出題しない", () =>
    {
        expect(wordQuestions([word("HTTP", "通信規約"), word("HTTP", "通信規約")], M)).toHaveLength(1);
    });
    it("自動採点上等価な正解は同一候補として扱う", () =>
    {
        expect(wordQuestions([word("HTTP", "通信規約"), word("ｈｔｔｐ", "通信規約")], M)).toHaveLength(1);
    });
    it("同一の問題文に異なる用語がある場合は両方を除外する", () =>
    {
        const words = [word("A", "共通"), word("B", "共通"), word("C", "固有")];
        const before = structuredClone(words);
        expect(wordQuestions(words, M)).toEqual([{ questionText: "固有", modelAnswer: "C" }]);
        expect(words).toEqual(before);
    });
    it("同一用語の異なる意味も一意な出題候補にしない", () =>
    {
        expect(wordQuestions([word("A", "意味1"), word("A", "意味2")], T)).toEqual([]);
    });
    it("大小文字が違う問題文は勝手に同一視しない", () =>
    {
        expect(wordQuestions([word("Polish", "ポーランドの"), word("polish", "磨く")], T)).toHaveLength(2);
    });
    it("空の用語・意味や不正な形式は出題しない", () =>
    {
        expect(wordQuestions([word("", "意味"), word("用語", "  "), word(null as unknown as string, "意味")], M)).toEqual(
            [],
        );
    });
});

describe("単語テストの選択肢", () =>
{
    it("正解と採点上等価な別選択肢を表示しない", () =>
    {
        const choices = wordChoices(["HTTP", "ｈｔｔｐ", "HTML", "ｈｔｍｌ", "CSS", "JS", "SQL"], 0, true);
        expect(choices).toContain("HTTP");
        expect(choices).toHaveLength(4);
        expect(new Set(choices.map(norm)).size).toBe(4);
        expect(choices.filter(c => norm(c) === "http")).toEqual(["HTTP"]);
    });
    it("答えが1種類しかなければ選択肢も1つ", () =>
    {
        expect(wordChoices(["HTTP", "HTTP", " ｈｔｔｐ ", ""], 0, true)).toEqual(["HTTP"]);
    });
    it("問題のない画面や空の正解には選択肢を返さない", () =>
    {
        expect(wordChoices([], 0, true)).toEqual([]);
        expect(wordChoices([" "], 0, true)).toEqual([]);
    });
    it("自動採点しない種類では完全一致の重複だけ除く", () =>
    {
        expect(new Set(wordChoices(["A", "a", "A"], 0, false))).toEqual(new Set(["A", "a"]));
    });
});

function setup(words: Word[])
{
    let saved: Test | null = null;
    const dao = {
        insert: vi.fn(async (test: Test) =>
        {
            saved = test;
        }),
        findById: vi.fn(async () => saved),
    };
    const source = { getWords: vi.fn().mockResolvedValue(words) };
    const sync = { pushChanges: vi.fn().mockResolvedValue(undefined) };
    const manager = new TestManager(dao as unknown as TestDAO, source, sync);
    return { dao, source, sync, manager };
}
describe("単語テスト生成と保存", () =>
{
    it("候補の実数から不足数を計算して有効な問題だけ保存する", async () =>
    {
        const { dao, source, sync, manager } = setup([
            word("A", "共通"),
            word("B", "共通"),
            word("C", "固有"),
            word("C", "固有"),
        ]);
        const result = await manager.createWordTest("item-1", "student-1", M, 5, ["part-1"]);
        expect(source.getWords).toHaveBeenCalledWith("item-1", ["part-1"]);
        expect(result.shortage).toBe(4);
        expect(result.test.questions).toHaveLength(1);
        expect(result.test.questions[0]).toMatchObject({ number: 1, questionText: "固有", modelAnswer: "C" });
        expect(dao.insert).toHaveBeenCalledOnce();
        expect(sync.pushChanges).toHaveBeenCalledOnce();
    });
    it("一意な候補がなければ保存も同期もしない", async () =>
    {
        const { dao, sync, manager } = setup([word("A", "共通"), word("B", "共通")]);
        await expect(manager.createWordTest("item-1", "student-1", M, 5)).rejects.toThrow("出題できる単語");
        expect(dao.insert).not.toHaveBeenCalled();
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
    it("別所有者の単語が混ざる場合は新しいテストにコピーしない", async () =>
    {
        const { dao, sync, manager } = setup([word("A", "意味"), word("B", "別の意味", "other-student")]);
        await expect(manager.createWordTest("item-1", "student-1", M, 5)).rejects.toThrow("所有者");
        expect(dao.insert).not.toHaveBeenCalled();
        expect(sync.pushChanges).not.toHaveBeenCalled();
    });
});
