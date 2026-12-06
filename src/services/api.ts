// サーバー（Render の ApiController）を呼ぶ窓口。やり取りの形は docs/API.md を参照。
// .env に VITE_API_URL があればサーバーに送り、なければ services/ai.ts の仮のAIで動く。
//
// 【このファイルで何が起きているか】
// サーバー（ Render）を呼ぶ窓口です。
// 1. ログインの JWT（本人だという証明）を Neon Auth から受け取り、Authorization に付ける
// 2. fetch でサーバーに送る
// 3. エラーなら、HTTP の番号（401・429 など）から画面に出す文を決めて ApiError にする
// VITE_API_URL が空のあいだは呼ばれず、services/ai.ts の仮のAIが答える
import { neonAuthClient } from "../boundary/NeonAuthClient";

const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "");
export const SERVER = !!API_URL;
/** AIの返事を待つ長さ（ミリ秒） */
const TIMEOUT_MS = 250_000; // 11/22：90秒 → 250秒。サーバーはAI2つを120秒ずつ（最大240秒）試すので、それより少し長く待つ

/** サーバーから返るエラーの種類（画面に出す文言はここで決める） */
export type ApiErrorCode =
    | "UNAUTHORIZED"
    | "LIMIT_EXCEEDED"
    | "TOO_LONG"
    | "AI_UNAVAILABLE"
    | "BAD_REQUEST"
    | "NETWORK"
    | "SERVER"
    | "OFFLINE"
    | "TIMEOUT"
    | "CONFIGURATION";
const TEXT: Record<ApiErrorCode, string> = {
    UNAUTHORIZED: "ログインの期限が切れました。もう一度ログインしてください",
    LIMIT_EXCEEDED: "今日はこれ以上使えません",
    TOO_LONG: "送る内容が長すぎます。1万文字ごとに分けて送ってください",
    AI_UNAVAILABLE: "AIサービスが使えません。時間をおいて試してください",
    BAD_REQUEST: "送る内容に問題がありました。見直してください",
    NETWORK: "サーバーとつながりません。インターネットの接続を確認してください",
    SERVER: "サーバーでエラーが起きました。時間をおいて試してください",
    OFFLINE: "インターネットにつながっていません。つながってから、もう一度試してください（ノートの保存は端末にできます）",
    TIMEOUT:
        "AIの応答が時間内に届きませんでした。サーバー側で処理が続いている可能性があります。残りの利用回数を確認してから、再試行してください",
    CONFIGURATION: "AIサービスが設定されていません。管理者にお問い合わせください",
};
export class ApiError extends Error
{
    constructor(
        public code: ApiErrorCode,
        public status = 0,
    )
    {
        super(TEXT[code]);
    }
}
/** 画面に出すエラー文。ApiError 以外（仮のAIの失敗など）は AI_UNAVAILABLE の文にする */
export const errorText = (e: unknown) => (e instanceof ApiError ? e.message : TEXT.AI_UNAVAILABLE);

/** HTTP の番号からエラーの種類を決める（サーバーが code を返さなかったとき用） */
function byStatus(s: number): ApiErrorCode
{
    switch (s)
    {
        case 400:
            return "BAD_REQUEST";
        case 401:
            return "UNAUTHORIZED";
        case 413:
            return "TOO_LONG";
        case 429:
            return "LIMIT_EXCEEDED";
        case 502:
        case 503:
            return "AI_UNAVAILABLE";
        default:
            return "SERVER";
    }
}

export async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T>
{
    if (!API_URL)
    {
        throw new ApiError("CONFIGURATION");
    }
    // 11/17：オフラインなら送らずにすぐ知らせる
    if (typeof navigator !== "undefined" && navigator.onLine === false)
    {
        throw new ApiError("OFFLINE");
    }
    const token = await neonAuthClient.getAccessToken();
    // 11/17：返事がなければあきらめる（11/22 から250秒）（Render が寝ていると最初の1回は30秒ほどかかるので、それより長くしてある）
    const ctl = new AbortController(),
        timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try
    {
        const res = await fetch(API_URL + path, {
            method,
            headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: ctl.signal,
        });
        // fetch がヘッダー受信で解決しても、本文受信が終わるまではタイマーを解除しない。
        let value: unknown;
        try
        {
            value = await res.json();
        }
        catch
        {
            if (ctl.signal.aborted)
            {
                throw new ApiError("TIMEOUT");
            }
            if (res.ok)
            {
                throw new ApiError("AI_UNAVAILABLE", res.status);
            }
        }
        if (ctl.signal.aborted)
        {
            throw new ApiError("TIMEOUT");
        }
        if (!res.ok)
        {
            const code = (value as { error?: { code?: unknown } } | null | undefined)?.error?.code;
            throw new ApiError(
                typeof code === "string" && Object.prototype.hasOwnProperty.call(TEXT, code)
                    ? (code as ApiErrorCode)
                    : byStatus(res.status),
                res.status,
            );
        }
        return value as T;
    }
    catch (e)
    {
        if (e instanceof ApiError)
        {
            throw e;
        }
        throw new ApiError(
            ctl.signal.aborted
                ? "TIMEOUT"
                : typeof navigator !== "undefined" && navigator.onLine === false
                    ? "OFFLINE"
                    : "NETWORK",
        );
    }
    finally
    {
        clearTimeout(timer);
    }
}
