// ノートだけを印刷する（11/25〜。12/1 に NoteCanvas.tsx から分けた）
/**
 * ノートだけを印刷する（11/25 夜）。PDF にしたいときは、印刷の画面で「PDF に保存」を選ぶ。
 * 見えない iframe にノートの写しと CSS を入れて、そこで印刷する（ほかの画面の部分やボタンは写さない）。
 * 横幅は A4 横の紙（約 1040px）に収まるように縮める。マーカーや色も、そのまま印刷する
 */
export function printNote(canvas: HTMLElement, width: number, title: string)
{
    const css = Array.from(document.styleSheets)
        .map((s) =>
        {
            try
            {
                return Array.from(s.cssRules)
                    .map(r => r.cssText)
                    .join("\n");
            }
            catch
            {
                return "";
            }
        })
        .join("\n");
    const clone = canvas.cloneNode(true) as HTMLElement;
    clone.style.zoom = "";
    clone.style.width = `${width}px`;
    clone.querySelectorAll("[contenteditable]").forEach(e => e.removeAttribute("contenteditable"));
    clone.querySelectorAll(".sel").forEach(e => e.classList.remove("sel"));
    const pz = Math.min(1, 1040 / width),
        esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css}</style><style>
@page{size:A4 landscape;margin:10mm}
html,body{background:#fff;height:auto;overflow:visible;margin:0}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}
h1.ptitle{font:700 15px "Zen Maru Gothic",sans-serif;margin:0 0 6px}
#note-canvas{zoom:${pz};margin:0;box-shadow:none}
.ah,.rs,.eh button,.eh input,.eh select{display:none!important}.rt-edit:empty::before{content:none!important}.rt-edit{overflow:visible!important}
</style></head><body><h1 class="ptitle">${esc(title)}</h1>${clone.outerHTML}</body></html>`;
    const f = document.createElement("iframe");
    f.setAttribute("aria-hidden", "true");
    f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    f.onload = () =>
    {
        const w = f.contentWindow;
        if (!w)
        {
            return;
        }
        // 印刷が終わったら iframe を消して、キーボードの操作（Esc・Ctrl＋Z など）がアプリに戻るようにする（11/25 夜 バグ修正）
        const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        let gone = false;
        const done = () =>
        {
            if (gone)
            {
                return;
            }
            gone = true;
            f.remove();
            if (prev?.isConnected)
            {
                prev.focus();
            }
            else
            {
                window.focus();
            }
        };
        w.addEventListener("afterprint", () => setTimeout(done, 300));
        // 文字（Web フォント）を読み終わってから印刷する。print() は印刷の画面を閉じるまで待つので、そのあとでも片づける
        void (w.document.fonts?.ready ?? Promise.resolve()).then(() =>
        {
            w.focus();
            w.print();
            setTimeout(done, 1000);
        });
    };
    f.srcdoc = html;
    document.body.appendChild(f);
}
