// ログイン・登録・パスワード再設定で画面に出すエラー文（12/15：NeonAuthClient・AccountManager・Auth.tsx の重複をまとめた）
// 文を直すときはここだけ直す。NeonAuthClient（Boundary）・AccountManager（Manager）・Auth.tsx（画面）の 3 か所から使う
export const AUTH_MSG = {
    wrong: "メールアドレスまたはパスワードが違います", // どちらが違うかは示さない
    taken: "このメールアドレスは登録できません",
    badMail: "メールアドレスの形が正しくありません",
    weak: "パスワードは8〜16文字で、英字と数字の両方を含めてください",
    net: "通信できませんでした。時間をおいて試してください",
    noConfig: "ログインの設定がありません（.env の VITE_NEON_AUTH_URL を入れてください）",
    // 12/16：再設定をリンク方式から確認コード（OTP）方式に変更。コードの桁数・期限は Neon 側の設定なので、文には数字を入れない
    badCode: "確認コードが違うか、期限が切れています。もう一度確かめるか、コードを送り直してください",
    // 3回は Neon（Better Auth）の既定値。12/16 に、3回間違えたあと正しいコードでも進めないことを確認した
    tooMany: "確認コードを3回間違えたため、このコードはもう使えません。「コードを送り直す」から新しいコードを受け取ってください",
    resetFailed: "確認コードのメールを送れませんでした。時間をおいて試し、続くときは管理者に知らせてください",
} as const;

/**
 * 画面が文ではなく種類で見分けたいエラー（12/16：以前は Auth.tsx が文を比べて見分けていた）。
 * badCode：確認コードが違う・期限切れ／tooMany：確認コードを間違えすぎた。
 * NeonAuthClient → AccountError（AppError の kind）→ Controller の errorKind → Auth.tsx の順に渡る
 */
export type AuthErrorKind = "badCode" | "tooMany";
