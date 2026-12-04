// SYNC-07f-a1: fake-indexeddbのみ。実サービス・実データは使用しない。
import "fake-indexeddb/auto";
import type { Test } from "../../src/beans/Test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    openDb,
    get,
    getAll,
    put,
    putTracked,
    acknowledgePendingUpdate,
    commitRootNameResolution,
    commitTestConflictResolution,
    readTrackedPushSnapshot,
    planTestHistoryMerge,
    commitTestHistoryMerge,
    type PendingUpdate,
    type SyncedStore,
    type StoreName,
} from "../../src/dao/idb";

const sid = "student-a",
    other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const subject = { subjectId: "s1", studentId: sid, subjectName: "合成科目", updatedAt: at };
const cases: [SyncedStore, IDBValidKey, Record<string, unknown>][] = [
    ["subjects", "s1", subject],
    ["learningItems", "i1", { itemId: "i1", studentId: sid, subjectId: "s1", updatedAt: at }],
    ["prerequisites", ["i1", "i2"], { itemId: "i1", prereqItemId: "i2", studentId: sid, updatedAt: at }],
    ["notes", "n1", { noteId: "n1", studentId: sid, itemId: "i1", parts: [], updatedAt: at }],
    ["tests", "t1", { testId: "t1", studentId: sid, itemId: "i1", questions: [], attempts: [], updatedAt: at }],
];
const stores: StoreName[] = ["subjects", "learningItems", "prerequisites", "notes", "tests", "pendingUpdates", "meta"];
const recordKey = (entry: PendingUpdate) => [entry.studentId, entry.store, entry.key];
const snapshot = () => Promise.all(stores.map(s => getAll(s)));

beforeEach(async () =>
{
    const db = await openDb();
    const tx = db.transaction(stores, "readwrite");
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    });
    for (const name of stores)
    {
        tx.objectStore(name).clear();
    }
    await done;
});

describe("SYNC-07f-a1：未送信管理の基礎", () =>
{
    it("複合キーは衝突せず、所有者別に記録できる", async () =>
    {
        const a = await putTracked("prerequisites", { studentId: sid, itemId: "a-b", prereqItemId: "c" });
        const b = await putTracked("prerequisites", { studentId: sid, itemId: "a", prereqItemId: "b-c" });
        const c = await putTracked("subjects", { ...subject, studentId: other });
        expect(a.key).toBe(JSON.stringify(["a-b", "c"]));
        expect(b.key).not.toBe(a.key);
        expect(recordKey(c)[0]).toBe(other);
        expect(await getAll("pendingUpdates")).toHaveLength(3);
    });
    it("不正なストア・キー・所有者は変更を発生させない", async () =>
    {
        const before = await snapshot();
        for (const [store, row] of [
            ["subjects", { ...subject, subjectId: "" }],
            ["subjects", { ...subject, studentId: " " }],
            ["prerequisites", { studentId: sid, itemId: "a|b", prereqItemId: "c" }],
            ["materials", subject],
            ["__proto__", subject],
            ["subjects", null],
        ] as const)
        {
            await expect(putTracked(store as SyncedStore, row)).rejects.toThrow();
        }
        expect(await snapshot()).toEqual(before);
    });
    it.each(cases)("%s の行と未送信版を1つのtxでコミットする", async (store, key, row) =>
    {
        const db = await openDb();
        const original = db.transaction.bind(db);
        const spy = vi.spyOn(db, "transaction");
        let committed = false;
        spy.mockImplementation((...args) =>
        {
            const tx = original(...args);
            tx.addEventListener("complete", () =>
            {
                committed = true;
            });
            return tx;
        });
        let entry: PendingUpdate;
        try
        {
            entry = await putTracked(store, row);
            expect(committed).toBe(true);
            expect(spy).toHaveBeenCalledOnce();
            expect(spy).toHaveBeenCalledWith([store, "pendingUpdates", "deletions"], "readwrite");
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await get(store, key)).toEqual(row);
        expect(entry).toEqual({
            studentId: sid,
            store,
            key: JSON.stringify(key),
            revision: expect.stringMatching(/^[a-f0-9]{32}$/),
        });
        expect(await get("pendingUpdates", recordKey(entry))).toEqual(entry);
    });
    it("同じ更新日時の編集でも新しい版を作る", async () =>
    {
        const first = await putTracked("subjects", subject);
        const second = await putTracked("subjects", { ...subject, subjectName: "同時刻の編集" });
        expect(second.revision).not.toBe(first.revision);
        expect(await get("pendingUpdates", recordKey(first))).toEqual(second);
        expect(await get("subjects", "s1")).toMatchObject({ updatedAt: at, subjectName: "同時刻の編集" });
    });
    it("時計が後退しても新しい版を作る", async () =>
    {
        const first = await putTracked("subjects", subject);
        const second = await putTracked("subjects", { ...subject, updatedAt: "2020-01-01T00:00:00.000Z" });
        expect(second.revision).not.toBe(first.revision);
        expect(await get("pendingUpdates", recordKey(first))).toEqual(second);
    });
    it("同一主キーの別所有者・所有者不明の行を上書きしない", async () =>
    {
        await putTracked("subjects", { ...subject, studentId: other });
        await put("subjects", { subjectId: "unknown" });
        const before = await snapshot();
        await expect(putTracked("subjects", subject)).rejects.toThrow("所有者が一致しません");
        await expect(putTracked("subjects", { ...subject, subjectId: "unknown" })).rejects.toThrow("所有者が一致しません");
        expect(await snapshot()).toEqual(before);
    });
    it("未送信版の書込後にabortすると元の行と版を保持する", async () =>
    {
        await putTracked("subjects", subject);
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
            await expect(putTracked("subjects", { ...subject, subjectName: "変更" })).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    it("ノートのunique制約違反でも未送信記録を残さない", async () =>
    {
        await putTracked("notes", { noteId: "old", itemId: "i1", studentId: sid });
        const before = await snapshot();
        await expect(putTracked("notes", { noteId: "new", itemId: "i1", studentId: sid })).rejects.toMatchObject({
            name: "ConstraintError",
        });
        expect(await snapshot()).toEqual(before);
    });
    it("古い送信確認では新しい版を消費しない", async () =>
    {
        const first = await putTracked("subjects", subject);
        const second = await putTracked("subjects", { ...subject, subjectName: "変更" });
        const before = await snapshot();
        expect(await acknowledgePendingUpdate(first)).toBe(false);
        expect(await get("pendingUpdates", recordKey(first))).toEqual(second);
        expect(await snapshot()).toEqual(before);
    });
    it("科目・学習項目の遠隔版を未送信版と同時に保存し、他の基準を保持する", async () =>
    {
        const version = "2026-11-26T00:00:00.123456+00:00";
        const key = `rootSyncBases:${sid}:subjects`;
        const otherKey = `rootSyncBases:${other}:subjects`;
        await put("meta", [{ key: "\"s2\"", version: at }], key);
        await put("meta", [{ key: "\"s1\"", version: at }], otherKey);
        const sent = await putTracked("subjects", subject);
        const item = await putTracked("learningItems", cases[1][2]);
        expect(await acknowledgePendingUpdate(sent, version)).toBe(true);
        expect(await acknowledgePendingUpdate(item, version)).toBe(true);
        expect(await get("pendingUpdates", recordKey(sent))).toBeUndefined();
        expect(await get("meta", key)).toEqual([
            { key: "\"s2\"", version: at },
            { key: "\"s1\"", version },
        ]);
        expect(await get("meta", `rootSyncBases:${sid}:learningItems`)).toEqual([{ key: "\"i1\"", version }]);
        expect(await get("meta", otherKey)).toEqual([{ key: "\"s1\"", version: at }]);
        expect(await get("subjects", "s1")).toEqual(subject);
    });
    it("古い未送信版では遠隔基準版も更新しない", async () =>
    {
        const key = `rootSyncBases:${sid}:subjects`;
        await put("meta", [{ key: "\"s1\"", version: at }], key);
        const first = await putTracked("subjects", subject);
        const second = await putTracked("subjects", { ...subject, subjectName: "変更" });
        expect(await acknowledgePendingUpdate(first, "2026-11-26T00:00:00Z")).toBe(false);
        expect(await get("pendingUpdates", recordKey(second))).toEqual(second);
        expect(await get("meta", key)).toEqual([{ key: "\"s1\"", version: at }]);
    });
    it("基準版を書き込んだ後のabortで未送信版も基準版も元に戻す", async () =>
    {
        const key = `rootSyncBases:${sid}:subjects`;
        await put("meta", [{ key: "\"s1\"", version: at }], key);
        const sent = await putTracked("subjects", subject);
        const before = await snapshot();
        const original = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            k?: IDBValidKey,
        )
        {
            const req = original.call(this, value, k);
            if (this.name === "meta" && k === key)
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(acknowledgePendingUpdate(sent, "2026-11-26T00:00:00Z")).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    it("不正な遠隔版や非対象ストアの基準版を記録しない", async () =>
    {
        const sent = await putTracked("subjects", subject);
        const note = await putTracked("notes", cases[3][2]);
        const before = await snapshot();
        await expect(acknowledgePendingUpdate(sent, "2026-11-26")).rejects.toThrow("遠隔基準版");
        await expect(acknowledgePendingUpdate(note, at)).rejects.toThrow("遠隔基準版");
        expect(await snapshot()).toEqual(before);
    });
    it("破損した既存基準版を修復せず未送信版を保持する", async () =>
    {
        const sent = await putTracked("subjects", subject);
        await put("meta", [{ key: "\"s2\"", version: "invalid" }], `rootSyncBases:${sid}:subjects`);
        const before = await snapshot();
        await expect(acknowledgePendingUpdate(sent, at)).rejects.toThrow("遠隔基準版");
        expect(await snapshot()).toEqual(before);
    });
    it.each(["mine", "theirs"] as const)("明示的な名称解決 %s は新しい未送信版と基準を原子的に残す", async (choice) =>
    {
        const sent = await putTracked("subjects", subject);
        const key = `rootSyncBases:${sid}:subjects`;
        const nextName = choice === "mine" ? subject.subjectName : "クラウド名";
        expect(await commitRootNameResolution(sent, subject, undefined, [], at, nextName)).toBe(true);
        expect(await get("subjects", "s1")).toMatchObject({ subjectName: nextName });
        expect(await get("meta", key)).toEqual([{ key: sent.key, version: at }]);
        const pending = await get<PendingUpdate>("pendingUpdates", recordKey(sent));
        expect(pending?.revision).not.toBe(sent.revision);
        expect(pending).toMatchObject({ studentId: sid, store: "subjects", key: sent.key });
    });
    it.each(["edit", "base", "deletion"] as const)("確認後の%s変更では名称解決を拒否する", async (mode) =>
    {
        const sent = await putTracked("subjects", subject);
        if (mode === "edit")
        {
            await putTracked("subjects", { ...subject, subjectName: "再編集" });
        }
        if (mode === "base")
        {
            await put("meta", [{ key: sent.key, version: at }], `rootSyncBases:${sid}:subjects`);
        }
        if (mode === "deletion")
        {
            await put("deletions", { table: "test", key: "t1", studentId: sid, at });
        }
        const before = await snapshot();
        try
        {
            expect(await commitRootNameResolution(sent, subject, undefined, [], at, "クラウド名")).toBe(false);
            expect(await snapshot()).toEqual(before);
        }
        finally
        {
            if (mode === "deletion")
            {
                const db = await openDb();
                const tx = db.transaction("deletions", "readwrite");
                const done = new Promise<void>((resolve, reject) =>
                {
                    tx.oncomplete = () => resolve();
                    tx.onabort = () => reject(tx.error);
                });
                tx.objectStore("deletions").clear();
                await done;
            }
        }
    });
    it("学習項目の名称解決は所属を保ち、同じ科目の重複名を拒否する", async () =>
    {
        const item = { ...cases[1][2], itemName: "端末名" };
        const sent = await putTracked("learningItems", item);
        await putTracked("learningItems", { ...item, itemId: "i2", itemName: "既存名" });
        const before = await snapshot();
        expect(await commitRootNameResolution(sent, item, undefined, [], at, "既存名")).toBe(false);
        expect(await snapshot()).toEqual(before);
        expect(await commitRootNameResolution(sent, item, undefined, [], at, "クラウド名")).toBe(true);
        expect(await get("learningItems", "i1")).toMatchObject({ subjectId: "s1", studentId: sid, itemName: "クラウド名" });
        expect(await get("meta", `rootSyncBases:${sid}:learningItems`)).toEqual([{ key: sent.key, version: at }]);
    });
    it("名称解決の途中でabortすれば行・基準・未送信版を保持する", async () =>
    {
        const sent = await putTracked("subjects", subject);
        const before = await snapshot();
        const original = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            k?: IDBValidKey,
        )
        {
            const req = original.call(this, value, k);
            if (this.name === "pendingUpdates")
            {
                req.addEventListener("success", () => this.transaction.abort(), { once: true });
            }
            return req;
        });
        try
        {
            await expect(commitRootNameResolution(sent, subject, undefined, [], at, "クラウド名")).rejects.toThrow();
        }
        finally
        {
            spy.mockRestore();
        }
        expect(await snapshot()).toEqual(before);
    });
    describe("ノート送達確認の原子化", () =>
    {
        const local = {
            noteId: "n1",
            studentId: sid,
            itemId: "i1",
            parts: [{ partId: "p1", text: "本文" }],
            updatedAt: at,
        };
        const baseKey = `noteBases:${sid}`,
            conflictKey = `noteConflicts:${sid}`;
        const version = "2026-11-26T00:00:00.123456+00:00";
        const bases = { n1: at, n2: at },
            conflicts = ["n1", "n2"];
        const proof = () => ({ local, bases, conflicts, version });
        async function prepare()
        {
            await put("meta", bases, baseKey);
            await put("meta", conflicts, conflictKey);
            return putTracked("notes", local);
        }
        it("本体を変更せず基準・競合・未送信版を一括確認し、別所有者と別ノートを保持する", async () =>
        {
            const sent = await prepare();
            const foreign = await putTracked("notes", {
                ...local,
                noteId: "foreign",
                itemId: "other-item",
                studentId: other,
            });
            await put("meta", { foreign: at }, `noteBases:${other}`);
            expect(await acknowledgePendingUpdate(sent, undefined, proof())).toBe(true);
            expect(await get("notes", "n1")).toEqual(local);
            expect(await get("meta", baseKey)).toEqual({ n1: version, n2: at });
            expect(await get("meta", conflictKey)).toEqual(["n2"]);
            expect(await get("pendingUpdates", recordKey(sent))).toBeUndefined();
            expect(await get("pendingUpdates", recordKey(foreign))).toEqual(foreign);
            expect(await get("meta", `noteBases:${other}`)).toEqual({ foreign: at });
        });
        it.each([
            "revision",
            "body",
            "base",
            "conflicts",
        ] as const)("送信後の%s変更では3種の確認情報を更新しない", async (mode) =>
        {
            const sent = await prepare();
            if (mode === "revision")
            {
                await putTracked("notes", local);
            }
            if (mode === "body")
            {
                await put("notes", { ...local, parts: [] });
            }
            if (mode === "base")
            {
                await put("meta", { ...bases, n1: version }, baseKey);
            }
            if (mode === "conflicts")
            {
                await put("meta", ["n1", "n2", "n3"], conflictKey);
            }
            const before = await snapshot();
            expect(await acknowledgePendingUpdate(sent, undefined, proof())).toBe(false);
            expect(await snapshot()).toEqual(before);
        });
        it.each([baseKey, conflictKey])("%s の書込成功後にabortしても全確認情報を保持する", async (key) =>
        {
            const sent = await prepare();
            const before = await snapshot();
            const original = IDBObjectStore.prototype.put;
            const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
                this: IDBObjectStore,
                value: unknown,
                k?: IDBValidKey,
            )
            {
                const req = original.call(this, value, k);
                if (this.name === "meta" && k === key)
                {
                    req.addEventListener("success", () => this.transaction.abort(), { once: true });
                }
                return req;
            });
            try
            {
                await expect(acknowledgePendingUpdate(sent, undefined, proof())).rejects.toThrow();
            }
            finally
            {
                spy.mockRestore();
            }
            expect(await snapshot()).toEqual(before);
        });
        it("別所有者の証明および非ノートへの証明を拒否する", async () =>
        {
            const sent = await prepare();
            const root = await putTracked("subjects", subject);
            const before = await snapshot();
            expect(
                await acknowledgePendingUpdate(sent, undefined, { ...proof(), local: { ...local, studentId: other } }),
            ).toBe(false);
            await expect(acknowledgePendingUpdate(root, undefined, proof())).rejects.toThrow("ノートの送達確認");
            expect(await snapshot()).toEqual(before);
        });
    });
    describe("テストの送達版の原子的記録", () =>
    {
        const version = "2026-11-26T00:00:00.123456+00:00";
        const key = `testSyncBases:${sid}`,
            local = cases[4][2];
        const versions = [{ table: "test" as const, id: "t1", version }];
        const otherBasis = { testId: "t2", versions: [{ table: "test" as const, id: "t2", version: at }] };
        it("正しい送達版だけを未送信版と一括更新し、他の基準を保持する", async () =>
        {
            const sent = await putTracked("tests", local);
            await put("meta", [otherBasis], key);
            await put("meta", [otherBasis], `testSyncBases:${other}`);
            expect(await acknowledgePendingUpdate(sent, undefined, undefined, { local, bases: [otherBasis], versions })).toBe(
                true,
            );
            expect(await get("meta", key)).toEqual([otherBasis, { testId: "t1", versions }]);
            expect(await get("meta", `testSyncBases:${other}`)).toEqual([otherBasis]);
            expect(await get("pendingUpdates", recordKey(sent))).toBeUndefined();
            expect(await get("tests", "t1")).toEqual(local);
        });
        it.each(["edit", "body", "base", "invalid"] as const)("%sの不一致では基準も未送信版も変更しない", async (mode) =>
        {
            const sent = await putTracked("tests", local);
            if (mode === "edit")
            {
                await putTracked("tests", local);
            }
            if (mode === "body")
            {
                await put("tests", { ...local, updatedAt: version });
            }
            if (mode === "base")
            {
                await put("meta", [otherBasis], key);
            }
            const before = await snapshot();
            expect(
                await acknowledgePendingUpdate(sent, undefined, undefined, {
                    local,
                    bases: undefined,
                    versions: mode === "invalid" ? [{ ...versions[0], id: "wrong" }] : versions,
                }),
            ).toBe(false);
            expect(await snapshot()).toEqual(before);
        });
        it("版不明の送達では旧基準を消し、他のテスト基準は保持する", async () =>
        {
            const sent = await putTracked("tests", local);
            const bases = [{ testId: "t1", versions }, otherBasis];
            await put("meta", bases, key);
            expect(await acknowledgePendingUpdate(sent, undefined, undefined, { local, bases, versions: null })).toBe(true);
            expect(await get("meta", key)).toEqual([otherBasis]);
            expect(await get("pendingUpdates", recordKey(sent))).toBeUndefined();
        });
        it("基準書込後のabortで未送信版と基準を巻き戻す", async () =>
        {
            const sent = await putTracked("tests", local);
            const before = await snapshot();
            const original = IDBObjectStore.prototype.put;
            const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
                this: IDBObjectStore,
                value: unknown,
                k?: IDBValidKey,
            )
            {
                const req = original.call(this, value, k);
                if (this.name === "meta" && k === key)
                {
                    req.addEventListener("success", () => this.transaction.abort(), { once: true });
                }
                return req;
            });
            try
            {
                await expect(
                    acknowledgePendingUpdate(sent, undefined, undefined, { local, bases: undefined, versions }),
                ).rejects.toThrow();
            }
            finally
            {
                spy.mockRestore();
            }
            expect(await snapshot()).toEqual(before);
        });
    });
    describe("テスト本文競合の原子的解決", () =>
    {
        const key = `testSyncBases:${sid}`;
        const version = "2026-11-26T00:00:00.123456+00:00";
        async function fixture()
        {
            await put("subjects", subject);
            await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
            const row = {
                testId: "t1",
                studentId: sid,
                itemId: "i1",
                testType: "ESSAY",
                questionCount: 1,
                updatedAt: at,
                createdAt: at,
                lastTakenAt: null,
                questions: [
                    {
                        questionId: "q1",
                        studentId: sid,
                        testId: "t1",
                        number: 1,
                        questionText: "端末",
                        modelAnswer: "解答",
                        explanation: null,
                        updatedAt: at,
                    },
                ],
                attempts: [],
            };
            const sent = await putTracked("tests", row);
            const captured = await readTrackedPushSnapshot(sid);
            const versions = [
                { table: "test" as const, id: "t1", version },
                { table: "question" as const, id: "q1", version },
            ];
            const edits = [
                { table: "question" as const, id: "q1", field: "questionText" as const, mine: "端末", theirs: "遠隔" },
            ];
            return { row, sent, captured, versions, edits };
        }
        it.each(["mine", "theirs"] as const)("%sの選択で本文・基準・新しい未送信版を一括保存する", async (choice) =>
        {
            const { row, sent, captured, versions, edits } = await fixture();
            expect(await commitTestConflictResolution(sent, captured, versions, edits, choice)).toBe(true);
            expect(await get("meta", key)).toEqual([{ testId: "t1", versions }]);
            expect(await get("tests", "t1")).toMatchObject({
                ...row,
                updatedAt: expect.any(String),
                questions: [
                    { ...row.questions[0], questionText: choice === "mine" ? "端末" : "遠隔", updatedAt: expect.any(String) },
                ],
            });
            expect(await get("pendingUpdates", recordKey(sent))).toMatchObject({
                ...sent,
                revision: expect.not.stringMatching(sent.revision),
            });
        });
        it.each([
            "edit",
            "basis",
            "parent",
            "version",
        ] as const)("%sが不一致なら端末本文・基準・版を変更しない", async (mode) =>
        {
            const { row, sent, captured, versions, edits } = await fixture();
            if (mode === "edit")
            {
                await putTracked("tests", row);
            }
            if (mode === "basis")
            {
                await put("meta", [], key);
            }
            if (mode === "parent")
            {
                await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "other" });
            }
            const before = await snapshot();
            expect(
                await commitTestConflictResolution(
                    sent,
                    captured,
                    mode === "version" ? versions.slice(0, 1) : versions,
                    edits,
                    "theirs",
                ),
            ).toBe(false);
            expect(await snapshot()).toEqual(before);
        });
        it("基準書込後のabortで本文と未送信版も巻き戻す", async () =>
        {
            const { sent, captured, versions, edits } = await fixture();
            const before = await snapshot();
            const original = IDBObjectStore.prototype.put;
            const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
                this: IDBObjectStore,
                value: unknown,
                k?: IDBValidKey,
            )
            {
                const req = original.call(this, value, k);
                if (this.name === "meta" && k === key)
                {
                    req.addEventListener("success", () => this.transaction.abort(), { once: true });
                }
                return req;
            });
            try
            {
                await expect(commitTestConflictResolution(sent, captured, versions, edits, "theirs")).rejects.toThrow();
            }
            finally
            {
                spy.mockRestore();
            }
            expect(await snapshot()).toEqual(before);
        });
    });
    describe("受験履歴の追加統合", () =>
    {
        const version = "2026-11-26T00:00:00.123456+00:00",
            later = "2026-11-27T00:00:00.123456+00:00";
        const make = (): Test => ({
            testId: "t1",
            studentId: sid,
            itemId: "i1",
            testType: "ESSAY" as Test["testType"],
            questionCount: 1,
            createdAt: at,
            lastTakenAt: at,
            updatedAt: version,
            questions: [
                {
                    questionId: "q1",
                    studentId: sid,
                    testId: "t1",
                    number: 1,
                    questionText: "問題",
                    modelAnswer: "解答",
                    explanation: null,
                    updatedAt: version,
                },
            ],
            attempts: [
                {
                    attemptId: "r1",
                    studentId: sid,
                    testId: "t1",
                    attemptNo: 1,
                    takenAt: at,
                    updatedAt: version,
                    answers: [
                        {
                            answerId: "a1",
                            studentId: sid,
                            attemptId: "r1",
                            questionId: "q1",
                            studentAnswer: "保持",
                            correct: null,
                            answeredAt: at,
                            updatedAt: version,
                        },
                    ],
                },
            ],
        });
        const extra = (t: Test) =>
        {
            const a = structuredClone(t.attempts[0]);
            a.attemptId = "r2";
            a.attemptNo = 2;
            a.takenAt = later;
            a.answers[0].attemptId = "r2";
            a.answers[0].answerId = "a2";
            a.answers[0].answeredAt = later;
            t.attempts.push(a);
            t.lastTakenAt = later;
            return t;
        };
        it("共通履歴を保持して追加し、版を遠隔からのみ得る", () =>
        {
            const local = make(),
                remote = extra(make());
            const p = planTestHistoryMerge(sid, local, remote, undefined)!;
            expect(p.added).toEqual([2]);
            expect(p.next.attempts).toEqual(remote.attempts);
            expect(p.next.lastTakenAt).toBe(later);
            expect(local.attempts).toHaveLength(1);
            expect(p.versions).toContainEqual({ table: "answer", id: "a2", version });
        });
        it.each(["number", "grade", "question", "missing", "owner", "version"] as const)("%sの不整合は統合しない", (mode) =>
        {
            const local = make(),
                remote = extra(make());
            if (mode === "number")
            {
                remote.attempts[1].attemptNo = 1;
            }
            if (mode === "grade")
            {
                remote.attempts[0].answers[0].correct = true;
            }
            if (mode === "question")
            {
                remote.questions[0].questionText = "別内容";
            }
            if (mode === "missing")
            {
                remote.attempts[1].answers = [];
            }
            if (mode === "owner")
            {
                remote.attempts[1].studentId = other;
            }
            if (mode === "version")
            {
                remote.attempts[1].updatedAt = "";
            }
            expect(planTestHistoryMerge(sid, local, remote, undefined)).toBeNull();
        });
        it("端末だけの別番号の受験も保持する", () =>
        {
            const local = extra(make()),
                remote = extra(make());
            remote.attempts[1].attemptNo = 3;
            remote.attempts[1].attemptId = "r3";
            remote.attempts[1].answers[0].attemptId = "r3";
            remote.attempts[1].answers[0].answerId = "a3";
            const base = planTestHistoryMerge(sid, make(), local, undefined)!;
            const p = planTestHistoryMerge(sid, local, remote, [
                { testId: "t1", versions: base.versions.filter(v => v.id !== "r2" && v.id !== "a2") },
            ])!;
            expect(p.next.attempts.map(a => a.attemptId)).toEqual(["r1", "r2", "r3"]);
            expect(p.versions.some(v => v.id === "r2")).toBe(false);
        });
        async function fixture()
        {
            await put("subjects", subject);
            await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
            const local = make(),
                remote = extra(make());
            const sent = await putTracked("tests", local);
            return { local, remote, sent, captured: await readTrackedPushSnapshot(sid) };
        }
        it("統合を原子的に保存し未送信版を更新する", async () =>
        {
            const { sent, captured, remote } = await fixture();
            expect(await commitTestHistoryMerge(sent, captured, remote)).toBe(true);
            expect(await get<Test>("tests", "t1")).toMatchObject({ attempts: remote.attempts, lastTakenAt: later });
            expect(await get("pendingUpdates", recordKey(sent))).toMatchObject({
                ...sent,
                revision: expect.not.stringMatching(sent.revision),
            });
            expect(await get("meta", `testSyncBases:${sid}`)).toEqual([
                { testId: "t1", versions: planTestHistoryMerge(sid, captured.tests[0], remote, undefined)!.versions },
            ]);
        });
        it("確認中の再編集があれば保存しない", async () =>
        {
            const { local, sent, captured, remote } = await fixture();
            await putTracked("tests", local);
            const before = await snapshot();
            expect(await commitTestHistoryMerge(sent, captured, remote)).toBe(false);
            expect(await snapshot()).toEqual(before);
        });
        function collision()
        {
            const local = extra(make()),
                remote = extra(make());
            remote.attempts[1].attemptId = "r3";
            remote.attempts[1].answers[0].attemptId = "r3";
            remote.attempts[1].answers[0].answerId = "a3";
            const base = planTestHistoryMerge(sid, make(), local, undefined)!;
            const bases = [{ testId: "t1", versions: base.versions.filter(v => v.id !== "r2" && v.id !== "a2") }];
            return { local, remote, bases };
        }
        it("衝突した端末のみの受験番号を末尾へ移し、ID・日時・本文・採点を保持する", () =>
        {
            const { local, remote, bases } = collision();
            local.attempts[1].answers[0].correct = true;
            const before = structuredClone(local),
                remoteBefore = structuredClone(remote);
            const p = planTestHistoryMerge(sid, local, remote, bases)!;
            expect(p.renumbered).toEqual([{ id: "r2", from: 2, to: 3 }]);
            expect(p.next.attempts).toEqual([
                before.attempts[0],
                remote.attempts[1],
                { ...before.attempts[1], attemptNo: 3 },
            ]);
            expect(p.versions.some(v => v.id === "r2" || v.id === "a2")).toBe(false);
            expect(local).toEqual(before);
            expect(remote).toEqual(remoteBefore);
        });
        it("複数の番号衝突では双方の最大番号より後を決定的に割り当てる", () =>
        {
            const { local, remote, bases } = collision();
            const l = structuredClone(local.attempts[1]);
            l.attemptId = "r4";
            l.attemptNo = 5;
            l.answers[0].attemptId = "r4";
            l.answers[0].answerId = "a4";
            local.attempts.unshift(l);
            const r = structuredClone(remote.attempts[1]);
            r.attemptId = "r5";
            r.attemptNo = 5;
            r.answers[0].attemptId = "r5";
            r.answers[0].answerId = "a5";
            remote.attempts.push(r);
            const p = planTestHistoryMerge(sid, local, remote, bases)!;
            expect(p.renumbered).toEqual([
                { id: "r2", from: 2, to: 6 },
                { id: "r4", from: 5, to: 7 },
            ]);
            expect(p.next.attempts.map(a => a.attemptNo)).toEqual([1, 2, 5, 6, 7]);
        });
        it.each([
            "no-base",
            "missing-question-base",
            "known-attempt",
            "known-answer",
            "overflow",
        ] as const)("%sでは番号を変更しない", (mode) =>
        {
            const { local, remote, bases } = collision();
            if (mode === "missing-question-base")
            {
                bases[0].versions = bases[0].versions.filter(v => v.table !== "question");
            }
            if (mode === "known-attempt")
            {
                bases[0].versions.push({ table: "attempt", id: "r2", version });
            }
            if (mode === "known-answer")
            {
                bases[0].versions.push({ table: "answer", id: "a2", version });
            }
            if (mode === "overflow")
            {
                local.attempts[1].attemptNo = 2147483647;
                remote.attempts[1].attemptNo = 2147483647;
            }
            expect(planTestHistoryMerge(sid, local, remote, mode === "no-base" ? undefined : bases)).toBeNull();
        });
        function partialLastTaken()
        {
            const { local, remote, bases } = collision();
            // 親の日時だけが端末の最新受験に進んだ後、別受験が同番号を確保した状態。
            remote.attempts[1].takenAt = at;
            remote.attempts[1].answers[0].answeredAt = at;
            remote.lastTakenAt = later;
            return { local, remote, bases };
        }
        it("部分送達された最終受験日時は未送信受験で説明できる場合だけ履歴統合できる", () =>
        {
            const { local, remote, bases } = partialLastTaken();
            local.attempts[1].answers[0].correct = true;
            const before = structuredClone(local),
                prior = structuredClone(remote);
            const p = planTestHistoryMerge(sid, local, remote, bases)!;
            expect(p.renumbered).toEqual([{ id: "r2", from: 2, to: 3 }]);
            expect(p.next.lastTakenAt).toBe(later);
            expect(p.next.attempts).toEqual([before.attempts[0], prior.attempts[1], { ...before.attempts[1], attemptNo: 3 }]);
            expect(p.versions.some(v => v.id === "r2" || v.id === "a2")).toBe(false);
            expect(local).toEqual(before);
            expect(remote).toEqual(prior);
        });
        it.each([
            "unexplained",
            "behind",
            "microsecond",
            "no-base",
            "missing-question-base",
            "known-attempt",
            "known-answer",
        ] as const)("部分送達の日時が%sなら統合しない", (mode) =>
        {
            const { local, remote, bases } = partialLastTaken();
            if (mode === "unexplained")
            {
                remote.lastTakenAt = "2026-11-28T00:00:00.123456+00:00";
            }
            if (mode === "behind")
            {
                remote.attempts[1].takenAt = later;
                remote.attempts[1].answers[0].answeredAt = later;
                remote.lastTakenAt = at;
            }
            if (mode === "microsecond")
            {
                remote.lastTakenAt = "2026-11-27T00:00:00.123457+00:00";
            }
            if (mode === "missing-question-base")
            {
                bases[0].versions = bases[0].versions.filter(v => v.table !== "question");
            }
            if (mode === "known-attempt")
            {
                bases[0].versions.push({ table: "attempt", id: "r2", version });
            }
            if (mode === "known-answer")
            {
                bases[0].versions.push({ table: "answer", id: "a2", version });
            }
            const before = structuredClone(local),
                prior = structuredClone(remote);
            expect(planTestHistoryMerge(sid, local, remote, mode === "no-base" ? undefined : bases)).toBeNull();
            expect(local).toEqual(before);
            expect(remote).toEqual(prior);
        });
        it("再番号付けと遠隔基準・未送信版を原子的に保存する", async () =>
        {
            const { local, remote, bases } = collision();
            await put("subjects", subject);
            await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
            await put("meta", bases, `testSyncBases:${sid}`);
            const sent = await putTracked("tests", local),
                captured = await readTrackedPushSnapshot(sid);
            const p = planTestHistoryMerge(sid, local, remote, bases)!;
            expect(await commitTestHistoryMerge(sent, captured, remote)).toBe(true);
            expect(await get<Test>("tests", "t1")).toMatchObject({ attempts: p.next.attempts });
            expect(await get("meta", `testSyncBases:${sid}`)).toEqual([{ testId: "t1", versions: p.versions }]);
            const pending = await get<PendingUpdate>("pendingUpdates", recordKey(sent));
            expect(pending?.revision).not.toBe(sent.revision);
            expect(pending).toBeDefined();
        });
        it("番号変更の確認中に端末が再編集されたら変更しない", async () =>
        {
            const { local, remote, bases } = collision();
            await put("subjects", subject);
            await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
            await put("meta", bases, `testSyncBases:${sid}`);
            const sent = await putTracked("tests", local),
                captured = await readTrackedPushSnapshot(sid);
            await putTracked("tests", local);
            const before = await snapshot();
            expect(await commitTestHistoryMerge(sent, captured, remote)).toBe(false);
            expect(await snapshot()).toEqual(before);
        });
        it("既知の遠隔欠落を追加統合で補正しない", () =>
        {
            const local = extra(make()),
                remote = extra(make());
            remote.attempts[1].attemptNo = 3;
            remote.attempts[1].attemptId = "r3";
            remote.attempts[1].answers[0].attemptId = "r3";
            remote.attempts[1].answers[0].answerId = "a3";
            const bases = [
                {
                    testId: "t1",
                    versions: [
                        { table: "test", id: "t1", version },
                        { table: "attempt", id: "r2", version },
                    ],
                },
            ];
            expect(planTestHistoryMerge(sid, local, remote, bases)).toBeNull();
        });
    });
    it("一致する版だけ消費し、他の行と版を保持する", async () =>
    {
        const sent = await putTracked("subjects", subject);
        const unrelated = await putTracked("subjects", { ...subject, subjectId: "s2", studentId: other });
        expect(await acknowledgePendingUpdate(sent)).toBe(true);
        expect(await acknowledgePendingUpdate(sent)).toBe(false);
        expect(await get("pendingUpdates", recordKey(sent))).toBeUndefined();
        expect(await get("pendingUpdates", recordKey(unrelated))).toEqual(unrelated);
        expect(await get("subjects", "s1")).toEqual(subject);
    });
});
