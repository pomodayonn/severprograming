// G001 ログイン画面 / G002 アカウント登録画面
// ボタンを押したら Controller.handleRequest(画面ID, イベントID) に渡す。中身は AccountManager → NeonAuthClient
//
// 【このファイルで何が起きているか】
// ログイン画面（G001）と登録画面（G002）です。
// 1. メールとパスワードを入れてボタンを押す
// 2. useEvent の send が Controller に渡す（例：G001:login）
// 3. Controller → AccountManager → NeonAuthClient → Neon Auth の順に進む
// 4. 成功：enter(学生) で科目一覧（G003）へ／失敗：r.error の文を赤字で出す
// 「Google でログイン」は Google のページに移動し、ログインすると戻ってくる（戻ったら app.tsx が気づく）
// 12/15：「パスワードを忘れた方」を追加。G001 の中で表示を切り替える（新しい画面 ID は作らない）
// 12/16：チームの多数決で、リンク方式から確認コード（OTP）方式に変更。URL に鍵（token）が出ない
//   ログイン →「パスワードを忘れた方」→ メール入力（G001:forgotPassword）→ 確認コードのメールが届く
//   →「確認コード」の表示で、コードを確かめる（G001:checkResetCode）
//   →「新しいパスワード」の表示で、2 回入れて変更する（G001:resetPassword）→ 変更できたらログインの表示に戻る
//   （12/16：フロント担当の要望で、確認コードと新しいパスワードを別の表示に分けた）
//   コードが違う・期限切れ・間違えすぎのときは、その場でエラーを出し、「コードを送り直す」でメール入力に戻れる
import { useEffect, useState } from "react";
import { Mascot } from "./Mascot";
import { useApp } from "../state/app";
import { controller, type ControllerResult, type EventOf, type ParamsOf } from "../controller/Controller";
import { Header } from "./Shell";
import { AUTH_MSG, type AuthErrorKind } from "../lib/authMessages";

/** 11/17：初めて来た人にも「何をするサイトか」が分かるように、ログイン・登録の上に説明を出す */
function About()
{
    return (
        <div className="about">
            <p className="lead">授業の資料とノートを、科目ごとにまとめて管理できます。</p>
            <ul>
                <li>授業資料を見ながらノートを取る</li>
                <li>学習項目のつながりを確認する</li>
                <li>AIでノートを整理し、テストで復習する</li>
            </ul>
        </div>
    );
}

function Card({ title, children }: { title: string; children: React.ReactNode })
{
    return (
        <div className="app">
            <Header plain />
            <div className="authwrap">
                <div className="card">
                    <div className="authlogo">
                        <Mascot size={60} mood="cheer" />
                    </div>
                    <h1 className="ctitle">{title}</h1>
                    <About />
                    <div className="cbody">{children}</div>
                </div>
            </div>
        </div>
    );
}

/** useEvent の send の結果 */
type SendResult = { ok: true } | { ok: false; error: string; kind?: AuthErrorKind };

/** ボタンを Controller に渡し、結果に応じて画面を移るかエラーを出す。送信中は押せなくする */
function useEvent<S extends "G001" | "G002">(screen: S)
{
    const { enter, nav } = useApp();
    const [busy, setBusy] = useState(false),
        [err, setErr] = useState("");
    /**
     * 成功したら { ok: true }、エラーなら { ok: false, error: 画面に出した文 }
     * （画面を移らない操作で、成功したか・どのエラーだったかを知るため）
     */
    const send = async <E extends EventOf<S>>(eventId: E, params?: ParamsOf<S, E>): Promise<SendResult> =>
    {
        if (busy)
        {
            return { ok: false, error: "" };
        }
        setErr("");
        setBusy(true);
        const r: ControllerResult = await controller.handleRequest(screen, eventId, params);
        setBusy(false);
        if (r.error)
        {
            setErr(r.error);
            return { ok: false, error: r.error, kind: r.errorKind };
        }
        if (r.student)
        {
            enter(r.student);
        }
        else if (r.next)
        {
            nav({ s: r.next });
        }
        return { ok: true };
    };
    /** 入力欄の onChange 用：値を入れて、出ているエラーを消す */
    const clear = (f: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) =>
    {
        f(e.target.value);
        setErr("");
    };
    return { busy, err, setErr, send, clear };
}

/** 「← ログインへ戻る」（新規登録・メール入力・新しいパスワードで使う） */
function BackLink({ onClick }: { onClick: () => void })
{
    return (
        <div className="row c">
            <button className="link" onClick={onClick}>
                ← ログインへ戻る
            </button>
        </div>
    );
}

function GoogleButton({ busy, onClick }: { busy: boolean; onClick: () => void })
{
    return (
        <>
            <div className="or">
                <span>または</span>
            </div>
            <div className="row c">
                <button className="btn wide" disabled={busy} onClick={onClick}>
                    Google でログイン
                </button>
            </div>
        </>
    );
}

/** G001 の中の表示。ログイン／パスワード再設定（メール入力 → 確認コードと新しいパスワード） */
type LoginView = "login" | "forgot";

export function Login()
{
    const [mail, setMail] = useState(""),
        [pass, setPass] = useState("");
    const { busy, err, setErr, send } = useEvent("G001");
    const [view, setView] = useState<LoginView>("login"),
        [notice, setNotice] = useState("");
    const login = () => send("login", { mail, pass });
    if (view === "forgot")
    {
        return (
            <ForgotForm
                firstMail={mail}
                onDone={(newMail) =>
                {
                    setMail(newMail); // 再設定したメールアドレスを、ログインの欄に入れておく
                    setPass("");
                    setNotice("パスワードを変更しました。新しいパスワードでログインしてください");
                    setView("login");
                }}
                onBack={() => setView("login")}
            />
        );
    }
    return (
        <Card title="ログイン">
            {notice && (
                <p className="notice" role="status">
                    {notice}
                </p>
            )}
            <label>
                メールアドレス
                <input
                    type="email"
                    value={mail}
                    onChange={(e) =>
                    {
                        setMail(e.target.value);
                        setErr("");
                    }}
                    autoComplete="email"
                />
            </label>
            <label>
                パスワード
                <input
                    type="password"
                    value={pass}
                    onChange={(e) =>
                    {
                        setPass(e.target.value);
                        setErr("");
                    }}
                    onKeyDown={e => e.key === "Enter" && login()}
                    autoComplete="current-password"
                />
            </label>
            <div className="forgot">
                <button
                    className="link"
                    disabled={busy}
                    onClick={() =>
                    {
                        setErr("");
                        setView("forgot");
                    }}
                >
                    パスワードを忘れた方
                </button>
            </div>
            {err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy} onClick={login}>
                    {busy ? "ログイン中…" : "ログイン"}
                </button>
            </div>
            <div className="row c">
                <span className="mute">初めて利用する方</span>
                <button className="btn line" disabled={busy} onClick={() => send("frastLoginButton")}>
                    新規登録
                </button>
            </div>
            <GoogleButton busy={busy} onClick={() => send("googleLogin")} />
        </Card>
    );
}

/**
 * 確認コードを間違えられる回数。Neon（Better Auth）の既定値と同じ 3 回（12/16 に実際に確認）。
 * 本当に止めているのは Neon 側。ここで数えるのは、使えなくなったコードを何度も試させないため（見た目の案内）
 */
const MAX_CODE_TRIES = 3;
/** 確認コードを送ったあと、次に送れるまでの秒数（連打で Neon の回数制限（429）に当たらないように） */
const RESEND_WAIT_SECONDS = 60;
/** 確認コードについてのエラーか（12/16：文の比較をやめ、Controller から届く種類で見分ける） */
const isCodeError = (kind?: AuthErrorKind): kind is AuthErrorKind => kind === "badCode" || kind === "tooMany";

/** パスワード再設定の中の段階。メール入力 → 確認コード → 新しいパスワード */
type ResetStep = "mail" | "code" | "password";

/**
 * パスワードを忘れた方。1. メールアドレスを入れて確認コードを送る → 2. 確認コードを確かめる → 3. 新しいパスワードを入れる。
 * 1 で送ったら、登録されていないメールでも 2 に進む（登録済みかどうかを他人に知られないため）
 */
function ForgotForm({ firstMail, onDone, onBack }: { firstMail: string; onDone: (mail: string) => void; onBack: () => void })
{
    const [mail, setMail] = useState(firstMail),
        [code, setCode] = useState(""),
        [step, setStep] = useState<ResetStep>("mail"),
        [fails, setFails] = useState(0), // 今のコードで間違えた回数
        [wait, setWait] = useState(0); // 次にコードを送れるまでの残り秒数
    useEffect(() =>
    {
        if (wait <= 0)
        {
            return;
        }
        const t = setTimeout(() => setWait(w => w - 1), 1000);
        return () => clearTimeout(t);
    }, [wait]);
    const { busy, err, send, clear } = useEvent("G001");
    const request = async () =>
    {
        if (wait > 0)
        {
            return;
        }
        if ((await send("forgotPassword", { mail })).ok)
        {
            setWait(RESEND_WAIT_SECONDS);
            setCode("");
            setFails(0); // 新しいコードなので、間違えた回数を 0 に戻す
            setStep("code");
        }
    };
    const resend = () => setStep("mail");
    /** 確認コードのエラー（違う・期限切れ・間違えすぎ）を数える。間違えすぎなら、その場で上限にする */
    const onCodeError = (kind: AuthErrorKind) => setFails(n => (kind === "tooMany" ? MAX_CODE_TRIES : n + 1));
    const locked = fails >= MAX_CODE_TRIES;
    if (step === "code")
    {
        return (
            <CodeForm
                mail={mail}
                code={code}
                setCode={setCode}
                locked={locked}
                wait={wait}
                onCodeError={onCodeError}
                onNext={() => setStep("password")}
                onResend={resend}
                onBack={onBack}
            />
        );
    }
    if (step === "password")
    {
        return (
            <NewPasswordForm
                mail={mail}
                code={code}
                locked={locked}
                wait={wait}
                onCodeError={onCodeError}
                onDone={() => onDone(mail)}
                onResend={resend}
                onBack={onBack}
            />
        );
    }
    return (
        <Card title="パスワードの再設定">
            <p className="mute">登録したメールアドレスに、パスワードを再設定するための確認コードを送ります。</p>
            <label>
                メールアドレス
                <input
                    type="email"
                    value={mail}
                    onChange={clear(setMail)}
                    onKeyDown={e => e.key === "Enter" && request()}
                    autoComplete="email"
                />
            </label>
            {err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy || wait > 0} onClick={request}>
                    {busy ? "送信中…" : wait > 0 ? `確認コードを送る（あと${wait}秒）` : "確認コードを送る"}
                </button>
            </div>
            <BackLink onClick={onBack} />
        </Card>
    );
}

/** 「コードを送り直す」（確認コード・新しいパスワードの表示で使う） */
function ResendLink({ busy, wait, onClick }: { busy: boolean; wait: number; onClick: () => void })
{
    return (
        <div className="row c">
            <button className="link" disabled={busy || wait > 0} onClick={onClick}>
                {wait > 0 ? `コードを送り直す（あと${wait}秒）` : "コードを送り直す"}
            </button>
        </div>
    );
}

/** 2. 確認コードを入れて確かめる。正しければ新しいパスワードの表示へ */
function CodeForm({
    mail,
    code,
    setCode,
    locked,
    wait,
    onCodeError,
    onNext,
    onResend,
    onBack,
}: {
    mail: string;
    code: string;
    setCode: (v: string) => void;
    locked: boolean;
    wait: number;
    onCodeError: (kind: AuthErrorKind) => void;
    onNext: () => void;
    onResend: () => void;
    onBack: () => void;
})
{
    const { busy, err, send, clear } = useEvent("G001");
    const check = async () =>
    {
        if (locked)
        {
            return;
        }
        const r = await send("checkResetCode", { mail, code });
        if (r.ok)
        {
            onNext();
        }
        else if (isCodeError(r.kind))
        {
            onCodeError(r.kind);
        }
    };
    return (
        <Card title="確認コード">
            <p className="notice" role="status">
                {mail} が登録されていれば、確認コードを書いたメールが届きます。届いたコードを入れてください。
            </p>
            <label>
                確認コード
                <input
                    type="text"
                    inputMode="numeric"
                    value={code}
                    disabled={locked}
                    onChange={clear(setCode)}
                    onKeyDown={e => e.key === "Enter" && check()}
                    autoComplete="one-time-code"
                />
            </label>
            {/* 3 回間違えたら、どんなエラーより「送り直して」の案内を優先して出す */}
            {locked ? <div className="err">{AUTH_MSG.tooMany}</div> : err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy || locked} onClick={check}>
                    {busy ? "確認中…" : "次へ"}
                </button>
            </div>
            <p className="mute hint">届かないときは、迷惑メールのフォルダも確かめてください。</p>
            <ResendLink busy={busy} wait={wait} onClick={onResend} />
            <BackLink onClick={onBack} />
        </Card>
    );
}

/** 3. 新しいパスワードを 2 回入れて変更する（確認コードは前の表示で入れたものを使う） */
function NewPasswordForm({
    mail,
    code,
    locked,
    wait,
    onCodeError,
    onDone,
    onResend,
    onBack,
}: {
    mail: string;
    code: string;
    locked: boolean;
    wait: number;
    onCodeError: (kind: AuthErrorKind) => void;
    onDone: () => void;
    onResend: () => void;
    onBack: () => void;
})
{
    const [pass, setPass] = useState(""),
        [passConfirm, setPassConfirm] = useState("");
    const { busy, err, send, clear } = useEvent("G001");
    const reset = async () =>
    {
        if (locked)
        {
            return;
        }
        const r = await send("resetPassword", { mail, code, pass, passConfirm });
        if (r.ok)
        {
            onDone();
        }
        else if (isCodeError(r.kind))
        {
            onCodeError(r.kind); // この表示の間にコードの期限が切れたときなど
        }
    };
    return (
        <Card title="新しいパスワード">
            <p className="mute">確認できました。新しいパスワードを入れてください。</p>
            <label>
                新しいパスワード
                <input type="password" value={pass} onChange={clear(setPass)} autoComplete="new-password" />
            </label>
            <label>
                新しいパスワード（確認）
                <input
                    type="password"
                    value={passConfirm}
                    onChange={clear(setPassConfirm)}
                    onKeyDown={e => e.key === "Enter" && reset()}
                    autoComplete="new-password"
                />
            </label>
            <p className="mute hint">8〜16文字の英数字（英字・数字の両方が必要）</p>
            {locked ? <div className="err">{AUTH_MSG.tooMany}</div> : err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy || locked} onClick={reset}>
                    {busy ? "変更中…" : "変更する"}
                </button>
            </div>
            {/* コードの期限がこの表示の間に切れたときのため */}
            <ResendLink busy={busy} wait={wait} onClick={onResend} />
            <BackLink onClick={onBack} />
        </Card>
    );
}

export function Register()
{
    const [mail, setMail] = useState(""),
        [pass, setPass] = useState(""),
        [passConfirm, setPassConfirm] = useState("");
    const { busy, err, send, clear } = useEvent("G002");
    const register = () => send("frastloginbutton", { mail, pass, passConfirm });
    return (
        <Card title="新規登録">
            <label>
                メールアドレス
                <input type="email" value={mail} onChange={clear(setMail)} autoComplete="email" />
            </label>
            <label>
                パスワード
                <input type="password" value={pass} onChange={clear(setPass)} autoComplete="new-password" />
            </label>
            <label>
                パスワード（確認）
                <input
                    type="password"
                    value={passConfirm}
                    onChange={clear(setPassConfirm)}
                    onKeyDown={e => e.key === "Enter" && register()}
                    autoComplete="new-password"
                />
            </label>
            <p className="mute hint">8〜16文字の英数字（英字・数字の両方が必要）</p>
            {err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy} onClick={register}>
                    {busy ? "登録中…" : "登録"}
                </button>
            </div>
            <GoogleButton busy={busy} onClick={() => send("googleLogin")} />
            <BackLink onClick={() => send("back")} />
        </Card>
    );
}
