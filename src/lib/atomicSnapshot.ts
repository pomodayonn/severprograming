// 未接続のRPC v1受信契約。既存のグラフ・端末置換検査に先立つ形式検査。
import { hasExactKeys, isRecord } from "./rowUtil";
export const atomicSnapshotTables = [
    "subject",
    "learning_item",
    "prerequisite",
    "note",
    "note_part",
    "word",
    "test",
    "question",
    "attempt",
    "answer",
] as const;
export type AtomicSnapshotTable = (typeof atomicSnapshotTables)[number];
export type AtomicSnapshot = Record<AtomicSnapshotTable, Record<string, unknown>[]>;

/** 契約不明・一部欠落・別所有者の応答は拒否する。空の正当なアカウントは許容する。
 * この関数は参照整合性や送達を証明しない。validateReceivedGraph等の既存検査は必須。
 */
export function decodeAtomicSnapshot(value: unknown, sid: string): AtomicSnapshot
{
    const fail = (): never =>
    {
        throw new Error("クラウドの一括受信応答を確認できません。端末のデータは保持してください");
    };
    if (
        typeof sid !== "string" ||
        !sid.trim() ||
        !isRecord(value) ||
        !hasExactKeys(value, ["version", "tables"]) ||
        value.version !== 1 ||
        !isRecord(value.tables) ||
        !hasExactKeys(value.tables, atomicSnapshotTables)
    )
    {
        return fail();
    }
    const tables = value.tables;
    const output = {} as AtomicSnapshot;
    for (const table of atomicSnapshotTables)
    {
        const rows = tables[table];
        if (
            !Array.isArray(rows) ||
            !rows.every(
                row => isRecord(row) && Object.prototype.hasOwnProperty.call(row, "student_id") && row.student_id === sid,
            )
        )
        {
            return fail();
        }
        output[table] = structuredClone(rows);
    }
    return output;
}
