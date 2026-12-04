// G009 テスト解答：1問ずつ解く。選択肢かキーボードで答え、「解答」→ Controller（G009:submit）が採点して保存
// 11/23：Tests.tsx から分けた（中身は変えていない）
//
// 【共通の流れ】
// 11/21 道B：テストは beans の Test（questions・attempts）のまま使う。問題は Question、受験は Attempt、解答は Answer。
//   画面が問題ID・受験IDを持っているので、Controller には「何番目の問題か」ではなく問題ID・受験IDを渡す
// どのボタンも Controller → TestManager → TestDAO → 端末に保存（→ Neon）の順に進む
import { useEffect, useMemo, useRef, useState } from "react";
import { Redirect, useApp } from "../state/app";
import { wordChoices } from "../lib/wordTest";
import { questionsOf } from "../lib/select";
import { mod } from "../lib/keys";
import { controller } from "../controller/Controller";
import { TestType } from "../enums/TestType";
import { Shell } from "./Shell";
import { toast } from "./toast";
import { KIND } from "./testCommon";

export function TestAnswer()
{
    const { tests, reload, route, nav, ask, account } = useApp();
    // 更新で問題や選択肢が入れ替わっても、入力中の解答を別の問題へ対応付けない。
    const [test] = useState(() =>
    {
        const initial = tests.find(t => t.testId === route.testId);
        return initial ? structuredClone(initial) : undefined;
    });
    const retry = route.mode === "retry";
    const qs = useMemo(() => (test ? questionsOf(test) : []), [test]); // 問題（番号の順）。解答もこの順に並べる
    const essay = test?.testType === TestType.ESSAY;
    const [busy, setBusy] = useState(false);
    const submitting = useRef(false);
    const active = useRef(true);
    useEffect(() =>
    {
        active.current = true;
        return () =>
        {
            active.current = false;
        };
    }, []);
    const keys = useRef<{ next: () => void; prev: () => void; choose: (n: number) => void; essay: boolean } | null>(
        null,
    );
    const box = useRef<HTMLTextAreaElement>(null);
    const [idx, setIdx] = useState(0),
        [ans, setAns] = useState<string[]>(() => qs.map(() => "")),
        [kb, setKb] = useState(essay);
    const pool = useMemo(() => qs.map(q => q.modelAnswer), [qs]);
    const graded = test?.testType === TestType.MEANING_TO_TERM;
    const choices = useMemo(() => (essay ? [] : wordChoices(pool, idx, graded)), [essay, idx, pool, graded]);
    // キーボード：Enter＝次の問題（記述・入力欄の中では Ctrl＋Enter）、1〜4＝選択肢を選ぶ、← →＝前・次の問題
    useEffect(() =>
    {
        const onKey = (e: KeyboardEvent) =>
        {
            const k = keys.current;
            if (!k || submitting.current || e.isComposing || e.repeat || document.querySelector(".ov"))
            {
                return;
            } // 確認ダイアログが出ている間は何もしない
            const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
            if (e.key === "Enter" && (!typing || !k.essay || e.ctrlKey || e.metaKey))
            {
                e.preventDefault();
                k.next();
                return;
            }
            if (typing)
            {
                return;
            }
            if (/^[1-4]$/.test(e.key))
            {
                k.choose(Number(e.key) - 1);
            }
            else if (e.key === "ArrowRight")
            {
                k.next();
            }
            else if (e.key === "ArrowLeft")
            {
                k.prev();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);
    useEffect(() =>
    {
        box.current?.focus();
    }, [idx, kb]); // 問題が変わったら、入力欄にすぐ打てるようにする
    if (!test || account?.studentId !== test.studentId)
    {
        return <Redirect to={{ s: "G003" }} />;
    }
    if (!qs.length)
    {
        return (
            <Shell
                center={(
                    <>
                        <p>出題できる問題がありません。</p>
                        <button
                            className="btn line"
                            onClick={() => nav({ s: "G011", subjectId: route.subjectId, itemId: route.itemId })}
                        >
                            テスト一覧へ
                        </button>
                    </>
                )}
            />
        );
    }
    const base = { subjectId: route.subjectId, itemId: route.itemId };
    const done = async () =>
    {
        if (submitting.current)
        {
            return;
        }
        submitting.current = true;
        setBusy(true);
        try
        {
            const un = ans.filter(a => !a.trim()).length;
            if (
                un &&
                (await ask("未解答の問題があります。このまま提出しますか？", [
                    { label: "提出する", value: "ok", primary: true },
                    { label: "戻る", value: "no" },
                ])) !== "ok"
            )
            {
                return;
            }
            if (!active.current)
            {
                return;
            }
            const r = await controller.handleRequest("G009", "submit", {
                testId: test.testId,
                answers: [...ans],
                basis: test,
            });
            if (!active.current)
            {
                return;
            }
            if (r.error)
            {
                return toast(r.error);
            }
            await reload();
            if (active.current)
            {
                nav({ s: "G010", ...base, testId: test.testId, mode: retry ? "retry" : "new" });
            }
        }
        finally
        {
            submitting.current = false;
            if (active.current)
            {
                setBusy(false);
            }
        }
    };
    // 11/17：前は「保存」ボタンがあったが、途中の答えは保存されないのに「保存したよ」と出て紛らわしかったので、
    // 「中断する」1つにまとめた。途中の答えは保存されないことをはっきり伝えて、戻る先を選んでもらう
    const quit = async () =>
    {
        if (submitting.current)
        {
            return;
        }
        const answered = ans.filter(a => a.trim()).length;
        const v = await ask(
            `テストを中断しますか。${answered ? `答えた ${answered} 問の答えは保存されません。` : ""}あとで「テスト一覧」の「解き直し」から、もう一度解けます`,
            [
                { label: "続ける", value: "no", primary: true },
                { label: "テスト一覧へ", value: "list" },
                { label: "学習画面へ", value: "study" },
            ],
        );
        if (v === "list")
        {
            nav({ s: "G011", ...base });
        }
        else if (v === "study")
        {
            nav({ s: "G004", ...base });
        }
    };
    const set = (v: string) =>
    {
        if (!submitting.current)
        {
            setAns(prev => prev.map((a, i) => (i === idx ? v : a)));
        }
    };
    // 11/17：次の問題へ進む方法を分かりやすく（ボタン・Enter キー・1〜4 キー）
    const last = idx === qs.length - 1;
    const next = () =>
    {
        if (submitting.current)
        {
            return;
        }
        if (last)
        {
            void done();
        }
        else
        {
            setIdx(idx + 1);
        }
    };
    const prev = () =>
    {
        if (!submitting.current && idx > 0)
        {
            setIdx(idx - 1);
        }
    };
    keys.current = {
        next,
        prev,
        choose: (n: number) =>
        {
            if (!kb && choices[n])
            {
                set(choices[n]);
            }
        },
        essay,
    };
    return (
        <Shell
            right={(
                <>
                    <div className="col">
                        {qs.map((q, i) => (
                            <div
                                key={q.questionId}
                                className={"qn" + (i === idx ? " on" : "")}
                                onClick={() =>
                                {
                                    if (!submitting.current)
                                    {
                                        setIdx(i);
                                    }
                                }}
                            >
                                <i />
                                第
                                {i + 1}
                                問
                                {ans[i].trim() ? "　✓" : ""}
                            </div>
                        ))}
                    </div>
                    <span className="sp" />
                    <button className="btn pri lg" disabled={busy} onClick={done}>
                        {busy ? "保存中…" : "解答を提出"}
                    </button>
                </>
            )}
            center={(
                <>
                    <div className="mute">
                        {KIND[test.testType]}
                        {retry ? "（解き直し・新しい受験履歴に保存）" : ""}
　問
                        {idx + 1}
                        {" "}
                        /
                        {qs.length}
                    </div>
                    <div className="vbox" style={{ marginTop: 6 }}>
                        <h3>
                            第
                            {idx + 1}
                            問
                        </h3>
                        <div style={{ fontSize: 17 }}>{qs[idx].questionText}</div>
                        {!kb && choices.length > 0 && (
                            <div className="choices">
                                {choices.map((c, i) => (
                                    <button
                                        key={i}
                                        className={"choice" + (ans[idx] === c ? " on" : "")}
                                        disabled={busy}
                                        onClick={() => set(c)}
                                    >
                                        選択肢
                                        {i + 1}
                                        <br />
                                        <small>{c}</small>
                                    </button>
                                ))}
                            </div>
                        )}
                        {(kb || essay) && (
                            <textarea
                                ref={box}
                                className="tx"
                                style={{ minHeight: essay ? 110 : 60, marginTop: 10 }}
                                value={ans[idx]}
                                disabled={busy}
                                onChange={e => set(e.target.value)}
                                placeholder="答えを入力"
                            />
                        )}
                        <div className="qnav">
                            <button className="btn line" disabled={busy || idx === 0} onClick={prev}>
                                ← 前の問題
                            </button>
                            <span className="sp" />
                            <button
                                className={"btn lg " + (last ? "pri" : ans[idx]?.trim() ? "pri" : "")}
                                disabled={busy}
                                onClick={next}
                            >
                                {last ? (busy ? "保存中…" : "解答を提出") : "次の問題へ →"}
                            </button>
                        </div>
                        {/* 11/23：説明が3行に折り返していたので、ボタンの下に1行で出す。選択肢の数に合わせて「1〜3」などにする */}
                        <div className="mute keyhint">
                            {essay || kb
                                ? essay
                                    ? mod("Enter")
                                    : "Enter"
                                : `${choices.length > 1 ? `1〜${choices.length}` : "1"} キーで選んで Enter`}
                            で
                            {last ? "提出" : "次の問題へ"}
                        </div>
                    </div>
                    <div className="bar2">
                        <span className="row">
                            <button className="btn line" disabled={busy} onClick={quit}>
                                中断する
                            </button>
                        </span>
                        {!essay && (
                            <button className="btn line" disabled={busy} onClick={() => setKb(!kb)}>
                                {kb ? "選択式に切り替え" : "入力式に切り替え"}
                            </button>
                        )}
                    </div>
                </>
            )}
        />
    );
}
