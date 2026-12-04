// AIの窓口。
// APIが設定されている場合はサーバー経由でAIを利用する。
// APIが未設定の場合、開発環境のみ仮AIを使用できる。
// 本番環境でAPIが未設定の場合は設定エラーとする。

// 【エラーの出し方】
// ・サーバーとのやり取りの失敗は、services/api.ts の ApiError（決まった文）にする。
//   サーバーから来た message や、AIの返事の中身は画面に出さない
// ・ノートまとめ（organize）の返事は、このファイルの readServerProposals で確かめ、だめなら ApiError("AI_UNAVAILABLE") にする
// ・記述テスト・解説・問題の作り直しの返事は、TestManager で確かめる（だめなら TestError の文を出す）

import { useCallback, useEffect, useMemo, useState } from "react";
import { aiRemainingText, createAiRemainingReader, type AiRemainingState } from "../lib/aiRemaining";
import type { FrameType } from "../types";
import { AI_LIMIT, dayKey, newId } from "../lib/logic";
import { ApiError, SERVER, request, errorText } from "./api";
import { lineToWord, type TermMeaning } from "../lib/words";

export { SERVER };
/** AIのサーバーとやり取りする形（AiSummaryManager が beans の Suggestion にする。画面はこの形を見ない） */
export interface Proposal {
    id: string;
    ft: FrameType;
    text: string;
    words?: TermMeaning[];
    targetId?: string;
}
/** AIのサーバーとやり取りする問題の形（TestManager が beans の Question にする） */
export interface QA {
    q: string;
    a: string;
}

// ---------- サーバー版（docs/API.md） ----------
type Remaining = { remaining: number; limit: number };
/** APIの成功応答でも、すべての提案と対象枠を確認してから画面へ渡す。 */
function readServerProposals(
    value: unknown,
    frameTypes: FrameType[],
    frames: { id: string; ft?: FrameType }[],
): Proposal[]
{
    const invalid = (): never =>
    {
        throw new ApiError("AI_UNAVAILABLE");
    };
    if (!value || typeof value !== "object")
    {
        return invalid();
    }
    const list = (value as Record<string, unknown>).proposals;
    if (!Array.isArray(list))
    {
        return invalid();
    }
    const seen = new Set<FrameType>();
    const validated: Omit<Proposal, "id">[] = [];
    for (const entry of list)
    {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
        {
            return invalid();
        }
        const p = entry as Record<string, unknown>;
        const ft = p.ft as FrameType;
        if (typeof ft !== "string" || !frameTypes.includes(ft) || seen.has(ft))
        {
            return invalid();
        }
        if (typeof p.text !== "string")
        {
            return invalid();
        }
        const targetId = frames.find(f => f.ft === ft)?.id;
        if (p.targetId !== targetId)
        {
            return invalid();
        }
        const base = { ft, text: p.text, ...(targetId === undefined ? {} : { targetId }) };
        if (ft === "word")
        {
            if (p.text.trim() || !Array.isArray(p.words) || !p.words.length)
            {
                return invalid();
            }
            const words: TermMeaning[] = [];
            for (const entry of p.words)
            {
                if (!entry || typeof entry !== "object" || Array.isArray(entry))
                {
                    return invalid();
                }
                const w = entry as Record<string, unknown>;
                if (typeof w.term !== "string" || !w.term.trim() || typeof w.meaning !== "string" || !w.meaning.trim())
                {
                    return invalid();
                }
                words.push({ term: w.term, meaning: w.meaning });
            }
            validated.push({ ...base, words });
        }
        else
        {
            if (!p.text.trim() || (p.words !== undefined && (!Array.isArray(p.words) || p.words.length)))
            {
                return invalid();
            }
            validated.push(base);
        }
        seen.add(ft);
    }
    return validated.map(p => ({ ...p, id: newId() }));
}

const server = {
    organize: async (text: string, frameTypes: FrameType[], frames: { id: string; ft?: FrameType }[]) =>
        readServerProposals(
            await request<unknown>("POST", "/api/organize", { text, frameTypes, frames }),
            frameTypes,
            frames,
        ),
    makeEssay: async (text: string, count: number) =>
        (await request<{ questions: QA[] } & Remaining>("POST", "/api/essay-test", { text, count })).questions,
    explain: async (q: QA, extra = "") =>
        (
            await request<{ explanation: string } & Remaining>("POST", "/api/explain", {
                question: { q: q.q, a: q.a },
                extra,
            })
        ).explanation,
    regenerateQuestion: async (q: QA, extra = "") =>
        (
            await request<{ question: QA } & Remaining>("POST", "/api/regenerate-question", {
                question: { q: q.q, a: q.a },
                extra,
            })
        ).question,
    remaining: () => request<unknown>("GET", "/api/remaining"),
};

// ---------- 仮の動き（サーバーがまだないとき） ----------
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const lines = (t: string) =>
    t
        .split(/\n+/)
        .map(x => x.trim())
        .filter(x => x.length > 2);
export function classify(x: string): FrameType
{
    return /[?？]|求めよ|説明しなさい|答えよ/.test(x)
        ? "problem"
        : /[=＝]|公式|定理/.test(x)
            ? "formula"
            : /まず|次に|手順|ステップ/.test(x)
                ? "method"
                : /答え|解答|よって|したがって/.test(x)
                    ? "answer"
                    : /：|:|とは/.test(x)
                        ? "word"
                        : "summary";
}
const mock = {
    async organize(text: string, types: FrameType[], existing: { id: string; ft?: FrameType }[]): Promise<Proposal[]>
    {
        await wait(700);
        const by: Partial<Record<FrameType, string[]>> = {};
        lines(text).forEach((l) =>
        {
            const t = classify(l);
            (by[t] ??= []).push(l);
        });
        return types
            .filter(t => by[t]?.length)
            .map((t) =>
            {
                const ls = by[t]!,
                    target = existing.find(e => e.ft === t)?.id;
                if (t === "word")
                {
                    return { id: newId(), ft: t, text: "", targetId: target, words: ls.map(lineToWord) };
                }
                return { id: newId(), ft: t, text: ls.join("\n"), targetId: target };
            });
    },
    async makeEssay(text: string, count: number): Promise<QA[]>
    {
        await wait(800);
        return lines(text)
            .slice(0, count)
            .map(l => ({
                q: `次の内容を、自分の言葉で説明しなさい：「${l.slice(0, 24)}${l.length > 24 ? "…" : ""}」`,
                a: l,
            }));
    },
    async explain(q: QA, extra = ""): Promise<string>
    {
        await wait(600);
        return `「${q.a.slice(0, 40)}」がポイントです。問題文の言葉と模範解答を見比べて、どこが違うかを確かめましょう。${extra ? `（指示：${extra}）` : ""}`;
    },
    async regenerateQuestion(q: QA, extra = ""): Promise<QA>
    {
        await wait(600);
        return { q: `${extra ? `【${extra}】` : ""}次の内容について説明しなさい：「${q.a.slice(0, 24)}」`, a: q.a };
    },
};

// ---------- 画面から呼ぶ関数 ----------
// 仮AIは開発環境でのみ使用する。
// 本番環境でAPIが未設定なら、設定エラーとして処理する。
const MOCK = !SERVER && import.meta.env.DEV && !import.meta.env.PROD;

const impl = MOCK ? mock : server;
/** ノートのまとめ：枠の種類ごとの提案 */
export const organize = impl.organize;
/** 記述テストの問題を作る */
export const makeEssay = impl.makeEssay;
/** 解説を作る（extra：作り直すときの追加の指示） */
export const explain = impl.explain;
/** 記述テストの1問を作り直す（W3 のテストを直す機能で使う） */
export const regenerateQuestion = impl.regenerateQuestion;

/** 今日の残り利用回数。取得中・取得失敗・有効な残数を区別する。 */
export function useAiRemaining()
{
    const [srv, setSrv] = useState<AiRemainingState>(() =>
        SERVER ? { status: "loading" } : { status: "error", message: errorText(new ApiError("CONFIGURATION")) });
    const [used, setUsed] = useState(localUsed);
    const reader = useMemo(() => createAiRemainingReader(server.remaining, setSrv, errorText), []);
    const refresh = useCallback(async () =>
    {
        if (SERVER)
        {
            await reader.refresh();
        }
        else if (MOCK)
        {
            setUsed(localUsed());
        }
    }, [reader]);
    useEffect(() =>
    {
        void refresh();
        const online = () =>
        {
            void refresh();
        };
        window.addEventListener("online", online);
        return () =>
        {
            reader.invalidate();
            window.removeEventListener("online", online);
        };
    }, [reader, refresh]);
    useEffect(() =>
    {
        const on = () => setUsed(localUsed());
        listeners.add(on);
        if (MOCK)
        {
            window.addEventListener("storage", on);
        }
        return () =>
        {
            listeners.delete(on);
            if (MOCK)
            {
                window.removeEventListener("storage", on);
            }
        };
    }, []);
    const state: AiRemainingState = MOCK
        ? { status: "ready", quota: { remaining: Math.max(0, AI_LIMIT - used), limit: AI_LIMIT } }
        : srv;
    return {
        remaining: state.status === "ready" ? state.quota.remaining : null,
        limit: state.status === "ready" ? state.quota.limit : AI_LIMIT,
        status: state.status,
        label: aiRemainingText(state),
        refresh,
    };
}

// ---- 仮の動き（サーバーがないとき）の利用回数：端末に「日付→回数」で記録する ----
const USAGE_KEY = "runndesu-ai-usage";
const listeners = new Set<() => void>();
function localUsed(): number
{
    try
    {
        const n: unknown = (JSON.parse(localStorage.getItem(USAGE_KEY) ?? "{}") as Record<string, unknown>)[dayKey()];
        return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? Math.min(n, AI_LIMIT) : 0;
    }
    catch
    {
        return 0;
    }
}
/** 仮の動きのときだけ、端末で利用回数を足す（サーバーがあるときはサーバーが数えるので何もしない） */
export function addLocalUsage(n: number): void
{
    if (!MOCK || !Number.isSafeInteger(n) || n <= 0)
    {
        return;
    }
    try
    {
        localStorage.setItem(USAGE_KEY, JSON.stringify({ [dayKey()]: Math.min(AI_LIMIT, localUsed() + n) }));
    }
    catch
    {
    /* 保存できなくても続ける */
    }
    listeners.forEach(f => f());
}
