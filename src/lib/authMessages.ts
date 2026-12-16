// ログイン・登録・パスワード再設定で画面に出すエラー文（12/15：NeonAuthClient・AccountManager・Auth.tsx の重複をまとめた）
// 文を直すときはここだけ直す。NeonAuthClient（Boundary）・AccountManager（Manager）・Auth.tsx（画面）の 3 か所から使う
export const AUTH_MSG = {
    wrong: "メールアドレスまたはパスワードが違います", // どちらが違うかは示さない
    taken: "このメールアドレスは登録できません",
    badMail: "メールアドレスの形が正しくありません",
    weak: "パスワードは8〜16文字で、英字と数字の両方を含めてください",
    net: "通信できませんでした。時間をおいて試してください",
    noConfig: "ログインの設定がありません（.env の VITE_NEON_AUTH_URL を入れてください）",
    badLink: "再設定のリンクが無効か、期限（15分）が切れています。もう一度メールを送ってください", // 15分は Neon のドキュメントの値（12/16 確認）
    resetFailed: "再設定のメールを送れませんでした。時間をおいて試し、続くときは管理者に知らせてください",
} as const;
