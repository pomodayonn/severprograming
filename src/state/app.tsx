// アプリ全体の状態：ログイン中の学生・その学生のデータ・いまの画面・保存前のノート・確認ダイアログ
//
// 【このファイルで何が起きているか】
// アプリ全体で共有する「今の状態」を持っている所です。どの画面からでも useApp() で使える。
// ・account：ログイン中の学生（いなければ null）
// ・subjects・items・prerequisites・notes・tests・materials：その学生のデータ。Controller（G003:loadSubjects）で Manager から読む
//   11/21：前は data.subjects・data.tests（localStorage の写し）を画面が読んでいたが、Manager のデータだけを見るようにした。
//   追加・保存などのあとは reload() で読み直す（写しを手で同じように書き換えることはしない）
//   11/21 道B：どれも beans（src/beans）のまま持つ。「この科目の学習項目」などは lib/select.ts の関数で探す
// ・route  ：今どの画面か（例：{ s: "G004", subjectId: "...", itemId: "..." }）
// ・drafts ：まだ「保存」していないノートの下書き（学習項目IDごとに、ノートの部品 NotePart のリスト）
// ログインからの流れ
//   1. ページを開く → getCurrentStudent で、前のログインが続いているか確かめる
//   2. 続いていれば open()
//   3. Controller（G003:loadSubjects）で Manager から科目・テスト・資料を読む
// 11/21（福山）：前の保存場所（localStorage・IndexedDB "runndesu"）からの引っ越しはやめた（チームでデータは消えてよいと決めた）。
//   残っている前のデータは、ページを開いたときに removeOldData() で消す
// 12/1：確認の窓・名前を入れる窓の見た目は components/Dialogs.tsx に分けた（出す・閉じるの管理はここのまま）
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Route } from "../types";
import { rememberRoute, readRememberedRoute, forgetRememberedRoute, restoreRoute } from "../lib/routeResume";
import type { Student } from "../beans/Student";
import type { Subject } from "../beans/Subject";
import type { LearningItem } from "../beans/LearningItem";
import type { Prerequisite } from "../beans/Prerequisite";
import type { Note } from "../beans/Note";
import type { NotePart } from "../beans/NotePart";
import type { Test } from "../beans/Test";
import type { Material } from "../beans/Material";
import { removeOldData } from "../services/db";
import { controller, type NoteConflict, type StudentData } from "../controller/Controller";
import { toast } from "../components/toast";
import { AskDialog, NameDialog } from "../components/Dialogs";
import { nameError } from "../lib/logic";

/** 確認ダイアログのボタン。primary＝主な操作（紺）、danger＝消す操作（赤） */
export interface Btn
{
    label: string;
    value: string;
    primary?: boolean;
    danger?: boolean;
}
type NoteSaveOutcome = "failed" | "unconfirmed" | "sync-ok";
interface Ctx
{
    account: Student | null;
    ready: boolean;
    subjects: Subject[];
    items: LearningItem[];
    prerequisites: Prerequisite[];
    notes: Note[];
    tests: Test[];
    materials: Material[];
    loaded: boolean;
    reload: () => Promise<void>;
    route: Route;
    nav: (r: Route) => void;
    isCurrentView: (r: Route, a: Student | null) => boolean;
    drafts: Record<string, NotePart[]>;
    setDraft: (itemId: string, parts: NotePart[] | null) => void;
    wordRatioDrafts: Record<string, number>;
    setWordRatioDraft: (itemId: string, ratio: number, parts: NotePart[]) => void;
    tmp: Record<string, unknown>;
    setTmp: (p: Record<string, unknown>) => void;
    enter: (a: Student) => void;
    ask: (msg: string, buttons: Btn[]) => Promise<string>;
    askName: (title: string, initial?: string) => Promise<string | null>;
    guard: () => Promise<boolean>;
    save: (itemId: string) => Promise<NoteSaveOutcome>;
    go: (r: Route) => Promise<void>;
    logout: () => Promise<void>;
    /** 11/23：ヘッダーの「最新にする」。canRefresh＝同期する設定があるか、refreshing＝受け取っている最中か */
    canRefresh: boolean;
    refreshing: boolean;
    refresh: () => Promise<void>;
    retrying: boolean;
    retrySync: () => Promise<void>;
}
const C = createContext<Ctx | null>(null);
export const useApp = () =>
{
    const c = useContext(C);
    if (!c)
    {
        throw new Error("AppProvider がありません");
    }
    return c;
};
/** 表示に必要なデータがないとき、描画が終わってから別の画面へ移す（描画中に画面を変えない） */
export function Redirect({ to }: { to: Route })
{
    const { nav } = useApp();
    useEffect(() =>
    {
        nav(to);
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
}

/** まだ何も読んでいないとき */
const EMPTY: StudentData = { subjects: [], items: [], prerequisites: [], notes: [], tests: [], materials: [] };

export function AppProvider({ children }: { children: ReactNode })
{
    const [account, setAccount] = useState<Student | null>(null),
        [ready, setReady] = useState(false);
    const [db, setDb] = useState<StudentData>(EMPTY),
        [loaded, setLoaded] = useState(false);
    const seq = useRef(0); // reload が重なったとき、最後に頼んだ分だけを画面に出す
    const [route, setRoute] = useState<Route>({ s: "G001" });
    const [drafts, setDrafts] = useState<Record<string, NotePart[]>>({});
    const [wordRatioDrafts, setWordRatioDrafts] = useState<Record<string, number>>({});
    const [tmp, setT] = useState<Record<string, unknown>>({});
    const [dlg, setDlg] = useState<{ msg: string; buttons: Btn[]; res: (v: string) => void } | null>(null);
    const [pop, setPop] = useState<{ title: string; val: string; err: string; res: (v: string | null) => void } | null>(
        null,
    );
    const dRef = useRef(drafts);
    dRef.current = drafts;
    const wordRatioDraftRef = useRef(wordRatioDrafts);
    wordRatioDraftRef.current = wordRatioDrafts;
    // 11/23：保存していないノートがあるときは、タブの名前に「●」を付け、タブを閉じる・再読み込みする前にブラウザが確認する
    const dirty = Object.keys(drafts).length > 0;
    useEffect(() =>
    {
        document.title = dirty ? "● るんです。" : "るんです。";
        if (!dirty)
        {
            return;
        }
        const warn = (e: BeforeUnloadEvent) =>
        {
            e.preventDefault();
            e.returnValue = "";
        };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [dirty]);
    const aRef = useRef(account);
    aRef.current = account;
    const rRef = useRef(route); // 遷移予約時に最新の画面を記録する。
    const nav = useCallback((r: Route) =>
    {
        rRef.current = r;
        setRoute(r);
        const sid = aRef.current?.studentId;
        if (sid)
        {
            rememberRoute(sid, r);
        }
    }, []);
    const isCurrentView = useCallback((r: Route, a: Student | null) => rRef.current === r && aRef.current === a, []);
    const [refreshing, setRefreshing] = useState(false);
    const [retrying, setRetrying] = useState(false);

    // 最新化と同期再試行の重複実行を防ぐ。
    const syncBusy = useRef(false);
    const canRefresh = controller.syncManager.enabled; // .env に Neon の設定がないとき（端末だけで動かすとき）はボタンを出さない

    /** 科目・テスト・資料を Manager から読み直す（Controller → G003:loadSubjects）。追加・保存などのあとに呼ぶ */
    const readLatest = useCallback(
        async (resume: string | null = null): Promise<boolean> =>
        {
            const a = aRef.current;
            if (!a)
            {
                return false;
            }
            const n = ++seq.current;
            const r = await controller.handleRequest("G003", "loadSubjects", { studentId: a.studentId });
            // 古い成功だけでなく古い失敗通知も採用しない。同じIDでの再ログインも別の画面状態として扱う。
            if (n !== seq.current || aRef.current !== a)
            {
                return false;
            }
            if (r.error)
            {
                toast(r.error);
                setLoaded(true);
                return false;
            }
            const d = r.data as StudentData | undefined;
            if (!d)
            {
                setLoaded(true);
                return false;
            }
            setDb(d);
            if (resume !== null)
            {
                nav(restoreRoute(resume, a.studentId, d));
            }
            setLoaded(true);
            return true;
        },
        [nav],
    );
    const reload = useCallback(async () =>
    {
        await readLatest();
    }, [readLatest]);
    const open = useCallback(
        (a: Student, resume = false) =>
        {
            const remembered = resume ? readRememberedRoute(a.studentId) : null;
            aRef.current = a;
            setAccount(a);
            setDb(EMPTY);
            setLoaded(false);
            setWordRatioDrafts({});
            setDrafts({});
            setT({});
            if (remembered !== null)
            {
                const initial: Route = { s: "G003" };
                rRef.current = initial;
                setRoute(initial);
            }
            else
            {
                nav({ s: "G003" });
            }
            void readLatest(remembered);
        },
        [readLatest, nav],
    );
    const close = useCallback(() =>
    {
        if (aRef.current)
        {
            forgetRememberedRoute(aRef.current.studentId);
        }
        aRef.current = null;
        setAccount(null);
        setDb(EMPTY);
        setLoaded(false);
        setDrafts({});
        setWordRatioDrafts({});
        setT({});
        nav({ s: "G001" });
    }, [nav]); // 端末のデータは消さない
    useEffect(() =>
    {
        // 前回ログインしたまま（Google から戻ってきたときも）なら、その学生のデータを開く
        void removeOldData(); // 前の保存場所に残っているデータを消す（もう使わない）
        let live = true;
        controller.accountManager.getCurrentStudent().then((a) =>
        {
            if (!live)
            {
                return;
            }
            if (a)
            {
                open(a, true);
            }
            setReady(true);
        });
        return () =>
        {
            live = false;
        };
    }, [open]);

    // 11/24：確認画面は1つずつ出す。開いている間に別の確認（ノートの食い違いの知らせなど）が来たら、閉じてから出す
    const dlgQueue = useRef<Promise<unknown>>(Promise.resolve());
    const ask = useCallback((msg: string, buttons: Btn[]) =>
    {
        const p = dlgQueue.current.then(() => new Promise<string>(res => setDlg({ msg, buttons, res })));
        dlgQueue.current = p.catch(() =>
        {});
        return p;
    }, []);
    const askName = useCallback(
        (title: string, initial = "") =>
            new Promise<string | null>(res => setPop({ title, val: initial, err: "", res })),
        [],
    );
    // 11/23 バグ修正：Esc で窓を閉じる（入力欄の外にフォーカスがあっても）。確認の窓は「やめる」「キャンセル」がある時だけ、それを選んだことにする
    useEffect(() =>
    {
        if (!dlg && !pop)
        {
            return;
        }
        const onKey = (e: KeyboardEvent) =>
        {
            if (e.key !== "Escape")
            {
                return;
            }
            if (pop)
            {
                e.preventDefault();
                pop.res(null);
                setPop(null);
                return;
            }
            const cancel = dlg?.buttons.find(b => b.value === "no" || b.value === "cancel");
            if (dlg && cancel)
            {
                e.preventDefault();
                dlg.res(cancel.value);
                setDlg(null);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [dlg, pop]);
    /** ノートを保存する（Controller → NoteManager）。保存できたら読み直して下書きを消し、true を返す */
    const save = useCallback(
        async (itemId: string): Promise<NoteSaveOutcome> =>
        {
            const dr = dRef.current[itemId];
            const ratio = wordRatioDraftRef.current[itemId];
            const owner = aRef.current;
            const sid = owner?.studentId;

            if (!dr || !sid)
            {
                return "failed";
            }

            const r = await controller.handleRequest("G004", "saveNote", {
                studentId: sid,
                itemId,
                parts: dr,
                wordTermRatio: ratio,
            });

            if (aRef.current !== owner)
            {
                return "failed";
            }

            // 端末への保存に失敗した場合は下書きを残す。
            if (r.error)
            {
                toast(r.error);
                return "failed";
            }

            const result = r.data as { syncConfirmed: boolean } | undefined;

            await reload();

            if (aRef.current !== owner)
            {
                return "failed";
            }

            // 保存中に追加された下書きは消さない。
            setDrafts((p) =>
            {
                if (p[itemId] !== dr)
                {
                    return p;
                }

                const n = { ...p };
                delete n[itemId];

                return n;
            });

            // 保存できた列幅の下書きを削除する
            setWordRatioDrafts((p) =>
            {
                if (!(itemId in p) || p[itemId] !== ratio)
                {
                    return p;
                }

                const n = { ...p };
                delete n[itemId];

                return n;
            });

            return result?.syncConfirmed ? "sync-ok" : "unconfirmed";
        },
        [reload],
    );

    /**
     * ノートの食い違い（11/24、UC-018 代替フロー(2)）。別の端末で、このノートがより新しく保存されていたら、どちらにするか選んでもらう。
     * 保存したとき・ネットにつながり直したとき・「最新にする」のときなど、SyncManager が見つけたらすぐに知らせてくる（NoteConflictListener）
     */
    const asking = useRef(new Set<string>()); // 同じノートの確認を2重に出さない
    const resolveConflict = useCallback(
        async (c: NoteConflict) =>
        {
            const sid = aRef.current?.studentId;
            if (!sid || asking.current.has(c.noteId))
            {
                return;
            }
            asking.current.add(c.noteId);
            try
            {
                const name = c.itemName ? `「${c.itemName}」の` : "";
                const choice = await ask(
                    `別の端末で、${name}ノートが更新または削除された可能性があります。どちらにしますか（「別の端末の内容にする」を選ぶと、この端末で変えた分は消えます）`,
                    [
                        { label: "上書きして保存", value: "mine", primary: true },
                        { label: "別の端末の内容にする", value: "theirs", danger: true },
                        { label: "後で選ぶ", value: "cancel" },
                    ],
                );

                // 判断を保留した場合は競合情報を変更しない。
                if (choice !== "mine" && choice !== "theirs")
                {
                    return;
                }

                // 確認中に別のアカウントへ切り替わった場合は処理しない。
                if (aRef.current?.studentId !== sid)
                {
                    return;
                }
                const r = await controller.handleRequest("G004", "resolveNoteConflict", {
                    studentId: sid,
                    itemId: c.itemId,
                    choice: choice === "theirs" ? "theirs" : "mine",
                });
                if (r.error)
                {
                    toast(r.error);
                    return;
                }
                if (choice === "theirs")
                {
                    setDrafts((p) =>
                    {
                        if (!(c.itemId in p))
                        {
                            return p;
                        }
                        const n = { ...p };
                        delete n[c.itemId];
                        return n;
                    });

                    setWordRatioDrafts((p) =>
                    {
                        if (!(c.itemId in p))
                        {
                            return p;
                        }
                        const n = { ...p };
                        delete n[c.itemId];
                        return n;
                    });

                    toast("クラウドのノートを反映しました");
                }
                else
                {
                    toast("上書き保存処理が完了しました");
                }
                await reload();
            }
            finally
            {
                asking.current.delete(c.noteId);
            }
        },
        [ask, reload],
    );
    useEffect(() =>
    {
        controller.setNoteConflictListener({
            onNoteConflict: (list) =>
            {
                for (const c of list)
                {
                    void resolveConflict(c);
                }
            },
        });
        return () => controller.setNoteConflictListener(null);
    }, [resolveConflict]);
    // ログインしたとき・ページを開き直したときに、まだ選んでいない食い違いがあれば出す（選ぶ前にタブを閉じたときのため）
    useEffect(() =>
    {
        if (account)
        {
            void controller.checkPendingNoteConflicts();
        }
    }, [account]);

    /** 保存していないノートがあれば確認する（D04）。移ってよければ true */
    const guard = useCallback(async () =>
    {
        const owner = aRef.current,
            before = dRef.current;
        const ratioBefore = wordRatioDraftRef.current;
        const ids = Object.keys(before);
        if (!ids.length)
        {
            return true;
        }
        const v = await ask("保存していない変更があります", [
            { label: "保存して移る", value: "save", primary: true },
            { label: "保存せずに移る", value: "drop" },
            { label: "キャンセル", value: "cancel" },
        ]);
        if (v === "cancel" || aRef.current !== owner)
        {
            return false;
        }
        if (dRef.current !== before)
        {
            toast("確認中に下書きが変更されました。もう一度操作してください。");
            return false;
        }
        if (v === "save")
        {
            const results = await Promise.all(ids.map(save));

            if (aRef.current !== owner || results.includes("failed"))
            {
                return false;
            }

            if (results.includes("unconfirmed"))
            {
                toast("端末に保存しました。クラウドへの同期は未確認です。");
            }
            else
            {
                toast("端末に保存しました。同期処理も完了しました。");
            }
        }
        else
        {
            // 確認後に追加・編集された下書きは破棄しない。
            setDrafts((p) =>
            {
                const next = { ...p };
                for (const id of ids)
                {
                    if (next[id] === before[id])
                    {
                        delete next[id];
                    }
                }
                return next;
            });

            // 列幅の下書きも破棄する
            setWordRatioDrafts((p) =>
            {
                const next = { ...p };
                for (const id of ids)
                {
                    if (next[id] === ratioBefore[id])
                    {
                        delete next[id];
                    }
                }
                return next;
            });
        }
        return true;
    }, [ask, save]);
    const setDraft = useCallback(
        (id: string, n: NotePart[] | null) =>
            setDrafts((p) =>
            {
                if (!n && !(id in p))
                {
                    return p;
                } // 変化なしなら作り直さない
                const c = { ...p };
                if (n)
                {
                    c[id] = n;
                }
                else
                {
                    delete c[id];
                }
                return c;
            }),
        [],
    );
    // 単語枠の列幅を下書きに登録する
    const setWordRatioDraft = useCallback((itemId: string, ratio: number, parts: NotePart[]) =>
    {
        setWordRatioDrafts(prev => ({
            ...prev,
            [itemId]: ratio,
        }));

        // 列幅だけ変更した場合も「未保存の変更あり」として扱う
        setDrafts(prev => ({
            ...prev,
            [itemId]: [...(prev[itemId] ?? parts)],
        }));
    }, []);
    const setTmp = useCallback((p: Record<string, unknown>) => setT(t => ({ ...t, ...p })), []);
    // ログアウトは Controller → AccountManager → NeonAuthClient の順に呼ぶ
    const go = useCallback(
        async (r: Route) =>
        {
            const owner = aRef.current,
                from = rRef.current;
            if ((await guard()) && aRef.current === owner && rRef.current === from)
            {
                nav(r);
            }
        },
        [guard, nav],
    );
    /**
     * ヘッダーの「ログアウト」（11/21：この端末のデータも消せるようにした）
     * 1. 保存していないノートがあれば確認（guard）
     * 2. 「消さずにログアウト」「この端末のデータも消してログアウト」「キャンセル」を選んでもらう
     * 3. 消すときに、アカウントに送れていない変更があれば、もう一度確認してから消す
     */
    const logout = useCallback(async () =>
    {
        const owner = aRef.current;
        if (!owner || !(await guard()) || aRef.current !== owner)
        {
            return;
        }
        const v = await ask(
            "ログアウトします。この端末に保存したデータも消しますか（学校のPCなど、ほかの人も使う端末なら消すのがおすすめです。資料と文字起こしはこの端末にしかないので、消すと戻せません）",
            [
                { label: "消さずにログアウト", value: "keep", primary: true },
                { label: "この端末のデータも消してログアウト", value: "clear", danger: true },
                { label: "キャンセル", value: "cancel" },
            ],
        );
        if (v === "cancel" || aRef.current !== owner)
        {
            return;
        }
        const s = rRef.current.s;
        let r = await controller.handleRequest(s, "logoutButton", { clearLocal: v === "clear" });
        if (aRef.current !== owner)
        {
            return;
        }
        if ((r.data as { unsent?: boolean } | undefined)?.unsent)
        {
            const w = await ask(
                "同期を確認できない変更があります。端末の消去を再試行しますか（保護対象のデータは強制指定でも消去されません）",
                [
                    { label: "消去を再試行", value: "force", danger: true },
                    { label: "やめる", value: "cancel" },
                ],
            );
            if (w !== "force" || aRef.current !== owner)
            {
                return;
            }
            r = await controller.handleRequest(s, "logoutButton", { clearLocal: true, force: true });
        }
        if (aRef.current !== owner)
        {
            return;
        }
        if (r.error)
        {
            toast(r.error);
            return;
        }
        if ((r.data as { unsent?: boolean } | undefined)?.unsent)
        {
            toast("未送信データを保護したため消去・ログアウトを中止しました。端末のデータを残すログアウトを選べます。");
            return;
        }
        if (v === "clear")
        {
            toast("端末のデータを削除してログアウトしました");
        }
        close();
    }, [guard, ask, close]);

    /**
     * ヘッダーの「最新にする」（11/23）。ふだんはページを開き直しても30分は受け取り直さないので、
     * 別の端末で変えた分をすぐ見たいときに押す。保存していないノートがあれば、先に確認する（guard）
     */
    const refresh = useCallback(async () =>
    {
        const owner = aRef.current;
        if (!owner || syncBusy.current)
        {
            return;
        }

        syncBusy.current = true;
        setRefreshing(true);

        try
        {
            if (!(await guard()) || aRef.current !== owner)
            {
                return;
            }

            const r = await controller.handleRequest(rRef.current.s, "refreshButton");

            if (aRef.current !== owner)
            {
                return;
            }
            if (r.error)
            {
                await ask(
                    `クラウドから更新できませんでした。端末データを保持しています。\n\n詳細：${r.error}\n\n「クラウドへ送信」で未送信の変更や競合を確認してから、再度更新してください。`,
                    [{ label: "閉じる", value: "cancel", primary: true }],
                );
                return;
            }

            const loaded = await readLatest();
            if (aRef.current !== owner)
            {
                return;
            }
            toast(
                loaded
                    ? "クラウドから更新しました"
                    : "同期後の画面表示を確認できませんでした。再度最新化してください。",
            );
        }
        finally
        {
            syncBusy.current = false;
            setRefreshing(false);
        }
    }, [guard, readLatest, ask]);

    /** 端末に保存済みのデータについて同期を再試行する */
    const retrySync = useCallback(async () =>
    {
        const owner = aRef.current,
            sid = owner?.studentId;
        if (!sid || syncBusy.current)
        {
            return;
        }
        syncBusy.current = true;
        setRetrying(true);
        try
        {
            const sync = controller.syncManager;
            let confirmed = await sync.sendAll(sid);
            if (aRef.current !== owner)
            {
                return;
            }
            if (!confirmed)
            {
                const conflict = await sync.inspectRootNameConflict(sid);
                if (aRef.current !== owner)
                {
                    return;
                }
                if (conflict)
                {
                    const kind = conflict.pending.store === "subjects" ? "科目" : "学習項目";
                    const choice = await ask(
                        `${kind}の名称がクラウドと異なります。端末：「${conflict.localName}」／クラウド：「${conflict.remoteName}」。選んだ名称で条件付き同期を再試行します。クラウド名を選ぶと端末の名称が変わります。`,
                        [
                            { label: "端末の名称を送る", value: "mine", primary: true },
                            { label: "クラウドの名称にする", value: "theirs" },
                            { label: "後で選ぶ", value: "cancel" },
                        ],
                    );
                    if (aRef.current !== owner || (choice !== "mine" && choice !== "theirs"))
                    {
                        return;
                    }
                    await sync.resolveRootNameConflict(sid, conflict, choice);
                    if (aRef.current !== owner)
                    {
                        return;
                    }
                    await readLatest();
                    if (aRef.current !== owner)
                    {
                        return;
                    }
                    confirmed = await sync.sendAll(sid);
                    if (aRef.current !== owner)
                    {
                        return;
                    }
                }
                else
                {
                    const history = await sync.inspectTestHistoryMerge(sid);
                    if (aRef.current !== owner)
                    {
                        return;
                    }
                    if (history)
                    {
                        const renumber = history.renumbered.length
                            ? `\n番号が重複した端末のみの受験を次の番号へ変更します：\n${history.renumbered.map(r => `第${r.from}回 → 第${r.to}回（${r.id}）`).join("\n")}`
                            : "";
                        const choice = await ask(
                            `クラウドにこの端末にない受験履歴があります（受験番号：${history.added.join("、")}）。クラウドの受験番号と双方の受験ID・解答・採点結果を保持します。${renumber}\n履歴を統合して同期を再試行しますか？`,
                            [
                                { label: "履歴を追加して再試行", value: "merge" },
                                { label: "後で選ぶ", value: "cancel", primary: true },
                            ],
                        );
                        if (aRef.current !== owner || choice !== "merge")
                        {
                            return;
                        }
                        await sync.resolveTestHistoryMerge(sid, history);
                        if (aRef.current !== owner)
                        {
                            return;
                        }
                        await readLatest();
                        if (aRef.current !== owner)
                        {
                            return;
                        }
                        confirmed = await sync.sendAll(sid);
                        if (aRef.current !== owner)
                        {
                            return;
                        }
                        toast(
                            confirmed
                                ? "受験履歴を統合し同期しました"
                                : "受験履歴を端末に保持しました。同期は未確認です。",
                        );
                        return;
                    }
                    const testConflict = await sync.inspectTestConflict(sid);
                    if (aRef.current !== owner)
                    {
                        return;
                    }
                    if (testConflict)
                    {
                        const names = {
                            questionText: "問題文",
                            modelAnswer: "模範解答",
                            explanation: "解説",
                            studentAnswer: "未採点解答",
                        };
                        const summary = testConflict.edits
                            .map(
                                e =>
                                    `${names[e.field]}（${e.id}）\n端末：${JSON.stringify(e.mine)}\nクラウド：${JSON.stringify(e.theirs)}`,
                            )
                            .join("\n\n");
                        const choice = await ask(
                            `テストの本文がクラウドと異なります。以下のすべての差分に対して、どちらの内容を採用するか選択してください。受験・採点済み解答は変更しません。\n\n${summary}`,
                            [
                                { label: "すべて端末の内容を送る", value: "mine" },
                                { label: "すべてクラウドの内容にする", value: "theirs" },
                                { label: "後で選ぶ", value: "cancel", primary: true },
                            ],
                        );
                        if (aRef.current !== owner || (choice !== "mine" && choice !== "theirs"))
                        {
                            return;
                        }
                        await sync.resolveTestConflict(sid, testConflict, choice);
                        if (aRef.current !== owner)
                        {
                            return;
                        }
                        await readLatest();
                        if (aRef.current !== owner)
                        {
                            return;
                        }
                        confirmed = await sync.sendAll(sid);
                        if (aRef.current !== owner)
                        {
                            return;
                        }
                    }
                }
            }
            toast(
                confirmed
                    ? "同期処理が完了しました"
                    : "同期は未確認です。端末のデータは保持されています。必要に応じて再度同期を再試行してください。",
            );
        }
        catch (e)
        {
            if (aRef.current === owner)
            {
                toast(e instanceof Error ? e.message : "同期を再試行できませんでした。端末の変更は保持されています");
            }
        }
        finally
        {
            syncBusy.current = false;
            setRetrying(false);
        }
    }, [ask, readLatest]);

    // 関数はすべて同じものを使い回すので、memo した部品は subjects・materials などが変わったときだけ描き直る
    const value = useMemo<Ctx>(
        () => ({
            account,
            ready,
            ...db,
            loaded,
            reload,
            route,
            nav,
            isCurrentView,
            drafts,
            setDraft,
            wordRatioDrafts,
            setWordRatioDraft,
            tmp,
            setTmp,
            enter: open,
            ask,
            askName,
            guard,
            save,
            go,
            logout,
            canRefresh,
            refreshing,
            refresh,
            retrying,
            retrySync,
        }),
        [
            account,
            ready,
            db,
            loaded,
            reload,
            route,
            nav,
            isCurrentView,
            drafts,
            setDraft,
            wordRatioDrafts,
            setWordRatioDraft,
            tmp,
            setTmp,
            open,
            ask,
            askName,
            guard,
            save,
            go,
            logout,
            canRefresh,
            refreshing,
            refresh,
            retrying,
            retrySync,
        ],
    );
    const submitPop = () =>
    {
        if (!pop)
        {
            return;
        }
        const err = nameError(pop.val, "名前"); // 11/23：Manager の checkName と同じルール（絵文字も1文字と数える）
        if (err)
        {
            return setPop({ ...pop, err });
        }
        pop.res(pop.val.trim());
        setPop(null);
    };
    return (
        <C.Provider value={value}>
            {children}
            {dlg && (
                <AskDialog
                    msg={dlg.msg}
                    buttons={dlg.buttons}
                    onPick={(v) =>
                    {
                        dlg.res(v);
                        setDlg(null);
                    }}
                />
            )}
            {pop && (
                <NameDialog
                    title={pop.title}
                    value={pop.val}
                    error={pop.err}
                    onChange={val => setPop({ ...pop, val, err: "" })}
                    onSubmit={submitPop}
                    onCancel={() =>
                    {
                        pop.res(null);
                        setPop(null);
                    }}
                />
            )}
        </C.Provider>
    );
}
