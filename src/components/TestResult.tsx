// G010 テスト結果：結果を見る。「解説」でAIの解説、「直す」で問題・自分の解答・解説を書き直す。過去の回も選べる
// 11/23：Tests.tsx から分けた（中身は変えていない）
//
// 【共通の流れ】
// 11/21 道B：テストは beans の Test（questions・attempts）のまま使う。問題は Question、受験は Attempt、解答は Answer。
//   画面が問題ID・受験IDを持っているので、Controller には「何番目の問題か」ではなく問題ID・受験IDを渡す
// どのボタンも Controller → TestManager → TestDAO → 端末に保存（→ Neon）の順に進む
import { useEffect, useState } from "react";
import { useScreenOperation } from "../lib/screenOperation";
import { Redirect, useApp } from "../state/app";
import { fmt } from "../lib/logic";
import { attemptsOf, questionsOf } from "../lib/select";
import { historyAnswers, historyScore, resultEditBasis, RESULT_EDIT_CHANGED } from "../lib/testHistory";
import { addLocalUsage, useAiRemaining } from "../services/ai";
import { controller } from "../controller/Controller";
import { TestType } from "../enums/TestType";
import { AiWait, useOnline } from "./AiWait";
import { Shell } from "./Shell";
import { toast } from "./toast";
import { KIND } from "./testCommon";

/** 直す対象：問題と模範解答／自分の解答／解説 */
type Fix = "question" | "answer" | "expl";

export function TestResult()
{
    const { tests, reload, route, go, account, isCurrentView, ask } = useApp();
    const test = tests.find(t => t.testId === route.testId);
    const [selectedQuestion, setSelectedQuestion] = useState(""),
        [msg, setMsg] = useState("");
    const { remaining, status, label, refresh } = useAiRemaining();
    const [attemptId, setAttemptId] = useState("");
    const [fix, setFix] = useState<Fix | null>(null),
        [f1, setF1] = useState(""),
        [f2, setF2] = useState(""),
        [extra, setExtra] = useState("");
    const [editTarget, setEditTarget] = useState<string | null>(null);
    const [wait, setWait] = useState("");
    const online = useOnline();
    const operation = useScreenOperation(() => isCurrentView(route, account));
    const { busy } = operation;
    // 問題と受験履歴は同じTestスナップショットから読む。
    useEffect(() =>
    {
        if (!test)
        {
            return;
        }
        const a = attemptsOf(test);
        setAttemptId(cur => (a.some(x => x.attemptId === cur) ? cur : (a[a.length - 1]?.attemptId ?? "")));
    }, [test]);
    if (!test)
    {
        return <Redirect to={{ s: "G003" }} />;
    }
    const qs = questionsOf(test),
        list = route.mode === "list",
        base = { subjectId: route.subjectId, itemId: route.itemId };
    const q = qs.find(x => x.questionId === selectedQuestion) ?? qs[0];
    if (!q)
    {
        return (
            <Shell
                center={(
                    <>
                        <p className="err">表示できる問題がありません。</p>
                        <button className="btn line" onClick={() => go({ s: "G011", ...base })}>
                            テスト一覧へ戻る
                        </button>
                    </>
                )}
            />
        );
    }
    const idx = qs.indexOf(q);
    const atts = attemptsOf(test);
    const att = atts.find(a => a.attemptId === attemptId) ?? atts[atts.length - 1];
    const scored = test.testType === TestType.MEANING_TO_TERM;
    const history = historyAnswers(test, att);
    const mine = history?.get(q.questionId);
    const essay = test.testType === TestType.ESSAY,
        canAnswer = !scored && !!att && !!mine;
    const targetFor = (f: Fix) =>
        f === "answer" && !att
            ? null
            : resultEditBasis(test, q.questionId, f === "answer" ? att?.attemptId : undefined);
    const run = async (work: (token: symbol) => Promise<void>, ai = false, waiting = "") =>
    {
        const token = operation.begin();
        if (token === null)
        {
            return;
        }
        setWait(waiting);
        setMsg("");
        try
        {
            await work(token);
        }
        catch
        {
            if (operation.active(token))
            {
                setMsg("処理結果を確認できませんでした。最新の内容を確認してから再試行してください。");
            }
        }
        finally
        {
            if (ai && operation.active(token))
            {
                void refresh();
            }
            operation.finish(token);
        }
    };
    const expl = async () =>
    {
        if (q.explanation || busy)
        {
            return;
        }
        if (remaining !== null && remaining < 1)
        {
            return setMsg("本日のAI利用上限に達しました");
        }
        if (!online)
        {
            return setMsg("オフラインです。AI解説の作成には接続が必要です。");
        }
        await run(
            async (token) =>
            {
                const r = await controller.handleRequest("G010", "explain", {
                    testId: test.testId,
                    questionId: q.questionId,
                });
                if (!r.error)
                {
                    addLocalUsage(1);
                }
                if (!operation.active(token))
                {
                    return;
                }
                if (r.error)
                {
                    return setMsg(r.error);
                }
                await reload();
            },
            true,
            "AI解説を作成中",
        );
    };
    const open = (f: Fix) =>
    {
        const basis = targetFor(f);
        if (basis === null)
        {
            return setMsg(RESULT_EDIT_CHANGED);
        }
        setFix(f);
        setEditTarget(basis);
        setMsg("");
        setExtra("");
        if (f === "question")
        {
            setF1(q.questionText);
            setF2(q.modelAnswer);
        }
        else if (f === "answer")
        {
            setF1(mine?.studentAnswer ?? "");
            setF2("");
        }
        else
        {
            setF1(q.explanation ?? "");
            setF2("");
        }
    };
    const close = () =>
    {
        setFix(null);
        setEditTarget(null);
        setMsg("");
    };
    const saveFix = async () =>
    {
        if (!fix || busy)
        {
            return;
        }
        if (
            editTarget === null ||
            editTarget !== targetFor(fix) ||
            (fix === "question" && !essay) ||
            (fix === "answer" && !canAnswer)
        )
        {
            return setMsg("編集対象が変わりました。編集を開き直してください。");
        }
        await run(async (token) =>
        {
            if (
                fix === "question" &&
                atts.length &&
                (await ask(
                    "問題・模範解答の変更は過去の結果画面にも反映されます。受験時点の問題は保存されていません。変更しますか？",
                    [
                        { label: "変更する", value: "ok", primary: true },
                        { label: "キャンセル", value: "no" },
                    ],
                )) !== "ok"
            )
            {
                return;
            }
            if (!operation.active(token))
            {
                return;
            }
            const p = { testId: test.testId, questionId: q.questionId, basis: editTarget };
            const r =
                fix === "question"
                    ? await controller.handleRequest("G010", "editQuestion", { ...p, question: f1, modelAnswer: f2 })
                    : fix === "answer"
                        ? await controller.handleRequest("G010", "editAnswer", {
                                ...p,
                                attemptId: att?.attemptId ?? "",
                                answer: f1,
                            })
                        : await controller.handleRequest("G010", "editExplanation", { ...p, explanation: f1 });
            if (!operation.active(token))
            {
                return;
            }
            if (r.error)
            {
                return setMsg(r.error);
            }
            await reload();
            if (!operation.active(token))
            {
                return;
            }
            close();
            toast("端末に変更を保存しました");
        });
    };
    const aiFix = async () =>
    {
        if (busy || (fix !== "question" && fix !== "expl"))
        {
            return;
        }
        if (editTarget === null || editTarget !== targetFor(fix) || (fix === "question" && !essay))
        {
            return setMsg("編集対象が変わりました。編集を開き直してください。");
        }
        if (remaining !== null && remaining < 1)
        {
            return setMsg("本日のAI利用上限に達しました");
        }
        if (!online)
        {
            return setMsg("オフラインです。AIでの再生成には接続が必要です。");
        }
        await run(
            async (token) =>
            {
                if (
                    fix === "question" &&
                    atts.length &&
                    (await ask(
                        "問題を再生成すると過去の結果画面の問題・模範解答も変わります。受験時点の問題は保存されていません。続けますか？",
                        [
                            { label: "再生成する", value: "ok", primary: true },
                            { label: "キャンセル", value: "no" },
                        ],
                    )) !== "ok"
                )
                {
                    return;
                }
                if (!operation.active(token))
                {
                    return;
                }
                const p = { testId: test.testId, questionId: q.questionId, extra, basis: editTarget };
                const r =
                    fix === "question"
                        ? await controller.handleRequest("G010", "regenerateQuestion", p)
                        : await controller.handleRequest("G010", "regenerateExplanation", p);
                if (!r.error)
                {
                    addLocalUsage(1);
                }
                if (!operation.active(token))
                {
                    return;
                }
                if (r.error)
                {
                    return setMsg(r.error);
                }
                await reload();
                if (!operation.active(token))
                {
                    return;
                }
                close();
                toast("AIで再生成し、端末に保存しました");
            },
            true,
            "AIで再生成中",
        );
    };
    const score = historyScore(test, att);
    const okCount = score?.ok ?? null;
    return (
        <Shell
            right={(
                <>
                    <div className="box" style={{ marginTop: 0 }}>
                        <h3>結果の編集</h3>
                        <p className="mute">正解・模範解答と解説は中央の結果欄に表示します。</p>
                    </div>
                    <span className="row" style={{ alignSelf: "flex-end" }}>
                        <button
                            className="btn line"
                            disabled={busy}
                            onClick={() => (fix ? close() : open(essay ? "question" : canAnswer ? "answer" : "expl"))}
                        >
                            {fix ? "編集を閉じる" : "編集"}
                        </button>
                    </span>
                    {fix && (
                        <div className="pop">
                            <b>編集する項目</b>
                            <label className="ck">
                                <input
                                    type="radio"
                                    checked={fix === "question"}
                                    disabled={busy || !essay}
                                    onChange={() => open("question")}
                                />
                                問題と模範解答
                            </label>
                            <label className="ck">
                                <input
                                    type="radio"
                                    checked={fix === "answer"}
                                    disabled={busy || !canAnswer}
                                    onChange={() => open("answer")}
                                />
                                自分の解答
                                {att ? `（第${att.attemptNo}回）` : ""}
                            </label>
                            <label className="ck">
                                <input
                                    type="radio"
                                    checked={fix === "expl"}
                                    disabled={busy}
                                    onChange={() => open("expl")}
                                />
                                解説
                            </label>
                            {!essay && (
                                <div className="mute">
                                    単語テストの出題元はノートの単語枠から編集できます
                                    {scored ? "。「意味→用語」は自動採点のため、解答は編集できません" : ""}
                                </div>
                            )}
                            {fix === "question" && (
                                <>
                                    <div className="mute">問題</div>
                                    <textarea
                                        className="tx fit"
                                        rows={3}
                                        disabled={busy}
                                        value={f1}
                                        onChange={e => setF1(e.target.value)}
                                    />
                                    <div className="mute">模範解答</div>
                                    <textarea
                                        className="tx fit"
                                        rows={3}
                                        disabled={busy}
                                        value={f2}
                                        onChange={e => setF2(e.target.value)}
                                    />
                                </>
                            )}
                            {fix !== "question" && (
                                <textarea
                                    className="tx fit"
                                    rows={4}
                                    disabled={busy}
                                    value={f1}
                                    onChange={e => setF1(e.target.value)}
                                    placeholder={fix === "expl" ? "解説を入力" : "解答を入力"}
                                />
                            )}
                            {fix !== "answer" && (
                                <>
                                    <div className="mute">AIへの追加指示（任意・空欄なら作り直します）</div>
                                    <input
                                        className="inp"
                                        disabled={busy}
                                        value={extra}
                                        onChange={e => setExtra(e.target.value)}
                                        placeholder="例：もっと短く"
                                    />
                                </>
                            )}
                            <span className="row">
                                <button className="btn pri" disabled={busy} onClick={saveFix}>
                                    保存
                                </button>
                                {fix !== "answer" && (
                                    <button className="btn ai" disabled={busy || !online} onClick={aiFix}>
                                        {busy ? "作成中…" : "AIで再生成"}
                                    </button>
                                )}
                            </span>
                        </div>
                    )}
                </>
            )}
            center={(
                <>
                    <div className="row">
                        <h2 style={{ margin: 0 }}>結果</h2>
                        {okCount !== null && (
                            <b>
                                {okCount}
                                {" "}
                                /
                                {qs.length}
                                {" "}
                                問正解
                            </b>
                        )}
                        {okCount !== null && qs.length > 0 && (
                            <span
                                className="score"
                                role="img"
                                aria-label={`正解率 ${Math.round((okCount / qs.length) * 100)}%`}
                            >
                                <i style={{ width: `${(okCount / qs.length) * 100}%` }} />
                            </span>
                        )}
                        <span className="mute">
                            {KIND[test.testType]}
                            {att
                                ? `　第${att.attemptNo}回　${fmt(att.takenAt)}`
                                : list
                                    ? `　最後に解いた日時 ${fmt(test.lastTakenAt)}`
                                    : ""}
                        </span>
                        {atts.length > 1 && (
                            <select
                                className="inp"
                                style={{ width: "auto", display: "inline-block", margin: 0 }}
                                disabled={busy}
                                value={att?.attemptId ?? ""}
                                onChange={(e) =>
                                {
                                    setAttemptId(e.target.value);
                                    close();
                                }}
                                aria-label="受験を選ぶ"
                            >
                                {atts.map(a => (
                                    <option key={a.attemptId} value={a.attemptId}>
                                        第
                                        {a.attemptNo}
                                        回（
                                        {fmt(a.takenAt)}
                                        ）
                                    </option>
                                ))}
                            </select>
                        )}
                    </div>
                    {att && !history && (
                        <p className="err">
                            受験記録と問題の対応を確認できません。解答・採点結果は表示せず、保存済みのデータは変更しません。
                        </p>
                    )}
                    {att && (
                        <p className="mute">
                            問題文・模範解答・解説は現在の内容です。受験当時の版は保存されていません。点数は保存された採点記録です。
                        </p>
                    )}
                    <div className="qtabs" style={{ marginTop: 8 }}>
                        {qs.map((x, i) =>
                        {
                            const r = scored && att ? history?.get(x.questionId)?.correct : undefined;
                            return (
                                <button
                                    key={x.questionId}
                                    className={
                                        "btn sm" +
                                        (i === idx ? " fill" : " line") +
                                        (r === true ? " okb" : r === false ? " ngb" : "")
                                    }
                                    disabled={busy}
                                    onClick={() =>
                                    {
                                        setSelectedQuestion(x.questionId);
                                        close();
                                    }}
                                    aria-label={`第${i + 1}問${r === true ? "（正解）" : r === false ? "（不正解）" : ""}`}
                                >
                                    第
                                    {i + 1}
                                    問
                                    {r === true ? " ○" : r === false ? " ×" : ""}
                                </button>
                            );
                        })}
                    </div>
                    <div className="vbox">
                        <h3>自分の解答</h3>
                        <div className="mute">問題</div>
                        <div style={{ marginBottom: 8 }}>{q.questionText}</div>
                        {att ? (
                            !history ? (
                                <p className="mute">解答を確認できません。</p>
                            ) : (
                                <div style={{ whiteSpace: "pre-wrap" }}>
                                    {mine?.studentAnswer || "（未回答）"}
                                    {"　"}
                                    {scored &&
                                        (mine?.correct === true ? (
                                            <span className="ok">正解</span>
                                        ) : mine?.correct === false ? (
                                            <span className="ng">不正解</span>
                                        ) : (
                                            <span className="mute">判定不明</span>
                                        ))}
                                </div>
                            )
                        ) : (
                            <p className="mute">受験履歴がありません。「解き直し」から受験できます。</p>
                        )}
                        {(att || list) && (
                            <section className="box" aria-label="正解と解説">
                                <h3>{scored ? "正解（現在の模範解答）" : "模範解答"}</h3>
                                <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                    {q.modelAnswer || "（模範解答がありません）"}
                                </div>
                                <h3>解説</h3>
                                {q.explanation ? (
                                    <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                        {q.explanation}
                                    </div>
                                ) : (
                                    <>
                                        <p className="mute">解説はまだ作成されていません。</p>
                                        <button className="btn ai" disabled={busy || !online} onClick={expl}>
                                            AI解説を作成
                                        </button>
                                    </>
                                )}
                                <div className="mute">
                                    本日のAI利用：
                                    {label}
                                    {" "}
                                    {status === "error" && (
                                        <button className="btn sm line" disabled={busy} onClick={() => void refresh()}>
                                            再取得
                                        </button>
                                    )}
                                </div>
                            </section>
                        )}
                        <AiWait busy={busy && !!wait} what={wait} />
                        {msg && (
                            <div className="err" role="alert">
                                {msg}
                            </div>
                        )}
                    </div>
                    <div className="bar2">
                        <button className="btn line" disabled={busy} onClick={() => go({ s: "G004", ...base })}>
                            終了
                        </button>
                        <button className="btn pri" disabled={busy} onClick={() => go({ s: "G011", ...base })}>
                            テスト一覧へ戻る
                        </button>
                    </div>
                </>
            )}
        />
    );
}
