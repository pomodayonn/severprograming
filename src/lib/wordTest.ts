import type { Word } from "../beans/Word";
import { TestType } from "../enums/TestType";
import { norm, shuffle } from "./logic";

type WordQuestion = { questionText: string; modelAnswer: string };

/** 採点に使える単語だけを選ぶ。元のノート・単語は変更しない。 */
export function wordQuestions(
    words: readonly Word[],
    type: TestType.MEANING_TO_TERM | TestType.TERM_TO_MEANING,
): WordQuestion[]
{
    const groups = new Map<string, Map<string, WordQuestion>>();
    for (const w of words)
    {
        if (typeof w?.term !== "string" || typeof w?.meaning !== "string")
        {
            continue;
        }
        const term = w.term.trim(),
            meaning = w.meaning.trim();
        if (!term || !meaning)
        {
            continue;
        }
        const questionText = type === TestType.MEANING_TO_TERM ? meaning : term;
        const modelAnswer = type === TestType.MEANING_TO_TERM ? term : meaning;
        // 問題文の大小文字等は区別する。自動採点の答えだけ既存の採点規則で比較する。
        const key = type === TestType.MEANING_TO_TERM ? norm(modelAnswer) : modelAnswer;
        if (!key)
        {
            continue;
        }
        const group = groups.get(questionText) ?? new Map<string, WordQuestion>();
        if (!group.has(key))
        {
            group.set(key, { questionText, modelAnswer });
        }
        groups.set(questionText, group);
    }
    // 同じ問題に異なる正解があると、単一正解のテストとしては出題できない。
    return [...groups.values()].filter(group => group.size === 1).map(group => [...group.values()][0]);
}

/** 正解は必ず1つ。採点上同じ答えや空の選択肢は追加しない。 */
export function wordChoices(pool: readonly string[], index: number, graded: boolean): string[]
{
    const correct = pool[index];
    if (typeof correct !== "string" || !correct.trim())
    {
        return [];
    }
    const key = (s: string) => (graded ? norm(s) : s.trim());
    const seen = new Set([key(correct)]),
        others: string[] = [];
    for (const value of shuffle([...pool]))
    {
        if (typeof value !== "string")
        {
            continue;
        }
        const k = key(value);
        if (!k || seen.has(k))
        {
            continue;
        }
        seen.add(k);
        others.push(value);
        if (others.length === 3)
        {
            break;
        }
    }
    return shuffle([correct, ...others]);
}
