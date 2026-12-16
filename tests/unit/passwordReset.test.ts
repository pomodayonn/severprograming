// 単体テスト：パスワード再設定（AccountManager.requestPasswordReset・resetPassword と、NeonAuthClient のエラーの文）
// 12/16：リンク方式から確認コード（OTP）方式に変更。パスワードの条件は checkPassword.test.ts（新規登録）と同じ
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountError, AccountManager } from "../../src/managers/AccountManager";
import { NeonAuthClient } from "../../src/boundary/NeonAuthClient";
import { AUTH_MSG } from "../../src/lib/authMessages";

// ---------- AccountManager：入力チェック（Neon Auth の窓口はダミー） ----------

/** requestReset・resetPassword だけを持つダミーの窓口。呼ばれたかと、渡された値を確かめる */
function fakeClient(result: { ok: true } | { ok: false; error: string; kind?: "badCode" | "tooMany" } = { ok: true })
{
    return {
        requestReset: vi.fn(async (_email: string) => result),
        checkResetCode: vi.fn(async (_email: string, _otp: string) => result),
        resetPassword: vi.fn(async (_email: string, _otp: string, _newPassword: string) => result),
    };
}
const managerWith = (client: ReturnType<typeof fakeClient>) =>
    new AccountManager(client as unknown as NeonAuthClient);

describe("resetPassword：入力がだめなとき（Neon Auth は呼ばない）", () =>
{
    const MAIL = "a@example.com";
    const cases: [string, string, string, string, string, string][] = [
        ["メールが空", "", "123456", "abcd1234", "abcd1234", "入力されていない項目があります"],
        ["確認コードが空", MAIL, "", "abcd1234", "abcd1234", "入力されていない項目があります"],
        ["確認コードが空白だけ", MAIL, "   ", "abcd1234", "abcd1234", "入力されていない項目があります"],
        ["新しいパスワードが空", MAIL, "123456", "", "abcd1234", "入力されていない項目があります"],
        ["確認が空", MAIL, "123456", "abcd1234", "", "入力されていない項目があります"],
        ["7文字（短すぎる）", MAIL, "123456", "abc1234", "abc1234", AUTH_MSG.weak],
        ["17文字（長すぎる）", MAIL, "123456", "abcdefgh123456789", "abcdefgh123456789", AUTH_MSG.weak],
        ["数字だけ", MAIL, "123456", "12345678", "12345678", AUTH_MSG.weak],
        ["英字だけ", MAIL, "123456", "abcdefgh", "abcdefgh", AUTH_MSG.weak],
        ["確認と違う", MAIL, "123456", "abcd1234", "abcd1235", "パスワードが一致しません"],
    ];
    for (const [name, mail, code, pass, passConfirm, message] of cases)
    {
        it(name, async () =>
        {
            const client = fakeClient();
            await expect(managerWith(client).resetPassword(mail, code, pass, passConfirm)).rejects.toThrow(message);
            expect(client.resetPassword).not.toHaveBeenCalled();
        });
    }
});

describe("resetPassword：入力が正しいとき", () =>
{
    it("NeonAuthClient.resetPassword にメール・確認コード・新しいパスワードを渡す", async () =>
    {
        const client = fakeClient();
        await managerWith(client).resetPassword("a@example.com", "123456", "abcd1234", "abcd1234");
        expect(client.resetPassword).toHaveBeenCalledWith("a@example.com", "123456", "abcd1234");
    });
    it("メール・コード・パスワードは、全角・大文字・空白をそろえてから渡す", async () =>
    {
        const client = fakeClient();
        await managerWith(client).resetPassword(" Ａ@Example.com ", "１２３ ４５６", "ａｂｃｄ１２３４", "abcd1234");
        expect(client.resetPassword).toHaveBeenCalledWith("a@example.com", "123456", "abcd1234");
    });
    it("間違えすぎは、種類 tooMany を持った AccountError になる", async () =>
    {
        const client = fakeClient({ ok: false, error: AUTH_MSG.tooMany, kind: "tooMany" });
        await expect(
            managerWith(client).resetPassword("a@example.com", "123456", "abcd1234", "abcd1234"),
        ).rejects.toMatchObject({ kind: "tooMany", message: AUTH_MSG.tooMany });
    });
    it("窓口が失敗を返したら、その文で AccountError になる", async () =>
    {
        const client = fakeClient({ ok: false, error: "コードがだめ" });
        const p = managerWith(client).resetPassword("a@example.com", "123456", "abcd1234", "abcd1234");
        await expect(p).rejects.toBeInstanceOf(AccountError);
        await expect(p).rejects.toThrow("コードがだめ");
    });
});

describe("checkResetCode（確認コードの画面）", () =>
{
    it("コードが空ならエラー（Neon Auth は呼ばない）", async () =>
    {
        const client = fakeClient();
        await expect(managerWith(client).checkResetCode("a@example.com", " ")).rejects.toThrow(
            "入力されていない項目があります",
        );
        expect(client.checkResetCode).not.toHaveBeenCalled();
    });
    it("メールとコードをそろえてから確かめる", async () =>
    {
        const client = fakeClient();
        await managerWith(client).checkResetCode(" A@Example.com", "１２３ ４５６");
        expect(client.checkResetCode).toHaveBeenCalledWith("a@example.com", "123456");
    });
    it("窓口が失敗を返したら、その文と種類（kind）を持った AccountError になる", async () =>
    {
        const client = fakeClient({ ok: false, error: AUTH_MSG.badCode, kind: "badCode" });
        const p = managerWith(client).checkResetCode("a@example.com", "000000");
        await expect(p).rejects.toThrow(AUTH_MSG.badCode);
        await expect(p).rejects.toMatchObject({ kind: "badCode" });
    });
});

describe("requestPasswordReset", () =>
{
    it("空欄はエラー（Neon Auth は呼ばない）", async () =>
    {
        const client = fakeClient();
        await expect(managerWith(client).requestPasswordReset("  ")).rejects.toThrow("入力されていない項目があります");
        expect(client.requestReset).not.toHaveBeenCalled();
    });
    it("メールアドレスの形が違えばエラー（Neon Auth は呼ばない）", async () =>
    {
        const client = fakeClient();
        await expect(managerWith(client).requestPasswordReset("taro.example.com")).rejects.toThrow(AUTH_MSG.badMail);
        expect(client.requestReset).not.toHaveBeenCalled();
    });
    it("全角・大文字・前後の空白をそろえてから送る", async () =>
    {
        const client = fakeClient();
        await managerWith(client).requestPasswordReset(" Ｔａｒｏ@Example.com ");
        expect(client.requestReset).toHaveBeenCalledWith("taro@example.com");
    });
    it("窓口が失敗を返したら、その文で AccountError になる", async () =>
    {
        const client = fakeClient({ ok: false, error: AUTH_MSG.net });
        await expect(managerWith(client).requestPasswordReset("a@example.com")).rejects.toThrow(AUTH_MSG.net);
    });
});

// ---------- NeonAuthClient：Neon Auth の答えを画面の文にする ----------
// Neon Auth は失敗を「結果の error」で返すことも、例外（AuthApiError）で投げることもある。どちらも同じ文になるかを確かめる

type FakeAuth = {
    forgetPassword?: { emailOtp: () => Promise<unknown> };
    emailOtp?: { resetPassword?: () => Promise<unknown>; checkVerificationOtp?: () => Promise<unknown> };
};

/** 中の Neon Auth をダミーにした NeonAuthClient（本物の @neon/neon-js は読み込まない） */
function clientWith(auth: FakeAuth)
{
    const c = new NeonAuthClient("https://auth.example.test");
    (c as unknown as { client: unknown }).client = auth;
    return c;
}
const apiError = (status: number, code = "") => Object.assign(new Error(code), { name: "AuthApiError", status, code });
const throwing = (e: unknown) => async () =>
{
    throw e;
};
const resetWith = (fn: () => Promise<unknown>) => clientWith({ emailOtp: { resetPassword: fn } });
const requestWith = (fn: () => Promise<unknown>) => clientWith({ forgetPassword: { emailOtp: fn } });

beforeEach(() =>
{
    vi.stubGlobal("window", { location: { origin: "http://localhost:5173", pathname: "/" } });
});
afterEach(() =>
{
    vi.unstubAllGlobals();
});

describe("NeonAuthClient.resetPassword", () =>
{
    it("成功。メール・コード・新しいパスワードを Neon に渡す", async () =>
    {
        const resetPassword = vi.fn(async () => ({ data: { success: true }, error: null }));
        const c = clientWith({ emailOtp: { resetPassword } });
        expect(await c.resetPassword("a@example.com", "123456", "abcd1234")).toEqual({ ok: true });
        expect(resetPassword).toHaveBeenCalledWith({ email: "a@example.com", otp: "123456", password: "abcd1234" });
    });
    it("コードが違う（INVALID_OTP、結果の error で返る）→ badCode", async () =>
    {
        const c = resetWith(async () => ({ data: null, error: { status: 400, code: "INVALID_OTP" } }));
        expect(await c.resetPassword("a@example.com", "000000", "abcd1234")).toEqual({ ok: false, error: AUTH_MSG.badCode, kind: "badCode" });
    });
    it("期限切れ（OTP_EXPIRED、例外で投げられる）→ badCode", async () =>
    {
        const c = resetWith(throwing(apiError(400, "OTP_EXPIRED")));
        expect(await c.resetPassword("a@example.com", "123456", "abcd1234")).toEqual({ ok: false, error: AUTH_MSG.badCode, kind: "badCode" });
    });
    it("間違えすぎ（TOO_MANY_ATTEMPTS、403）→ tooMany", async () =>
    {
        const c = resetWith(throwing(apiError(403, "TOO_MANY_ATTEMPTS")));
        expect(await c.resetPassword("a@example.com", "123456", "abcd1234")).toEqual({ ok: false, error: AUTH_MSG.tooMany, kind: "tooMany" });
    });
    it("パスワードの条件違い → weak", async () =>
    {
        const c = resetWith(throwing(apiError(400, "PASSWORD_TOO_SHORT")));
        expect(await c.resetPassword("a@example.com", "123456", "abcd1234")).toEqual({ ok: false, error: AUTH_MSG.weak });
    });
    it("本当に通信できない → net", async () =>
    {
        const c = resetWith(throwing(new TypeError("Failed to fetch")));
        expect(await c.resetPassword("a@example.com", "123456", "abcd1234")).toEqual({ ok: false, error: AUTH_MSG.net });
    });
});

describe("NeonAuthClient.checkResetCode", () =>
{
    it("正しいコード。type は forget-password で確かめる", async () =>
    {
        const checkVerificationOtp = vi.fn(async () => ({ data: { success: true }, error: null }));
        const c = clientWith({ emailOtp: { checkVerificationOtp } });
        expect(await c.checkResetCode("a@example.com", "123456")).toEqual({ ok: true });
        expect(checkVerificationOtp).toHaveBeenCalledWith({ email: "a@example.com", otp: "123456", type: "forget-password" });
    });
    it("コードが違う（INVALID_OTP）→ badCode", async () =>
    {
        const c = clientWith({ emailOtp: { checkVerificationOtp: throwing(apiError(400, "INVALID_OTP")) } });
        expect(await c.checkResetCode("a@example.com", "000000")).toEqual({ ok: false, error: AUTH_MSG.badCode, kind: "badCode" });
    });
    it("間違えすぎ（TOO_MANY_ATTEMPTS）→ tooMany", async () =>
    {
        const c = clientWith({
            emailOtp: { checkVerificationOtp: async () => ({ data: null, error: { status: 403, code: "TOO_MANY_ATTEMPTS" } }) },
        });
        expect(await c.checkResetCode("a@example.com", "000000")).toEqual({ ok: false, error: AUTH_MSG.tooMany, kind: "tooMany" });
    });
});

describe("NeonAuthClient.requestReset", () =>
{
    it("成功。メールアドレスを Neon に渡す", async () =>
    {
        const emailOtp = vi.fn(async () => ({ data: { success: true }, error: null }));
        const c = clientWith({ forgetPassword: { emailOtp } });
        expect(await c.requestReset("a@example.com")).toEqual({ ok: true });
        expect(emailOtp).toHaveBeenCalledWith({ email: "a@example.com" });
    });
    // 登録されていないメールでも Neon は 200 を返す。エラーが返るのは設定の異常などなので、成功扱いにしない（12/16 レビュー）
    it("403（例外で返る）→ resetFailed", async () =>
    {
        const c = requestWith(throwing(apiError(403, "INVALID_ORIGIN")));
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: AUTH_MSG.resetFailed });
    });
    it("400（結果の error で返る）→ resetFailed", async () =>
    {
        const c = requestWith(async () => ({ data: null, error: { status: 400 } }));
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: AUTH_MSG.resetFailed });
    });
    it("429（送りすぎ）→ net", async () =>
    {
        const c = requestWith(async () => ({ data: null, error: { status: 429 } }));
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: AUTH_MSG.net });
    });
    it("サーバーのエラー（500）→ net", async () =>
    {
        const c = requestWith(throwing(apiError(500)));
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: AUTH_MSG.net });
    });
});
