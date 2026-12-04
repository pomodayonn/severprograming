// 画面全体の表示の大きさ（11/26）
// ・uiScale（lib/logic.ts）で決めた倍率を、CSS の変数 --ui に入れる。index.css の #root{zoom:var(--ui)} で画面全体が拡大・縮小される
// ・ブラウザの幅や高さが変わったら（ウィンドウの大きさを変えた・別の画面に動かした）、そのたびに決め直す
// ・ドラッグで動かす量（マウスの動き）は画面の px なので、ノートの部品や欄の幅を動かすときは ui() で割って CSS の px に直す
import { uiScale } from "./logic";

let cur = 1;
/** 今の表示の倍率（1 ＝ 拡大・縮小なし） */
export const ui = (): number => cur;

function apply()
{
    cur = uiScale(window.innerWidth, window.innerHeight);
    document.documentElement.style.setProperty("--ui", String(cur));
}
/** 起動するときに1回呼ぶ。そのあとはウィンドウの大きさが変わるたびに自動で決め直す */
export function startUiZoom(): void
{
    if (typeof window === "undefined")
    {
        return;
    }
    apply();
    window.addEventListener("resize", apply);
}
