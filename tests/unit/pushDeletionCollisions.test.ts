// SYNC-07f-b2b2c: 合成snapshotのみ。IndexedDB・通信には接続しない。
import { describe, expect, it } from "vitest";
import { TestType } from "../../src/enums/TestType";
import {
    classifyPushDeletionCollisions,
    type Deletion,
    type SyncedStore,
    type DeletionAwarePushSnapshot,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const revision = "a".repeat(32);
const cases: { store: SyncedStore; table: string; key: string; raw: string | string[] }[] = [
    { store: "subjects", table: "subject", key: "s1", raw: "s1" },
    { store: "learningItems", table: "learning_item", key: "i1", raw: "i1" },
    { store: "prerequisites", table: "prerequisite", key: "i1|i2", raw: ["i1", "i2"] },
    { store: "notes", table: "note", key: "n1", raw: "n1" },
    { store: "tests", table: "test", key: "t1", raw: "t1" },
];
function fixture(): DeletionAwarePushSnapshot
{
    return {
        subjects: [{ subjectId: "s1", studentId: sid, subjectName: "合成科目", createdAt: at, updatedAt: at }],
        learningItems: ["i1", "i2"].map(itemId => ({
            itemId,
            subjectId: "s1",
            studentId: sid,
            itemName: "合成項目",
            createdAt: at,
            updatedAt: at,
        })),
        prerequisites: [{ itemId: "i1", prereqItemId: "i2", studentId: sid, updatedAt: at }],
        notes: [
            {
                noteId: "n1",
                itemId: "i1",
                studentId: sid,
                parts: [],
                lastSavedAt: null,
                wordTermRatio: 35,
                updatedAt: at,
            },
        ],
        tests: [
            {
                testId: "t1",
                itemId: "i1",
                studentId: sid,
                questions: [],
                attempts: [],
                testType: TestType.MEANING_TO_TERM,
                questionCount: 0,
                createdAt: at,
                lastTakenAt: null,
                updatedAt: at,
            },
        ],
        pendingUpdates: [],
        allDeletions: [],
        deletions: [],
    };
}
function addLog(s: DeletionAwarePushSnapshot, table: string, key: string, studentId = sid): Deletion
{
    const log = { table, key, studentId, at, revision };
    s.allDeletions.push(log);
    if (studentId === sid)
    {
        s.deletions.push(log);
    }
    return log;
}
function reject(s: DeletionAwarePushSnapshot, message: string): void
{
    const before = structuredClone(s);
    expect(() => classifyPushDeletionCollisions(sid, s)).toThrow(message);
    expect(s).toEqual(before);
}

describe("SYNC-07f-b2b2c: 削除ログと本体の直接キー照合", () =>
{
    for (const { store, table, key, raw } of cases)
    {
        it(`${store}: 同じ時刻の未送信版本体はtrackedとして保留情報を返す`, () =>
        {
            const s = fixture(),
                log = addLog(s, table, key);
            s.pendingUpdates.push({ studentId: sid, store, key: JSON.stringify(raw), revision: "b".repeat(32) });
            const before = structuredClone(s);
            expect(classifyPushDeletionCollisions(sid, s)).toEqual([{ log, localState: "tracked" }]);
            expect(s).toEqual(before);
        });
        it(`${store}: 未追跡の本体はuntrackedで保持する`, () =>
        {
            const s = fixture(),
                log = addLog(s, table, key),
                before = structuredClone(s);
            expect(classifyPushDeletionCollisions(sid, s)).toEqual([{ log, localState: "untracked" }]);
            expect(s).toEqual(before);
        });
        it(`${store}: 本体欠落はabsentであり削除許可ではない`, () =>
        {
            const s = fixture(),
                log = addLog(s, table, key);
            s[store].splice(0, 1);
            const before = structuredClone(s);
            expect(classifyPushDeletionCollisions(sid, s)).toEqual([{ log, localState: "absent" }]);
            expect(s).toEqual(before);
        });
        it(`${store}: 自分の削除ログと別所有者本体の衝突を拒否する`, () =>
        {
            const s = fixture();
            addLog(s, table, key);
            s[store][0].studentId = other;
            reject(s, "本体の所有者");
        });
        it(`${store}: 別所有者のログと自分の未追跡本体の衝突を拒否する`, () =>
        {
            const s = fixture();
            addLog(s, table, key, other);
            reject(s, "本体の所有者");
        });
    }
    it("別所有者のログと自分の追跡済み本体の衝突も拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1", other);
        s.pendingUpdates.push({ studentId: sid, store: "subjects", key: "\"s1\"", revision });
        reject(s, "本体の所有者");
    });
    for (const owner of ["", " "])
    {
        it(`所有者不明の本体を拒否する (${JSON.stringify(owner)})`, () =>
        {
            const s = fixture();
            addLog(s, "subject", "s1");
            s.subjects[0].studentId = owner;
            reject(s, "本体の所有者");
        });
    }
    it("同じキーの本体重複を拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.subjects.push(structuredClone(s.subjects[0]));
        reject(s, "本体の重複");
    });
    it("別テーブルの同一IDと逆順の複合キーを衝突扱いしない", () =>
    {
        const s = fixture(),
            a = addLog(s, "note", "s1"),
            b = addLog(s, "prerequisite", "i2|i1");
        expect(classifyPushDeletionCollisions(sid, s)).toEqual([
            { log: a, localState: "absent" },
            { log: b, localState: "absent" },
        ]);
    });
    it("正常な別所有者ログは結果に含めず元データを保持する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1", other);
        s.subjects[0].studentId = other;
        addLog(s, "test", "other", other);
        const before = structuredClone(s);
        expect(classifyPushDeletionCollisions(sid, s)).toEqual([]);
        expect(s).toEqual(before);
    });
    it("旧ログの版を補完せず、結果の変更を元データへ波及させない", () =>
    {
        const s = fixture(),
            log = addLog(s, "subject", "s1");
        delete (log as Partial<Deletion>).revision;
        const before = structuredClone(s),
            result = classifyPushDeletionCollisions(sid, s);
        expect(result).toEqual([{ log, localState: "untracked" }]);
        result[0].log.key = "changed";
        expect(s).toEqual(before);
    });
    it("ログの索引不一致を先に拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.deletions = [];
        reject(s, "不一致");
    });
    it("親子不整合のある未送信候補を拒否する", () =>
    {
        const s = fixture();
        addLog(s, "note", "n1");
        s.subjects = [];
        s.pendingUpdates.push({ studentId: sid, store: "notes", key: "\"n1\"", revision });
        reject(s, "親が存在しません");
    });
    it("複数ログを独立に分類し、時刻で並べ替えたり候補を補完しない", () =>
    {
        const s = fixture(),
            a = addLog(s, "test", "missing"),
            b = addLog(s, "subject", "s1"),
            c = addLog(s, "note", "n1");
        s.pendingUpdates.push({ studentId: sid, store: "notes", key: "\"n1\"", revision });
        const before = structuredClone(s);
        expect(classifyPushDeletionCollisions(sid, s)).toEqual([
            { log: a, localState: "absent" },
            { log: b, localState: "untracked" },
            { log: c, localState: "tracked" },
        ]);
        expect(s).toEqual(before);
    });
    it("別所有者同士の直接キー衝突も黙って無視しない", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1", other);
        s.subjects[0].studentId = "student-c";
        reject(s, "本体の所有者");
    });
    it("空のログで旧行を削除対象に追加しない", () =>
    {
        const s = fixture(),
            before = structuredClone(s);
        expect(classifyPushDeletionCollisions(sid, s)).toEqual([]);
        expect(s).toEqual(before);
    });
});
