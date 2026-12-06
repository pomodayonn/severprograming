// 単体テスト：ノート同期時の書式情報の保護
// SYNC-03 の回帰テスト。
// IndexedDB と HTTP 通信をモック化し、実際の Neon には接続しない。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SyncManager, SyncError } from "../../src/managers/SyncManager";

import { Note } from "../../src/beans/Note";
import { Subject } from "../../src/beans/Subject";
import { LearningItem } from "../../src/beans/LearningItem";
import { NotePart } from "../../src/beans/NotePart";
import { Student } from "../../src/beans/Student";
import { PartType } from "../../src/enums/PartType";
import type { NeonAuthClient } from "../../src/boundary/NeonAuthClient";

import { get, readPushSnapshot, readTrackedPushSnapshot, acknowledgePendingUpdate, put } from "../../src/dao/idb";

// IndexedDB の代替処理
vi.mock("../../src/dao/idb", async importOriginal => ({
    ...(await importOriginal<typeof import("../../src/dao/idb")>()),
    get: vi.fn(),
    readPushSnapshot: vi.fn(),
    readTrackedPushSnapshot: vi.fn(),
    acknowledgePendingUpdate: vi.fn(),
    put: vi.fn(),
    del: vi.fn(),
    replaceStudentData: vi.fn(),
}));

const studentId = "student-1";

const previousSync = "2026-11-25T00:00:00.000Z";
const updatedAt = "2026-11-26T00:00:00.000Z";

const lastSyncKey = `lastSyncedAt:${studentId}`;

const style = JSON.stringify({
    align: "center",
    runs: [
        {
            s: 0,
            e: 4,
            b: true,
            c: "#ff0000",
            z: 14,
        },
    ],
});

const note = new Note({
    noteId: "note-1",
    studentId,
    itemId: "item-1",
    updatedAt,
    lastSavedAt: updatedAt,
    parts: [
        new NotePart({
            partId: "part-1",
            studentId,
            noteId: "note-1",
            partType: PartType.TEXT,
            text: "テスト用の文字",
            style,
            width: 300,
            height: 50,
        }),
        new NotePart({
            partId: "part-2",
            studentId,
            noteId: "note-1",
            partType: PartType.SHAPE,
            shape: "ellipse",
            width: 90,
            height: 90,
        }),
    ],
});

interface HttpCall {
    method: string;
    path: string;
    body: unknown;
}

beforeEach(() =>
{
    vi.resetAllMocks();

    vi.mocked(get).mockImplementation(async (_store, key) => (key === lastSyncKey ? previousSync : undefined));

    vi.mocked(readPushSnapshot).mockResolvedValue({
        notes: [note],
        // 同期済みの親は再送せず、参照検証にだけ使用する。
        subjects: [new Subject({ subjectId: "subject-1", studentId, updatedAt: previousSync })],
        learningItems: [new LearningItem({ itemId: "item-1", subjectId: "subject-1", studentId, updatedAt: previousSync })],
        prerequisites: [],
        tests: [],
        deletions: [],
    });
    vi.mocked(put).mockResolvedValue(undefined);
    let pending = true;
    vi.mocked(readTrackedPushSnapshot).mockImplementation(async (sid) =>
    {
        const captured = await readPushSnapshot(sid);
        return {
            ...captured,
            allDeletions: captured.deletions,
            pendingUpdates: pending
                ? [{ studentId, store: "notes", key: JSON.stringify(note.noteId), revision: "a".repeat(32) }]
                : [],
        };
    });
    vi.mocked(acknowledgePendingUpdate).mockImplementation(async (entry) =>
    {
        if (
            !pending ||
            entry.studentId !== studentId ||
            entry.store !== "notes" ||
            entry.key !== JSON.stringify(note.noteId) ||
            entry.revision !== "a".repeat(32)
        )
        {
            return false;
        }
        pending = false;
        return true;
    });
});

afterEach(() =>
{
    vi.unstubAllGlobals();
});

function missingShapeResponse(method: "GET" | "POST")
{
    const error =
        method === "GET"
            ? { code: "42703", message: "column note_part.shape does not exist" }
            : { code: "PGRST204", message: "Could not find the 'shape' column of 'note_part' in the schema cache" };
    return new Response(JSON.stringify(error), { status: 400 });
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

    const calls: HttpCall[] = [];

    const failures = {
        schema: false,
        missingShape: false,
        missingStyle: false,
        shapeDisappearsOnPost: false,
        cacheOnly: false,
        postCacheOnly: false,
        partSave: false,
        extraPart: false,
        extraWord: false,
        missingAfterSave: false,
        wrongParent: false,
        changedParentVersion: false,
        changedParentSavedAt: false,
        changedPartField: "" as "" | "text" | "style" | "shape",
    };
    let remoteParts: Record<string, unknown>[] = [];
    let remoteNote: Record<string, unknown>[] = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    {
        const method = init?.method ?? "GET";
        const parsed = new URL(url);
        const path = parsed.pathname + parsed.search;

        const body = init?.body ? JSON.parse(String(init.body)) : undefined;

        calls.push({ method, path, body });

        // 必要カラムの事前確認
        if (method === "GET" && path === "/note_part?select=shape,style&limit=1")
        {
            if (failures.cacheOnly)
            {
                return missingShapeResponse("POST");
            }
            if (failures.missingShape)
            {
                return missingShapeResponse("GET");
            }
            return new Response("[]", {
                status: failures.schema ? 400 : 200,
            });
        }

        if (method === "GET" && path === "/note_part?select=style&limit=1")
        {
            return new Response("[]", { status: failures.missingStyle ? 400 : 200 });
        }
        if (method === "GET" && parsed.pathname === "/note_part")
        {
            const rows = failures.extraPart
                ? [{ part_id: "extra", note_id: note.noteId, student_id: studentId }]
                : remoteParts;
            return new Response(JSON.stringify(rows), { status: 200 });
        }
        if (method === "GET" && parsed.pathname === "/word")
        {
            const rows = failures.extraWord ? [{ word_id: "extra", part_id: "part-1", student_id: studentId }] : [];
            return new Response(JSON.stringify(rows), { status: 200 });
        }

        // ノート本体の保存と読戻し
        if (method === "POST" && path === "/note")
        {
            remoteNote = body.map((row: Record<string, unknown>) => ({ ...row, updated_at: updatedAt }));
            return new Response(
                JSON.stringify(failures.wrongParent ? [{ ...remoteNote[0], student_id: "other" }] : remoteNote),
                { status: 200 },
            );
        }
        if (method === "GET" && parsed.pathname === "/note")
        {
            return new Response(
                JSON.stringify(
                    remoteNote.map(row => ({
                        ...row,
                        ...(failures.changedParentVersion ? { updated_at: "2026-11-27T00:00:00.000Z" } : {}),
                        ...(failures.changedParentSavedAt ? { last_saved_at: null } : {}),
                    })),
                ),
                { status: 200 },
            );
        }

        // ノート部品の保存
        if (method === "POST" && path === "/note_part")
        {
            if (failures.postCacheOnly && body.some((r: Record<string, unknown>) => "shape" in r))
            {
                return missingShapeResponse("POST");
            }
            if (failures.shapeDisappearsOnPost && body.some((r: Record<string, unknown>) => "shape" in r))
            {
                failures.missingShape = true;
                return missingShapeResponse("POST");
            }
            if (!failures.partSave && !failures.missingAfterSave)
            {
                remoteParts = body;
                const field = failures.changedPartField;
                if (field)
                {
                    remoteParts[field === "shape" ? 1 : 0][field] = "changed";
                }
            }
            return new Response(null, {
                status: failures.partSave ? 400 : 204,
            });
        }

        // 想定外の通信は成功扱いにしない。
        throw new Error(`想定外の通信：${method} ${path}`);
    });

    vi.stubGlobal("fetch", fetchMock);

    return { sync, calls, failures };
}

describe("SYNC-03：ノートの書式情報を保護する", () =>
{
    it("必要カラムを確認できなければノートを更新しない", async () =>
    {
        const { sync, calls, failures } = setup();

        failures.schema = true;

        await expect(sync.pushChanges()).rejects.toBeInstanceOf(SyncError);

        expect(calls.map(c => c.method)).toEqual(["GET"]);

        expect(calls[0].path).toBe("/note_part?select=shape,style&limit=1");

        expect(put).not.toHaveBeenCalled();

        expect(sync.lastSyncedAt).toBe(previousSync);
    });

    it("部品保存がHTTP 400なら書式を除外して再送信しない", async () =>
    {
        const { sync, calls, failures } = setup();

        failures.partSave = true;

        expect(await sync.sendAll()).toBe(false);

        const partCalls = calls.filter(c => c.method === "POST" && c.path === "/note_part");

        // 書式を除外した2回目の送信は行わない。
        expect(partCalls).toHaveLength(1);

        expect(partCalls[0].body).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    part_id: "part-1",
                    style,
                }),
            ]),
        );

        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();

        // 部品保存に失敗した場合は削除も行わない。
        expect(calls.some(c => c.method === "DELETE")).toBe(false);

        expect(put).not.toHaveBeenCalled();

        expect(sync.lastSyncedAt).toBe(previousSync);
    });

    it("書式と図形を保持しDELETEを発行しない", async () =>
    {
        const { sync, calls } = setup();

        expect(await sync.sendAll()).toBe(true);

        const partIndex = calls.findIndex(c => c.method === "POST" && c.path === "/note_part");

        const deleteIndex = calls.findIndex(c => c.method === "DELETE" && c.path.startsWith("/note_part?"));

        expect(partIndex).toBeGreaterThanOrEqual(0);
        expect(deleteIndex).toBe(-1);
        expect(calls.some(c => c.method === "DELETE")).toBe(false);
        expect(acknowledgePendingUpdate).toHaveBeenCalledWith(
            { studentId, store: "notes", key: JSON.stringify(note.noteId), revision: "a".repeat(32) },
            undefined,
            expect.objectContaining({ version: updatedAt, local: structuredClone(note) }),
        );

        expect(calls[partIndex].body).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    part_id: "part-1",
                    style,
                    shape: null,
                }),
                expect.objectContaining({
                    part_id: "part-2",
                    shape: "ellipse",
                    text: "ellipse",
                    style: "",
                }),
            ]),
        );

        expect(put).toHaveBeenCalledWith("meta", expect.any(String), lastSyncKey);
    });

    it("カラム確認失敗後も次回の同期を試行できる", async () =>
    {
        const { sync, calls, failures } = setup();

        failures.schema = true;

        expect(await sync.sendAll()).toBe(false);

        expect(sync.lastSyncedAt).toBe(previousSync);

        expect(put).not.toHaveBeenCalled();

        // 次回は必要カラムを参照できる状態にする。
        failures.schema = false;
        calls.length = 0;

        expect(await sync.sendAll()).toBe(true);

        expect(calls[0].method).toBe("GET");

        expect(calls[0].path).toBe("/note_part?select=shape,style&limit=1");

        expect(calls.some(c => c.method === "POST" && c.path === "/note_part")).toBe(true);

        expect(sync.lastSyncedAt).not.toBe(previousSync);

        expect(put).toHaveBeenCalledWith("meta", expect.any(String), lastSyncKey);
    });
});

describe("P0：ノートの遠隔削除を保留", () =>
{
    it.each(["extraPart", "extraWord"] as const)("遠隔に%sがあればノート書込前に保留する", async (key) =>
    {
        const { sync, calls, failures } = setup();
        failures[key] = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.every(c => c.method === "GET")).toBe(true);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
    });
    it("書込後に部品が見えない場合は版を消費しない", async () =>
    {
        const { sync, calls, failures } = setup();
        failures.missingAfterSave = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.some(c => c.method === "POST")).toBe(true);
        expect(calls.some(c => c.method === "DELETE")).toBe(false);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
    });
});

describe("ノート送達の内容・本体版確認", () =>
{
    it("本体の保存応答が別所有者なら子を書かず未送信版を保持する", async () =>
    {
        const { sync, calls, failures } = setup();
        failures.wrongParent = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.filter(c => c.method === "POST").map(c => c.path)).toEqual(["/note"]);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
    });
    it.each([
        "changedParentVersion",
        "changedParentSavedAt",
    ] as const)("本体の読戻しで%sを検出すると未送信版を保持する", async (key) =>
    {
        const { sync, calls, failures } = setup();
        failures[key] = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.some(c => c.method === "GET" && c.path.startsWith("/note?"))).toBe(true);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
    });
    it.each(["text", "style", "shape"] as const)("部品の%sが送信値と異なる場合は未送信版を保持する", async (field) =>
    {
        const { sync, calls, failures } = setup();
        failures.changedPartField = field;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.some(c => c.method === "POST" && c.path === "/note_part")).toBe(true);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
    });
});

describe("shape列だけがない旧環境の互換送信", () =>
{
    it.each(["missingShape", "shapeDisappearsOnPost"] as const)("%sでも図形と書式を保持して送信する", async (key) =>
    {
        const { sync, calls, failures } = setup();
        failures[key] = true;
        expect(await sync.sendAll()).toBe(true);
        const posts = calls.filter(c => c.method === "POST" && c.path === "/note_part");
        expect(posts).toHaveLength(key === "missingShape" ? 1 : 2);
        const rows = posts[posts.length - 1].body as Record<string, unknown>[];
        expect(rows.every(row => !("shape" in row))).toBe(true);
        expect(rows).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ part_id: "part-1", text: "テスト用の文字", style }),
                expect.objectContaining({ part_id: "part-2", text: "ellipse", style: "" }),
            ]),
        );
        expect(calls.some(c => c.method === "DELETE")).toBe(false);
        expect(acknowledgePendingUpdate).toHaveBeenCalledTimes(1);
    });
    it("GETがキャッシュエラーだけなら列欠落と断定しない", async () =>
    {
        const { sync, calls, failures } = setup();
        failures.cacheOnly = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.every(c => c.method === "GET")).toBe(true);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("POSTがキャッシュエラーでも再確認で列が存在するなら再送しない", async () =>
    {
        const { sync, calls, failures } = setup();
        failures.postCacheOnly = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.filter(c => c.method === "POST" && c.path === "/note_part")).toHaveLength(1);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
    it("shapeに加えてstyleも確認できない場合は送信しない", async () =>
    {
        const { sync, calls, failures } = setup();
        failures.missingShape = failures.missingStyle = true;
        expect(await sync.sendAll()).toBe(false);
        expect(calls.every(c => c.method === "GET")).toBe(true);
        expect(acknowledgePendingUpdate).not.toHaveBeenCalled();
    });
});
