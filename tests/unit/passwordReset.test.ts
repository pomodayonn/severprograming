// 単体テスト：パスワード再設定（AccountManager.requestPasswordReset・resetPassword と、NeonAuthClient のエラーの文）
// 作業計画「パスワード再設定」の作業 7。パスワードの条件は checkPassword.test.ts（新規登録）と同じ
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountError, AccountManager } from "../../src/managers/AccountManager";
import { NeonAuthClient } from "../../src/boundary/NeonAuthClient";
import { takeResetLink } from "../../src/lib/resetLink";

// ---------- AccountManager：入力チェック（Neon Auth の窓口はダミー） ----------

/** requestReset・resetPassword だけを持つダミーの窓口。呼ばれたかと、渡された値を確かめる */
function fakeClient(result: { ok: true } | { ok: false; error: string } = { ok: true })
{
    return {
        requestReset: vi.fn(async (_email: string) => result),
        resetPassword: vi.fn(async (_token: string, _newPassword: string) => result),
    };
}
const managerWith = (client: ReturnType<typeof fakeClient>) =>
    new AccountManager(client as unknown as NeonAuthClient);

describe("resetPassword：入力がだめなとき（Neon Auth は呼ばない）", () =>
{
    const cases: [string, string, string, string][] = [
        ["新しいパスワードが空", "", "abcd1234", "入力されていない項目があります"],
        ["確認が空", "abcd1234", "", "入力されていない項目があります"],
        ["7文字（短すぎる）", "abc1234", "abc1234", "パスワードは8〜16文字で、英字と数字の両方を含めてください"],
        [
            "17文字（長すぎる）",
            "abcdefgh123456789",
            "abcdefgh123456789",
            "パスワードは8〜16文字で、英字と数字の両方を含めてください",
        ],
        ["数字だけ", "12345678", "12345678", "パスワードは8〜16文字で、英字と数字の両方を含めてください"],
        ["英字だけ", "abcdefgh", "abcdefgh", "パスワードは8〜16文字で、英字と数字の両方を含めてください"],
        ["確認と違う", "abcd1234", "abcd1235", "パスワードが一致しません"],
    ];
    for (const [name, pass, passConfirm, message] of cases)
    {
        it(name, async () =>
        {
            const client = fakeClient();
            await expect(managerWith(client).resetPassword("tok", pass, passConfirm)).rejects.toThrow(message);
            expect(client.resetPassword).not.toHaveBeenCalled();
        });
    }
});

describe("resetPassword：入力が正しいとき", () =>
{
    it("NeonAuthClient.resetPassword に token と新しいパスワードを渡す", async () =>
    {
        const client = fakeClient();
        await managerWith(client).resetPassword("tok", "abcd1234", "abcd1234");
        expect(client.resetPassword).toHaveBeenCalledWith("tok", "abcd1234");
    });
    it("全角で打っても、ログインと同じく半角にそろえて渡す", async () =>
    {
        const client = fakeClient();
        await managerWith(client).resetPassword("tok", "ａｂｃｄ１２３４", "abcd1234");
        expect(client.resetPassword).toHaveBeenCalledWith("tok", "abcd1234");
    });
    it("窓口が失敗を返したら、その文で AccountError になる", async () =>
    {
        const client = fakeClient({ ok: false, error: "リンクがだめ" });
        const p = managerWith(client).resetPassword("tok", "abcd1234", "abcd1234");
        await expect(p).rejects.toBeInstanceOf(AccountError);
        await expect(p).rejects.toThrow("リンクがだめ");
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
        await expect(managerWith(client).requestPasswordReset("taro.example.com")).rejects.toThrow(
            "メールアドレスの形が正しくありません",
        );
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
        const client = fakeClient({ ok: false, error: "通信できませんでした" });
        await expect(managerWith(client).requestPasswordReset("a@example.com")).rejects.toThrow("通信できませんでした");
    });
});

// ---------- NeonAuthClient：Neon Auth の答えを画面の文にする ----------
// Neon Auth は失敗を「結果の error」で返すことも、例外（AuthApiError）で投げることもある。どちらも同じ文になるかを確かめる

const NET = "通信できませんでした。時間をおいて試してください";
const WEAK = "パスワードは8〜16文字で、英字と数字の両方を含めてください";
const BAD_LINK = "再設定のリンクが無効か、期限（15分）が切れています。もう一度メールを送ってください";
const RESET_FAILED = "再設定のメールを送れませんでした。時間をおいて試し、続くときは管理者に知らせてください";

/** 中の Neon Auth をダミーにした NeonAuthClient（本物の @neon/neon-js は読み込まない） */
function clientWith(auth: { requestPasswordReset?: () => Promise<unknown>; resetPassword?: () => Promise<unknown> })
{
    const c = new NeonAuthClient("https://auth.example.test");
    (c as unknown as { client: unknown }).client = auth;
    return c;
}
const apiError = (status: number, code = "") => Object.assign(new Error(code), { name: "AuthApiError", status, code });

beforeEach(() =>
{
    // テストは Node で動くので、redirectTo を作るための window.location だけ用意する
    vi.stubGlobal("window", { location: { origin: "http://localhost:5173", pathname: "/" } });
});
afterEach(() =>
{
    vi.unstubAllGlobals();
});

describe("NeonAuthClient.resetPassword", () =>
{
    it("成功", async () =>
    {
        const c = clientWith({ resetPassword: async () => ({ data: { status: true }, error: null }) });
        expect(await c.resetPassword("tok", "abcd1234")).toEqual({ ok: true });
    });
    it("期限切れの token（結果の error で返る）→ badLink", async () =>
    {
        const c = clientWith({
            resetPassword: async () => ({ data: null, error: { status: 400, code: "INVALID_TOKEN" } }),
        });
        expect(await c.resetPassword("tok", "abcd1234")).toEqual({ ok: false, error: BAD_LINK });
    });
    it("期限切れの token（例外で投げられる）→ badLink", async () =>
    {
        const c = clientWith({
            resetPassword: async () =>
            {
                throw apiError(400, "INVALID_TOKEN");
            },
        });
        expect(await c.resetPassword("tok", "abcd1234")).toEqual({ ok: false, error: BAD_LINK });
    });
    it("パスワードの条件違い → weak", async () =>
    {
        const c = clientWith({
            resetPassword: async () =>
            {
                throw apiError(400, "PASSWORD_TOO_SHORT");
            },
        });
        expect(await c.resetPassword("tok", "abcd1234")).toEqual({ ok: false, error: WEAK });
    });
    it("本当に通信できない → net", async () =>
    {
        const c = clientWith({
            resetPassword: async () =>
            {
                throw new TypeError("Failed to fetch");
            },
        });
        expect(await c.resetPassword("tok", "abcd1234")).toEqual({ ok: false, error: NET });
    });
});

describe("NeonAuthClient.requestReset", () =>
{
    it("今のページの URL を redirectTo に渡す", async () =>
    {
        const requestPasswordReset = vi.fn(async () => ({ data: { status: true }, error: null }));
        const c = clientWith({ requestPasswordReset });
        expect(await c.requestReset("a@example.com")).toEqual({ ok: true });
        expect(requestPasswordReset).toHaveBeenCalledWith({
            email: "a@example.com",
            redirectTo: "http://localhost:5173/",
        });
    });
    // 登録されていないメールでも Neon は 200 を返す。エラーが返るのは設定の異常などなので、成功扱いにしない（12/16 レビュー）
    it("403（戻り先の URL が許可されていない等、例外で返る）→ resetFailed", async () =>
    {
        const c = clientWith({
            requestPasswordReset: async () =>
            {
                throw apiError(403, "INVALID_ORIGIN");
            },
        });
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: RESET_FAILED });
    });
    it("400（結果の error で返る）→ resetFailed", async () =>
    {
        const c = clientWith({ requestPasswordReset: async () => ({ data: null, error: { status: 400 } }) });
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: RESET_FAILED });
    });
    it("429（送りすぎ）→ net", async () =>
    {
        const c = clientWith({ requestPasswordReset: async () => ({ data: null, error: { status: 429 } }) });
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: NET });
    });
    it("サーバーのエラー（500）→ net", async () =>
    {
        const c = clientWith({
            requestPasswordReset: async () =>
            {
                throw apiError(500);
            },
        });
        expect(await c.requestReset("a@example.com")).toEqual({ ok: false, error: NET });
    });
});

// ---------- lib/resetLink：メールのリンクから戻ってきた URL を読んで消す ----------

describe("takeResetLink", () =>
{
    /** window.location と history.replaceState のダミー。replaceState で変えた URL を url に残す */
    function stubUrl(search: string, pathname = "/", hash = "")
    {
        const state = { url: "" };
        vi.stubGlobal("window", {
            location: { search, pathname, hash },
            history: {
                replaceState: (_d: unknown, _t: string, url: string) =>
                {
                    state.url = url;
                },
            },
        });
        return state;
    }

    it("?token=… を読んで、URL から消す", () =>
    {
        const s = stubUrl("?token=abc", "/app");
        expect(takeResetLink()).toEqual({ token: "abc", bad: false });
        expect(s.url).toBe("/app");
    });
    it("?error=INVALID_TOKEN は無効なリンクとして読み、URL から消す", () =>
    {
        const s = stubUrl("?error=INVALID_TOKEN");
        expect(takeResetLink()).toEqual({ token: "", bad: true });
        expect(s.url).toBe("/");
    });
    it("ほかの ?error=（Google ログインの失敗など）は触らない", () =>
    {
        const s = stubUrl("?error=access_denied");
        expect(takeResetLink()).toBeNull();
        expect(s.url).toBe("");
    });
    it("token 以外の値と # は残す", () =>
    {
        const s = stubUrl("?token=abc&lang=ja", "/", "#top");
        expect(takeResetLink()).toEqual({ token: "abc", bad: false });
        expect(s.url).toBe("/?lang=ja#top");
    });
    it("何も付いていなければ null（URL も変えない）", () =>
    {
        const s = stubUrl("");
        expect(takeResetLink()).toBeNull();
        expect(s.url).toBe("");
    });
});
