// AccountManager（Entity Manager／フロントエンド）：アカウントの登録・ログイン・ログアウト。
// 中では NeonAuthClient を呼ぶだけ。ログインしたら SyncManager の pullAll() でデータを受け取る（Controller でつないである）。
// 【このファイルで何が起きているか】
// 登録・ログイン・ログアウトの「確認係」です（Manager）。
// 1. 画面から来たメールとパスワードを確かめる（空欄・メールの形・8〜16文字で英字と数字）
// 2. よければ NeonAuthClient に頼んで、Neon Auth に登録・ログインしてもらう
// 3. ログインできたら SyncManager.pullAll で、アカウント（Neon）のデータを端末に受け取る
//    11/23：ページを開き直したとき（getCurrentStudent）は、前回受け取ってから30分以内なら受け取らない（pullIfStale）。
//    すぐに別の端末の変更を見たいときは、ヘッダーの「最新にする」（refresh）で受け取り直す
// だめなときは AccountError（画面に出す文）を throw し、Controller がその文を画面に出す
// 12/16：パスワード再設定（確認コード方式）を追加。requestPasswordReset → checkResetCode → resetPassword の順に呼ばれる。
//   どれもログイン状態は変わらないので、同期の排他（withAccountTransition）や pullAll は使わない
import type { Student } from "../beans/Student";
import type { NeonAuthClient } from "../boundary/NeonAuthClient";
import { AppError } from "./common";
import { clearStudentData } from "../dao/idb";
import { withSyncExclusive } from "../lib/syncExclusive";
import { AUTH_MSG } from "../lib/authMessages";

/** 画面に出す文を持ったエラー。Controller がそのまま画面に渡す */
export class AccountError extends AppError
{}

/** SyncManager のうち AccountManager が使う部分（ログインで受け取る・ログアウトの前に送る） */
interface PullOnLogin {
    readonly enabled: boolean;
    pullAll(expectedStudentId?: string): Promise<void>;
    pullIfStale(): Promise<void>;
    forgetPull(studentId: string): Promise<void>;
    sendAll(expectedStudentId?: string): Promise<boolean>;
}

/** logout() の結果。done＝ログアウトした、unsent＝アカウントに送れていない変更があるので、消さずに止めた */
type LogoutResult = "done" | "unsent";

const nfkc = (s: string) => s.normalize("NFKC").trim(); // 全角英数で打っても同じ文字として扱う
/** 確認コードを、全角や空白入りで貼り付けても通るようにそろえる */
const normalizeCode = (s: string) => nfkc(s).replace(/\s/g, "");
const emailOk = (v: string) => v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

export class AccountManager
{
    constructor(
        private readonly authClient: NeonAuthClient,
        private readonly syncManager: PullOnLogin | null = null,
    )
    {}

    /** 登録する。空欄・メールの形・パスワードの条件・再入力との一致を確かめてから Neon Auth に頼む */
    async register(mail: string, pass: string, passConfirm: string): Promise<Student>
    {
        const m = nfkc(mail).toLowerCase(),
            p = nfkc(pass);
        if (!m || !pass || !passConfirm)
        {
            throw new AccountError("入力されていない項目があります");
        }
        if (!emailOk(m))
        {
            throw new AccountError(AUTH_MSG.badMail);
        }
        if (!this.checkPassword(p))
        {
            throw new AccountError(AUTH_MSG.weak);
        }
        if (p !== nfkc(passConfirm))
        {
            throw new AccountError("パスワードが一致しません");
        }
        const r = await this.withAccountTransition(() => this.authClient.signUp(m, p)); // メールの重複は Neon Auth がエラーで返す
        if (!r.ok)
        {
            throw new AccountError(r.error);
        }
        return r.student; // 新規登録はアカウントにデータがないので pullAll はしない
    }

    /** ログインして、続けてアカウントのデータを受け取る */
    async login(mail: string, pass: string): Promise<Student>
    {
        if (!nfkc(mail) || !pass)
        {
            throw new AccountError("入力されていない項目があります");
        }
        const r = await this.withAccountTransition(() => this.authClient.signIn(nfkc(mail).toLowerCase(), nfkc(pass)));
        if (!r.ok)
        {
            throw new AccountError(r.error);
        }
        // 最新化は自分で共通ロックを取得するため、認証変更のロック外で実行する。
        await this.pull(r.student.studentId);
        return r.student;
    }

    /**
     * パスワード再設定の確認コードをメールで送ってもらう（G001「パスワードを忘れた方」）。
     * 登録されていないメールでも成功と同じに終わる（登録済みかどうかを他人に知られないため）
     */
    async requestPasswordReset(mail: string): Promise<void>
    {
        const m = nfkc(mail).toLowerCase();
        if (!m)
        {
            throw new AccountError("入力されていない項目があります");
        }
        if (!emailOk(m))
        {
            throw new AccountError(AUTH_MSG.badMail);
        }
        const r = await this.authClient.requestReset(m);
        if (!r.ok)
        {
            throw new AccountError(r.error);
        }
    }

    /**
     * 確認コードが正しいかを確かめる（12/16：コードの画面と新しいパスワードの画面を分けた。1 画面目で使う）。
     * コードの桁数は Neon 側の設定なので、ここでは空欄だけ確かめる
     */
    async checkResetCode(mail: string, code: string): Promise<void>
    {
        const m = nfkc(mail).toLowerCase(),
            c = normalizeCode(code);
        if (!m || !c)
        {
            throw new AccountError("入力されていない項目があります");
        }
        const r = await this.authClient.checkResetCode(m, c);
        if (!r.ok)
        {
            throw new AccountError(r.error, r.kind); // kind：確認コードのエラーなら画面が種類で見分ける
        }
    }

    /**
     * メールで届いた確認コードで、新しいパスワードに変える（12/16：リンク方式から確認コード方式に変更）。
     * パスワードの条件は新規登録（register）と同じ。ログイン状態は変わらないので同期の排他は使わない。
     * コードの桁数は Neon 側の設定なので、ここでは空欄だけ確かめる（違えば Neon が INVALID_OTP を返す）
     */
    async resetPassword(mail: string, code: string, pass: string, passConfirm: string): Promise<void>
    {
        const m = nfkc(mail).toLowerCase(),
            c = normalizeCode(code),
            p = nfkc(pass);
        if (!m || !c || !pass || !passConfirm)
        {
            throw new AccountError("入力されていない項目があります");
        }
        if (!this.checkPassword(p))
        {
            throw new AccountError(AUTH_MSG.weak);
        }
        if (p !== nfkc(passConfirm))
        {
            throw new AccountError("パスワードが一致しません");
        }
        const r = await this.authClient.resetPassword(m, c, p);
        if (!r.ok)
        {
            throw new AccountError(r.error, r.kind); // kind：確認コードのエラーなら画面が種類で見分ける
        }
    }

    /** Google でログインする。ページが移動するので、戻ってきた後は getCurrentStudent() で分かる */
    async loginWithGoogle(): Promise<void>
    {
        await this.withAccountTransition(() => this.authClient.signInWithGoogle());
    }

    /**
   * ログアウトする。ふだんは端末のデータは消さない。
   * clearLocal が true なら、この端末にあるこの学生のデータも消す（学校のPCなど、ほかの人も使う端末のため）。
   *   1. まだアカウントに送っていない変更を先に送る
   *   2. 送れなかったら、消さずに "unsent" を返す（画面が「消すと戻せません」と確認する）
   *   3. 確認して force を true にして呼び直したら、送れなくても消す
   */
    async logout(clearLocal = false, force = false): Promise<LogoutResult>
    {
        const initial = await this.readTransitionSession();
        const s = initial?.student;
        if (clearLocal && s)
        {
            // sendAllは自分で同期ロックを取得する。ここではまだ認証変更のロックを保持しない。
            const sent = (await this.syncManager?.sendAll(s.studentId)) ?? false;
            if (!sent && !force)
            {
                return "unsent";
            }
        }
        return this.withAccountTransition(async (): Promise<LogoutResult> =>
        {
            const latest = await this.readTransitionSession();
            // 学生と取得可能な認証世代の両方を再照合。世代の取得不能への変化も拒否する。
            if (initial?.student.studentId !== latest?.student.studentId || initial?.sessionId !== latest?.sessionId)
            {
                if (clearLocal)
                {
                    return "unsent";
                }
                throw new AccountError("ログイン状態が変わったためログアウトを中止しました");
            }
            if (clearLocal && s)
            {
                // forceでもDAOの送達保護は迂回しない。
                try
                {
                    await clearStudentData(s.studentId);
                }
                catch
                {
                    return "unsent";
                }
            }
            if (s)
            {
                await this.syncManager?.forgetPull(s.studentId).catch(() =>
                {});
            }
            await this.authClient.signOut();
            return "done";
        });
    }

    /**
   * ログイン中の学生（画面を開き直したとき・Google から戻ったときの確認にも使う）。
   * 11/23：前回受け取ってから30分以内なら受け取らず、端末のデータをそのまま使う
   */
    async getCurrentStudent(): Promise<Student | null>
    {
        const s = await this.authClient.getSession();
        if (s)
        {
            try
            {
                await this.syncManager?.pullIfStale();
            }
            catch
            {
                /* 同期の失敗はログインの失敗にしない */
            }
        }
        return s;
    }

    /**
   * 「最新にする」ボタン（11/23）。30分たっていなくても、アカウントのデータを受け取り直す。
   * pull() と違って、失敗したら画面に知らせる（押した人は結果を知りたいので）
   */
    async refresh(): Promise<void>
    {
        if (!this.syncManager?.enabled)
        {
            throw new AccountError("アカウントと同期する設定がないため、最新にできません");
        }
        if (!(await this.authClient.getSession()))
        {
            throw new AccountError("ログインしていないため、最新にできません");
        }
        try
        {
            await this.syncManager.pullAll();
        }
        catch (e)
        {
            throw new AccountError(
                e instanceof Error && e.message ? e.message : "最新にできませんでした。時間をおいて試してください",
            );
        }
    }

    /** 8〜16文字で、英字と数字を両方含むか（Neon Auth が確認するか分からないので自分たちで確認する） */
    checkPassword(pass: string): boolean
    {
        return pass.length >= 8 && pass.length <= 16 && /[A-Za-z]/.test(pass) && /\d/.test(pass);
    }

    /** アプリ内の認証変更を旧/新同期と共通の排他で囲む。非対応環境の旧動作のみ維持。 */
    private async withAccountTransition<T>(run: () => Promise<T>): Promise<T>
    {
        try
        {
            return await withSyncExclusive(run, false);
        }
        catch (e)
        {
            if (e instanceof AccountError)
            {
                throw e;
            }
            throw new AccountError("同期中または認証状態を確認できないため操作を保留しました。時間をおいて試してください");
        }
    }

    private async readTransitionSession()
    {
        try
        {
            return await this.authClient.getSessionForTransition();
        }
        catch
        {
            throw new AccountError("ログイン状態を確認できないため操作を中止しました");
        }
    }

    /** 受け取りに失敗しても、端末のデータでそのまま使えるようにする */
    private async pull(expectedStudentId: string)
    {
        try
        {
            await this.syncManager?.pullAll(expectedStudentId);
        }
        catch
        {
            /* 同期の失敗はログインの失敗にしない */
        }
    }
}
