// 同一オリジンの全アカウント・同期経路で同じ名前を使う。ロック中に再取得しない。
export const SYNC_EXCLUSIVE_LOCK = "runndesu:sync:v1";

/** Web Locksで通信と端末確定の全期間を囲む。待機せず、競合時は未送信のまま保留。
 * 新しい一括同期では必ずWeb Locksを要求する。未対応ブラウザの旧経路だけは従来動作を維持する。
 * ロック取得エラー・コールバックエラーではフォールバックしない。
 */
export async function withSyncExclusive<T>(run: () => Promise<T>, requireLock = true): Promise<T>
{
    const locks = globalThis.navigator?.locks;
    if (!locks || typeof locks.request !== "function")
    {
        if (requireLock)
        {
            throw new Error("この環境では一括同期の排他制御を利用できません。端末の変更は保持されています");
        }
        return run();
    }
    return locks.request(SYNC_EXCLUSIVE_LOCK, { mode: "exclusive", ifAvailable: true }, async (lock) =>
    {
        if (!lock)
        {
            throw new Error("別のタブまたは同期処理が実行中のため同期を保留しました。端末の変更は保持されています");
        }
        return await run();
    });
}
