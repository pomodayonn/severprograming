// キーの名前を、Mac と Windows で出し分ける（11/26）
// ・ショートカットの処理は、もともと Ctrl と ⌘（metaKey）の両方で動く。ここでは画面に出す名前だけを変える
// ・Mac では「⌘S」、Windows では「Ctrl＋S」のように出す

/** Mac（と iPad）で開いているか。navigator がないとき（単体テストなど）は false */
export function isMacLike(platform?: string): boolean
{
    const p =
        platform ??
        (typeof navigator === "undefined"
            ? ""
            : (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ||
                navigator.platform ||
                navigator.userAgent);
    return /Mac|iPhone|iPad|iPod/i.test(p);
}
/** Ctrl（Mac は ⌘）と組み合わせるキーの名前。例：mod("S") → 「Ctrl＋S」か「⌘S」 */
export function mod(key: string, mac = isMacLike()): string
{
    return mac ? `⌘${key}` : `Ctrl＋${key}`;
}
/** やり直すキーの名前（Windows は Ctrl＋Y、Mac は ⌘⇧Z が普通） */
export function redoKey(mac = isMacLike()): string
{
    return mac ? "⌘⇧Z" : "Ctrl＋Y";
}
