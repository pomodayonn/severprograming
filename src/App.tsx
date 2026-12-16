import { lazy, Suspense, useEffect, useState } from "react";
import { useApp } from "./state/app";
import { Login, Register } from "./components/Auth";
import { SubjectList } from "./components/SubjectList";
import { Toast } from "./components/toast";
import { initialResetLink } from "./lib/resetLink";

// ログイン後の画面は、開いたときに読み込む（最初に読むファイルを小さくする）
const Study = lazy(() => import("./components/Study").then(m => ({ default: m.Study })));
const material = () => import("./components/Material");
const MaterialView = lazy(() => material().then(m => ({ default: m.MaterialView })));
const TranscriptEdit = lazy(() => material().then(m => ({ default: m.TranscriptEdit })));
const AiSend = lazy(() => import("./components/AiSend").then(m => ({ default: m.AiSend })));
const TestCreate = lazy(() => import("./components/TestCreate").then(m => ({ default: m.TestCreate })));
const TestAnswer = lazy(() => import("./components/TestAnswer").then(m => ({ default: m.TestAnswer })));
const TestResult = lazy(() => import("./components/TestResult").then(m => ({ default: m.TestResult })));
const TestList = lazy(() => import("./components/TestList").then(m => ({ default: m.TestList })));

const Loading = () => (
    <div className="app">
        <div className="authwrap">
            <p className="mute">読み込み中…</p>
        </div>
    </div>
);

function Screen()
{
    const { route, account } = useApp();
    // 12/16：パスワード再設定のリンクから開いたときは、ログイン中でも Login（新しいパスワード・メール入力）を出す
    const [resetLink, setResetLink] = useState(initialResetLink);
    if (!account || resetLink)
    {
        return route.s === "G002" && !resetLink ? (
            <Register />
        ) : (
            <Login resetLink={resetLink} onResetLinkDone={() => setResetLink(null)} />
        );
    }
    switch (route.s)
    {
        case "G004":
            return <Study key={route.subjectId + (route.itemId ?? "")} />;
        case "G005":
            return <MaterialView />;
        case "G006":
            return <TranscriptEdit />;
        case "G007":
            return <AiSend key={JSON.stringify([account.studentId, route.subjectId, route.itemId, route.purpose])} />;
        case "G008":
            return <TestCreate key={JSON.stringify([account.studentId, route.subjectId, route.itemId])} />;
        case "G009":
            return <TestAnswer key={`${route.testId}-${route.mode}`} />;
        case "G010":
            return <TestResult key={JSON.stringify([account.studentId, route.testId, route.mode])} />;
        case "G011":
            return <TestList />;
        default:
            return <SubjectList />; // G001〜G003
    }
}

export default function App()
{
    const { ready, account, loaded } = useApp();
    useEffect(() =>
    {
        if (account)
        {
            void import("./components/Study");
        }
    }, [account]); // ログインしたら、次に開く学習画面を先に読んでおく
    if (!ready)
    {
        return <Loading />;
    } // ログイン状態の確認中
    return (
        <>
            <Suspense fallback={<Loading />}>{account && !loaded ? <Loading /> : <Screen />}</Suspense>
            <Toast />
        </>
    );
}
