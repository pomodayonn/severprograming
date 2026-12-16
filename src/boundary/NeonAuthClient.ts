// NeonAuthClient（Boundary／フロントエンド）：Neon Auth とやり取りする窓口。
// .env の VITE_NEON_AUTH_URL の Neon Auth（@neon/neon-js の auth）を使う。
// 11/22：Neon の準備ができる前に使っていた「お試しログイン」（端末の中だけで動くログイン）はなくした。
//   VITE_NEON_AUTH_URL が空のときは、ログイン・登録で「ログインの設定がありません」と出る
// 11/22：Student は types.ts の仮の形（id・email・createdAt）をやめて、src/beans/Student.ts（studentId・mail・registeredAt）を使う
//
// 【このファイルで何が起きているか】
// ログイン・登録・ログアウトを、Neon Auth（ログインの外部サービス）に頼む窓口です。
// パスワードは Neon Auth が持ち、アプリは見ない
// 流れの例（ログイン）：G001 画面 → Controller → AccountManager.login → ここの signIn → Neon Auth
// ログインに成功すると、Neon Auth がブラウザに「ログイン中」の印（セッション）を残す。
// 次にページを開いたときは getSession でその印を確かめるので、もう一度パスワードを入れなくてよい
import { Student } from "../beans/Student";
import { now } from "../beans/DateTime";
import { AUTH_MSG } from "../lib/authMessages";

/** Neon Auth からの結果。失敗したときは画面に出す文を error に入れる */
type AuthResult = { ok: true; student: Student } | { ok: false; error: string };
/** パスワード再設定の結果。学生の情報は返さないので、成功か失敗（画面に出す文）だけ */
type ResetResult = { ok: true } | { ok: false; error: string };
/** 同一の認証応答から取得した同期用の認証情報 */
type SyncSession = {
    studentId: string;
    token: string;
};
/** 未接続の原子的同期用。認証応答に世代IDがなければ利用不可。JWTを世代IDにしない。 */
export type AtomicSyncSession = SyncSession & { sessionId: string };
type TransitionSession = { student: Student; sessionId: string | null };

const MSG = AUTH_MSG; // 画面に出す文は lib/authMessages.ts にまとめてある

// ---------- Neon Auth の型（@neon/neon-js の auth で使う分だけ） ----------
type NeonUser = { id: string; email: string; createdAt?: string | Date };
type NeonRes<T> = { data: T | null; error: { code?: string; message?: string; status?: number } | null };
type NeonSession = { token: string; id?: unknown; userId?: unknown };
interface NeonAuth {
    signUp: { email(a: { name: string; email: string; password: string }): Promise<NeonRes<{ user: NeonUser }>> };
    signIn: {
        email(a: { email: string; password: string }): Promise<NeonRes<{ user: NeonUser }>>;
        social(a: { provider: "google"; callbackURL: string }): Promise<unknown>;
    };
    signOut(): Promise<unknown>;
    getSession(): Promise<NeonRes<{ user: NeonUser; session: NeonSession }>>;
    // 12/16：パスワード再設定は確認コード（OTP）方式。Neon のドキュメントどおり forgetPassword.emailOtp でコードを送る
    forgetPassword: { emailOtp(a: { email: string }): Promise<NeonRes<{ success: boolean }>> };
    emailOtp: {
        checkVerificationOtp(a: { email: string; otp: string; type: "forget-password" }): Promise<NeonRes<{ success: boolean }>>;
        resetPassword(a: { email: string; otp: string; password: string }): Promise<NeonRes<{ success: boolean }>>;
    };
}
const toStudent = (u: NeonUser): Student =>
    new Student({
        studentId: u.id,
        mail: u.email,
        registeredAt: u.createdAt ? new Date(u.createdAt).toISOString() : now(),
    });

export class NeonAuthClient
{
    private client: NeonAuth | null = null;

    /** url は .env の VITE_NEON_AUTH_URL。空だとログインできない */
    constructor(private readonly url?: string)
    {}

    /** Neon Auth の URL が設定されているか（false ならログインも同期もできない） */
    get neon(): boolean
    {
        return !!this.url;
    }

    /** 登録する */
    async signUp(email: string, password: string): Promise<AuthResult>
    {
        if (!this.neon)
        {
            return { ok: false, error: MSG.noConfig };
        }
        try
        {
            const r = await (await this.auth()).signUp.email({ name: email.split("@")[0] || "User", email, password });
            return r.error || !r.data ? this.fail(r.error ?? {}, "up") : { ok: true, student: toStudent(r.data.user) };
        }
        catch (e)
        {
            return this.failThrown(e, "up");
        }
    }

    /** ログインする */
    async signIn(email: string, password: string): Promise<AuthResult>
    {
        if (!this.neon)
        {
            return { ok: false, error: MSG.noConfig };
        }
        try
        {
            const r = await (await this.auth()).signIn.email({ email, password });
            return r.error || !r.data ? this.fail(r.error ?? {}, "in") : { ok: true, student: toStudent(r.data.user) };
        }
        catch (e)
        {
            return this.failThrown(e, "in");
        }
    }

    /** Google でログインする（Neon の管理画面で Google ログインを有効にしておく）。ページが Google に移動し、戻ってきたら getSession で分かる */
    async signInWithGoogle(): Promise<void>
    {
        if (!this.neon)
        {
            return;
        } // 設定がないときは何もしない
        await (await this.auth()).signIn.social({
            provider: "google",
            callbackURL: window.location.origin + window.location.pathname,
        });
    }

    /**
     * パスワード再設定の確認コード（OTP）をメールで送ってもらう。
     * 登録されていないメールでも Neon は成功（200）を返すので、どのメールが登録済みかは他人に分からない。
     * そのため、エラーが返るのは設定や通信の問題だけで、成功扱いにはしない
     */
    async requestReset(email: string): Promise<ResetResult>
    {
        if (!this.neon)
        {
            return { ok: false, error: MSG.noConfig };
        }
        try
        {
            const r = await (await this.auth()).forgetPassword.emailOtp({ email });
            return r.error ? this.resetFail(r.error.status, r.error.code, "request") : { ok: true };
        }
        catch (e)
        {
            const x = (e ?? {}) as { name?: string; status?: number; code?: string };
            const known = typeof x.status === "number" || x.name === "AuthApiError";
            return this.resetFail(known ? (x.status ?? 400) : undefined, x.code, "request");
        }
    }

    /**
     * 確認コードが正しいかだけを確かめる（12/16：コードの画面と新しいパスワードの画面を分けたため）。
     * 正しいときはコードを使い切らないので、続く resetPassword で同じコードを使える。間違えると 1 回分数えられる
     */
    async checkResetCode(email: string, otp: string): Promise<ResetResult>
    {
        if (!this.neon)
        {
            return { ok: false, error: MSG.noConfig };
        }
        try
        {
            const r = await (await this.auth()).emailOtp.checkVerificationOtp({ email, otp, type: "forget-password" });
            return r.error ? this.resetFail(r.error.status, r.error.code, "reset") : { ok: true };
        }
        catch (e)
        {
            const x = (e ?? {}) as { name?: string; status?: number; code?: string };
            const known = typeof x.status === "number" || x.name === "AuthApiError";
            return this.resetFail(known ? (x.status ?? 400) : undefined, x.code, "reset");
        }
    }

    /** メールで届いた確認コード（otp）と新しいパスワードで、パスワードを変える */
    async resetPassword(email: string, otp: string, newPassword: string): Promise<ResetResult>
    {
        if (!this.neon)
        {
            return { ok: false, error: MSG.noConfig };
        }
        try
        {
            const r = await (await this.auth()).emailOtp.resetPassword({ email, otp, password: newPassword });
            return r.error ? this.resetFail(r.error.status, r.error.code, "reset") : { ok: true };
        }
        catch (e)
        {
            const x = (e ?? {}) as { name?: string; status?: number; code?: string };
            const known = typeof x.status === "number" || x.name === "AuthApiError";
            return this.resetFail(known ? (x.status ?? 400) : undefined, x.code, "reset");
        }
    }

    /** ログアウトする */
    async signOut(): Promise<void>
    {
        if (!this.neon)
        {
            return;
        }
        try
        {
            await (await this.auth()).signOut();
        }
        catch
        {
            /* 端末側はログアウト扱いにする */
        }
    }

    /** 今ログインしている学生を返す。いなければ null */
    async getSession(): Promise<Student | null>
    {
        if (!this.neon)
        {
            return null;
        }
        try
        {
            const r = await (await this.auth()).getSession();
            return r.data?.user ? toStudent(r.data.user) : null;
        }
        catch
        {
            return null;
        }
    }

    /** サーバー（Render）に送る JWT（getSession() の session.token）。ログインしていなければ null */
    async getAccessToken(): Promise<string | null>
    {
        if (!this.neon)
        {
            return null;
        }
        try
        {
            const r = await (await this.auth()).getSession();
            return r.data?.session?.token ?? null;
        }
        catch
        {
            return null;
        }
    }

    /**
   * 学生IDとアクセストークンを
   * 同一の認証応答から取得する。
   */
    async getSyncSession(): Promise<SyncSession | null>
    {
        if (!this.neon)
        {
            return null;
        }

        try
        {
            const r = await (await this.auth()).getSession();

            if (r.error)
            {
                return null;
            }

            const studentId = r.data?.user?.id;
            const token = r.data?.session?.token;

            if (!studentId || !token)
            {
                return null;
            }

            return {
                studentId,
                token,
            };
        }
        catch
        {
            return null;
        }
    }

    /** 認証応答内の世代IDと所有者を照合。実SDKが値を返さない場合は新経路を許可しない。 */
    async getAtomicSyncSession(): Promise<AtomicSyncSession | null>
    {
        if (!this.neon)
        {
            return null;
        }
        try
        {
            const r = await (await this.auth()).getSession();
            if (r.error || !r.data)
            {
                return null;
            }
            const sid = r.data.user?.id,
                session = r.data.session;
            if (
                typeof sid !== "string" ||
                !sid.trim() ||
                !session ||
                session.userId !== sid ||
                typeof session.id !== "string" ||
                !session.id.trim() ||
                typeof session.token !== "string" ||
                !session.token.trim() ||
                session.id === session.token
            )
            {
                return null;
            }
            return { studentId: sid, sessionId: session.id, token: session.token };
        }
        catch
        {
            return null;
        }
    }

    /** 既存ログアウト用。認証エラーを未ログインへ変換しない。世代IDのない旧環境はnullで区別。 */
    async getSessionForTransition(): Promise<TransitionSession | null>
    {
        if (!this.neon)
        {
            return null;
        }
        try
        {
            const r = await (await this.auth()).getSession();
            if (r.error)
            {
                throw new Error(MSG.net);
            }
            if (!r.data)
            {
                return null;
            }
            const u = r.data.user,
                session = r.data.session;
            if (
                !u ||
                typeof u.id !== "string" ||
                !u.id.trim() ||
                !session ||
                (session.userId !== undefined && session.userId !== u.id)
            )
            {
                throw new Error(MSG.net);
            }
            const sessionId =
                session.userId === u.id && typeof session.id === "string" && !!session.id.trim() && session.id !== session.token
                    ? session.id
                    : null;
            return { student: toStudent(u), sessionId };
        }
        catch
        {
            throw new Error(MSG.net);
        }
    }

    // ---------- ここから private ----------
    private async auth(): Promise<NeonAuth>
    {
        if (!this.client)
        {
            const { createAuthClient } = await import("@neon/neon-js/auth");
            this.client = createAuthClient(this.url!) as unknown as NeonAuth;
        }
        return this.client;
    }

    /**
   * 例外として投げられたエラーを画面の文にする。
   * Neon Auth は、パスワード違い（401）などを「結果の error」ではなく AuthApiError という例外で投げてくる。
   * HTTP の番号（status）が分かるものは fail() と同じ決まりで文を選び、本当に通信できなかったときだけ MSG.net にする
   */
    private failThrown(e: unknown, kind: "in" | "up"): AuthResult
    {
        const x = (e ?? {}) as { name?: string; status?: number; code?: string; message?: string };
        if (typeof x.status === "number" || x.name === "AuthApiError")
        {
            return this.fail({ status: x.status ?? 400, code: x.code, message: x.message }, kind);
        }
        return { ok: false, error: MSG.net };
    }

    private fail(e: NonNullable<NeonRes<unknown>["error"]>, kind: "in" | "up"): AuthResult
    {
        const code = e.code ?? "";
        if (kind === "up" && (code.includes("ALREADY_EXISTS") || e.status === 422))
        {
            return { ok: false, error: MSG.taken };
        }
        if (kind === "up" && code.includes("PASSWORD"))
        {
            return { ok: false, error: MSG.weak };
        }
        if (!e.status || e.status >= 500)
        {
            return { ok: false, error: MSG.net };
        }
        return { ok: false, error: kind === "in" ? MSG.wrong : MSG.taken };
    }

    /**
     * 再設定のエラーを画面の文にする。Neon Auth は失敗を「結果の error」でも「例外」でも返すので、どちらもここを通す。
     * status が分からない（本当に通信できなかった）・500番台・429（送りすぎ）は MSG.net。
     * メール送信（request）のそれ以外の失敗は MSG.resetFailed（12/16：以前は「送りました」扱いだったが、設定の異常に気づけないため直した）。
     * コードの確認（checkResetCode）と新しいパスワード（reset）は、間違えすぎ（TOO_MANY_ATTEMPTS）なら MSG.tooMany、パスワードの条件違いなら MSG.weak、
     * それ以外（INVALID_OTP・OTP_EXPIRED など、コードが違う・期限切れ）は MSG.badCode
     */
    private resetFail(status: number | undefined, code: string | undefined, kind: "request" | "reset"): ResetResult
    {
        if (!status || status >= 500 || status === 429)
        {
            return { ok: false, error: MSG.net };
        }
        if (kind === "request")
        {
            return { ok: false, error: MSG.resetFailed };
        }
        if ((code ?? "").includes("TOO_MANY_ATTEMPTS"))
        {
            return { ok: false, error: MSG.tooMany };
        }
        if ((code ?? "").includes("PASSWORD"))
        {
            return { ok: false, error: MSG.weak };
        }
        return { ok: false, error: MSG.badCode };
    }
}

/** アプリ全体で1つだけ使う NeonAuthClient（AccountManager と、サーバーを呼ぶ services/api.ts が使う） */
export const neonAuthClient = new NeonAuthClient(import.meta.env.VITE_NEON_AUTH_URL || undefined);
