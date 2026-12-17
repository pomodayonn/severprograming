// 旧形式の localStorage および IndexedDB に残るデータを起動時に削除する。
// 現行データは Manager と dao/idb.ts が管理する。

/** 旧形式のローカル認証で使用していた localStorage のキー（アカウント一覧・セッション） */
const OLD_TRIAL_KEYS = ["runndesu.local-accounts", "runndesu.session"];

/** 前の保存場所（localStorage の「runndesu.data.学生ID」・お試しログイン、IndexedDB の "runndesu"）に残っているデータを消す。失敗しても何もしない */
export async function removeOldData(): Promise<void>
{
    try
    {
        for (const k of Object.keys(localStorage))
        {
            if (k.startsWith("runndesu.data.") || OLD_TRIAL_KEYS.includes(k))
            {
                localStorage.removeItem(k);
            }
        }
    }
    catch
    {
    /* localStorage が使えない */
    }
    try
    {
        indexedDB.deleteDatabase("runndesu");
    }
    catch
    {
    /* IndexedDB が使えない */
    }
}
