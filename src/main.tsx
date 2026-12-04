import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { AppProvider } from "./state/app";
import "./index.css";
import { startUiZoom } from "./lib/uiZoom";

startUiZoom(); // 12/2：画面の広さに合わせて、画面全体の表示の大きさを決める（Mac・Windows どちらでも）

createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <AppProvider>
            <App />
        </AppProvider>
    </StrictMode>,
);
// PWA：本番(https)のときだけサービスワーカーを登録
if ("serviceWorker" in navigator && import.meta.env.PROD)
{
    navigator.serviceWorker.register("/sw.js").catch(() =>
    {
    /* 未対応 */
    });
}
