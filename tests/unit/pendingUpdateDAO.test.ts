// SYNC-07f-a2: DAOの通常保存経路。合成データ・fake-indexeddbのみ。
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    get,
    getAll,
    put,
    replaceStudentData,
    type PendingUpdate,
    type SyncedStore,
    type StoreName,
} from "../../src/dao/idb";
import { SubjectDAO } from "../../src/dao/SubjectDAO";
import { LearningItemDAO } from "../../src/dao/LearningItemDAO";
import { NoteDAO } from "../../src/dao/NoteDAO";
import { PrerequisiteDAO } from "../../src/dao/PrerequisiteDAO";
import { TestDAO } from "../../src/dao/TestDAO";
import { Subject } from "../../src/beans/Subject";
import { LearningItem } from "../../src/beans/LearningItem";
import { Note } from "../../src/beans/Note";
import { NotePart } from "../../src/beans/NotePart";
import { Prerequisite } from "../../src/beans/Prerequisite";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const subjects = new SubjectDAO(),
    items = new LearningItemDAO(),
    notes = new NoteDAO();
const links = new PrerequisiteDAO(),
    tests = new TestDAO();
const stores: StoreName[] = [
    "subjects",
    "learningItems",
    "notes",
    "prerequisites",
    "tests",
    "pendingUpdates",
    "deletions",
    "meta",
    "materials",
    "materialContents",
];
const snapshot = () => Promise.all(stores.map(store => getAll(store)));
async function pending(store: SyncedStore, key: string | string[])
{
    const entry = await get<PendingUpdate>("pendingUpdates", [sid, store, JSON.stringify(key)]);
    expect(entry).toEqual({
        studentId: sid,
        store,
        key: JSON.stringify(key),
        revision: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    return entry!;
}

beforeEach(async () =>
{
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at));
    const db = await openDb();
    const tx = db.transaction(stores, "readwrite");
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const store of stores)
    {
        tx.objectStore(store).clear();
    }
    await done;
});
afterEach(() =>
{
    vi.useRealTimers();
});

describe("SYNC-07f-a2：通常DAO保存の未送信記録", () =>
{
    it("科目の作成と同一時刻の名称変更を記録する", async () =>
    {
        await subjects.insert(new Subject({ subjectId: "s1", studentId: sid, subjectName: "旧" }));
        const first = await pending("subjects", "s1");
        expect(await get("subjects", "s1")).toMatchObject({ subjectName: "旧", createdAt: at, updatedAt: at });
        await subjects.updateName("s1", "新");
        expect((await pending("subjects", "s1")).revision).not.toBe(first.revision);
        expect(await get("subjects", "s1")).toMatchObject({ subjectName: "新", createdAt: at, updatedAt: at });
        expect(await getAll("pendingUpdates")).toHaveLength(1);
    });
    it("学習項目の作成と名称変更を記録する", async () =>
    {
        await items.insert(new LearningItem({ itemId: "i1", studentId: sid, subjectId: "s1", itemName: "旧" }));
        const first = await pending("learningItems", "i1");
        await items.updateName("i1", "新");
        expect((await pending("learningItems", "i1")).revision).not.toBe(first.revision);
        expect(await get("learningItems", "i1")).toMatchObject({
            itemName: "新",
            subjectId: "s1",
            studentId: sid,
            updatedAt: at,
        });
    });
    it("空ノート作成と時計後退後の保存を記録する", async () =>
    {
        const note = await notes.insertEmpty("i1", sid);
        const first = await pending("notes", note.noteId);
        expect(await get("notes", note.noteId)).toMatchObject({ parts: [], lastSavedAt: null });
        const earlier = "2020-01-01T00:00:00.000Z";
        vi.setSystemTime(new Date(earlier));
        const saved = await notes.save(
            new Note({ ...note, parts: [new NotePart({ partId: "p1", text: "保存する内容" })] }),
        );
        expect((await pending("notes", note.noteId)).revision).not.toBe(first.revision);
        expect(await get("notes", note.noteId)).toEqual(structuredClone(saved));
        expect(saved.updatedAt).toBe(earlier);
        expect(saved.parts[0]).toMatchObject({ studentId: sid, noteId: note.noteId, text: "保存する内容" });
    });
    it("単独の前提関係追加は複合キーで記録する", async () =>
    {
        await links.insert(new Prerequisite({ itemId: "i1", prereqItemId: "i2", studentId: sid }));
        await pending("prerequisites", ["i1", "i2"]);
        expect(await get("prerequisites", ["i1", "i2"])).toMatchObject({ studentId: sid, updatedAt: at });
    });
    it("新規テストは問題を含む親行の版として記録する", async () =>
    {
        await tests.insert(
            new Test({
                testId: "t1",
                studentId: sid,
                itemId: "i1",
                questions: [new Question({ questionId: "q1", number: 1, questionText: "問題", modelAnswer: "解答" })],
            }),
        );
        await pending("tests", "t1");
        expect(await get("tests", "t1")).toMatchObject({
            studentId: sid,
            questionCount: 1,
            attempts: [],
            updatedAt: at,
            questions: [{ questionId: "q1", studentId: sid, testId: "t1", updatedAt: at }],
        });
        expect(await getAll("pendingUpdates")).toHaveLength(1);
    });
    it("存在しない科目・学習項目の名称変更は何も記録しない", async () =>
    {
        const before = await snapshot();
        await subjects.updateName("missing", "新");
        await items.updateName("missing", "新");
        expect(await snapshot()).toEqual(before);
    });
    it("別所有者の科目と同一主キーなら保存・記録とも拒否する", async () =>
    {
        await subjects.insert(new Subject({ subjectId: "s1", studentId: other, subjectName: "他の科目" }));
        const before = await snapshot();
        await expect(subjects.insert(new Subject({ subjectId: "s1", studentId: sid }))).rejects.toThrow(
            "所有者が一致しません",
        );
        expect(await snapshot()).toEqual(before);
    });
    it("通常のノート保存で未送信記録書込後にabortしても旧内容と版を保持する", async () =>
    {
        const note = await notes.insertEmpty("i1", sid);
        const before = await snapshot();
        const original = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
        )
        {
            const req = original.call(this, value, key);
            if (this.name === "pendingUpdates")
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(
                notes.save(new Note({ ...note, parts: [new NotePart({ partId: "p1", text: "変更" })] })),
            ).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    it("受信置換・汎用put・metaは未送信記録を新規作成せず、送達不明の旧行も保護する", async () =>
    {
        const local = new Subject({ subjectId: "s1", studentId: sid, updatedAt: at });
        await put("subjects", local);
        await put("meta", at, "lastSyncedAt:" + sid);
        const incoming = {
            subjects: [new Subject({ ...local, subjectName: "受信" })],
            learningItems: [],
            prerequisites: [],
            notes: [],
            tests: [],
        };
        const before = await snapshot();
        // 未送信記録がなくても内容不一致の旧行は上書きしない。
        expect(await replaceStudentData(sid, incoming)).toBe(false);
        expect(await snapshot()).toEqual(before);
        expect(await get("meta", "verifiedSnapshot:" + sid)).toBeUndefined();
        // 合成受信内容が一致して初めて基準を記録する。基準metaの直接投入はしない。
        const confirmed = { ...incoming, subjects: [local] };
        expect(await replaceStudentData(sid, confirmed)).toBe(true);
        expect(await get("meta", "verifiedSnapshot:" + sid)).toEqual(structuredClone(confirmed));
        expect(await getAll("pendingUpdates")).toEqual([]);
        // 受信済み基準ができ、端末の変更もない場合は通常の受信置換が可能。
        expect(await replaceStudentData(sid, incoming)).toBe(true);
        expect(await get("subjects", "s1")).toMatchObject({ subjectName: "受信" });
        expect(await getAll("pendingUpdates")).toEqual([]);
    });
});
