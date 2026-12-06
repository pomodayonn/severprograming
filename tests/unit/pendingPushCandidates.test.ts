// SYNC-07f-b2a: 合成snapshotのみ。IndexedDB・通信には接続しない。
import { describe, expect, it } from "vitest";
import { TestType } from "../../src/enums/TestType";
import {
    selectPendingPushCandidates,
    type PendingUpdate,
    type SyncedStore,
    type TrackedPushSnapshot,
} from "../../src/dao/idb";

const sid = "student-a";
const revision = "a".repeat(32);
const at = "2026-11-25T00:00:00.000Z";
const subject = (subjectId: string, studentId = sid, updatedAt = at) => ({
    subjectId,
    studentId,
    updatedAt,
    subjectName: "合成科目",
    createdAt: at,
});
const entry = (store: SyncedStore, key: string | string[]): PendingUpdate => ({
    studentId: sid,
    store,
    key: JSON.stringify(key),
    revision,
});
const empty = (): TrackedPushSnapshot => ({
    subjects: [],
    learningItems: [],
    prerequisites: [],
    notes: [],
    tests: [],
    deletions: [],
    pendingUpdates: [],
});
const fixture = (): TrackedPushSnapshot => ({
    ...empty(),
    subjects: [subject("s1")],
    pendingUpdates: [entry("subjects", "s1")],
});

// 意図的な不正データを型検査だけで排除せず、実行時の拒否を確認する。
function invalidEntry(patch: Record<string, unknown>): TrackedPushSnapshot
{
    const s = fixture();
    s.pendingUpdates[0] = { ...s.pendingUpdates[0], ...patch } as PendingUpdate;
    return s;
}
function expectRejected(s: TrackedPushSnapshot, message: string, owner = sid): void
{
    const before = structuredClone(s);
    expect(() => selectPendingPushCandidates(owner, s)).toThrow(message);
    expect(s).toEqual(before);
}

describe("SYNC-07f-b2a: 本体と未送信版の対応付け", () =>
{
    it("5ストアと複合キーを別々に照合し、同一文字列の別ストアIDも区別する", () =>
    {
        const s = empty();
        s.subjects.push(subject("same"));
        // この段階では本体の識別子だけを検証する。親子・入れ子の内容は別工程。
        s.learningItems.push({
            itemId: "i1",
            subjectId: "same",
            studentId: sid,
            itemName: "合成項目",
            createdAt: at,
            updatedAt: at,
        });
        s.prerequisites.push({ itemId: "i1", prereqItemId: "i2", studentId: sid, updatedAt: at });
        s.notes.push({
            noteId: "same",
            itemId: "i1",
            studentId: sid,
            parts: [],
            lastSavedAt: null,
            wordTermRatio: 35,
            updatedAt: at,
        });
        s.tests.push({
            testId: "same",
            itemId: "i1",
            studentId: sid,
            questions: [],
            attempts: [],
            testType: TestType.MEANING_TO_TERM,
            questionCount: 0,
            createdAt: at,
            lastTakenAt: null,
            updatedAt: at,
        });
        s.pendingUpdates = [
            entry("tests", "same"),
            entry("notes", "same"),
            entry("prerequisites", ["i1", "i2"]),
            entry("learningItems", "i1"),
            entry("subjects", "same"),
        ];
        const before = structuredClone(s);
        const result = selectPendingPushCandidates(sid, s);
        for (const p of s.pendingUpdates)
        {
            expect(result[p.store]).toEqual([{ row: s[p.store][0], pending: p }]);
        }
        expect(s).toEqual(before);
    });
    it("同時刻・時計後退の版を時刻で除外せず、未追跡行と別学生を候補にしない", () =>
    {
        const s = fixture();
        s.subjects.push(
            subject("old-clock", sid, "2020-01-01T00:00:00.000Z"),
            subject("legacy", sid, "2099-01-01T00:00:00.000Z"),
            subject("other", "student-b"),
        );
        s.pendingUpdates.push({ ...entry("subjects", "old-clock"), revision: "b".repeat(32) });
        expect(selectPendingPushCandidates(sid, s).subjects).toEqual([
            { row: s.subjects[0], pending: s.pendingUpdates[0] },
            { row: s.subjects[1], pending: s.pendingUpdates[1] },
        ]);
    });
    it("未送信記録が空でも旧行や削除ログを変更せず候補は空にする", () =>
    {
        const s = fixture();
        s.pendingUpdates = [];
        s.deletions.push({ table: "subject", key: "s1", studentId: sid, at });
        const before = structuredClone(s);
        expect(selectPendingPushCandidates(sid, s)).toEqual({
            subjects: [],
            learningItems: [],
            prerequisites: [],
            notes: [],
            tests: [],
        });
        expect(s).toEqual(before);
    });
    it("候補の本体と版は元snapshotから独立したコピー", () =>
    {
        const s = fixture();
        const result = selectPendingPushCandidates(sid, s);
        s.subjects[0].subjectName = "後続変更";
        s.pendingUpdates[0].revision = "b".repeat(32);
        expect(result.subjects[0]).toEqual({ row: subject("s1"), pending: entry("subjects", "s1") });
    });
    for (const owner of ["", " "])
    {
        it(`空白所有者(${JSON.stringify(owner)})を拒否する`, () => expectRejected(fixture(), "所有者", owner));
    }
    it("別所有者の記録を拒否する", () => expectRejected(invalidEntry({ studentId: "student-b" }), "記録の所有者"));
    it("不正ストアを拒否する", () => expectRejected(invalidEntry({ store: "materials" }), "ストア"));
    it("プロトタイプ名のストアを拒否する", () => expectRejected(invalidEntry({ store: "__proto__" }), "ストア"));
    for (const rev of ["", "A".repeat(32), "a".repeat(31), "a".repeat(32) + "\n"])
    {
        it(`不正revision(${JSON.stringify(rev)})を拒否する`, () => expectRejected(invalidEntry({ revision: rev }), "版"));
    }
    for (const key of ["s1", "123", "[\"s1\"]", "\"\"", "\"s1|s2\"", "\"s1\\n\"", " \"s1\"", "\"s\\u0031\""])
    {
        it(`不正または非正規の単独キー(${key})を拒否する`, () => expectRejected(invalidEntry({ key }), "キー"));
    }
    for (const key of ["\"i1\"", "[\"i1\"]", "[\"i1\",\"i2\",\"i3\"]", "[\"i1\",1]", "[\"i1\",\"\"]", "[\"i1\", \"i2\"]"])
    {
        it(`不正または非正規の複合キー(${key})を拒否する`, () =>
            expectRejected(invalidEntry({ store: "prerequisites", key }), "キー"));
    }
    it("nullの記録を拒否する", () =>
    {
        const s = fixture();
        s.pendingUpdates.push(null as unknown as PendingUpdate);
        expectRejected(s, "記録形式");
    });
    it("本体がない記録が1件でもあれば候補を返さない", () =>
    {
        const s = fixture();
        s.pendingUpdates.push(entry("tests", "missing"));
        expectRejected(s, "本体が存在しません");
    });
    it("別学生の同一キーの本体を拒否する", () =>
    {
        const s = fixture();
        s.subjects[0].studentId = "student-b";
        expectRejected(s, "本体の所有者");
    });
    it("所有者が空欄の同一キーの本体を拒否する", () =>
    {
        const s = fixture();
        s.subjects[0].studentId = "";
        expectRejected(s, "本体の所有者");
    });
    it("同一キーの本体が重複する合成snapshotを拒否する", () =>
    {
        const s = fixture();
        s.subjects.push(subject("s1"));
        expectRejected(s, "本体の重複");
    });
    it("同じ未送信キーの複数版を拒否する", () =>
    {
        const s = fixture();
        s.pendingUpdates.push({ ...s.pendingUpdates[0], revision: "b".repeat(32) });
        expectRejected(s, "記録の重複");
    });
    it("順序が反転した前提関係を同じキーとして扱わない", () =>
    {
        const s = empty();
        s.prerequisites.push({ itemId: "i2", prereqItemId: "i1", studentId: sid, updatedAt: at });
        s.pendingUpdates.push(entry("prerequisites", ["i1", "i2"]));
        expectRejected(s, "本体が存在しません");
    });
});
