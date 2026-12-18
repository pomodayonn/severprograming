// 単体テスト：同期失敗後の再試行と送信順序
// 同期の再試行に関する回帰テスト。
// 実際の Neon や IndexedDB にはアクセスしない。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SyncManager, SyncError } from "../../src/managers/SyncManager";

import { Student } from "../../src/beans/Student";
import { Subject } from "../../src/beans/Subject";
import { LearningItem } from "../../src/beans/LearningItem";
import { Prerequisite } from "../../src/beans/Prerequisite";
import { Note } from "../../src/beans/Note";
import { NotePart } from "../../src/beans/NotePart";
import { Word } from "../../src/beans/Word";
import { Test } from "../../src/beans/Test";
import { Question } from "../../src/beans/Question";
import { Attempt } from "../../src/beans/Attempt";
import { Answer } from "../../src/beans/Answer";
import { PartType } from "../../src/enums/PartType";

import type { NeonAuthClient } from "../../src/boundary/NeonAuthClient";

import {
    get,
    readPushSnapshot,
    readTrackedPushSnapshot,
    acknowledgePendingUpdate,
    commitRootNameResolution,
    commitTestConflictResolution,
    commitTestHistoryMerge,
    type PendingUpdate,
    type PushSnapshot,
    put,
    del,
    replaceStudentData,
    acknowledgeDeletion,
    type Deletion,
} from "../../src/dao/idb";

vi.mock("../../src/dao/idb", async importOriginal => ({
    ...(await importOriginal<typeof import("../../src/dao/idb")>()),
    get: vi.fn(),
    readPushSnapshot: vi.fn(),
    readTrackedPushSnapshot: vi.fn(),
    acknowledgePendingUpdate: vi.fn(),
    commitRootNameResolution: vi.fn(),
    commitTestConflictResolution: vi.fn(),
    commitTestHistoryMerge: vi.fn(),
    put: vi.fn(),
    del: vi.fn(),
    replaceStudentData: vi.fn(),
    acknowledgeDeletion: vi.fn(),
}));

const studentId = "student-1";

const previousSync = "2026-11-25T00:00:00.000Z";
const updatedAt = "2026-11-26T00:00:00.000Z";

const lastSyncKey = `lastSyncedAt:${studentId}`;
const conflictsKey = `noteConflicts:${studentId}`;

const student = new Student({ studentId });

const subject = new Subject({
    subjectId: "subject-1",
    studentId,
    subjectName: "再試行テスト用科目",
    createdAt: updatedAt,
    updatedAt,
});

const meta = new Map<string, unknown>();
let snapshot: PushSnapshot;
// 既存の回帰ケースで「変更あり」と記述された合成行を未送信版に対応させる。
// 日時比較は旧テストのフィクスチャ生成専用。製品コードは使用しない。
let explicitPending: PendingUpdate[] | undefined;
function fixturePending(captured: PushSnapshot): PendingUpdate[]
{
    const keys = {
        subjects: ["subjectId"],
        learningItems: ["itemId"],
        prerequisites: ["itemId", "prereqItemId"],
        notes: ["noteId"],
        tests: ["testId"],
    } as const;
    const entries: PendingUpdate[] = [];
    for (const store of Object.keys(keys) as (keyof typeof keys)[])
    {
        for (const row of captured[store])
        {
            if (row.studentId !== studentId || row.updatedAt <= String(meta.get(lastSyncKey) ?? ""))
            {
                continue;
            }
            const ids = keys[store].map(k => (row as unknown as Record<string, unknown>)[k]);
            entries.push({
                studentId,
                store,
                key: JSON.stringify(ids.length === 1 ? ids[0] : ids),
                revision: "a".repeat(32),
            });
        }
    }
    return entries;
}

beforeEach(() =>
{
    vi.resetAllMocks();

    meta.clear();
    meta.set(lastSyncKey, previousSync);
    meta.set(conflictsKey, []);

    // 同期日時と競合情報を模擬的に保存する。
    vi.mocked(get).mockImplementation(async (_store, key) => meta.get(String(key)));

    vi.mocked(put).mockImplementation(async (store, value, key) =>
    {
        if (store === "meta")
        {
            meta.set(String(key), value);
        }
    });

    snapshot = { subjects: [subject], learningItems: [], prerequisites: [], notes: [], tests: [], deletions: [] };
    vi.mocked(readPushSnapshot).mockImplementation(async () => structuredClone(snapshot));
    explicitPending = undefined;
    vi.mocked(readTrackedPushSnapshot).mockImplementation(async (sid) =>
    {
        const captured = await readPushSnapshot(sid);
        return {
            ...captured,
            allDeletions: captured.deletions,
            pendingUpdates: structuredClone(explicitPending ?? fixturePending(captured)),
            rootSyncBases: {
                subjects: structuredClone(meta.get(`rootSyncBases:${sid}:subjects`)),
                learningItems: structuredClone(meta.get(`rootSyncBases:${sid}:learningItems`)),
            },
            testSyncBases: structuredClone(meta.get(`testSyncBases:${sid}`)),
        };
    });
    vi.mocked(acknowledgePendingUpdate).mockImplementation(async (entry, _remoteVersion, proof) =>
    {
        if (explicitPending !== undefined)
        {
            const index = explicitPending.findIndex(
                p =>
                    p.studentId === entry.studentId &&
                    p.store === entry.store &&
                    p.key === entry.key &&
                    p.revision === entry.revision,
            );
            if (index < 0)
            {
                return false;
            }
            explicitPending.splice(index, 1);
        }
        if (proof)
        {
            const noteId = JSON.parse(entry.key) as string;
            meta.set(`noteBases:${entry.studentId}`, { ...proof.bases, [noteId]: proof.version });
            meta.set(
                `noteConflicts:${entry.studentId}`,
                proof.conflicts.filter(id => id !== noteId),
            );
        }
        return true;
    });
    vi.mocked(del).mockResolvedValue(undefined);
    vi.mocked(acknowledgeDeletion).mockResolvedValue(true);

    vi.mocked(replaceStudentData).mockResolvedValue(true);
});

afterEach(() =>
{
    vi.unstubAllGlobals();
});

// return=representation を指定した成功応答は保存済みの行を返す。実際のDBは使用しない。
function successfulWrite(init?: RequestInit): Response
{
    const prefer = new Headers(init?.headers).get("Prefer") ?? "";
    return prefer.includes("return=representation")
        ? new Response(
                JSON.stringify(
                    (JSON.parse(String(init?.body)) as Record<string, unknown>[]).map(row => ({ ...row, updated_at: updatedAt })),
                ),
                { status: 200 },
            )
        : new Response(null, { status: 204 });
}

function setup()
{
    const auth = {
        neon: true,

        getSession: vi.fn<() => Promise<Student | null>>().mockResolvedValue(new Student({ studentId })),

        getAccessToken: vi.fn().mockResolvedValue("mock-token"),

        getSyncSession: vi
            .fn<
            () => Promise<{
                studentId: string;
                token: string;
            } | null>
        >()
            .mockResolvedValue({
                studentId,
                token: "mock-token",
            }),
    };
    const sync = new SyncManager(auth as unknown as NeonAuthClient, "https://example.invalid");

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    {
        const parsed = new URL(url);

        if (parsed.pathname === "/subject" && init?.method === "POST")
        {
            return successfulWrite(init);
        }

        throw new Error(`想定外の通信：${init?.method} ${url}`);
    });

    vi.stubGlobal("fetch", fetchMock);

    return { sync, auth, fetchMock };
}

describe("同一オリジン同期の排他入口", () =>
{
    it.each(["push", "pull", "conflict"] as const)("別タブがロック中は%sの読取・通信を開始しない", async (mode) =>
    {
        const { sync, fetchMock } = setup();
        const request = vi.fn(async (_name: string, _options: unknown, cb: (lock: null) => Promise<unknown>) => cb(null));
        vi.stubGlobal("navigator", { locks: { request } });
        const action =
            mode === "push" ? sync.pushChanges() : mode === "pull" ? sync.pullAll() : sync.inspectRootNameConflict(studentId);
        await expect(action).rejects.toThrow("保留");
        expect(request).toHaveBeenCalledOnce();
        expect(readTrackedPushSnapshot).not.toHaveBeenCalled();
        expect(readPushSnapshot).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("旧送信は遠隔書込とackまでロックを維持する", async () =>
    {
        const { sync, fetchMock } = setup();
        let held = false;
        const request = vi.fn(
            async (name: string, _options: unknown, cb: (lock: { name: string; mode: string }) => Promise<unknown>) =>
            {
                held = true;
                try
                {
                    return await cb({ name, mode: "exclusive" });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            expect(held).toBe(true);
            return successfulWrite(init);
        });
        const original = vi.mocked(acknowledgePendingUpdate).getMockImplementation()!;
        vi.mocked(acknowledgePendingUpdate).mockImplementation(async (...args) =>
        {
            expect(held).toBe(true);
            return original(...args);
        });
        await sync.pushChanges();
        expect(request).toHaveBeenCalledOnce();
        expect(acknowledgePendingUpdate).toHaveBeenCalledOnce();
        expect(held).toBe(false);
    });
    it("最新化は先行送信から受信置換まで単一ロックを維持する", async () =>
    {
        const { sync, fetchMock } = setup();
        let held = false;
        const request = vi.fn(
            async (
                name: string,
                _options: unknown,
                cb: (lock: { name: string; mode: string } | null) => Promise<unknown>,
            ) =>
            {
                if (held)
                {
                    return cb(null);
                }
                held = true;
                try
                {
                    return await cb({ name, mode: "exclusive" });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        snapshot.subjects = [];
        explicitPending = [];
        fetchMock.mockImplementation(async () =>
        {
            expect(held).toBe(true);
            return new Response("[]", { status: 200 });
        });
        vi.mocked(replaceStudentData).mockImplementation(async () =>
        {
            expect(held).toBe(true);
            return true;
        });
        await sync.pullAll();
        expect(request).toHaveBeenCalledOnce();
        expect(replaceStudentData).toHaveBeenCalledOnce();
        expect(held).toBe(false);
    });
});

describe("ルート保存応答と未送信版の照合", () =>
{
    it.each([
        "empty-body",
        "owner",
        "name",
        "date",
        "missing-version",
        "invalid-version",
    ] as const)("保存応答の%sが不一致なら未送信版を保持する", async (mode) =>
    {
        const { sync, fetchMock } = setup();
        const entries = fixturePending(snapshot);
        explicitPending = [...entries];
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            if (mode === "empty-body")
            {
                return new Response(null, { status: 204 });
            }
            const rows = JSON.parse(String(init?.body)) as Record<string, unknown>[];
            if (mode === "owner")
            {
                rows[0].student_id = "other";
            }
            if (mode === "name")
            {
                rows[0].subject_name = "別の科目";
            }
            if (mode === "date")
            {
                rows[0].created_at = "invalid";
            }
            if (mode !== "missing-version")
            {
                rows[0].updated_at = mode === "invalid-version" ? "invalid" : updatedAt;
            }
            return new Response(JSON.stringify(rows), { status: 200 });
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドの保存応答");
        expect(explicitPending).toEqual(entries);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it.each(["missing", "duplicate"] as const)("複数科目の保存応答が%sなら全件の版を保持する", async (mode) =>
    {
        const { sync, fetchMock } = setup();
        snapshot.subjects = [subject, new Subject({ ...subject, subjectId: "subject-2" })];
        const entries = fixturePending(snapshot);
        explicitPending = [...entries];
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            const rows = JSON.parse(String(init?.body)) as Record<string, unknown>[];
            return new Response(
                JSON.stringify(
                    (mode === "missing" ? rows.slice(0, 1) : [rows[0], rows[0]]).map(row => ({ ...row, updated_at: updatedAt })),
                ),
                { status: 200 },
            );
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドの保存応答");
        expect(explicitPending).toEqual(entries);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("保存応答の順番・日時表記が異なっても一致した全件の版を消費する", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.subjects = [subject, new Subject({ ...subject, subjectId: "subject-2" })];
        explicitPending = fixturePending(snapshot);
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            const rows = JSON.parse(String(init?.body)) as Record<string, unknown>[];
            const prefer = new Headers(init?.headers).get("Prefer");
            expect(prefer).toContain("return=representation");
            return new Response(
                JSON.stringify(
                    rows.reverse().map(r => ({
                        ...r,
                        created_at: String(r.created_at).replace("Z", "+00:00"),
                        updated_at: "2026-11-26T00:00:00.123456+00:00",
                    })),
                ),
                { status: 200 },
            );
        });
        await sync.pushChanges();
        expect(acknowledgePendingUpdate).toHaveBeenCalledTimes(2);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.map(([, version]) => version)).toEqual([
            "2026-11-26T00:00:00.123456+00:00",
            "2026-11-26T00:00:00.123456+00:00",
        ]);
        expect(explicitPending).toEqual([]);
    });
});

describe("R8：科目・学習項目の遠隔CAS", () =>
{
    const base = "2026-11-25T00:00:00.123456+00:00";
    const next = "2026-11-26T00:00:00.654321+00:00";
    const basisKey = `rootSyncBases:${studentId}:subjects`;
    const localRow = () => ({
        subject_id: subject.subjectId,
        subject_name: subject.subjectName,
        student_id: studentId,
        created_at: subject.createdAt,
        updated_at: next,
    });
    const prepare = () =>
    {
        explicitPending = fixturePending(snapshot);
        return [...explicitPending];
    };
    it("基準版付きの科目は正確な版を条件に名前だけをPATCHする", async () =>
    {
        const { sync, fetchMock } = setup();
        prepare();
        meta.set(basisKey, [{ key: JSON.stringify(subject.subjectId), version: base }]);
        fetchMock.mockImplementationOnce(async (url, init) =>
        {
            const query = new URL(url).searchParams;
            expect(init?.method).toBe("PATCH");
            expect(query.get("subject_id")).toBe("eq." + subject.subjectId);
            expect(query.get("student_id")).toBe("eq." + studentId);
            expect(query.get("updated_at")).toBe("eq." + base);
            expect(query.get("created_at")).toBe("eq." + subject.createdAt);
            expect(JSON.parse(String(init?.body))).toEqual({ subject_name: subject.subjectName, student_id: studentId });
            return new Response(JSON.stringify([localRow()]), { status: 200 });
        });
        await sync.pushChanges();
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(explicitPending).toEqual([]);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls[0][1]).toBe(next);
    });
    it.each([
        "different",
        "deleted",
        "owner",
    ] as const)("既知版のCAS失敗 %s では上書き・再INSERT・版消費をしない", async (mode) =>
    {
        const { sync, fetchMock } = setup();
        const pending = prepare();
        meta.set(basisKey, [{ key: JSON.stringify(subject.subjectId), version: base }]);
        fetchMock.mockResolvedValueOnce(new Response("[]", { status: 200 }));
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify(
                    mode === "deleted"
                        ? []
                        : [{ ...localRow(), ...(mode === "different" ? { subject_name: "別端末" } : { student_id: "other" }) }],
                ),
                { status: 200 },
            ),
        );
        await expect(sync.pushChanges()).rejects.toThrow("クラウドの保存応答");
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["PATCH", "GET"]);
        expect(explicitPending).toEqual(pending);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("既知版のCASが空でも読戻しが完全一致する再試行は版を消費する", async () =>
    {
        const { sync, fetchMock } = setup();
        prepare();
        meta.set(basisKey, [{ key: JSON.stringify(subject.subjectId), version: base }]);
        fetchMock.mockResolvedValueOnce(new Response("[]", { status: 200 }));
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([localRow()]), { status: 200 }));
        await sync.pushChanges();
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["PATCH", "GET"]);
        expect(explicitPending).toEqual([]);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls[0][1]).toBe(next);
    });
    it.each(["same", "different", "missing"] as const)("基準なしの重複INSERT %s は既存行を更新しない", async (mode) =>
    {
        const { sync, fetchMock } = setup();
        const pending = prepare();
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            expect(new Headers(init?.headers).get("Prefer")).toBe("resolution=ignore-duplicates,return=representation");
            return new Response("[]", { status: 201 });
        });
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify(
                    mode === "missing" ? [] : [{ ...localRow(), ...(mode === "different" ? { subject_name: "遠隔" } : {}) }],
                ),
                { status: 200 },
            ),
        );
        if (mode === "same")
        {
            await sync.pushChanges();
            expect(explicitPending).toEqual([]);
        }
        else
        {
            await expect(sync.pushChanges()).rejects.toThrow("クラウドの保存応答");
            expect(explicitPending).toEqual(pending);
            expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        }
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
    });
    it("不正な基準版一覧ならHTTPを開始せず保持する", async () =>
    {
        const { sync, fetchMock } = setup();
        const pending = prepare();
        meta.set(basisKey, [{ key: JSON.stringify(subject.subjectId), version: "invalid" }]);
        await expect(sync.pushChanges()).rejects.toThrow("遠隔基準版");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(explicitPending).toEqual(pending);
    });
    it("学習項目は所属と版を条件に名前だけを更新する", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.subjects = [new Subject({ ...subject, updatedAt: previousSync })];
        const item = new LearningItem({
            studentId,
            itemId: "i1",
            subjectId: subject.subjectId,
            itemName: "新名称",
            createdAt: previousSync,
            updatedAt,
        });
        snapshot.learningItems = [item];
        prepare();
        meta.set(`rootSyncBases:${studentId}:learningItems`, [{ key: JSON.stringify(item.itemId), version: base }]);
        fetchMock.mockImplementationOnce(async (url, init) =>
        {
            const p = new URL(url);
            expect(p.pathname).toBe("/learning_item");
            expect(p.searchParams.get("item_id")).toBe("eq.i1");
            expect(p.searchParams.get("subject_id")).toBe("eq." + subject.subjectId);
            expect(p.searchParams.get("updated_at")).toBe("eq." + base);
            expect(init?.method).toBe("PATCH");
            expect(JSON.parse(String(init?.body))).toEqual({ student_id: studentId, item_name: item.itemName });
            return new Response(
                JSON.stringify([
                    {
                        student_id: studentId,
                        item_id: item.itemId,
                        subject_id: item.subjectId,
                        item_name: item.itemName,
                        created_at: item.createdAt,
                        updated_at: next,
                    },
                ]),
                { status: 200 },
            );
        });
        await sync.pushChanges();
        expect(explicitPending).toEqual([]);
        expect(fetchMock).toHaveBeenCalledOnce();
    });
});

describe("名称競合の明示的解決", () =>
{
    const remote = () => ({
        subject_id: subject.subjectId,
        student_id: studentId,
        subject_name: "別端末の科目",
        created_at: subject.createdAt,
        updated_at: updatedAt,
    });
    it.each(["mine", "theirs"] as const)("確認した名称だけを解決に渡す: %s", async (choice) =>
    {
        const { sync, fetchMock } = setup();
        explicitPending = fixturePending(snapshot);
        fetchMock.mockImplementation(async (_url, init) =>
        {
            expect(init?.method).toBe("GET");
            return new Response(JSON.stringify([remote()]), { status: 200 });
        });
        vi.mocked(commitRootNameResolution).mockResolvedValue(true);
        const conflict = await sync.inspectRootNameConflict(studentId);
        expect(conflict).toMatchObject({
            localName: subject.subjectName,
            remoteName: remote().subject_name,
            remoteVersion: updatedAt,
        });
        expect(commitRootNameResolution).not.toHaveBeenCalled();
        await sync.resolveRootNameConflict(studentId, conflict!, choice);
        expect(commitRootNameResolution).toHaveBeenCalledWith(
            explicitPending[0],
            structuredClone(subject),
            undefined,
            [],
            updatedAt,
            choice === "mine" ? subject.subjectName : remote().subject_name,
        );
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("基準が一致する通常の名称編集は競合として提示しない", async () =>
    {
        const { sync, fetchMock } = setup();
        meta.set(`rootSyncBases:${studentId}:subjects`, [{ key: JSON.stringify(subject.subjectId), version: updatedAt }]);
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([remote()]), { status: 200 }));
        expect(await sync.inspectRootNameConflict(studentId)).toBeNull();
        expect(commitRootNameResolution).not.toHaveBeenCalled();
    });
    it("確認後の遠隔版変更では基準を書き換えない", async () =>
    {
        const { sync, fetchMock } = setup();
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([remote()]), { status: 200 }));
        const conflict = await sync.inspectRootNameConflict(studentId);
        expect(conflict).not.toBeNull();
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify([{ ...remote(), updated_at: "2026-11-27T00:00:00Z" }]), { status: 200 }),
        );
        await expect(sync.resolveRootNameConflict(studentId, conflict!, "mine")).rejects.toThrow("確認中にクラウド");
        expect(commitRootNameResolution).not.toHaveBeenCalled();
    });
    it.each(["owner", "missing"] as const)("%s の遠隔行を名称解決の対象にしない", async (mode) =>
    {
        const { sync, fetchMock } = setup();
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify(mode === "missing" ? [] : [{ ...remote(), student_id: "other" }]), { status: 200 }),
        );
        expect(await sync.inspectRootNameConflict(studentId)).toBeNull();
        expect(commitRootNameResolution).not.toHaveBeenCalled();
    });
});

describe("SYNC-10：同期失敗後の再試行", () =>
{
    it("通信失敗後に同じデータを再送信できる", async () =>
    {
        const { sync, fetchMock } = setup();

        // 最初の送信だけ失敗させる。
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));

        expect(await sync.sendAll()).toBe(false);

        // 失敗時は同期日時を進めない。
        expect(meta.get(lastSyncKey)).toBe(previousSync);

        expect(put).not.toHaveBeenCalled();

        // 再試行では同じデータが送信される。
        expect(await sync.sendAll()).toBe(true);

        expect(fetchMock).toHaveBeenCalledTimes(2);

        const firstBody = fetchMock.mock.calls[0][1]?.body;

        const secondBody = fetchMock.mock.calls[1][1]?.body;

        expect(secondBody).toBe(firstBody);

        expect(meta.get(lastSyncKey)).not.toBe(previousSync);
    });

    it("先行する送信が失敗しても後続の送信を実行する", async () =>
    {
        const { sync, fetchMock } = setup();

        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));

        // 2件の送信要求を続けて発行する。
        const first = sync.pushChanges();
        const second = sync.pushChanges();

        const results = await Promise.allSettled([first, second]);

        expect(results[0].status).toBe("rejected");

        if (results[0].status === "rejected")
        {
            expect(results[0].reason).toBeInstanceOf(SyncError);
        }

        expect(results[1].status).toBe("fulfilled");

        expect(fetchMock).toHaveBeenCalledTimes(2);

        expect(meta.get(lastSyncKey)).not.toBe(previousSync);
    });

    it("先行する送信が終わるまで後続の送信を開始しない", async () =>
    {
        const { sync, auth, fetchMock } = setup();

        let start!: () => void;
        let release!: () => void;

        const started = new Promise<void>((resolve) =>
        {
            start = resolve;
        });

        const waiting = new Promise<void>((resolve) =>
        {
            release = resolve;
        });

        // 最初の通信を意図的に待機させる。
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            start();
            await waiting;

            return successfulWrite(init);
        });

        const first = sync.pushChanges();
        const second = sync.pushChanges();

        await started;

        try
        {
            expect(fetchMock).toHaveBeenCalledTimes(1);

            // 2件とも要求時点で学生IDを取得する。
            // ただし、HTTP通信はまだ1件目だけ。
            expect(auth.getSession).toHaveBeenCalledTimes(2);
        }
        finally
        {
            release();
        }

        await Promise.all([first, second]);

        // 2件目の送信処理も実行された。
        expect(auth.getSession).toHaveBeenCalledTimes(2);

        // 1件目で送信済みなので重複送信しない。
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("未解決の競合が残っていれば同期確認済みにしない", async () =>
    {
        const { sync } = setup();

        meta.set(conflictsKey, ["note-1"]);

        expect(await sync.sendAll()).toBe(false);

        // 再送信によって競合情報を消さない。
        expect(meta.get(conflictsKey)).toEqual(["note-1"]);

        expect(replaceStudentData).not.toHaveBeenCalled();
    });

    it("再送信では受け取りや端末データの一括置換を行わない", async () =>
    {
        const { sync, fetchMock } = setup();

        expect(await sync.sendAll()).toBe(true);

        expect(fetchMock).toHaveBeenCalledOnce();

        expect(fetchMock).toHaveBeenCalledWith(
            "https://example.invalid/subject",
            expect.objectContaining({
                method: "POST",
            }),
        );

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(del).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
});

describe("SYNC-11・12：同期時の所有者管理", () =>
{
    it("送信データに学生IDを明示する", async () =>
    {
        const { sync, fetchMock } = setup();

        await sync.pushChanges();

        expect(fetchMock).toHaveBeenCalledOnce();

        const init = fetchMock.mock.calls[0][1];

        expect(JSON.parse(String(init?.body))).toEqual([
            expect.objectContaining({
                subject_id: "subject-1",
                student_id: studentId,
            }),
        ]);

        expect(init?.headers).toEqual(
            expect.objectContaining({
                Authorization: "Bearer mock-token",
            }),
        );
    });

    it("別アカウントの認証情報では送信しない", async () =>
    {
        const { sync, auth, fetchMock } = setup();

        auth.getSyncSession.mockResolvedValue({
            studentId: "other-student",
            token: "other-token",
        });

        await expect(sync.pushChanges()).rejects.toThrow("ログイン状態が変更");

        expect(fetchMock).not.toHaveBeenCalled();

        expect(meta.get(lastSyncKey)).toBe(previousSync);

        expect(put).not.toHaveBeenCalled();
    });

    it("送信完了直後のログアウトで同期日時を更新しない", async () =>
    {
        const { sync, auth, fetchMock } = setup();

        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            auth.getSyncSession.mockResolvedValue(null);

            return successfulWrite(init);
        });

        await expect(sync.pushChanges()).rejects.toThrow("ログイン状態が変更");

        expect(fetchMock).toHaveBeenCalledOnce();

        expect(meta.get(lastSyncKey)).toBe(previousSync);

        expect(put).not.toHaveBeenCalled();
    });

    it("待ち行列の同期を別アカウントで実行しない", async () =>
    {
        const { sync, auth, fetchMock } = setup();

        let start!: () => void;
        let release!: () => void;

        const started = new Promise<void>((resolve) =>
        {
            start = resolve;
        });

        const waiting = new Promise<void>((resolve) =>
        {
            release = resolve;
        });

        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            start();
            await waiting;

            return successfulWrite(init);
        });

        const first = sync.pushChanges();
        const second = sync.pushChanges();

        const settled = Promise.allSettled([first, second]);

        await started;

        auth.getSession.mockResolvedValue(
            new Student({
                studentId: "other-student",
            }),
        );

        auth.getSyncSession.mockResolvedValue({
            studentId: "other-student",
            token: "other-token",
        });

        release();

        const results = await settled;

        expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);

        // 2件目を別アカウントとして送信しない。
        expect(fetchMock).toHaveBeenCalledOnce();

        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
});

// 保存済みの入れ子データを使う合成フィクスチャ。
// fetchはすべてモック化しており、実データ・外部サービスは使用しない。
// テスト送達のGETは直前のPOST内容を返す模擬クラウド。各ケースで独立させる。
function testRemoteFixture()
{
    const rows: Record<string, Record<string, unknown>[]> = {
        "/test": [],
        "/question": [],
        "/attempt": [],
        "/answer": [],
    };
    return {
        rows,
        request(url: string, init?: RequestInit): Response | undefined
        {
            const path = new URL(url).pathname;
            if (!Object.prototype.hasOwnProperty.call(rows, path))
            {
                return undefined;
            }
            if (init?.method === "GET")
            {
                return new Response(JSON.stringify(rows[path]), { status: 200 });
            }
            if (init?.method === "PATCH")
            {
                const q = new URL(url).searchParams;
                const matching = rows[path].filter(r =>
                    [...q.entries()].every(([k, v]) => (v === "is.null" ? r[k] === null : v === "eq." + r[k])));
                for (const row of matching)
                {
                    Object.assign(row, JSON.parse(String(init.body)), { updated_at: "2026-11-27T00:00:00.123456+00:00" });
                }
                return new Response(JSON.stringify(matching), { status: 200 });
            }
            if (init?.method === "POST")
            {
                const incoming = JSON.parse(String(init.body)) as Record<string, unknown>[];
                const prefer = new Headers(init.headers).get("Prefer") ?? "";
                if (prefer.includes("resolution=ignore-duplicates"))
                {
                    const key = path.slice(1) + "_id";
                    for (const row of incoming)
                    {
                        if (!rows[path].some(saved => saved[key] === row[key]))
                        {
                            rows[path].push(row);
                        }
                    }
                }
                else if (path === "/answer")
                {
                    for (const row of incoming)
                    {
                        const index = rows[path].findIndex(saved => saved.answer_id === row.answer_id);
                        if (index < 0)
                        {
                            rows[path].push(row);
                        }
                        else
                        {
                            rows[path][index] = row;
                        }
                    }
                }
                else
                {
                    rows[path] = incoming;
                }
                return new Response(null, { status: 204 });
            }
            return undefined;
        },
    };
}
describe("SYNC-14a：送信前の子データ検証", () =>
{
    function fixture()
    {
        const word = new Word({ wordId: "w1", studentId, partId: "p1", term: "HTTP", meaning: "通信規約" });
        const part = new NotePart({
            partId: "p1",
            studentId,
            noteId: "n1",
            partType: PartType.FRAME,
            frameType: "word",
            width: 100,
            height: 50,
            words: [word],
        });
        const note = new Note({ noteId: "n1", studentId, itemId: "i1", updatedAt, lastSavedAt: updatedAt, parts: [part] });
        const question = new Question({
            questionId: "q1",
            studentId,
            testId: "t1",
            number: 1,
            questionText: "通信規約",
            modelAnswer: "HTTP",
        });
        const answer = new Answer({
            answerId: "a1",
            studentId,
            attemptId: "r1",
            questionId: "q1",
            studentAnswer: "HTTP",
            correct: true,
            answeredAt: updatedAt,
        });
        const attempt = new Attempt({
            attemptId: "r1",
            studentId,
            testId: "t1",
            attemptNo: 1,
            takenAt: updatedAt,
            answers: [answer],
        });
        const test = new Test({
            testId: "t1",
            studentId,
            itemId: "i1",
            createdAt: updatedAt,
            updatedAt,
            lastTakenAt: updatedAt,
            questionCount: 1,
            questions: [question],
            attempts: [attempt],
        });
        return { word, part, note, question, answer, attempt, test };
    }
    type Fixture = ReturnType<typeof fixture>;
    function childSetup()
    {
        const { sync, fetchMock } = setup();
        const f = fixture();
        let remoteParts: unknown[] = [],
            remoteWords: Record<string, unknown>[] = [],
            remoteNote: Record<string, unknown>[] = [];
        const remoteTests = testRemoteFixture();
        snapshot.learningItems = [
            new LearningItem({ itemId: "i1", studentId, subjectId: subject.subjectId, updatedAt: previousSync }),
        ];
        snapshot.notes = [f.note];
        snapshot.tests = [f.test];
        fetchMock.mockImplementation(async (url, init) =>
        {
            const testResponse = remoteTests.request(url, init);
            if (testResponse)
            {
                return testResponse;
            }
            const path = new URL(url).pathname;
            if (path === "/note" && init?.method === "POST")
            {
                remoteNote = JSON.parse(String(init.body)).map((row: Record<string, unknown>) => ({
                    ...row,
                    updated_at: updatedAt,
                }));
                return new Response(JSON.stringify(remoteNote), { status: 200 });
            }
            if (path === "/note" && init?.method === "GET")
            {
                return new Response(JSON.stringify(remoteNote), { status: 200 });
            }
            if (path === "/note_part" && init?.method === "GET")
            {
                return new Response(JSON.stringify(remoteParts), { status: 200 });
            }
            if (path === "/word" && init?.method === "GET")
            {
                return new Response(JSON.stringify(remoteWords), { status: 200 });
            }
            if (init?.method === "POST")
            {
                if (path === "/note_part")
                {
                    remoteParts = JSON.parse(String(init.body));
                }
                if (path === "/word")
                {
                    remoteWords = JSON.parse(String(init.body));
                }
                return successfulWrite(init);
            }
            throw new Error("想定外の通信");
        });
        return {
            sync,
            fetchMock,
            f,
            remoteTests,
            changeRemoteWord: () =>
            {
                remoteWords[0].term = "changed";
            },
        };
    }

    const invalid: [string, string, (f: Fixture) => void][] = [
        [
            "部品の別所有者",
            "所有者が一致しません（note_part）",
            (f) =>
            {
                f.part.studentId = "other-student";
            },
        ],
        [
            "単語の別所有者",
            "所有者が一致しません（word）",
            (f) =>
            {
                f.word.studentId = "other-student";
            },
        ],
        [
            "問題の別所有者",
            "所有者が一致しません（question）",
            (f) =>
            {
                f.question.studentId = "other-student";
            },
        ],
        [
            "受験の別所有者",
            "所有者が一致しません（attempt）",
            (f) =>
            {
                f.attempt.studentId = "other-student";
            },
        ],
        [
            "解答の別所有者",
            "所有者が一致しません（answer）",
            (f) =>
            {
                f.answer.studentId = "other-student";
            },
        ],
        [
            "所有者の欠落",
            "所有者が一致しません（word）",
            (f) =>
            {
                f.word.studentId = "";
            },
        ],
        [
            "部品の親不一致",
            "note_part → note",
            (f) =>
            {
                f.part.noteId = "other-note";
            },
        ],
        [
            "単語の親不一致",
            "word → note_part",
            (f) =>
            {
                f.word.partId = "other-part";
            },
        ],
        [
            "問題の親不一致",
            "question → test",
            (f) =>
            {
                f.question.testId = "other-test";
            },
        ],
        [
            "受験の親不一致",
            "attempt → test",
            (f) =>
            {
                f.attempt.testId = "other-test";
            },
        ],
        [
            "解答の親不一致",
            "answer → attempt",
            (f) =>
            {
                f.answer.attemptId = "other-attempt";
            },
        ],
        [
            "解答の問題不一致",
            "answer → question",
            (f) =>
            {
                f.answer.questionId = "other-question";
            },
        ],
    ];
    it.each(invalid)("%s の場合は全HTTP通信の前に中止する", async (_name, message, change) =>
    {
        const { sync, fetchMock, f } = childSetup();
        // 先に送る削除ログがあっても、不正なデータの検出時は保持する。
        snapshot.deletions = [{ table: "subject", key: "deleted-subject", studentId, at: updatedAt }];
        change(f);
        await expect(sync.pushChanges()).rejects.toThrow(message);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });

    const invalidTests: [string, string, (f: Fixture) => void][] = [
        [
            "問題数の不一致",
            "test.question_count の不一致",
            (f) =>
            {
                f.test.questionCount = 2;
            },
        ],
        [
            "空の問題集合",
            "test.question_count の不一致",
            (f) =>
            {
                f.test.questions = [];
                f.test.questionCount = 0;
            },
        ],
        [
            "問題番号重複",
            "question.number の不整合",
            (f) =>
            {
                f.test.questionCount = 2;
                f.test.questions.push(new Question({ ...f.question, questionId: "q2" }));
            },
        ],
        [
            "問題ID重複",
            "question.question_id の不整合",
            (f) =>
            {
                f.test.questionCount = 2;
                f.test.questions.push(new Question({ ...f.question, number: 2 }));
            },
        ],
        [
            "受験番号重複",
            "attempt.attempt_no の不整合",
            (f) =>
            {
                f.test.attempts.push(new Attempt({ ...f.attempt, attemptId: "r2" }));
            },
        ],
        [
            "解答行欠落",
            "answer の解答数不一致",
            (f) =>
            {
                f.attempt.answers = [];
            },
        ],
        [
            "同じ問題の解答重複",
            "answer の問題重複",
            (f) =>
            {
                f.attempt.answers.push(new Answer({ ...f.answer, answerId: "a2" }));
            },
        ],
    ];
    it.each(invalidTests)("%s のテストはHTTP通信・未送信版の消費前に拒否する", async (_label, message, change) =>
    {
        const { sync, fetchMock, f } = childSetup();
        change(f);
        await expect(sync.pushChanges()).rejects.toThrow(message);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    const testAcknowledged = () =>
        vi.mocked(acknowledgePendingUpdate).mock.calls.some(([entry]) => entry.store === "tests");
    it.each([
        [
            "/attempt",
            { attempt_id: "other-attempt", test_id: "t1", attempt_no: 2, taken_at: updatedAt, student_id: studentId },
        ],
        ["/question", { question_id: "q1", test_id: "other-test", number: 1, student_id: studentId }],
        ["/answer", { answer_id: "a1", attempt_id: "r1", question_id: "q1", answered_at: updatedAt, student_id: "other" }],
    ] as const)("事前照合で%sの余分な履歴・参照・所有者不一致を拒否", async (table, row) =>
    {
        const { sync, fetchMock, remoteTests } = childSetup();
        remoteTests.rows[table] = [row];
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        const testWrites = fetchMock.mock.calls.filter(
            ([url, init]) =>
                init?.method === "POST" && ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname),
        );
        expect(testWrites).toHaveLength(0);
        expect(testAcknowledged()).toBe(false);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it.each([
        ["/test", "missing"],
        ["/question", "changed"],
        ["/answer", "changed"],
    ] as const)("%sのHTTP成功後の%sを検出し未送信版を保持する", async (table, mode) =>
    {
        const { sync, fetchMock, remoteTests } = childSetup();
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            const response = await original(url, init);
            if (init?.method === "POST" && new URL(url).pathname === table)
            {
                if (mode === "missing")
                {
                    remoteTests.rows[table] = [];
                }
                else if (table === "/question")
                {
                    remoteTests.rows[table][0].question_text = "別の問題";
                }
                else
                {
                    remoteTests.rows[table][0].correct = false;
                }
            }
            return response;
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(testAcknowledged()).toBe(false);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    const gradedRemote = () => ({
        answer_id: "a1",
        student_id: studentId,
        attempt_id: "r1",
        question_id: "q1",
        student_answer: "HTTP",
        correct: true,
        answered_at: updatedAt,
    });
    it.each([
        "text",
        "grade",
        "local-ungraded",
    ] as const)("既存の採点済み解答との%s差異はテスト書込前に停止する", async (mode) =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        const existing = gradedRemote();
        if (mode === "text")
        {
            existing.student_answer = "別の解答";
        }
        if (mode === "grade")
        {
            existing.correct = false;
        }
        if (mode === "local-ungraded")
        {
            f.answer.correct = null;
        }
        remoteTests.rows["/answer"] = [existing];
        explicitPending = fixturePending(snapshot);
        const pending = explicitPending.find(p => p.store === "tests")!;
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(
            fetchMock.mock.calls.some(
                ([url, init]) =>
                    init?.method === "POST" && ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname),
            ),
        ).toBe(false);
        expect(remoteTests.rows["/answer"]).toEqual([existing]);
        expect(explicitPending).toContainEqual(pending);
        expect(testAcknowledged()).toBe(false);
    });
    it("一致する採点済み解答は既存行を更新せず確認する", async () =>
    {
        const { sync, fetchMock, remoteTests } = childSetup();
        const existing = { ...gradedRemote(), updated_at: previousSync };
        remoteTests.rows["/answer"] = [existing];
        await sync.pushChanges();
        expect(
            fetchMock.mock.calls.some(([url, init]) => new URL(url).pathname === "/answer" && init?.method !== "GET"),
        ).toBe(false);
        expect(remoteTests.rows["/answer"]).toEqual([existing]);
        expect(testAcknowledged()).toBe(true);
    });
    it("事前照合後の採点済み解答ID衝突でも上書きせず未送信版を保持する", async () =>
    {
        const { sync, fetchMock, remoteTests } = childSetup();
        const existing = { ...gradedRemote(), student_answer: "別端末の解答", correct: false };
        explicitPending = fixturePending(snapshot);
        const pending = explicitPending.find(p => p.store === "tests")!;
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            if (new URL(url).pathname === "/answer" && init?.method === "POST")
            {
                remoteTests.rows["/answer"] = [existing];
            }
            return original(url, init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(remoteTests.rows["/answer"]).toEqual([existing]);
        expect(explicitPending).toContainEqual(pending);
        expect(testAcknowledged()).toBe(false);
    });
    const ungradedRemote = () => ({ ...gradedRemote(), correct: null, updated_at: "2026-11-26T00:00:00.123456+00:00" });
    const seedTestBase = (remoteTests: ReturnType<typeof testRemoteFixture>, f: Fixture) =>
    {
        const version = ungradedRemote().updated_at;
        remoteTests.rows["/test"] = [
            {
                test_id: f.test.testId,
                student_id: studentId,
                item_id: f.test.itemId,
                test_type: f.test.testType,
                question_count: f.test.questionCount,
                created_at: f.test.createdAt,
                last_taken_at: f.test.lastTakenAt,
                updated_at: version,
            },
        ];
        remoteTests.rows["/question"] = [
            {
                question_id: f.question.questionId,
                student_id: studentId,
                test_id: f.test.testId,
                number: f.question.number,
                question_text: f.question.questionText,
                model_answer: f.question.modelAnswer,
                explanation: f.question.explanation,
                updated_at: version,
            },
        ];
        remoteTests.rows["/attempt"] = [
            {
                attempt_id: f.attempt.attemptId,
                student_id: studentId,
                test_id: f.test.testId,
                attempt_no: f.attempt.attemptNo,
                taken_at: f.attempt.takenAt,
                updated_at: version,
            },
        ];
        remoteTests.rows["/answer"] = [ungradedRemote()];
        meta.set(`testSyncBases:${studentId}`, [
            {
                testId: f.test.testId,
                versions: [
                    { table: "test", id: f.test.testId, version },
                    { table: "question", id: f.question.questionId, version },
                    { table: "attempt", id: f.attempt.attemptId, version },
                    { table: "answer", id: f.answer.answerId, version },
                ],
            },
        ]);
    };
    it("未採点解答の正規編集は観測版・未採点・参照を条件に本文だけ保存する", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        f.answer.studentAnswer = "編集後";
        seedTestBase(remoteTests, f);
        await sync.pushChanges();
        const call = fetchMock.mock.calls.find(
            ([url, init]) => new URL(url).pathname === "/answer" && init?.method === "PATCH",
        )!;
        const q = new URL(call[0]).searchParams;
        expect(q.get("updated_at")).toBe("eq." + ungradedRemote().updated_at);
        expect(q.get("correct")).toBe("is.null");
        expect(q.get("answer_id")).toBe("eq.a1");
        expect(q.get("student_id")).toBe("eq." + studentId);
        expect(q.get("attempt_id")).toBe("eq.r1");
        expect(q.get("question_id")).toBe("eq.q1");
        expect(q.get("answered_at")).toBe("eq." + updatedAt);
        expect(JSON.parse(String(call[1]?.body))).toEqual({ student_answer: "編集後", student_id: studentId });
        expect(new Headers(call[1]?.headers).get("Prefer")).toBe("return=representation");
        expect(remoteTests.rows["/answer"][0]).toMatchObject({ student_answer: "編集後", correct: null });
        expect(testAcknowledged()).toBe(true);
    });
    it.each(["graded", "ungraded"] as const)("新規未採点解答と送信中の%s行の衝突では上書きしない", async (mode) =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        const existing = { ...ungradedRemote(), correct: mode === "graded" ? true : null, student_answer: "遠隔の解答" };
        explicitPending = fixturePending(snapshot);
        const pending = explicitPending.find(p => p.store === "tests")!;
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            if (new URL(url).pathname === "/answer" && init?.method === "POST")
            {
                expect(new Headers(init.headers).get("Prefer")).toBe("resolution=ignore-duplicates,return=minimal");
                remoteTests.rows["/answer"] = [existing];
            }
            return original(url, init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(remoteTests.rows["/answer"]).toEqual([existing]);
        expect(explicitPending).toContainEqual(pending);
        expect(testAcknowledged()).toBe(false);
    });
    it.each([
        "version",
        "graded",
        "deleted",
    ] as const)("未採点解答の事前照合後の%s変更ではPATCHを成功扱いしない", async (mode) =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        f.answer.studentAnswer = "編集後";
        seedTestBase(remoteTests, f);
        explicitPending = fixturePending(snapshot);
        const pending = explicitPending.find(p => p.store === "tests")!;
        const changed = {
            ...ungradedRemote(),
            updated_at: mode === "version" ? "2026-11-26T00:00:00.123457+00:00" : ungradedRemote().updated_at,
            correct: mode === "graded" ? true : null,
            student_answer: "別端末の編集",
        };
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            if (new URL(url).pathname === "/answer" && init?.method === "PATCH")
            {
                remoteTests.rows["/answer"] = mode === "deleted" ? [] : [changed];
            }
            return original(url, init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(remoteTests.rows["/answer"]).toEqual(mode === "deleted" ? [] : [changed]);
        expect(explicitPending).toContainEqual(pending);
        expect(testAcknowledged()).toBe(false);
    });
    it("異なる未採点解答の観測版が不明ならテスト書込前に停止する", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        f.answer.studentAnswer = "編集後";
        remoteTests.rows["/answer"] = [{ ...ungradedRemote(), updated_at: undefined }];
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(
            fetchMock.mock.calls.some(
                ([url, init]) =>
                    init?.method !== "GET" && ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname),
            ),
        ).toBe(false);
        expect(testAcknowledged()).toBe(false);
    });
    it("同一の未採点解答は本文の再書込を行わず送達確認する", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        const existing = ungradedRemote();
        remoteTests.rows["/answer"] = [existing];
        await sync.pushChanges();
        expect(
            fetchMock.mock.calls.some(([url, init]) => new URL(url).pathname === "/answer" && init?.method !== "GET"),
        ).toBe(false);
        expect(remoteTests.rows["/answer"]).toEqual([existing]);
        expect(testAcknowledged()).toBe(true);
    });
    it("不正な採点値はHTTP送信前に拒否する", async () =>
    {
        const { sync, fetchMock, f } = childSetup();
        f.answer.correct = "invalid" as unknown as boolean;
        await expect(sync.pushChanges()).rejects.toThrow("answer.correct の不整合");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(testAcknowledged()).toBe(false);
    });
    it("テスト全行の送達後に観測した遠隔版だけを原子的確認へ渡す", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        const original = fetchMock.getMockImplementation()!;
        const version = "2026-11-26T00:00:00.123456+00:00";
        fetchMock.mockImplementation(async (url, init) =>
        {
            const result = await original(url, init);
            const path = new URL(url).pathname;
            if (init?.method === "POST" && remoteTests.rows[path])
            {
                for (const row of remoteTests.rows[path])
                {
                    row.updated_at = version;
                }
            }
            return result;
        });
        explicitPending = fixturePending(snapshot);
        const sent = explicitPending.find(p => p.store === "tests")!;
        await sync.pushChanges();
        expect(acknowledgePendingUpdate).toHaveBeenCalledWith(sent, undefined, undefined, {
            local: structuredClone(f.test),
            bases: undefined,
            versions: [
                { table: "test", id: "t1", version },
                { table: "question", id: "q1", version },
                { table: "attempt", id: "r1", version },
                { table: "answer", id: "a1", version },
            ],
        });
    });
    it("一部でも遠隔版が不明なら基準を推定せずnullを渡す", async () =>
    {
        const { sync, f } = childSetup();
        explicitPending = fixturePending(snapshot);
        const sent = explicitPending.find(p => p.store === "tests")!;
        await sync.pushChanges();
        expect(acknowledgePendingUpdate).toHaveBeenCalledWith(sent, undefined, undefined, {
            local: structuredClone(f.test),
            bases: undefined,
            versions: null,
        });
    });
    it.each(["test", "question", "answer"] as const)("保存済み基準版で%sの変更だけをPATCHする", async (table) =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        if (table === "test")
        {
            f.test.lastTakenAt = "2026-11-28T00:00:00Z";
        }
        if (table === "question")
        {
            f.question.questionText = "変更後の問題";
        }
        if (table === "answer")
        {
            f.answer.studentAnswer = "変更後の解答";
        }
        await sync.pushChanges();
        const writes = fetchMock.mock.calls.filter(
            ([url, init]) =>
                ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname) && init?.method !== "GET",
        );
        expect(writes).toHaveLength(1);
        expect(writes[0][1]?.method).toBe("PATCH");
        expect(new URL(writes[0][0]).pathname).toBe("/" + table);
        expect(new URL(writes[0][0]).searchParams.get("updated_at")).toBe("eq." + ungradedRemote().updated_at);
        expect(testAcknowledged()).toBe(true);
    });
    it.each(["question", "answer"] as const)("編集開始後に%sの遠隔版が変わっていれば書込前に停止", async (table) =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        if (table === "question")
        {
            f.question.questionText = "端末の問題";
        }
        else
        {
            f.answer.studentAnswer = "端末の解答";
        }
        remoteTests.rows["/" + table][0].updated_at = "2026-11-26T00:00:00.123457+00:00";
        if (table === "question")
        {
            remoteTests.rows["/question"][0].question_text = "別端末の問題";
        }
        else
        {
            remoteTests.rows["/answer"][0].student_answer = "別端末の解答";
        }
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(
            fetchMock.mock.calls.some(
                ([url, init]) =>
                    ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname) && init?.method !== "GET",
            ),
        ).toBe(false);
        expect(testAcknowledged()).toBe(false);
    });
    it("不明な旧基準を観測版で補って問題を上書きしない", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        meta.delete(`testSyncBases:${studentId}`);
        f.question.questionText = "端末の問題";
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(
            fetchMock.mock.calls.some(
                ([url, init]) =>
                    ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname) && init?.method !== "GET",
            ),
        ).toBe(false);
    });
    it("既知の削除済み問題を再INSERTしない", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        remoteTests.rows["/question"] = [];
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(
            fetchMock.mock.calls.some(
                ([url, init]) =>
                    ["/test", "/question", "/attempt", "/answer"].includes(new URL(url).pathname) && init?.method !== "GET",
            ),
        ).toBe(false);
    });
    it("事前照合後に問題の遠隔版が変わった場合はPATCHで上書きしない", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        f.question.questionText = "端末の問題";
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            if (new URL(url).pathname === "/question" && init?.method === "PATCH")
            {
                Object.assign(remoteTests.rows["/question"][0], {
                    updated_at: "2026-11-26T00:00:00.123457+00:00",
                    question_text: "別端末の問題",
                });
            }
            return original(url, init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(remoteTests.rows["/question"][0].question_text).toBe("別端末の問題");
        expect(testAcknowledged()).toBe(false);
    });
    it.each(["mine", "theirs"] as const)("本文の競合を比較して%sの明示的解決だけを端末txへ渡す", async (choice) =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        f.question.questionText = "端末の問題";
        const version = "2026-11-26T00:00:00.123457+00:00";
        Object.assign(remoteTests.rows["/question"][0], { question_text: "クラウドの問題", updated_at: version });
        explicitPending = fixturePending(snapshot);
        const c = await sync.inspectTestConflict(studentId);
        expect(c?.edits).toEqual([
            { table: "question", id: "q1", field: "questionText", mine: "端末の問題", theirs: "クラウドの問題" },
        ]);
        expect(c?.versions).toContainEqual({ table: "question", id: "q1", version });
        expect(commitTestConflictResolution).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
        vi.mocked(commitTestConflictResolution).mockResolvedValue(true);
        await sync.resolveTestConflict(studentId, c!, choice);
        expect(commitTestConflictResolution).toHaveBeenCalledWith(c!.pending, c!.snapshot, c!.versions, c!.edits, choice);
        expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    });
    it("旧基準不明の未採点解答も本文を比較し、確認中の遠隔変更なら解決しない", async () =>
    {
        const { sync, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        meta.delete(`testSyncBases:${studentId}`);
        f.answer.studentAnswer = "端末の解答";
        const c = await sync.inspectTestConflict(studentId);
        expect(c?.edits).toContainEqual({
            table: "answer",
            id: "a1",
            field: "studentAnswer",
            mine: "端末の解答",
            theirs: "HTTP",
        });
        remoteTests.rows["/answer"][0].student_answer = "新しい遠隔解答";
        await expect(sync.resolveTestConflict(studentId, c!, "mine")).rejects.toThrow("確認中にクラウド");
        expect(commitTestConflictResolution).not.toHaveBeenCalled();
    });
    it("遠隔で問題が欠落したテストは本文競合として再登録しない", async () =>
    {
        const { sync, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        remoteTests.rows["/question"] = [];
        expect(await sync.inspectTestConflict(studentId)).toBeNull();
        expect(commitTestConflictResolution).not.toHaveBeenCalled();
    });
    it("採点済み解答の相違は本文競合として解決しない", async () =>
    {
        const { sync, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        remoteTests.rows["/answer"][0].correct = true;
        await expect(sync.inspectTestConflict(studentId)).rejects.toThrow("クラウドのテスト送達");
        expect(commitTestConflictResolution).not.toHaveBeenCalled();
    });
    it("端末txが解決を拒否したときは同期再開扱いにしない", async () =>
    {
        const { sync, remoteTests, f } = childSetup();
        f.answer.correct = null;
        seedTestBase(remoteTests, f);
        meta.delete(`testSyncBases:${studentId}`);
        f.answer.studentAnswer = "端末";
        const c = await sync.inspectTestConflict(studentId);
        expect(c).not.toBeNull();
        vi.mocked(commitTestConflictResolution).mockResolvedValue(false);
        await expect(sync.resolveTestConflict(studentId, c!, "theirs")).rejects.toThrow("確認中に端末");
    });
    describe("追加受験履歴の確認", () =>
    {
        function extraHistory()
        {
            const { sync, fetchMock, remoteTests, f } = childSetup();
            f.answer.correct = null;
            seedTestBase(remoteTests, f);
            const later = "2026-11-27T00:00:00.123456+00:00";
            remoteTests.rows["/test"][0].last_taken_at = later;
            remoteTests.rows["/attempt"].push({
                ...remoteTests.rows["/attempt"][0],
                attempt_id: "r2",
                attempt_no: 2,
                taken_at: later,
                updated_at: later,
            });
            remoteTests.rows["/answer"].push({
                ...remoteTests.rows["/answer"][0],
                attempt_id: "r2",
                answer_id: "a2",
                answered_at: later,
                updated_at: later,
            });
            const original = fetchMock.getMockImplementation()!;
            fetchMock.mockImplementation(async (url, init) =>
            {
                const u = new URL(url);
                if (u.pathname === "/answer" && init?.method === "GET" && u.searchParams.get("attempt_id")?.startsWith("eq."))
                {
                    return new Response(
                        JSON.stringify(
                            remoteTests.rows["/answer"].filter(r => "eq." + r.attempt_id === u.searchParams.get("attempt_id")),
                        ),
                        { status: 200 },
                    );
                }
                return original(url, init);
            });
            return { sync, fetchMock, remoteTests, f };
        }
        it("追加履歴の確認と再確認は読取だけで端末txに渡す", async () =>
        {
            const { sync, fetchMock } = extraHistory();
            const c = await sync.inspectTestHistoryMerge(studentId);
            expect(c?.added).toEqual([2]);
            expect(commitTestHistoryMerge).not.toHaveBeenCalled();
            vi.mocked(commitTestHistoryMerge).mockResolvedValue(true);
            await sync.resolveTestHistoryMerge(studentId, c!);
            expect(commitTestHistoryMerge).toHaveBeenCalledWith(
                c!.pending,
                c!.snapshot,
                expect.objectContaining({ testId: "t1" }),
            );
            expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
        });
        function numberedConflict()
        {
            const context = extraHistory(),
                { f } = context;
            const later = "2026-11-27T00:00:00.123456+00:00";
            const attempt = new Attempt({
                ...f.attempt,
                attemptId: "r3",
                attemptNo: 2,
                takenAt: later,
                answers: [new Answer({ ...f.answer, answerId: "a3", attemptId: "r3", answeredAt: later })],
            });
            f.test.attempts.push(attempt);
            f.test.lastTakenAt = later;
            return context;
        }
        it("番号重複の再割り当て計画を確認に渡し遠隔へ書かない", async () =>
        {
            const { sync, fetchMock } = numberedConflict();
            const c = await sync.inspectTestHistoryMerge(studentId);
            expect(c?.renumbered).toEqual([{ id: "r3", from: 2, to: 3 }]);
            vi.mocked(commitTestHistoryMerge).mockResolvedValue(true);
            await sync.resolveTestHistoryMerge(studentId, c!);
            expect(commitTestHistoryMerge).toHaveBeenCalledOnce();
            expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
        });
        it("表示した番号計画が変更されていれば端末txを呼ばない", async () =>
        {
            const { sync } = numberedConflict();
            const c = await sync.inspectTestHistoryMerge(studentId);
            expect(c).not.toBeNull();
            c!.renumbered[0].to = 4;
            await expect(sync.resolveTestHistoryMerge(studentId, c!)).rejects.toThrow("統合計画が一致しません");
            expect(commitTestHistoryMerge).not.toHaveBeenCalled();
        });
        it("確認後に追加履歴が変化すれば保存を拒否する", async () =>
        {
            const { sync, remoteTests } = extraHistory();
            const c = await sync.inspectTestHistoryMerge(studentId);
            expect(c).not.toBeNull();
            remoteTests.rows["/answer"][1].student_answer = "確認後の変更";
            await expect(sync.resolveTestHistoryMerge(studentId, c!)).rejects.toThrow("確認中にクラウド");
            expect(commitTestHistoryMerge).not.toHaveBeenCalled();
        });
        it("異なる所有者の追加解答を統合しない", async () =>
        {
            const { sync, remoteTests } = extraHistory();
            remoteTests.rows["/answer"][1].student_id = "other-student";
            expect(await sync.inspectTestHistoryMerge(studentId)).toBeNull();
            expect(commitTestHistoryMerge).not.toHaveBeenCalled();
        });
    });
    it("全テーブルの送達照合が済んでからテストの未送信版を消費する", async () =>
    {
        const { sync, fetchMock } = childSetup();
        await sync.pushChanges();
        const answerReads = fetchMock.mock.calls
            .map(([url, init], index) => (new URL(url).pathname === "/answer" && init?.method === "GET" ? index : -1))
            .filter(index => index >= 0);
        const lastAnswerRead = answerReads[answerReads.length - 1] ?? -1;
        const ack = vi.mocked(acknowledgePendingUpdate).mock.calls.findIndex(([entry]) => entry.store === "tests");
        expect(lastAnswerRead).toBeGreaterThan(-1);
        expect(ack).toBeGreaterThan(-1);
        expect(fetchMock.mock.invocationCallOrder[lastAnswerRead]).toBeLessThan(
            vi.mocked(acknowledgePendingUpdate).mock.invocationCallOrder[ack],
        );
    });
    it("単語の送信後に保存内容が異なればノートの未送信版を保持する", async () =>
    {
        const { sync, fetchMock, changeRemoteWord } = childSetup();
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            const response = await original(url, init);
            if (init?.method === "POST" && new URL(url).pathname === "/word")
            {
                changeRemoteWord();
            }
            return response;
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのノート部品・単語の整合性");
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([entry]) => entry.store === "notes")).toBe(false);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it("既存の同一受験は重複送信でも書き換えず送達確認できる", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        const existing = {
            attempt_id: f.attempt.attemptId,
            student_id: studentId,
            test_id: f.test.testId,
            attempt_no: f.attempt.attemptNo,
            taken_at: f.attempt.takenAt,
            updated_at: previousSync,
        };
        remoteTests.rows["/attempt"] = [existing];
        await sync.pushChanges();
        expect(
            fetchMock.mock.calls.some(([url, init]) => new URL(url).pathname === "/attempt" && init?.method !== "GET"),
        ).toBe(false);
        expect(remoteTests.rows["/attempt"]).toEqual([existing]);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([entry]) => entry.store === "tests")).toBe(true);
    });
    it("事前照合後に同じ受験IDが競合しても既存受験を上書きせず未送信版を保持する", async () =>
    {
        const { sync, fetchMock, remoteTests, f } = childSetup();
        explicitPending = fixturePending(snapshot);
        const pending = explicitPending.find(entry => entry.store === "tests")!;
        const existing = {
            attempt_id: f.attempt.attemptId,
            student_id: studentId,
            test_id: f.test.testId,
            attempt_no: f.attempt.attemptNo + 1,
            taken_at: f.attempt.takenAt,
        };
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            if (new URL(url).pathname === "/attempt" && init?.method === "POST")
            {
                remoteTests.rows["/attempt"] = [existing];
            }
            return original(url, init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドのテスト送達");
        expect(remoteTests.rows["/attempt"]).toEqual([existing]);
        expect(
            fetchMock.mock.calls.some(([url, init]) => new URL(url).pathname === "/answer" && init?.method === "POST"),
        ).toBe(false);
        expect(explicitPending).toContainEqual(pending);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([entry]) => entry.store === "tests")).toBe(false);
    });
    it("ノートの遠隔照合後に基準・競合を送達確認へ渡し、単独meta書込を行わない", async () =>
    {
        const { sync, f, fetchMock } = childSetup();
        explicitPending = fixturePending(snapshot);
        const sent = explicitPending.find(p => p.store === "notes")!;
        const bases = { n2: previousSync };
        meta.set(`noteBases:${studentId}`, bases);
        meta.set(conflictsKey, ["n1", "n2"]);
        await sync.pushChanges();
        expect(acknowledgePendingUpdate).toHaveBeenCalledWith(sent, undefined, {
            local: structuredClone(f.note),
            bases,
            conflicts: ["n1", "n2"],
            version: updatedAt,
        });
        const ack = vi.mocked(acknowledgePendingUpdate).mock.calls.findIndex(([p]) => p.store === "notes");
        const reads = fetchMock.mock.calls
            .map(([url, init], i) => (new URL(url).pathname === "/note" && init?.method === "GET" ? i : -1))
            .filter(i => i >= 0);
        expect(reads.length).toBeGreaterThan(0);
        expect(fetchMock.mock.invocationCallOrder[reads[reads.length - 1]]).toBeLessThan(
            vi.mocked(acknowledgePendingUpdate).mock.invocationCallOrder[ack],
        );
        expect(meta.get(`noteBases:${studentId}`)).toEqual({ n2: previousSync, n1: updatedAt });
        expect(meta.get(conflictsKey)).toEqual(["n2"]);
        expect(
            vi.mocked(put).mock.calls.some(([, , key]) => key === `noteBases:${studentId}` || key === conflictsKey),
        ).toBe(false);
    });
    it("ノートの原子的確認が拒否された場合は基準・競合・未送信版を残す", async () =>
    {
        const { sync } = childSetup();
        explicitPending = fixturePending(snapshot);
        const sent = explicitPending.find(p => p.store === "notes")!;
        const bases = { n2: previousSync };
        meta.set(`noteBases:${studentId}`, bases);
        meta.set(conflictsKey, ["n1", "n2"]);
        const original = vi.mocked(acknowledgePendingUpdate).getMockImplementation()!;
        vi.mocked(acknowledgePendingUpdate).mockImplementation(async (entry, version, proof) =>
            entry.store === "notes" ? false : original(entry, version, proof));
        await expect(sync.pushChanges()).rejects.toThrow("ノートの送達確認中に端末の状態が変わった");
        expect(explicitPending).toContainEqual(sent);
        expect(meta.get(`noteBases:${studentId}`)).toEqual(bases);
        expect(meta.get(conflictsKey)).toEqual(["n1", "n2"]);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
        expect(
            vi.mocked(put).mock.calls.some(([, , key]) => key === `noteBases:${studentId}` || key === conflictsKey),
        ).toBe(false);
    });
    it("正常なノート・テストの子データは送信できる", async () =>
    {
        const { sync, fetchMock } = childSetup();
        await sync.pushChanges();
        const writes = new Map(
            fetchMock.mock.calls
                .filter(([, init]) => init?.method === "POST")
                .map(([url, init]) => [new URL(url).pathname, JSON.parse(String(init?.body))]),
        );
        expect(writes.get("/note_part")).toEqual([
            expect.objectContaining({ part_id: "p1", student_id: studentId, note_id: "n1" }),
        ]);
        expect(writes.get("/word")).toEqual([
            expect.objectContaining({ word_id: "w1", student_id: studentId, part_id: "p1" }),
        ]);
        expect(writes.get("/question")).toEqual([
            expect.objectContaining({ question_id: "q1", student_id: studentId, test_id: "t1" }),
        ]);
        expect(writes.get("/attempt")).toEqual([
            expect.objectContaining({ attempt_id: "r1", student_id: studentId, test_id: "t1" }),
        ]);
        expect(writes.get("/answer")).toEqual([
            expect.objectContaining({ answer_id: "a1", student_id: studentId, attempt_id: "r1", question_id: "q1" }),
        ]);
        expect(meta.get(lastSyncKey)).not.toBe(previousSync);
    });

    it("手動再送信では独立した新規ノートとテストを送信し、削除ログは残す", async () =>
    {
        const { sync, fetchMock } = childSetup();
        snapshot.deletions = [{ table: "subject", key: "deleted-subject", studentId, at: updatedAt }];
        explicitPending = fixturePending(snapshot);
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            const p = new URL(url);
            if (init?.method === "GET" && p.pathname === "/subject")
            {
                return new Response(JSON.stringify([{ student_id: studentId, subject_id: subject.subjectId }]), { status: 200 });
            }
            if (init?.method === "GET" && p.pathname === "/learning_item")
            {
                return new Response(JSON.stringify([{ student_id: studentId, item_id: "i1", subject_id: subject.subjectId }]), { status: 200 });
            }
            return original(url, init);
        });
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([p]) => p.store === "notes")).toBe(true);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([p]) => p.store === "tests")).toBe(true);
        const noteWrites = fetchMock.mock.calls.filter(([url, init]) => ["/note_part", "/word"].includes(new URL(url).pathname) && init?.method === "POST");
        expect(noteWrites).toHaveLength(2);
        expect(noteWrites.every(([, init]) => new Headers(init?.headers).get("Prefer")?.includes("ignore-duplicates"))).toBe(true);
        expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(snapshot.deletions).toHaveLength(1);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it("手動再送信でも既存ノートと前提関係は保留する", async () =>
    {
        const { sync, fetchMock, f } = childSetup();
        snapshot.tests = [];
        snapshot.learningItems.push(new LearningItem({ itemId: "i2", studentId, subjectId: subject.subjectId, updatedAt: previousSync }));
        snapshot.prerequisites = [new Prerequisite({ itemId: "i2", prereqItemId: "i1", studentId, updatedAt })];
        snapshot.deletions = [{ table: "prerequisite", key: "i1|i2", studentId, at: updatedAt }];
        meta.set(`noteBases:${studentId}`, { [f.note.noteId]: previousSync });
        explicitPending = fixturePending(snapshot).filter(p => p.store === "notes" || p.store === "prerequisites");
        const pending = structuredClone(explicitPending);
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(explicitPending).toEqual(pending);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
    it("スナップショット取得後の削除ログを次の同期まで保持する", async () =>
    {
        const { sync, fetchMock } = childSetup();
        vi.mocked(readPushSnapshot).mockImplementationOnce(async () =>
        {
            const captured = structuredClone(snapshot);
            // 読み取り完了直後にテスト削除と削除ログ登録が発生した場合。
            snapshot.tests = [];
            snapshot.deletions = [{ table: "test", key: "t1", studentId, at: updatedAt }];
            return captured;
        });
        const callsForTest = () =>
            fetchMock.mock.calls.filter(([url]) => new URL(url).pathname === "/test").map(([, init]) => init?.method);

        await sync.pushChanges();
        expect(callsForTest()).toEqual(["GET", "POST", "GET"]);
        expect(readPushSnapshot).toHaveBeenCalledOnce();
        expect(readPushSnapshot).toHaveBeenCalledWith(studentId);
        expect(del).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();

        // 次回は削除を検出するが、遠隔の安全性未証明なので送らず保持する。
        await expect(sync.pushChanges()).rejects.toThrow("クラウド削除");
        expect(callsForTest()).toEqual(["GET", "POST", "GET"]);
        expect(readPushSnapshot).toHaveBeenCalledTimes(2);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(snapshot.deletions).toEqual([{ table: "test", key: "t1", studentId, at: updatedAt }]);
        expect(del).not.toHaveBeenCalled();
    });

    it("別アカウントのノート・テストは今回の送信対象にしない", async () =>
    {
        const { sync, fetchMock, f } = childSetup();
        f.note.studentId = "other-student";
        f.test.studentId = "other-student";
        // 別アカウント側の子データは今回の検証・送信の対象外。
        await sync.pushChanges();
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe("/subject");
        expect(meta.get(lastSyncKey)).not.toBe(previousSync);
    });
});

// 端末内の合成データを検証する。実DB・外部サービスは使用しない。
describe("SYNC-14b：送信前のルート参照検証", () =>
{
    function rootSetup()
    {
        const { sync, fetchMock } = setup();
        const parent = new Subject({ ...subject, updatedAt: previousSync });
        const other = new Subject({ subjectId: "s2", studentId, updatedAt: previousSync });
        const item = new LearningItem({
            itemId: "i1",
            studentId,
            subjectId: parent.subjectId,
            createdAt: previousSync,
            updatedAt: previousSync,
        });
        const prior = new LearningItem({ itemId: "i2", studentId, subjectId: parent.subjectId, updatedAt: previousSync });
        const link = new Prerequisite({ itemId: "i1", prereqItemId: "i2", studentId, updatedAt });
        const note = new Note({ noteId: "n1", itemId: "i1", studentId, updatedAt, lastSavedAt: updatedAt });
        const test = new Test({
            testId: "t1",
            itemId: "i1",
            studentId,
            updatedAt,
            createdAt: updatedAt,
            questionCount: 1,
            questions: [new Question({ questionId: "q1", testId: "t1", studentId, number: 1 })],
        });
        const f = { parent, other, item, prior, link, note, test };
        Object.assign(snapshot, {
            subjects: [parent, other],
            learningItems: [item, prior],
            prerequisites: [link],
            notes: [note],
            tests: [test],
        });
        const remoteTests = testRemoteFixture();
        let remoteNote: Record<string, unknown>[] = [];
        fetchMock.mockImplementation(async (url, init) =>
        {
            const testResponse = remoteTests.request(url, init);
            if (testResponse)
            {
                return testResponse;
            }
            if (new URL(url).pathname === "/note" && init?.method === "POST")
            {
                remoteNote = JSON.parse(String(init.body)).map((row: Record<string, unknown>) => ({
                    ...row,
                    updated_at: updatedAt,
                }));
                return new Response(JSON.stringify(remoteNote), { status: 200 });
            }
            if (new URL(url).pathname === "/note" && init?.method === "GET")
            {
                return new Response(JSON.stringify(remoteNote), { status: 200 });
            }
            if (new URL(url).pathname === "/note_part" && init?.method === "GET")
            {
                return new Response("[]", { status: 200 });
            }
            if (init?.method === "POST")
            {
                return successfulWrite(init);
            }
            throw new Error("想定外の通信");
        });
        return { sync, fetchMock, f };
    }
    type Roots = ReturnType<typeof rootSetup>["f"];
    const invalid: [string, string, (f: Roots) => void][] = [
        [
            "変更項目の科目欠落",
            "learning_item → subject",
            (f) =>
            {
                f.item.updatedAt = updatedAt;
                f.item.subjectId = "missing";
            },
        ],
        [
            "変更項目の科目が別所有者",
            "learning_item → subject",
            (f) =>
            {
                f.item.updatedAt = updatedAt;
                f.parent.studentId = "other-student";
            },
        ],
        [
            "ノートの親欠落",
            "note → learning_item",
            (f) =>
            {
                f.note.itemId = "missing";
            },
        ],
        [
            "ノートの親が別所有者",
            "note → learning_item",
            (f) =>
            {
                f.link.updatedAt = previousSync;
                f.item.studentId = "other-student";
            },
        ],
        [
            "未変更の親項目の科目欠落",
            "learning_item → subject",
            (f) =>
            {
                f.item.subjectId = "missing";
            },
        ],
        [
            "テストの親欠落",
            "test → learning_item",
            (f) =>
            {
                f.test.itemId = "missing";
            },
        ],
        [
            "テストの親が別所有者",
            "test → learning_item",
            (f) =>
            {
                f.prior.studentId = "other-student";
                f.link.updatedAt = previousSync;
                f.test.itemId = "i2";
            },
        ],
        [
            "前提関係の始点欠落",
            "prerequisite → item_id",
            (f) =>
            {
                f.link.itemId = "missing";
            },
        ],
        [
            "前提関係の終点欠落",
            "prerequisite → prereq_item_id",
            (f) =>
            {
                f.link.prereqItemId = "missing";
            },
        ],
        [
            "前提関係の終点が別所有者",
            "prerequisite → prereq_item_id",
            (f) =>
            {
                f.prior.studentId = "other-student";
            },
        ],
        [
            "前提関係の自己参照",
            "prerequisite の自己参照",
            (f) =>
            {
                f.link.prereqItemId = "i1";
            },
        ],
        [
            "前提関係の科目不一致",
            "prerequisite の科目不一致",
            (f) =>
            {
                f.prior.subjectId = "s2";
            },
        ],
        [
            "空のノート親ID",
            "note → learning_item",
            (f) =>
            {
                f.note.itemId = " ";
            },
        ],
    ];
    it.each(invalid)("%s なら削除を含むHTTP通信前に中止する", async (_name, message, change) =>
    {
        const { sync, fetchMock, f } = rootSetup();
        snapshot.deletions = [{ table: "subject", key: "deleted-subject", studentId, at: updatedAt }];
        change(f);
        await expect(sync.pushChanges()).rejects.toThrow(message);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it.each([
        ["learning_item", "learningItems", "subject_id"],
        ["prerequisite", "prerequisites", "prereq_item_id"],
    ] as const)("%sの保存応答で参照先が違えば対象版を消費しない", async (table, store, field) =>
    {
        const { sync, fetchMock, f } = rootSetup();
        f.item.updatedAt = updatedAt;
        explicitPending = fixturePending(snapshot);
        const expected = explicitPending.find(entry => entry.store === store)!;
        expect(expected).toBeDefined();
        const original = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
        {
            if (init?.method === "POST" && new URL(url).pathname === "/" + table)
            {
                const rows = JSON.parse(String(init.body)) as Record<string, unknown>[];
                rows[0][field] = "different";
                return new Response(JSON.stringify(rows.map(row => ({ ...row, updated_at: updatedAt }))), { status: 200 });
            }
            return original(url, init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("クラウドの保存応答");
        expect(explicitPending).toContainEqual(expected);
        expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([entry]) => entry.store === store)).toBe(false);
        expect(
            fetchMock.mock.calls.some(([url, init]) => init?.method === "POST" && new URL(url).pathname === "/note"),
        ).toBe(false);
    });
    it.each(["same", "missing", "other-owner"] as const)("前提関係の重複INSERT後の存在確認: %s", async (mode) =>
    {
        const { sync, fetchMock, f } = rootSetup();
        explicitPending = fixturePending(snapshot);
        const pending = explicitPending.find(entry => entry.store === "prerequisites")!;
        expect(pending).toBeDefined();
        const existing = {
            student_id: mode === "other-owner" ? "other" : studentId,
            item_id: f.link.itemId,
            prereq_item_id: f.link.prereqItemId,
        };
        const original = fetchMock.getMockImplementation()!;
        let checked = false;
        fetchMock.mockImplementation(async (url, init) =>
        {
            const parsed = new URL(url);
            if (parsed.pathname !== "/prerequisite")
            {
                return original(url, init);
            }
            if (init?.method === "POST")
            {
                expect(new Headers(init.headers).get("Prefer")).toContain("resolution=ignore-duplicates");
                return new Response("[]", { status: 201 });
            }
            expect(init?.method).toBe("GET");
            expect(parsed.searchParams.get("item_id")).toBe("eq." + f.link.itemId);
            expect(parsed.searchParams.get("prereq_item_id")).toBe("eq." + f.link.prereqItemId);
            checked = true;
            return new Response(JSON.stringify(mode === "missing" ? [] : [existing]), { status: 200 });
        });
        if (mode === "same")
        {
            await sync.pushChanges();
            expect(explicitPending).not.toContainEqual(pending);
        }
        else
        {
            await expect(sync.pushChanges()).rejects.toThrow("クラウドの保存応答");
            expect(explicitPending).toContainEqual(pending);
            expect(vi.mocked(acknowledgePendingUpdate).mock.calls.some(([entry]) => entry.store === "prerequisites")).toBe(
                false,
            );
        }
        expect(checked).toBe(true);
    });
    it("同期済みの親を検証に使い、再送せずに子だけ送る", async () =>
    {
        const { sync, fetchMock } = rootSetup();
        await sync.pushChanges();
        const paths = fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .map(([url]) => new URL(url).pathname);
        expect(paths).toEqual(["/prerequisite", "/note", "/test", "/question"]);
        expect(meta.get(lastSyncKey)).not.toBe(previousSync);
    });
    it("変更された親と子を順に送信する", async () =>
    {
        const { sync, fetchMock, f } = rootSetup();
        f.parent.updatedAt = updatedAt;
        f.item.updatedAt = updatedAt;
        await sync.pushChanges();
        const paths = fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .map(([url]) => new URL(url).pathname);
        expect(paths).toEqual(["/subject", "/learning_item", "/prerequisite", "/note", "/test", "/question"]);
        expect(meta.get(lastSyncKey)).not.toBe(previousSync);
    });
});

// 削除ログはすべて合成データ。fetchもIndexedDBもモック。
describe("SYNC-14c：削除ログの事前検証", () =>
{
    const valid = (): Deletion => ({ table: "subject", key: "deleted-subject", studentId, at: previousSync });
    const malformed: [string, string, unknown][] = [
        ["null", "形式", null],
        ["別の所有者", "所有者", { ...valid(), studentId: "other-student" }],
        ["所有者が空", "所有者", { ...valid(), studentId: "" }],
        ["テーブル名が数値", "テーブル名", { ...valid(), table: 123 }],
        ["許可されていないテーブル", "テーブル名", { ...valid(), table: "ai_usage" }],
        ["継承プロパティ", "テーブル名", { ...valid(), table: "__proto__" }],
        ["constructor", "テーブル名", { ...valid(), table: "constructor" }],
        ["パスを含むテーブル名", "テーブル名", { ...valid(), table: "subject/other" }],
        ["空キー", "主キー", { ...valid(), key: "" }],
        ["空白キー", "主キー", { ...valid(), key: " " }],
        ["数値キー", "主キー", { ...valid(), key: 123 }],
        ["フィルタ記号を含むキー", "主キー", { ...valid(), key: "x&y" }],
        ["改行を含むキー", "主キー", { ...valid(), key: "id\n" }],
        ["複合キーの区切り欠落", "複合キー", { ...valid(), table: "prerequisite", key: "i1" }],
        ["複合キーの始点欠落", "複合キー", { ...valid(), table: "prerequisite", key: "|i2" }],
        ["複合キーの終点欠落", "複合キー", { ...valid(), table: "prerequisite", key: "i1|" }],
        ["複合キーの要素過多", "複合キー", { ...valid(), table: "prerequisite", key: "i1|i2|i3" }],
        ["複合キーの不正文字", "複合キー", { ...valid(), table: "prerequisite", key: "i1|i 2" }],
        ["削除日時が数値", "削除日時", { ...valid(), at: 123 }],
        ["削除日時が不正", "削除日時", { ...valid(), at: "invalid" }],
        ["削除日時が非正規形式", "削除日時", { ...valid(), at: "2026-11-25" }],
        ["削除ログの版が不正", "削除ログの版", { ...valid(), revision: "invalid" }],
    ];
    it.each(malformed)("%s が後続ログにあっても全通信を止める", async (_name, message, bad) =>
    {
        const { sync, fetchMock } = setup();
        // IndexedDBの型宣言と実際の値が一致しないケースを意図的に再現。
        snapshot.deletions = [valid(), bad] as Deletion[];
        await expect(sync.pushChanges()).rejects.toThrow(`削除ログの整合性を確認できません（${message}）`);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it("重複した削除ログも通信前に拒否する", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.deletions = [valid(), { ...valid(), at: updatedAt }];
        await expect(sync.pushChanges()).rejects.toThrow("重複");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it.each([
        ["subject", "s1"],
        ["learning_item", "i1"],
        ["prerequisite", "i1|i2"],
        ["note", "n1"],
        ["test", "t1"],
    ])("%s の正常なログも遠隔安全性が未証明なら保留する", async (table, key) =>
    {
        const { sync, fetchMock } = setup();
        snapshot.deletions = [{ ...valid(), table, key, revision: "a".repeat(32) }];
        const before = structuredClone(snapshot);
        await expect(sync.pushChanges()).rejects.toThrow("クラウド削除");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(snapshot).toEqual(before);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it("手動再送信では独立した科目だけ送信し、削除と全体同期の完了は保留する", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.deletions = [valid()];
        explicitPending = fixturePending(snapshot);
        const logs = structuredClone(snapshot.deletions);
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.method])).toEqual([["/subject", "POST"]]);
        expect(explicitPending).toEqual([]);
        expect(snapshot.deletions).toEqual(logs);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(replaceStudentData).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
        expect(await sync.inspectDeletionHold(studentId)).toEqual({ deletions: 1, updates: 0 });
    });
    it("手動再送信でも削除対象と同じ科目は送らない", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.deletions = [{ ...valid(), key: subject.subjectId }];
        explicitPending = fixturePending(snapshot);
        const pending = structuredClone(explicitPending);
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(explicitPending).toEqual(pending);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it("手動再送信でも削除科目配下の学習項目は送らない", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.learningItems = [new LearningItem({ itemId: "i1", studentId, subjectId: subject.subjectId, updatedAt })];
        snapshot.deletions = [{ ...valid(), key: subject.subjectId }];
        explicitPending = fixturePending(snapshot);
        const pending = structuredClone(explicitPending);
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(explicitPending).toEqual(pending);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
    it("手動再送信でも遠隔の科目の所有者が違えば学習項目を送らない", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.learningItems = [new LearningItem({ itemId: "i1", studentId, subjectId: subject.subjectId, updatedAt })];
        snapshot.deletions = [valid()];
        explicitPending = fixturePending(snapshot).filter(p => p.store === "learningItems");
        const pending = structuredClone(explicitPending);
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{ student_id: "other", subject_id: subject.subjectId }]), { status: 200 }));
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
        expect(explicitPending).toEqual(pending);
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
    it("手動再送信でも不正な削除ログがあれば書込みを開始しない", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.deletions = [{ ...valid(), revision: "invalid" }];
        expect(await sync.sendAll(studentId, true)).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
    it("索引外の削除ログも通信前に拒否する", async () =>
    {
        const { sync, fetchMock } = setup();
        vi.mocked(readTrackedPushSnapshot).mockResolvedValueOnce({
            ...snapshot,
            pendingUpdates: [],
            allDeletions: [valid()],
        });
        await expect(sync.pushChanges()).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
    it("別所有者の正常なログだけなら自分の更新を妨げない", async () =>
    {
        const { sync, fetchMock } = setup();
        vi.mocked(readTrackedPushSnapshot).mockImplementationOnce(async (sid) =>
        {
            const captured = await readPushSnapshot(sid);
            return {
                ...captured,
                allDeletions: [{ ...valid(), studentId: "other-student" }],
                pendingUpdates: fixturePending(captured),
            };
        });
        await sync.pushChanges();
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
    });
    it("削除ログがあれば最新化の受信・置換も開始しない", async () =>
    {
        const { sync, fetchMock } = setup();
        snapshot.deletions = [valid()];
        await expect(sync.pullAll()).rejects.toThrow("クラウド削除");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(replaceStudentData).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
});

// スナップショット読み取りが失敗したら通信や置換に進まない。
describe("SYNC-07b：送信スナップショットの失敗", () =>
{
    it.each(["pushChanges", "pullAll"] as const)("%s で読取失敗時はデータを保持する", async (method) =>
    {
        const { sync, fetchMock } = setup();
        // pullAllでは送信前の保護用読取を成功させ、送信スナップショットの失敗を再現する。
        if (method === "pullAll")
        {
            vi.mocked(readPushSnapshot).mockResolvedValueOnce(structuredClone(snapshot));
        }
        vi.mocked(readPushSnapshot).mockRejectedValueOnce(new Error("読取失敗"));
        await expect(sync[method]()).rejects.toThrow("読取失敗");
        expect(readPushSnapshot).toHaveBeenCalledTimes(method === "pullAll" ? 2 : 1);
        expect(readPushSnapshot).toHaveBeenCalledWith(studentId);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgeDeletion).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(replaceStudentData).not.toHaveBeenCalled();
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
});

// P0-2: 明示した版だけを送信・消費する。旧テストの日時ベースのfixture生成を使わない。
describe("P0-2：実送信と未送信版の接続", () =>
{
    const entry = (revision = "a".repeat(32)): PendingUpdate => ({
        studentId,
        store: "subjects",
        key: "\"subject-1\"",
        revision,
    });
    it.each([previousSync, "2020-01-01T00:00:00.000Z"])("同時刻・時計後退 %s でも明示版を送る", async (date) =>
    {
        const { sync, fetchMock } = setup();
        snapshot.subjects = [new Subject({ ...subject, updatedAt: date })];
        const sent = entry();
        explicitPending = [sent];
        await sync.pushChanges();
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(acknowledgePendingUpdate).toHaveBeenCalledWith(sent, updatedAt);
        expect(explicitPending).toEqual([]);
    });
    it("日時が新しくても未追跡の旧行は送らない", async () =>
    {
        const { sync, fetchMock } = setup();
        explicitPending = [];
        await sync.pushChanges();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("HTTP失敗時は版を保持し、再試行成功後だけ消費する", async () =>
    {
        const { sync, fetchMock } = setup();
        const sent = entry();
        explicitPending = [sent];
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await expect(sync.pushChanges()).rejects.toThrow();
        expect(explicitPending).toEqual([sent]);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        await sync.pushChanges();
        expect(explicitPending).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it("通信中の再編集で版が変われば新版を消費しない", async () =>
    {
        const { sync, fetchMock } = setup();
        const sent = entry(),
            newer = entry("b".repeat(32));
        explicitPending = [sent];
        fetchMock.mockImplementationOnce(async (_url, init) =>
        {
            explicitPending = [newer];
            return successfulWrite(init);
        });
        await expect(sync.pushChanges()).rejects.toThrow("未送信記録が変更");
        expect(acknowledgePendingUpdate).toHaveBeenCalledWith(sent, updatedAt);
        expect(explicitPending).toEqual([newer]);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
    it("孤立した版は通信前に拒否する", async () =>
    {
        const { sync, fetchMock } = setup();
        explicitPending = [{ ...entry(), key: "\"missing\"" }];
        await expect(sync.pushChanges()).rejects.toThrow("未送信候補");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("HTTP成功後でも版の消費失敗は同期完了にしない", async () =>
    {
        const { sync } = setup();
        const sent = entry();
        explicitPending = [sent];
        vi.mocked(acknowledgePendingUpdate).mockRejectedValueOnce(new Error("保存失敗"));
        await expect(sync.pushChanges()).rejects.toThrow("保存失敗");
        expect(explicitPending).toEqual([sent]);
        expect(meta.get(lastSyncKey)).toBe(previousSync);
    });
});
