// パスワード再設定のメールのリンクから戻ってきたかを、ページを開いたときに 1 回だけ URL から読む（12/16）
// Neon Auth はリンクを確かめたあと、このページに ?token=…（有効）か ?error=INVALID_TOKEN（無効・期限切れ・使用済み）を付けて戻す。
// 読んだらすぐ URL から消す。ログイン中かどうかに関係なく消すので、token が履歴や画面共有に残らない。
// React の StrictMode では部品が 2 回作られるため、部品の中ではなくこのファイルを読み込んだときに 1 回だけ読む

/** token：新しいパスワードにするための token（なければ空）。bad：無効・期限切れのリンクから戻ってきた */
export type ResetLink = { token: string; bad: boolean };

/** URL から token・error=INVALID_TOKEN を読み、URL からは消す。どちらもなければ null（URL も変えない） */
export function takeResetLink(): ResetLink | null
{
    if (typeof window === "undefined")
    {
        return null;
    }
    const q = new URLSearchParams(window.location.search);
    const token = q.get("token") ?? "";
    const bad = q.get("error") === "INVALID_TOKEN"; // Google ログインの失敗など、ほかの ?error= は触らない
    if (!token && !bad)
    {
        return null;
    }
    q.delete("token");
    if (bad)
    {
        q.delete("error");
    }
    const rest = q.toString();
    window.history.replaceState(null, "", window.location.pathname + (rest ? `?${rest}` : "") + window.location.hash);
    return { token, bad };
}

/** ページを開いたときの再設定のリンク（App.tsx の Screen が使う） */
export const initialResetLink = takeResetLink();
