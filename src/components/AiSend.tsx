// G007 送信内容・提案確認画面：AIに送る内容の編集（送信前）と、AIの提案の確認（返ってきた後）を同じ画面で行う
//
// 【このファイルで何が起きているか】
// 送信内容・提案確認画面（G007）です。使い方が2つある。
// ・AIまとめ（purpose = "summary"）：
//     1. 元にする内容（文字起こし・ノートの枠）を選ぶ → 2. 送る内容を編集 → 3. 送信 → 4. AIの提案を確認して承認
//     承認した提案は apply() でノートの下書きに入れる（保存は学習画面で「保存」を押したとき）
// ・記述テスト（purpose = "essay"）：送る内容を決めて、テスト作成画面（G008）に戻る
// 1万文字を超えると分けて送ることになり、その分AIの利用回数を多く使う（confirmCalls で確認する）
// 送信（G007:summarize）と承認（G007:approve）は Controller → AiSummaryManager を通る
// 11/21 道B：AIの提案は beans の Suggestion のまま扱う（単語枠の提案は content に「用語：意味」の行で入っている）。
//   ノートは NotePart のまま送り、承認したら NotePart のリストが返ってくるので、それを下書きにする
import { useEffect, useMemo, useRef, useState } from "react";
import { useScreenOperation } from "../lib/screenOperation";
import { Redirect, useApp } from "../state/app";
import type { FrameType } from "../types";
import { FT, calls, chunkText, lengthOf, parseReplace, replaceText } from "../lib/logic";
import { itemsOf, partsOf } from "../lib/select";
import { addLocalUsage, useAiRemaining } from "../services/ai";
import { controller } from "../controller/Controller";
import { wordsToText } from "../lib/words";
import type { NotePart } from "../beans/NotePart";
import { Suggestion } from "../beans/Suggestion";
import { PartType } from "../enums/PartType";
import { AiWait, useOnline } from "./AiWait";
import { Shell } from "./Shell";
import { Tabs } from "./Tabs";
import { toast } from "./toast";

interface Part
{
    id: string;
    label: string;
    text: string;
    kind: "mat" | "frame";
}
/** 枠の中身を文字にする（単語枠は「用語：意味」の行） */
const frameText = (p: NotePart) => (p.frameType === "word" ? wordsToText(p.words) : p.text);
const frameName = (p: { frameType: string | null }) => FT[p.frameType as FrameType]?.n ?? "枠";
export function AiSend()
{
    const { materials, subjects, items, notes, route, nav, go, ask, setDraft, account, setTmp, drafts, isCurrentView } =
        useApp();
    const online = useOnline();
    const subject = subjects.find(s => s.subjectId === route.subjectId),
        item = itemsOf(items, route.subjectId).find(i => i.itemId === route.itemId);
    const essay = route.purpose === "essay";
    const [parts, setParts] = useState<Part[]>([]),
        [sel, setSel] = useState<string[]>([]),
        [text, setText] = useState("");
    const [types, setTypes] = useState<FrameType[]>(Object.keys(FT) as FrameType[]),
        [tab, setTab] = useState<"src" | "send" | "prop">("src");
    // 提案（Suggestion）と、使うことにした提案の番号
    const [props, setProps] = useState<Suggestion[]>([]),
        [pick, setPick] = useState<number[]>([]),
        [msg, setMsg] = useState(""),
        [set, setSet] = useState(false);
    const [ins, setIns] = useState(""),
        [ref, setRef] = useState<string | null>(null);
    const operation = useScreenOperation(() => isCurrentView(route, account));
    const { busy } = operation;
    const [waiting, setWaiting] = useState(false);
    const [proposalBasis, setProposalBasis] = useState<string | null>(null);
    // 今のノートの部品：下書き（まだ保存していない変更）があれば下書き、なければ保存してあるノート
    const noteParts = item ? (drafts[item.itemId] ?? partsOf(notes, item.itemId)) : null;
    const noteBasis = JSON.stringify(noteParts);
    const latestBasis = useRef(noteBasis);
    latestBasis.current = noteBasis;
    const { remaining, status, label, refresh } = useAiRemaining(),
        frames = useMemo(() => (noteParts ?? []).filter(p => p.partType === PartType.FRAME), [noteParts]);
    useEffect(() =>
    {
        // 元にできる内容：文字起こし済みの資料（ページごと）とノートの枠
        if (!item || !account)
        {
            return;
        }
        let live = true;
        (async () =>
        {
            const ps: Part[] = [];
            for (const m of materials.filter(
                x => x.itemId === item.itemId && (x.fileType === "text" || x.fileType === "transcript"),
            ))
            {
                const b = (await controller.handleRequest("G007", "getContent", { materialId: m.materialId })).data;
                if (typeof b === "string")
                {
                    chunkText(b).forEach((c, n) =>
                        ps.push({
                            id: `${m.materialId}:${n}`,
                            label: `${m.fileName}　p.${n + 1}`,
                            text: c,
                            kind: "mat",
                        }));
                }
            }
            frames.forEach((p) =>
            {
                const t = frameText(p);
                if (t.trim())
                {
                    ps.push({ id: p.partId, label: `${frameName(p)}　${t.slice(0, 16)}`, text: t, kind: "frame" });
                }
            });
            if (live)
            {
                setParts(ps);
            }
        })();
        return () =>
        {
            live = false;
        };
    }, [item?.itemId]); // eslint-disable-line
    if (!subject || !item)
    {
        return <Redirect to={{ s: "G003" }} />;
    }
    const choose = (ids: string[]) =>
    {
        setSel(ids);
        setText(
            parts
                .filter(p => ids.includes(p.id))
                .map(p => p.text)
                .join("\n\n"),
        );
        setMsg("");
    };
    /** 1万文字を超えるときは分けて送る＝利用回数を余分に消費する。確認して、送ってよければ回数を返す */
    const confirmCalls = async (): Promise<number | null> =>
    {
        if (!sel.length || !text.trim())
        {
            setMsg("送信する資料やノートを選択してください");
            return null;
        }
        const n = calls(text);
        if (remaining !== null && n > remaining)
        {
            setMsg(
                n > 1
                    ? "AIの残り利用回数が不足しています。送信内容を減らしてください。"
                    : "本日のAI利用上限に達しました",
            );
            return null;
        }
        if (
            n > 1 &&
            (await ask(`送信内容が1万文字を超えています。分割送信にAI利用回数を${n}回分使用します。続けますか？`, [
                { label: "このまま送信", value: "ok", primary: true },
                { label: "キャンセル", value: "no" },
            ])) !== "ok"
        )
        {
            return null;
        }
        return n;
    };
    const send = async () =>
    {
        const token = operation.begin();
        if (token === null)
        {
            return;
        }
        let requested = false;
        try
        {
            if (!account?.studentId)
            {
                return setMsg("ログイン状態を確認してください");
            }
            if (!types.length)
            {
                return setMsg("枠の種類を選んでください");
            }
            if (!online)
            {
                return setMsg("オフラインです。接続後に送信してください。");
            }
            const n = await confirmCalls();
            if (!n || !operation.active(token))
            {
                return;
            }
            if (latestBasis.current !== noteBasis)
            {
                return setMsg("ノートが更新されました。送信内容を確認してから再試行してください。");
            }
            setWaiting(true);
            setMsg("");
            requested = true;
            const r = await controller.handleRequest("G007", "summarize", {
                studentId: account.studentId,
                itemId: item.itemId,
                text,
                frameTypes: types,
                parts: noteParts ?? [],
            });
            if (!r.error)
            {
                addLocalUsage(n);
            }
            if (!operation.active(token))
            {
                return;
            }
            if (r.error)
            {
                return setMsg(r.error);
            }
            if (latestBasis.current !== noteBasis)
            {
                return setMsg("AI処理中にノートが更新されました。最新の内容で再試行してください。");
            }
            const ps = r.data as Suggestion[];
            setProps(ps);
            setPick(ps.map((_, i) => i));
            setProposalBasis(noteBasis);
            setTab("prop");
            if (!ps.length)
            {
                setMsg("AIの整理結果を取得できませんでした。送信内容を確認してください。");
            }
        }
        catch
        {
            if (operation.active(token))
            {
                setMsg("AI処理の結果を確認できませんでした。利用回数を確認してから再試行してください。");
            }
        }
        finally
        {
            if (operation.active(token))
            {
                setWaiting(false);
                if (requested)
                {
                    void refresh();
                }
            }
            operation.finish(token);
        }
    };
    const decide = async () =>
    {
        const token = operation.begin();
        if (token === null)
        {
            return;
        }
        try
        {
            const n = await confirmCalls();
            if (!n || !operation.active(token))
            {
                return;
            }
            setTmp({ send: text, sendCalls: n, sendItemId: item.itemId });
            nav({ s: "G008", subjectId: subject.subjectId, itemId: item.itemId });
        }
        catch
        {
            if (operation.active(token))
            {
                setMsg("送信内容を確定できませんでした。");
            }
        }
        finally
        {
            operation.finish(token);
        }
    };
    const approve = async () =>
    {
        const token = operation.begin();
        if (token === null)
        {
            return;
        }
        try
        {
            const ps = props.filter((_, i) => pick.includes(i)).map(p => new Suggestion({ ...p, approved: true }));
            if (ps.length)
            {
                if (
                    !account?.studentId ||
                    !noteParts ||
                    proposalBasis !== noteBasis ||
                    latestBasis.current !== noteBasis
                )
                {
                    return setMsg("提案作成後にノートが更新されました。最新の内容でAI整理をやり直してください。");
                }
                const r = await controller.handleRequest("G007", "approve", {
                    studentId: account.studentId,
                    itemId: item.itemId,
                    parts: noteParts,
                    suggestions: ps,
                });
                if (!operation.active(token))
                {
                    return;
                }
                if (r.error)
                {
                    return setMsg(r.error);
                }
                if (latestBasis.current !== noteBasis)
                {
                    return setMsg("反映中にノートが更新されました。最新の内容でAI整理をやり直してください。");
                }
                setDraft(item.itemId, r.data as NotePart[]);
            }
            toast(
                ps.length ? "ノートの下書きに反映しました。学習画面で保存してください。" : "AIの整理結果を破棄しました",
            );
            nav({ s: "G004", subjectId: subject.subjectId, itemId: item.itemId });
        }
        catch
        {
            if (operation.active(token))
            {
                setMsg("提案を反映できませんでした。最新のノートを確認してください。");
            }
        }
        finally
        {
            operation.finish(token);
        }
    };
    const replace = () =>
    {
        // 編集指示「元→先」
        if (busy)
        {
            return;
        }
        const r = parseReplace(ins);
        if (!r)
        {
            return setMsg("「置換前→置換後」の形式で入力してください");
        }
        const f = (s: string) => replaceText(s, r);
        if (tab === "prop")
        {
            setProps(props.map(p => new Suggestion({ ...p, content: f(p.content) })));
        }
        else
        {
            setText(f(text));
        }
        setIns("");
        setMsg("置換しました");
    };
    const refText = parts.find(p => p.id === ref)?.text;
    const tabs: [typeof tab, string][] = essay
        ? [
                ["src", "送信元を選択"],
                ["send", "送信内容"],
            ]
        : [
                ["src", "送信元を選択"],
                ["send", "送信内容"],
                ["prop", "AIの整理結果"],
            ];
    return (
        <Shell
            center={(
                <>
                    <Tabs tabs={tabs} value={tab} onChange={setTab} disabled={busy} />
                    {tab === "src" && (
                        <div className="vbox">
                            {parts.length === 0 && (
                                <p className="mute">
                                    送信できる内容がありません。資料を追加するか、ノートの枠に内容を入力してください。
                                </p>
                            )}
                            {parts.length > 0 && (
                                <div className="row" style={{ marginBottom: 6 }}>
                                    <button
                                        className="btn sm"
                                        disabled={busy}
                                        onClick={() => choose(parts.map(p => p.id))}
                                    >
                                        すべて選択
                                    </button>
                                    <button className="btn sm line" disabled={busy} onClick={() => choose([])}>
                                        選択解除
                                    </button>
                                </div>
                            )}
                            {parts.map(p => (
                                <label key={p.id} className="ck">
                                    <input
                                        type="checkbox"
                                        disabled={busy}
                                        checked={sel.includes(p.id)}
                                        onChange={e =>
                                            choose(e.target.checked ? [...sel, p.id] : sel.filter(x => x !== p.id))}
                                    />
                                    {p.label}
                                </label>
                            ))}
                            <p className="mute">送信元を選び直すと、「送信内容」の編集はリセットされます。</p>
                        </div>
                    )}
                    {tab === "send" && (
                        <div className="vbox">
                            <textarea
                                className="tx"
                                disabled={busy}
                                value={text}
                                onChange={e => setText(e.target.value)}
                                placeholder="送信内容を確認・編集できます"
                            />
                            <div className="mute">
                                {lengthOf(text).toLocaleString()}
                                文字（1回あたり1万文字まで）　※AI処理のため送信内容が外部サービスに送られる場合があります。個人情報や機密情報は送信しないでください。
                            </div>
                        </div>
                    )}
                    {tab === "prop" && (
                        <div className="vbox">
                            {!props.length && (
                                <p className="mute">AIの整理結果がありません。「送信内容」から送信してください。</p>
                            )}
                            {props.map((p, i) =>
                            {
                                const cur = frames.find(f => f.partId === p.targetPartId);
                                return (
                                    <div key={i} className="box" style={{ marginTop: 0, marginBottom: 8 }}>
                                        <label className="ck">
                                            <input
                                                type="checkbox"
                                                disabled={busy}
                                                checked={pick.includes(i)}
                                                onChange={e =>
                                                    setPick(e.target.checked ? [...pick, i] : pick.filter(x => x !== i))}
                                            />
                                            <b>{frameName(p)}</b>
                                            {" "}
                                            {cur ? "（既存の枠を更新）" : "（新しい枠）"}
                                        </label>
                                        <div className={cur ? "two" : ""}>
                                            {cur && (
                                                <div>
                                                    <div className="mute">変更前</div>
                                                    <pre className="txt">{frameText(cur)}</pre>
                                                </div>
                                            )}
                                            <div>
                                                {cur && <div className="mute">変更案</div>}
                                                <textarea
                                                    className="tx"
                                                    disabled={busy}
                                                    style={{ minHeight: 90 }}
                                                    value={p.content}
                                                    onChange={e =>
                                                        setProps(
                                                            props.map((x, j) =>
                                                                j !== i
                                                                    ? x
                                                                    : new Suggestion({ ...x, content: e.target.value })),
                                                        )}
                                                />
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                    {set && !essay && (
                        <div className="pop">
                            <h3>出力する枠の種類</h3>
                            {(Object.keys(FT) as FrameType[]).map(k => (
                                <label key={k} className="ck">
                                    <input
                                        type="checkbox"
                                        disabled={busy}
                                        checked={types.includes(k)}
                                        onChange={e =>
                                            setTypes(e.target.checked ? [...types, k] : types.filter(x => x !== k))}
                                    />
                                    {FT[k].n}
                                </label>
                            ))}
                        </div>
                    )}
                    <AiWait busy={busy && waiting} what="AIでノートを整理中" />
                    <div className="mute" style={{ marginTop: 8 }}>
                        本日のAI利用：
                        {label}
                        {" "}
                        {status === "error" && (
                            <button className="btn sm line" disabled={busy} onClick={() => void refresh()}>
                                再取得
                            </button>
                        )}
                        {essay && "（記述テスト作成時に消費します）"}
                        {!online && "　（オフラインのため、AIは使えません）"}
                    </div>
                    {msg && <div className="err">{msg}</div>}
                    <div className="bar2 stick">
                        <span className="row">
                            {!essay && (
                                <button
                                    className="btn ai lg"
                                    disabled={busy || tab === "prop" || !online}
                                    onClick={send}
                                >
                                    {busy ? "送信中…" : "AIに送信"}
                                </button>
                            )}
                            {/* 11/25：記述テストのときは「設定」（設定できるものがない）の代わりに「決定」を置く。前は「決定」だけ画面の上にあって迷いやすかった */}
                            {essay ? (
                                <button className="btn pri lg" disabled={busy} onClick={decide}>
                                    送信内容を確定
                                </button>
                            ) : (
                                <button className="btn line" disabled={busy} onClick={() => setSet(!set)}>
                                    設定
                                </button>
                            )}
                            {!essay && (
                                <button className="btn pri lg" disabled={busy || tab !== "prop"} onClick={approve}>
                                    選択内容をノートに反映
                                </button>
                            )}
                        </span>
                        <button
                            className="btn line"
                            disabled={busy}
                            onClick={async () =>
                            {
                                if (tab === "prop" && props.length)
                                {
                                    toast("AIの整理結果を破棄しました");
                                }
                                await go({
                                    s: essay ? "G008" : "G004",
                                    subjectId: subject.subjectId,
                                    itemId: item.itemId,
                                });
                            }}
                        >
                            キャンセル
                        </button>
                    </div>
                </>
            )}
            right={(
                <>
                    <h3>参照</h3>
                    <div className="mute">資料やノートの元の内容を確認できます。</div>
                    <div className="col" style={{ gap: 2 }}>
                        {parts.map(p => (
                            <button key={p.id} className="toc" onClick={() => setRef(p.id === ref ? null : p.id)}>
                                {p.label}
                            </button>
                        ))}
                    </div>
                    {refText && (
                        <pre className="txt" style={{ fontSize: 12, borderTop: "1px solid #cdbfe0", paddingTop: 6 }}>
                            {refText}
                        </pre>
                    )}
                    <span className="sp" />
                    {msg && <div className="mute">{msg}</div>}
                    <input
                        className="inp"
                        disabled={busy}
                        placeholder="文字を一括置換（例：兀→元）"
                        value={ins}
                        onChange={e => setIns(e.target.value)}
                        onKeyDown={e => e.key === "Enter" && replace()}
                    />
                </>
            )}
        />
    );
}
