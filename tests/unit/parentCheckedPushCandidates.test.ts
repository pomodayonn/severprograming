// SYNC-07f-b2b1: 合成snapshotのみ。IndexedDB・通信には接続しない。
import { describe, expect, it } from "vitest";
import { TestType } from "../../src/enums/TestType";
import {
    selectParentCheckedPushCandidates,
    type PendingUpdate,
    type SyncedStore,
    type TrackedPushSnapshot,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const subject = (subjectId: string, studentId = sid) => ({
    subjectId,
    studentId,
    subjectName: "合成科目",
    createdAt: at,
    updatedAt: at,
});
const item = (itemId: string, subjectId = "s1", studentId = sid) => ({
    itemId,
    subjectId,
    studentId,
    itemName: "合成項目",
    createdAt: at,
    updatedAt: at,
});
const entry = (store: SyncedStore, key: string | string[]): PendingUpdate => ({
    store,
    key: JSON.stringify(key),
    studentId: sid,
    revision: "a".repeat(32),
});
function fixture(): TrackedPushSnapshot
{
    return {
        subjects: [subject("s1")],
        learningItems: [item("i1"), item("i2")],
        prerequisites: [{ studentId: sid, itemId: "i1", prereqItemId: "i2", updatedAt: at }],
        notes: [
            { studentId: sid, noteId: "n1", itemId: "i1", parts: [], lastSavedAt: null, wordTermRatio: 35, updatedAt: at },
        ],
        tests: [
            {
                studentId: sid,
                testId: "t1",
                itemId: "i1",
                testType: TestType.MEANING_TO_TERM,
                questionCount: 0,
                questions: [],
                attempts: [],
                createdAt: at,
                lastTakenAt: null,
                updatedAt: at,
            },
        ],
        deletions: [],
        pendingUpdates: [
            entry("subjects", "s1"),
            entry("learningItems", "i1"),
            entry("prerequisites", ["i1", "i2"]),
            entry("notes", "n1"),
            entry("tests", "t1"),
        ],
    };
}
function only(store: SyncedStore): TrackedPushSnapshot
{
    const s = fixture();
    s.pendingUpdates = s.pendingUpdates.filter(p => p.store === store);
    return s;
}
function reject(s: TrackedPushSnapshot, message: string): void
{
    const before = structuredClone(s);
    expect(() => selectParentCheckedPushCandidates(sid, s)).toThrow(message);
    expect(s).toEqual(before);
}

describe("SYNC-07f-b2b1: ローカル親子参照", () =>
{
    it("5種類の正常な候補を版付きで返し、未追跡の親を候補に追加しない", () =>
    {
        const s = fixture(),
            before = structuredClone(s);
        const result = selectParentCheckedPushCandidates(sid, s);
        for (const p of s.pendingUpdates)
        {
            expect(result[p.store]).toEqual([{ row: s[p.store][0], pending: p }]);
        }
        expect(s).toEqual(before);
    });
    it("ノートだけの更新では未追跡の科目と学習項目を参照するだけ", () =>
    {
        const s = only("notes");
        const result = selectParentCheckedPushCandidates(sid, s);
        expect(result).toEqual({
            subjects: [],
            learningItems: [],
            prerequisites: [],
            notes: [{ row: s.notes[0], pending: s.pendingUpdates[0] }],
            tests: [],
        });
    });
    it("関連しない別所有者の行を変更せず候補にも追加しない", () =>
    {
        const s = only("notes");
        s.subjects.push(subject("other", other));
        s.learningItems.push(item("other", "missing", other));
        const before = structuredClone(s);
        expect(selectParentCheckedPushCandidates(sid, s).notes).toEqual([
            { row: s.notes[0], pending: s.pendingUpdates[0] },
        ]);
        expect(s).toEqual(before);
    });
    it("学習項目の親科目が存在しなければ拒否する", () =>
    {
        const s = only("learningItems");
        s.subjects = [];
        reject(s, "親が存在しません");
    });
    for (const owner of [other, ""])
    {
        it(`科目の所有者不一致(${JSON.stringify(owner)})を拒否する`, () =>
        {
            const s = only("learningItems");
            s.subjects[0].studentId = owner;
            reject(s, "親の所有者");
        });
    }
    it("同じ科目キーの別所有者行との重複を拒否する", () =>
    {
        const s = only("learningItems");
        s.subjects.push(subject("s1", other));
        reject(s, "親の重複");
    });
    for (const key of ["", "s1\n", "s1|s2"])
    {
        it(`不正な参照キー(${JSON.stringify(key)})を拒否する`, () =>
        {
            const s = only("learningItems");
            s.learningItems[0].subjectId = key;
            s.subjects.push(subject(key));
            reject(s, "主キー");
        });
    }
    for (const store of ["notes", "tests"] as const)
    {
        it(`${store}の親項目欠落を拒否する`, () =>
        {
            const s = only(store);
            s.learningItems = [];
            reject(s, "親が存在しません");
        });
        it(`${store}の親項目の別所有者を拒否する`, () =>
        {
            const s = only(store);
            s.learningItems[0].studentId = other;
            reject(s, "親の所有者");
        });
        it(`${store}の祖父科目欠落を拒否する`, () =>
        {
            const s = only(store);
            s.subjects = [];
            reject(s, "learning_item → subject");
        });
    }
    it("親学習項目のキー重複を拒否する", () =>
    {
        const s = only("notes");
        s.learningItems.push(item("i1", "s1", other));
        reject(s, "親の重複");
    });
    it("前提関係の片側の項目欠落を拒否する", () =>
    {
        const s = only("prerequisites");
        s.learningItems.pop();
        reject(s, "prereq_item_id");
    });
    it("前提関係の片側の項目の別所有者を拒否する", () =>
    {
        const s = only("prerequisites");
        s.learningItems[1].studentId = other;
        reject(s, "親の所有者");
    });
    it("前提関係の自己参照を拒否する", () =>
    {
        const s = only("prerequisites");
        s.prerequisites[0].prereqItemId = "i1";
        s.pendingUpdates = [entry("prerequisites", ["i1", "i1"])];
        reject(s, "自己参照");
    });
    it("前提関係の科目不一致を拒否する", () =>
    {
        const s = only("prerequisites");
        s.subjects.push(subject("s2"));
        s.learningItems[1].subjectId = "s2";
        reject(s, "科目不一致");
    });
    it("候補抽出の段階で不正な版を拒否する", () =>
    {
        const s = only("notes");
        s.pendingUpdates[0].revision = "bad";
        reject(s, "版");
    });
    it("空の未送信記録は旧行を送信候補に変えない", () =>
    {
        const s = fixture();
        s.pendingUpdates = [];
        s.subjects = [];
        const before = structuredClone(s);
        expect(selectParentCheckedPushCandidates(sid, s)).toEqual({
            subjects: [],
            learningItems: [],
            prerequisites: [],
            notes: [],
            tests: [],
        });
        expect(s).toEqual(before);
    });
});
