// SYNC-07f-b2b2b: 合成snapshotのみ。IndexedDB・通信には接続しない。
import { describe, expect, it } from "vitest";
import { validatePushDeletionLogs, type Deletion, type DeletionAwarePushSnapshot } from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const log: Deletion = { table: "subject", key: "s1", studentId: sid, at, revision: "a".repeat(32) };
function fixture(allDeletions: unknown[] = [log], deletions: Deletion[] = [log]): DeletionAwarePushSnapshot
{
    return structuredClone({
        subjects: [],
        learningItems: [],
        prerequisites: [],
        notes: [],
        tests: [],
        pendingUpdates: [],
        allDeletions,
        deletions,
    });
}
function reject(s: DeletionAwarePushSnapshot, message: string, owner = sid): void
{
    const before = structuredClone(s);
    expect(() => validatePushDeletionLogs(owner, s)).toThrow(message);
    expect(s).toEqual(before);
}

describe("SYNC-07f-b2b2b: 削除ログ形式と索引照合", () =>
{
    it("5テーブルと複合キーを区別し、索引の順序に依存しない", () =>
    {
        const own = [
            log,
            { ...log, table: "learning_item" },
            { ...log, table: "note" },
            { ...log, table: "test" },
            { ...log, table: "prerequisite", key: "i1|i2" },
            { ...log, table: "prerequisite", key: "i2|i1" },
        ];
        const foreign = { ...log, key: "other", studentId: other };
        const s = fixture([...own, foreign], [...own].reverse()),
            before = structuredClone(s);
        expect(validatePushDeletionLogs(sid, s)).toEqual({ own, foreign: [foreign] });
        expect(s).toEqual(before);
    });
    it("revision欠落の旧ログを版付けせず保持する", () =>
    {
        const legacy = { table: "test", key: "legacy", studentId: sid, at };
        expect(validatePushDeletionLogs(sid, fixture([legacy], [legacy]))).toEqual({ own: [legacy], foreign: [] });
    });
    it("空の索引でも正常な別所有者ログを保持する", () =>
    {
        const foreign = { ...log, studentId: other };
        expect(validatePushDeletionLogs(sid, fixture([foreign], []))).toEqual({ own: [], foreign: [foreign] });
    });
    it("両一覧が空なら空の分類を返す", () =>
    {
        expect(validatePushDeletionLogs(sid, fixture([], []))).toEqual({ own: [], foreign: [] });
    });
    it("結果の変更は元ログに波及しない", () =>
    {
        const s = fixture([log, { ...log, key: "foreign", studentId: other }]),
            before = structuredClone(s);
        const r = validatePushDeletionLogs(sid, s);
        r.own[0].key = "changed";
        r.foreign[0].studentId = sid;
        expect(s).toEqual(before);
    });
    for (const owner of ["", " "])
    {
        it(`空の指定学生を拒否する (${JSON.stringify(owner)})`, () => reject(fixture(), "所有者", owner));
    }
    for (const value of [undefined, null, 7, "", " "])
    {
        it(`不明な所有者の全ログを拒否する (${JSON.stringify(value)})`, () =>
        {
            reject(fixture([log, { ...log, key: "unknown", studentId: value }]), "所有者");
        });
    }
    it("所有者プロパティの欠損を拒否する", () => reject(fixture([{ table: "test", key: "legacy", at }], []), "所有者"));
    for (const value of [null, [], "bad"])
    {
        it(`不正なログ形式を拒否する (${JSON.stringify(value)})`, () => reject(fixture([value], []), "形式"));
    }
    for (const table of ["materials", "__proto__", "", 7])
    {
        it(`不正テーブルを拒否する (${JSON.stringify(table)})`, () =>
        {
            reject(fixture([{ ...log, table }], []), "テーブル名");
        });
    }
    for (const key of ["", "s1\n", "s1|s2", 7])
    {
        it(`不正単独キーを拒否する (${JSON.stringify(key)})`, () =>
        {
            reject(fixture([{ ...log, key }], []), "主キー");
        });
    }
    for (const key of ["i1", "i1|", "i1|i2|i3", "i1|i2\n"])
    {
        it(`不正複合キーを拒否する (${JSON.stringify(key)})`, () =>
        {
            reject(fixture([{ ...log, table: "prerequisite", key }], []), "複合キー");
        });
    }
    for (const date of ["bad", "2026-11-25", "2026-11-25T00:00:00Z", 7])
    {
        it(`非正規日時を拒否する (${JSON.stringify(date)})`, () =>
        {
            reject(fixture([{ ...log, at: date }], []), "削除日時");
        });
    }
    for (const revision of [null, "", "A".repeat(32), "a".repeat(31), "a".repeat(32) + "\n"])
    {
        it(`不正版を拒否する (${JSON.stringify(revision)})`, () =>
        {
            reject(fixture([{ ...log, revision }], []), "版");
        });
    }
    it("別所有者であっても不正なログを黙って無視しない", () =>
    {
        reject(fixture([log, { ...log, key: "foreign", studentId: other, revision: "bad" }]), "版");
    });
    it("同じ主キーの全ログ重複を拒否する", () =>
        reject(fixture([log, { ...log, revision: "b".repeat(32) }]), "全ログの重複"));
    it("別所有者との全ログ主キー衝突を拒否する", () =>
        reject(fixture([log, { ...log, studentId: other }]), "全ログの重複"));
    it("索引ログの重複を拒否する", () => reject(fixture([log], [log, log]), "索引ログの重複"));
    it("別所有者の索引ログを拒否する", () => reject(fixture([log], [{ ...log, studentId: other }]), "索引ログの所有者"));
    it("全ログ側の欠落を拒否する", () => reject(fixture([]), "不一致"));
    it("索引側の欠落を拒否する", () => reject(fixture([log], []), "不一致"));
    it("索引の日時違いを拒否する", () => reject(fixture([log], [{ ...log, at: "2026-11-26T00:00:00.000Z" }]), "不一致"));
    it("索引の版違いを拒否する", () => reject(fixture([log], [{ ...log, revision: "b".repeat(32) }]), "不一致"));
    it("索引の版欠落を拒否する", () => reject(fixture([log], [{ ...log, revision: undefined }]), "不一致"));
    it("索引のキー違いを拒否する", () => reject(fixture([log], [{ ...log, key: "s2" }]), "不一致"));
    it("索引に不正な日時があれば拒否する", () => reject(fixture([log], [{ ...log, at: "bad" }]), "削除日時"));
    for (const key of ["allDeletions", "deletions"] as const)
    {
        it(`一覧の欠損を拒否する (${JSON.stringify(key)})`, () =>
        {
            const s = fixture();
            (s as unknown as Record<string, unknown>)[key] = undefined;
            reject(s, "ログ一覧");
        });
    }
});
