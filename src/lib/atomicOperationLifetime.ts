// 第35g1弾：端末側の保守的な試作上限。サーバーのreceipt保持期限を表す値ではない。
export const ATOMIC_OPERATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export function isAtomicOperationTimestamp(value: unknown): value is number
{
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}
/** 不正・未来・期限到達では送らない。失敗時に記録を変更しない。 */
export function assertAtomicOperationReplayWindow(createdAtMs: unknown, nowMs: unknown = Date.now()): void
{
    if (
        !isAtomicOperationTimestamp(createdAtMs) ||
        !isAtomicOperationTimestamp(nowMs) ||
        nowMs < createdAtMs ||
        nowMs - createdAtMs >= ATOMIC_OPERATION_MAX_AGE_MS
    )
    {
        throw new Error("一括保存の操作記録の時刻または再送期限を確認できません。未送信データを保持してください");
    }
}
