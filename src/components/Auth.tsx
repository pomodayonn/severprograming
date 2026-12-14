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
//   ログイン →「パスワードを忘れた方」→ メール入力（G001:forgotPassword）→「メールを送りました」
//   メールのリンクを開く → Neon Auth が確かめて、このページに ?token=… を付けて戻す →「新しいパスワード」（G001:resetPassword）
//   → 変更できたらログインの表示に戻る。リンクが無効・期限切れなら ?error=INVALID_TOKEN で戻り、メール入力からやり直す
//   token は読んだらすぐ URL から消す（履歴や画面共有に残さないため）
import { useEffect, useState } from "react";
import { Mascot } from "./Mascot";
import { useApp } from "../state/app";
import { controller, type ControllerResult, type EventOf, type ParamsOf } from "../controller/Controller";
import { Header } from "./Shell";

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

/** ボタンを Controller に渡し、結果に応じて画面を移るかエラーを出す。送信中は押せなくする */
function useEvent<S extends "G001" | "G002">(screen: S)
{
    const { enter, nav } = useApp();
    const [busy, setBusy] = useState(false),
        [err, setErr] = useState("");
    /** 成功したら true、エラーなら false（画面を移らない操作で、成功したかを知るため） */
    const send = async <E extends EventOf<S>>(eventId: E, params?: ParamsOf<S, E>): Promise<boolean> =>
    {
        if (busy)
        {
            return false;
        }
        setErr("");
        setBusy(true);
        const r: ControllerResult = await controller.handleRequest(screen, eventId, params);
        setBusy(false);
        if (r.error)
        {
            setErr(r.error);
            return false;
        }
        if (r.student)
        {
            enter(r.student);
        }
        else if (r.next)
        {
            nav({ s: r.next });
        }
        return true;
    };
    return { busy, err, setErr, send };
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

/** G001 の中の表示。ログイン／メール入力（送信済みを含む）／新しいパスワード */
type LoginView = "login" | "forgot" | "reset";

/** メールのリンクから戻ってきたかを URL で見る。?token=… は新しいパスワード、?error=INVALID_TOKEN は無効・期限切れのリンク */
function readResetLink(): { token: string; bad: boolean }
{
    const q = new URLSearchParams(window.location.search);
    return { token: q.get("token") ?? "", bad: q.get("error") === "INVALID_TOKEN" };
}

export function Login()
{
    const [mail, setMail] = useState(""),
        [pass, setPass] = useState("");
    const { busy, err, setErr, send } = useEvent("G001");
    const [link] = useState(readResetLink);
    const [view, setView] = useState<LoginView>(link.token ? "reset" : link.bad ? "forgot" : "login"),
        [notice, setNotice] = useState("");
    useEffect(() =>
    {
        if (link.token || link.bad)
        {
            window.history.replaceState(null, "", window.location.pathname); // token を URL から消す
        }
    }, [link]);
    const login = () => send("login", { mail, pass });
    if (view === "forgot")
    {
        return <ForgotForm firstMail={mail} badLink={link.bad} onBack={() => setView("login")} />;
    }
    if (view === "reset")
    {
        return (
            <ResetForm
                token={link.token}
                onDone={() =>
                {
                    setNotice("パスワードを変更しました。新しいパスワードでログインしてください");
                    setView("login");
                }}
                onBack={() => setView("login")}
            />
        );
    }
    return (
        <Card title="ログイン">
            {notice && <p className="notice">{notice}</p>}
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

/** パスワードを忘れた方：メールアドレスを入れて再設定メールを送る。送ったら「メールを送りました」にする */
function ForgotForm({ firstMail, badLink, onBack }: { firstMail: string; badLink: boolean; onBack: () => void })
{
    const [mail, setMail] = useState(firstMail),
        [sent, setSent] = useState(false),
        [linkErr, setLinkErr] = useState(badLink);
    const { busy, err, setErr, send } = useEvent("G001");
    const request = async () =>
    {
        if (await send("forgotPassword", { mail }))
        {
            setSent(true);
        }
    };
    const back = (
        <div className="row c">
            <button className="link" onClick={onBack}>
                ← ログインへ戻る
            </button>
        </div>
    );
    if (sent)
    {
        // 登録されていないメールでも同じ表示にする（登録済みかどうかを他人に知られないため）
        return (
            <Card title="メールを送りました">
                <p className="notice">
                    {mail} が登録されていれば、パスワード再設定のメールが届きます。メールのリンクを15分以内に開いてください。
                </p>
                <p className="mute hint">届かないときは、迷惑メールのフォルダも確かめてください。</p>
                {back}
            </Card>
        );
    }
    return (
        <Card title="パスワードの再設定">
            {linkErr && <div className="err">再設定のリンクが無効か、期限（15分）が切れています。もう一度メールを送ってください</div>}
            <p className="mute">登録したメールアドレスに、パスワードを再設定するためのリンクを送ります。</p>
            <label>
                メールアドレス
                <input
                    type="email"
                    value={mail}
                    onChange={(e) =>
                    {
                        setMail(e.target.value);
                        setErr("");
                        setLinkErr(false);
                    }}
                    onKeyDown={e => e.key === "Enter" && request()}
                    autoComplete="email"
                />
            </label>
            {err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy} onClick={request}>
                    {busy ? "送信中…" : "再設定メールを送る"}
                </button>
            </div>
            {back}
        </Card>
    );
}

/** メールのリンクから開いたとき：新しいパスワードを 2 回入れて変更する */
function ResetForm({ token, onDone, onBack }: { token: string; onDone: () => void; onBack: () => void })
{
    const [pass, setPass] = useState(""),
        [passConfirm, setPassConfirm] = useState("");
    const { busy, err, setErr, send } = useEvent("G001");
    const reset = async () =>
    {
        if (await send("resetPassword", { token, pass, passConfirm }))
        {
            onDone();
        }
    };
    const clear = (f: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) =>
    {
        f(e.target.value);
        setErr("");
    };
    return (
        <Card title="新しいパスワード">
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
            {err && <div className="err">{err}</div>}
            <div className="row c">
                <button className="btn pri lg wide" disabled={busy} onClick={reset}>
                    {busy ? "変更中…" : "変更する"}
                </button>
            </div>
            <div className="row c">
                <button className="link" onClick={onBack}>
                    ← ログインへ戻る
                </button>
            </div>
        </Card>
    );
}

export function Register()
{
    const [mail, setMail] = useState(""),
        [pass, setPass] = useState(""),
        [passConfirm, setPassConfirm] = useState("");
    const { busy, err, setErr, send } = useEvent("G002");
    const register = () => send("frastloginbutton", { mail, pass, passConfirm });
    const clear = (f: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) =>
    {
        f(e.target.value);
        setErr("");
    };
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
            <div className="row c">
                <button className="link" onClick={() => send("back")}>
                    ← ログインへ戻る
                </button>
            </div>
        </Card>
    );
}
