// ログイン・登録・パスワード再設定で使用する共通のエラーメッセージ。
// 文を直すときはここだけ直す。NeonAuthClient（Boundary）・AccountManager（Manager）・Auth.tsx（画面）の 3 か所から使う
export const AUTH_MSG = {
    wrong: "メールアドレスまたはパスワードが違います", // どちらが違うかは示さない
    taken: "このメールアドレスは登録できません",
    badMail: "メールアドレスの形が正しくありません",
    weak: "パスワードは8〜16文字で、英字と数字の両方を含めてください",
    net: "通信できませんでした。時間をおいて試してください",
    noConfig: "ログインの設定がありません（.env の VITE_NEON_AUTH_URL を入れてください）",
    // パスワード再設定は確認コード（OTP）方式。コードの桁数・有効期限は Neon 側の設定に従う。
    badCode: "確認コードが違うか、期限が切れています。もう一度確かめるか、コードを送り直してください",
    // 確認コードの試行回数は3回。上限到達後は正しいコードでも利用できない。
    tooMany: "確認コードを3回間違えたため、このコードはもう使えません。「コードを送り直す」から新しいコードを受け取ってください",
    resetFailed: "確認コードのメールを送れませんでした。時間をおいて試し、続くときは管理者に知らせてください",
} as const;

/**
 * 画面制御で使用する認証エラーの種類。
 * badCode：確認コードが違う・期限切れ／tooMany：確認コードを間違えすぎた。
 * NeonAuthClient → AccountError（AppError の kind）→ Controller の errorKind → Auth.tsx の順に渡る
 */
export type AuthErrorKind = "badCode" | "tooMany";
