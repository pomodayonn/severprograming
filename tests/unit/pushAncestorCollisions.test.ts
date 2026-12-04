// SYNC-07f-b2b2d: 合成snapshotのみ。IndexedDB・通信には接続しない。
import { describe, expect, it } from "vitest";
import { TestType } from "../../src/enums/TestType";
import {
    classifyPushAncestorCollisions,
    type Deletion,
    type SyncedStore,
    type DeletionAwarePushSnapshot,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z",
    revision = "a".repeat(32);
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
        deletions: [],
        allDeletions: [],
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
const child = (
    store: Exclude<SyncedStore, "subjects">,
    raw: string | string[],
    localState: "tracked" | "untracked" = "untracked",
) => ({ store, key: JSON.stringify(raw), localState });
const inspect = (s: DeletionAwarePushSnapshot) =>
{
    const before = structuredClone(s),
        r = classifyPushAncestorCollisions(sid, s);
    expect(s).toEqual(before);
    return r;
};
function reject(s: DeletionAwarePushSnapshot, message: string): void
{
    const before = structuredClone(s);
    expect(() => classifyPushAncestorCollisions(sid, s)).toThrow(message);
    expect(s).toEqual(before);
}

describe("SYNC-07f-b2b2d: 祖先削除と現存子孫の照合", () =>
{
    it("科目削除と全種類の子孫を照合し、前提関係を重複登録しない", () =>
    {
        const s = fixture(),
            log = addLog(s, "subject", "s1");
        s.pendingUpdates.push({ store: "notes", key: "\"n1\"", studentId: sid, revision });
        expect(inspect(s)).toEqual([
            {
                log,
                localState: "untracked",
                descendants: [
                    child("learningItems", "i1"),
                    child("learningItems", "i2"),
                    child("prerequisites", ["i1", "i2"]),
                    child("notes", "n1", "tracked"),
                    child("tests", "t1"),
                ],
            },
        ]);
    });
    for (const key of ["i1", "i2"])
    {
        it(`学習項目削除は前提関係の両端を照合する (${key})`, () =>
        {
            const s = fixture(),
                log = addLog(s, "learning_item", key);
            const descendants = [child("prerequisites", ["i1", "i2"])];
            if (key === "i1")
            {
                descendants.push(child("notes", "n1"), child("tests", "t1"));
            }
            expect(inspect(s)).toEqual([{ log, localState: "untracked", descendants }]);
        });
    }
    it("科目本体がなくても現存学習項目から子孫を辿る", () =>
    {
        const s = fixture(),
            log = addLog(s, "subject", "s1");
        s.subjects = [];
        expect(inspect(s)).toEqual([
            {
                log,
                localState: "absent",
                descendants: [
                    child("learningItems", "i1"),
                    child("learningItems", "i2"),
                    child("prerequisites", ["i1", "i2"]),
                    child("notes", "n1"),
                    child("tests", "t1"),
                ],
            },
        ]);
    });
    it("学習項目本体がなくても直接参照する子孫を検出する", () =>
    {
        const s = fixture(),
            log = addLog(s, "learning_item", "i1");
        s.learningItems.shift();
        expect(inspect(s)).toEqual([
            {
                log,
                localState: "absent",
                descendants: [child("prerequisites", ["i1", "i2"]), child("notes", "n1"), child("tests", "t1")],
            },
        ]);
    });
    it("科目と学習項目のログを独立分類する", () =>
    {
        const s = fixture(),
            a = addLog(s, "subject", "s1"),
            b = addLog(s, "learning_item", "i1");
        expect(inspect(s)).toEqual([
            {
                log: a,
                localState: "untracked",
                descendants: [
                    child("learningItems", "i1"),
                    child("learningItems", "i2"),
                    child("prerequisites", ["i1", "i2"]),
                    child("notes", "n1"),
                    child("tests", "t1"),
                ],
            },
            {
                log: b,
                localState: "untracked",
                descendants: [child("prerequisites", ["i1", "i2"]), child("notes", "n1"), child("tests", "t1")],
            },
        ]);
    });
    for (const store of ["learningItems", "prerequisites", "notes", "tests"] as const)
    {
        it(`${store}: 別所有者の子孫を拒否する`, () =>
        {
            const s = fixture();
            addLog(s, "subject", "s1");
            s[store][0].studentId = other;
            reject(s, "子孫の所有者");
        });
    }
    it("別所有者の科目ログと自分の子孫の衝突を検出する", () =>
    {
        const s = fixture();
        s.subjects = [];
        addLog(s, "subject", "s1", other);
        reject(s, "子孫の所有者");
    });
    it("別所有者の学習項目ログと自分の子孫の衝突を検出する", () =>
    {
        const s = fixture();
        s.learningItems.shift();
        addLog(s, "learning_item", "i1", other);
        reject(s, "子孫の所有者");
    });
    it("所有者不明の子孫を拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.notes[0].studentId = "";
        reject(s, "子孫の所有者");
    });
    it("参照先が異なる同一キー子孫も重複として拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.notes.push({ ...s.notes[0], itemId: "unrelated" });
        reject(s, "子孫の重複");
    });
    it("中間学習項目の重複を拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.learningItems.push({ ...s.learningItems[0], subjectId: "unrelated" });
        reject(s, "子孫の重複");
    });
    it("関連子孫の不正主キーを拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.notes[0].noteId = "bad|id";
        reject(s, "子孫の主キー");
    });
    it("前提関係の一方だけが関連し、他方が不正なら拒否する", () =>
    {
        const s = fixture();
        addLog(s, "learning_item", "i1");
        s.prerequisites[0].prereqItemId = "";
        reject(s, "子孫の主キー");
    });
    it("別所有者の正常な祖先と子孫は自分の結果に追加しない", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1", other);
        for (const rows of [s.subjects, s.learningItems, s.prerequisites, s.notes, s.tests])
        {
            for (const row of rows)
            {
                row.studentId = other;
            }
        }
        expect(inspect(s)).toEqual([]);
    });
    it("無関係な行と葉ログは祖先の子孫に追加しない", () =>
    {
        const s = fixture(),
            log = addLog(s, "subject", "unknown");
        addLog(s, "note", "n1");
        expect(inspect(s)).toEqual([{ log, localState: "absent", descendants: [] }]);
    });
    it("中間項目の欠落時は科目との関連を推測せず空の分類を返す", () =>
    {
        const s = fixture(),
            log = addLog(s, "subject", "s1");
        s.learningItems = [];
        expect(inspect(s)).toEqual([{ log, localState: "untracked", descendants: [] }]);
    });
    it("結果の変更は元ログに波及しない", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        const before = structuredClone(s);
        const r = inspect(s);
        r[0].log.key = "changed";
        r[0].descendants[0].key = "changed";
        expect(s).toEqual(before);
    });
    it("直接キーの所有者衝突を引き続き拒否する", () =>
    {
        const s = fixture();
        addLog(s, "subject", "s1");
        s.subjects[0].studentId = other;
        reject(s, "本体の所有者");
    });
});
