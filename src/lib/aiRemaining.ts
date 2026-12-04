/** サーバーが返す利用回数は、正常な整数の組だけ採用する。 */
interface AiRemaining {
    remaining: number;
    limit: number;
}
export function readAiRemaining(value: unknown): AiRemaining | null
{
    if (!value || typeof value !== "object" || Array.isArray(value))
    {
        return null;
    }
    const { remaining, limit } = value as Record<string, unknown>;
    if (
        typeof remaining !== "number" ||
        typeof limit !== "number" ||
        !Number.isSafeInteger(remaining) ||
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        remaining < 0 ||
        remaining > limit
    )
    {
        return null;
    }
    return { remaining, limit };
}

export type AiRemainingState =
    | { status: "loading" }
    | { status: "ready"; quota: AiRemaining }
    | { status: "error"; message: string };

/** 最後に開始された取得だけが状態を更新できる。画面破棄時は invalidate する。 */
export function createAiRemainingReader(
    load: () => Promise<unknown>,
    publish: (state: AiRemainingState) => void,
    errorMessage: (error: unknown) => string,
)
{
    let revision = 0;
    return {
        invalidate()
        {
            revision++;
        },
        async refresh()
        {
            const current = ++revision;
            publish({ status: "loading" });
            try
            {
                const value = await load();
                if (current !== revision)
                {
                    return;
                }
                const quota = readAiRemaining(value);
                if (!quota)
                {
                    publish({ status: "error", message: "AI利用回数の応答が正しくありません" });
                    return;
                }
                publish({ status: "ready", quota });
            }
            catch (e)
            {
                if (current === revision)
                {
                    publish({ status: "error", message: errorMessage(e) });
                }
            }
        },
    };
}

export function aiRemainingText(state: AiRemainingState): string
{
    if (state.status === "loading")
    {
        return "取得中…";
    }
    if (state.status === "error")
    {
        return "取得できません（" + state.message + "）";
    }
    return "残り " + state.quota.remaining + " / " + state.quota.limit + " 回";
}
