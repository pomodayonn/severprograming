// SYNC-07f-b2c: 合成snapshotのみ。送信・IndexedDB書込み・実DB接続なし。
import { describe, expect, it } from "vitest";
import { TestType } from "../../src/enums/TestType";
import {
    prepareLocalPushPlan,
    type Deletion,
    type DeletionAwarePushSnapshot,
    type SyncedStore,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z",
    revision = "a".repeat(32);
function fixture(): DeletionAwarePushSnapshot
{
    // 入れ子の所有者・参照・キーに絞った合成行。本文や採点等の検証は別工程。
    const part = { partId: "p1", noteId: "n1", studentId: sid, words: [{ wordId: "w1", partId: "p1", studentId: sid }] };
    const question = { questionId: "q1", testId: "t1", studentId: sid };
    const attempt = {
        attemptId: "a1",
        testId: "t1",
        studentId: sid,
        answers: [{ answerId: "ans1", attemptId: "a1", questionId: "q1", studentId: sid }],
    };
    return {
        subjects: [{ subjectId: "s1", studentId: sid, subjectName: "合成科目", createdAt: at, updatedAt: at }],
        learningItems: [
            { itemId: "i1", subjectId: "s1", studentId: sid, itemName: "合成項目", createdAt: at, updatedAt: at },
        ],
        prerequisites: [],
        notes: [
            { noteId: "n1", itemId: "i1", studentId: sid, parts: [part], lastSavedAt: null, updatedAt: at },
        ] as unknown as DeletionAwarePushSnapshot["notes"],
        tests: [
            {
                testId: "t1",
                itemId: "i1",
                studentId: sid,
                questions: [question],
                attempts: [attempt],
                testType: TestType.MEANING_TO_TERM,
                questionCount: 1,
                createdAt: at,
                lastTakenAt: at,
                updatedAt: at,
            },
        ] as unknown as DeletionAwarePushSnapshot["tests"],
        pendingUpdates: [],
        allDeletions: [],
        deletions: [],
    };
}
function track(s: DeletionAwarePushSnapshot, store: SyncedStore, key: string): void
{
    s.pendingUpdates.push({ studentId: sid, store, key: JSON.stringify(key), revision });
}
function addLog(s: DeletionAwarePushSnapshot, table: string, key: string, studentId = sid): Deletion
{
    const log: Deletion = { table, key, studentId, at, revision };
    s.allDeletions.push(log);
    if (studentId === sid)
    {
        s.deletions.push(log);
    }
    return log;
}
const inspect = (s: DeletionAwarePushSnapshot) =>
{
    const before = structuredClone(s),
        r = prepareLocalPushPlan(sid, s);
    expect(s).toEqual(before);
    return r;
};
function reject(s: DeletionAwarePushSnapshot, message: string): void
{
    const before = structuredClone(s);
    expect(() => prepareLocalPushPlan(sid, s)).toThrow(message);
    expect(s).toEqual(before);
}
const nested = (s: DeletionAwarePushSnapshot) =>
{
    const part = s.notes[0].parts[0] as unknown as Record<string, unknown>;
    const question = s.tests[0].questions[0] as unknown as Record<string, unknown>;
    const attempt = s.tests[0].attempts[0] as unknown as Record<string, unknown>;
    return {
        part,
        word: (part.words as Record<string, unknown>[])[0],
        question,
        attempt,
        answer: (attempt.answers as Record<string, unknown>[])[0],
    };
};
const tracked = () =>
{
    const s = fixture();
    track(s, "notes", "n1");
    track(s, "tests", "t1");
    return s;
};

describe("SYNC-07f-b2c: 入れ子と削除保留を含むローカル計画", () =>
{
    it("未追跡の旧行を候補に追加せず、空のローカル計画を返す", () =>
    {
        expect(inspect(fixture())).toEqual({
            status: "local-only",
            candidates: { subjects: [], learningItems: [], prerequisites: [], notes: [], tests: [] },
        });
    });
    it("有効な入れ子と版を保持し、未追跡の親を追加しない", () =>
    {
        const s = tracked(),
            r = inspect(s);
        expect(r).toEqual({
            status: "local-only",
            candidates: {
                subjects: [],
                learningItems: [],
                prerequisites: [],
                notes: [{ row: s.notes[0], pending: s.pendingUpdates[0] }],
                tests: [{ row: s.tests[0], pending: s.pendingUpdates[1] }],
            },
        });
        const before = structuredClone(s);
        if (r.status === "local-only")
        {
            r.candidates.notes[0].row.noteId = "changed";
        }
        expect(s).toEqual(before);
    });
    for (const [table, key] of [
        ["subject", "missing"],
        ["learning_item", "missing"],
        ["prerequisite", "x|y"],
        ["note", "missing"],
        ["test", "missing"],
    ])
    {
        it(`${table}: ローカル欠落だけでは削除を許可しない`, () =>
        {
            const s = tracked(),
                log = addLog(s, table, key);
            expect(inspect(s)).toEqual({
                status: "blocked",
                deletions: [{ log, localState: "absent", descendants: [], reasons: ["remote-proof-required"] }],
            });
        });
    }
    it("削除対象本体と子孫の存在を理由として返し更新候補を公開しない", () =>
    {
        const s = tracked(),
            log = addLog(s, "subject", "s1");
        delete log.revision;
        expect(inspect(s)).toEqual({
            status: "blocked",
            deletions: [
                {
                    log,
                    localState: "untracked",
                    descendants: [
                        { store: "learningItems", key: "\"i1\"", localState: "untracked" },
                        { store: "notes", key: "\"n1\"", localState: "tracked" },
                        { store: "tests", key: "\"t1\"", localState: "tracked" },
                    ],
                    reasons: ["remote-proof-required", "legacy-revision", "local-body", "local-descendants"],
                },
            ],
        });
    });
    it("同一キー再作成候補も自動的に送らない", () =>
    {
        const s = tracked(),
            log = addLog(s, "note", "n1");
        expect(inspect(s)).toEqual({
            status: "blocked",
            deletions: [{ log, localState: "tracked", descendants: [], reasons: ["remote-proof-required", "local-body"] }],
        });
    });
    it("正常な別所有者ログを自分の保留リストに加えない", () =>
    {
        const s = fixture();
        addLog(s, "note", "foreign", other);
        expect(inspect(s)).toEqual(inspect(fixture()));
    });
    it("複数の削除ログをすべて保持し、結果変更も元に波及しない", () =>
    {
        const s = fixture(),
            a = addLog(s, "note", "missing"),
            b = addLog(s, "test", "missing");
        const r = inspect(s),
            before = structuredClone(s);
        expect(r).toEqual({
            status: "blocked",
            deletions: [a, b].map(log => ({
                log,
                localState: "absent",
                descendants: [],
                reasons: ["remote-proof-required"],
            })),
        });
        if (r.status === "blocked")
        {
            r.deletions[0].log.key = "changed";
        }
        expect(s).toEqual(before);
    });
    for (const k of ["part", "word", "question", "attempt", "answer"] as const)
    {
        it(`${k}: 不明な所有者を拒否する`, () =>
        {
            const s = tracked();
            nested(s)[k].studentId = other;
            reject(s, "所有者");
        });
        it(`${k}: 不正キーを拒否する`, () =>
        {
            const s = tracked(),
                keys = { part: "partId", word: "wordId", question: "questionId", attempt: "attemptId", answer: "answerId" };
            nested(s)[k][keys[k]] = "bad|id";
            reject(s, "主キー");
        });
        it(`${k}: 親参照の不一致を拒否する`, () =>
        {
            const s = tracked(),
                keys = { part: "noteId", word: "partId", question: "testId", attempt: "testId", answer: "attemptId" };
            nested(s)[k][keys[k]] = "missing";
            reject(s, "親子関係");
        });
    }
    it("解答の問題が別テストにあるだけでは許容しない", () =>
    {
        const s = tracked();
        nested(s).answer.questionId = "q2";
        s.tests.push({
            ...structuredClone(s.tests[0]),
            testId: "t2",
            questions: [
                { questionId: "q2", testId: "t2", studentId: sid },
            ] as unknown as DeletionAwarePushSnapshot["tests"][number]["questions"],
            attempts: [],
        });
        reject(s, "問題参照");
    });
    it("同じノート内の部品重複を拒否する", () =>
    {
        const s = tracked();
        s.notes[0].parts.push(structuredClone(s.notes[0].parts[0]));
        reject(s, "重複");
    });
    it("別所有者の未追跡ノートにある部品キー重複も拒否する", () =>
    {
        const s = tracked();
        s.notes.push({ ...structuredClone(s.notes[0]), noteId: "n2", studentId: other });
        reject(s, "重複");
    });
    it("未追跡テストにある問題キー重複も拒否する", () =>
    {
        const s = tracked();
        s.tests.push({ ...structuredClone(s.tests[0]), testId: "t2", attempts: [] });
        reject(s, "重複");
    });
    it("不正な入れ子一覧を拒否する", () =>
    {
        const s = tracked();
        nested(s).part.words = null;
        reject(s, "一覧");
    });
    it("不正な入れ子行を拒否する", () =>
    {
        const s = tracked();
        nested(s).attempt.answers = [null];
        reject(s, "形式");
    });
    it("削除ログ索引不一致を拒否する", () =>
    {
        const s = tracked();
        addLog(s, "note", "n1");
        s.deletions = [];
        reject(s, "不一致");
    });
    it("祖先削除の所有者衝突を拒否する", () =>
    {
        const s = fixture();
        s.subjects = [];
        addLog(s, "subject", "s1", other);
        reject(s, "子孫の所有者");
    });
    it("無関係な不正旧行を自動修復・送信しない", () =>
    {
        const s = fixture();
        nested(s).part.words = null;
        expect(inspect(s)).toEqual(inspect(fixture()));
    });
});
