// 単体テスト：別端末で削除された競合ノートの保護
// SYNC-08 の回帰テスト。
// 実際の Neon や IndexedDB にはアクセスしない。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SyncManager, SyncError } from "../../src/managers/SyncManager";

import { AppError } from "../../src/managers/common";
import { Note } from "../../src/beans/Note";
import { NotePart } from "../../src/beans/NotePart";
import { Student } from "../../src/beans/Student";
import { PartType } from "../../src/enums/PartType";

import type { NeonAuthClient } from "../../src/boundary/NeonAuthClient";

import {
    get,
    put,
    del,
    replaceStudentData,
    readPushSnapshot,
    readTrackedPushSnapshot,
    commitNoteConflictResolution,
} from "../../src/dao/idb";

vi.mock("../../src/dao/idb", () => ({
    get: vi.fn(),
    put: vi.fn(),
    del: vi.fn(),
    getAll: vi.fn(),
    getAllBy: vi.fn(),
    replaceStudentData: vi.fn(),
    readPushSnapshot: vi.fn(),
    readTrackedPushSnapshot: vi.fn(),
    commitNoteConflictResolution: vi.fn(),
}));

const studentId = "student-1";
const noteId = "note-1";
const itemId = "item-1";

const oldVersion = "2026-11-25T00:00:00.000Z";
const remoteVersion = "2026-11-26T00:00:00.000Z";

const student = new Student({ studentId });

const localNote = new Note({
    noteId,
    studentId,
    itemId,
    updatedAt: remoteVersion,
    parts: [
        new NotePart({
            partId: "part-1",
            partType: PartType.TEXT,
            text: "端末に残したいノート",
        }),
    ],
});

const remoteNote = {
    student_id: studentId,
    note_id: noteId,
    item_id: itemId,
    updated_at: remoteVersion,
    last_saved_at: remoteVersion,
};

const basesKey = `noteBases:${studentId}`;
const conflictsKey = `noteConflicts:${studentId}`;
const lastPulledKey = `lastPulledAt:${studentId}`;

beforeEach(() =>
{
    vi.resetAllMocks();

    vi.mocked(put).mockResolvedValue(undefined);
    vi.mocked(del).mockResolvedValue(undefined);

    vi.mocked(replaceStudentData).mockResolvedValue(true);
    vi.mocked(readPushSnapshot).mockResolvedValue({
        subjects: [],
        learningItems: [],
        prerequisites: [],
        notes: [localNote],
        tests: [],
        deletions: [],
    });
    vi.mocked(readTrackedPushSnapshot).mockImplementation(async sid => ({
        ...(await readPushSnapshot(sid)),
        pendingUpdates: [],
        allDeletions: [],
    }));
    vi.mocked(commitNoteConflictResolution).mockResolvedValue(true);
});

afterEach(() =>
{
    vi.unstubAllGlobals();
});

const lockedPush = (sync: SyncManager) => sync as unknown as { push(sid: string): Promise<void> };

function setup(remoteExists = true, hasConflict = true)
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

    // 今回は受け取りと競合解決の処理を中心に検証する。
    vi.spyOn(lockedPush(sync), "push").mockResolvedValue(undefined);

    vi.mocked(get).mockImplementation(async (store, key) =>
    {
        if (store === "notes" && key === noteId)
        {
            return localNote;
        }

        if (store === "meta")
        {
            if (key === basesKey)
            {
                return { [noteId]: oldVersion };
            }

            if (key === conflictsKey)
            {
                return hasConflict ? [noteId] : [];
            }
        }

        return undefined;
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    {
        const parsed = new URL(url);
        const method = init?.method ?? "GET";

        if (method !== "GET")
        {
            throw new Error(`想定外の更新処理：${method}`);
        }

        let rows: unknown[];

        switch (parsed.pathname)
        {
            case "/note":
                rows = remoteExists ? [remoteNote] : [];
                break;

            case "/subject":
                rows = [
                    {
                        student_id: studentId,
                        subject_id: "subject-1",
                        subject_name: "テスト科目",
                    },
                ];
                break;

            case "/learning_item":
                rows = [
                    {
                        student_id: studentId,
                        item_id: itemId,
                        subject_id: "subject-1",
                        item_name: "テスト項目",
                    },
                ];
                break;

            case "/note_part":
            case "/word":
            case "/prerequisite":
            case "/test":
            case "/question":
            case "/attempt":
            case "/answer":
                rows = [];
                break;

            default:
                throw new Error(`想定外の通信：${parsed.pathname}`);
        }

        return new Response(JSON.stringify(rows), { status: 200 });
    });

    vi.stubGlobal("fetch", fetchMock);

    return { sync, auth, fetchMock };
}

describe("SYNC-08：削除を伴う競合のデータ保護", () =>
{
    it("クラウドにない競合ノートを端末から消さない", async () =>
    {
        const { sync } = setup(false, true);

        await expect(sync.pullAll()).rejects.toThrow("端末のデータを保護");

        // 端末データの置き換えを実行しない。
        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("通常の競合では端末のノートと競合情報を保持する", async () =>
    {
        const { sync } = setup(true, true);

        await sync.pullAll();

        expect(replaceStudentData).toHaveBeenCalledOnce();

        expect(replaceStudentData).toHaveBeenCalledWith(
            studentId,
            expect.objectContaining({
                notes: [localNote],
            }),
            expect.objectContaining({
                [basesKey]: {
                    [noteId]: oldVersion,
                },
                [conflictsKey]: [noteId],
            }),
            expect.objectContaining({ notes: [localNote] }),
        );
    });

    it("削除済みノートへの上書きを拒否する", async () =>
    {
        const { sync } = setup(false, true);

        await expect(sync.keepMineNote(noteId)).rejects.toThrow("上書きできません");

        // 元の同期情報と競合情報を変更しない。
        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("削除済みノートの受け取りで競合情報を解除しない", async () =>
    {
        const { sync } = setup(false, true);

        const result = sync.takeRemoteNote(noteId);

        await expect(result).rejects.toBeInstanceOf(SyncError);

        // Controller が画面へエラーを伝えられる型である。
        await expect(result).rejects.toBeInstanceOf(AppError);

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();

        expect(replaceStudentData).not.toHaveBeenCalled();
    });

    it("セッションがなければ競合解決を行わない", async () =>
    {
        const { sync, auth, fetchMock } = setup();

        auth.getSession.mockResolvedValue(null);

        await expect(sync.keepMineNote(noteId)).rejects.toBeInstanceOf(SyncError);

        await expect(sync.takeRemoteNote(noteId)).rejects.toBeInstanceOf(SyncError);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("競合がない場合は通常どおり受け取る", async () =>
    {
        const { sync } = setup(true, false);

        await sync.pullAll();

        expect(replaceStudentData).toHaveBeenCalledOnce();

        expect(replaceStudentData).toHaveBeenCalledWith(
            studentId,
            expect.objectContaining({
                notes: [
                    expect.objectContaining({
                        noteId,
                        studentId,
                        itemId,
                        parts: [],
                    }),
                ],
            }),
            expect.objectContaining({
                [basesKey]: {
                    [noteId]: remoteVersion,
                },
                [conflictsKey]: [],
                [lastPulledKey]: expect.any(String),
            }),
            expect.objectContaining({ notes: [localNote] }),
        );
    });
});
describe("DB-02a：受信データの所有者確認", () =>
{
    it.each([
        ["/subject", { student_id: "other-student" }],
        ["/word", { student_id: "other-student" }],
        ["/note", { note_id: "unknown-owner" }],
    ])("%s に不正な所有者のデータがあれば置換しない", async (path, row) =>
    {
        const { sync, fetchMock } = setup(true, false);

        const original = fetchMock.getMockImplementation()!;

        fetchMock.mockImplementation(async (url, init) =>
        {
            if (new URL(url).pathname === path)
            {
                return new Response(JSON.stringify([row]), { status: 200 });
            }

            return original(url, init);
        });

        await expect(sync.pullAll()).rejects.toThrow("所有者が一致しない");

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("送信後にアカウントが変わった場合は受信しない", async () =>
    {
        const { sync, auth, fetchMock } = setup(true, false);

        auth.getSession.mockResolvedValueOnce(student).mockResolvedValue(
            new Student({
                studentId: "other-student",
            }),
        );

        await expect(sync.pullAll()).rejects.toThrow("ログイン状態が変更");

        expect(fetchMock).not.toHaveBeenCalled();

        expect(replaceStudentData).not.toHaveBeenCalled();
    });

    it("受信後にログアウトしていた場合は置換しない", async () =>
    {
        const { sync, auth } = setup(true, false);

        auth.getSession.mockResolvedValueOnce(student).mockResolvedValueOnce(student).mockResolvedValue(null);

        await expect(sync.pullAll()).rejects.toThrow("ログイン状態が変更");

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });
});
describe("SYNC-13：受信データの親子関係検証", () =>
{
    function graphSetup()
    {
        const { sync, fetchMock } = setup(true, false);

        // 正常な親子関係を持つ合成データ。
        const data: Record<string, Record<string, unknown>[]> = {
            subject: [{ subject_id: "s1" }],

            learning_item: [
                {
                    item_id: "i1",
                    subject_id: "s1",
                },
                {
                    item_id: "i2",
                    subject_id: "s1",
                },
            ],

            prerequisite: [
                {
                    item_id: "i1",
                    prereq_item_id: "i2",
                },
            ],

            note: [
                {
                    note_id: "n1",
                    item_id: "i1",
                },
            ],

            note_part: [
                {
                    part_id: "p1",
                    note_id: "n1",
                    part_type: "TEXT",
                    text: "テスト",
                    width: 100,
                    height: 50,
                },
            ],

            word: [
                {
                    word_id: "w1",
                    part_id: "p1",
                    term: "test",
                    meaning: "試験",
                },
            ],

            test: [
                {
                    test_id: "t1",
                    item_id: "i1",
                    question_count: 1,
                },
            ],

            question: [
                {
                    question_id: "q1",
                    test_id: "t1",
                    number: 1,
                },
            ],

            attempt: [
                {
                    attempt_id: "r1",
                    test_id: "t1",
                    attempt_no: 1,
                },
            ],

            answer: [
                {
                    answer_id: "a1",
                    attempt_id: "r1",
                    question_id: "q1",
                },
            ],
        };

        fetchMock.mockImplementation(async (url) =>
        {
            const table = new URL(url).pathname.slice(1);

            const rows = data[table];

            if (!rows)
            {
                throw new Error(`想定外のテーブル：${table}`);
            }

            return new Response(
                JSON.stringify(
                    rows.map(row => ({
                        ...row,
                        student_id: studentId,
                    })),
                ),
                { status: 200 },
            );
        });

        return { sync, data };
    }

    it("正常な親子関係では端末データを置換できる", async () =>
    {
        const { sync } = graphSetup();

        await sync.pullAll();

        expect(replaceStudentData).toHaveBeenCalledOnce();
    });

    it.each([
        ["learning_item", "subject_id", "learning_item → subject"],
        ["prerequisite", "item_id", "prerequisite → learning_item"],
        ["prerequisite", "prereq_item_id", "prerequisite → prerequisite_item"],
        ["note", "item_id", "note → learning_item"],
        ["note_part", "note_id", "note_part → note"],
        ["word", "part_id", "word → note_part"],
        ["test", "item_id", "test → learning_item"],
        ["question", "test_id", "question → test"],
        ["attempt", "test_id", "attempt → test"],
        ["answer", "attempt_id", "answer → attempt"],
        ["answer", "question_id", "answer → question"],
    ])("%s.%s の参照先が存在しなければ最新化しない", async (table, key, relation) =>
    {
        const { sync, data } = graphSetup();

        // 存在しない親IDを設定する。
        data[table][0][key] = "missing-parent";

        await expect(sync.pullAll()).rejects.toThrow(relation);

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("主キーが重複していれば最新化しない", async () =>
    {
        const { sync, data } = graphSetup();

        data.subject.push({
            subject_id: "s1",
        });

        await expect(sync.pullAll()).rejects.toThrow("subject.subject_id の重複");

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("主キーが欠落していれば最新化しない", async () =>
    {
        const { sync, data } = graphSetup();

        delete data.subject[0].subject_id;

        await expect(sync.pullAll()).rejects.toThrow("subject.subject_id の欠落");

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it.each([
        ["自己参照", "prerequisite の自己参照"],
        ["科目不一致", "prerequisite の科目不一致"],
        ["複合主キー重複", "prerequisite の複合主キー重複"],
        ["テスト不一致", "answer のテスト不一致"],
    ])("%s の受信を拒否し端末データを保持する", async (kind, message) =>
    {
        const { sync, data } = graphSetup();
        if (kind === "自己参照")
        {
            data.prerequisite[0].prereq_item_id = "i1";
        }
        else if (kind === "科目不一致")
        {
            data.subject.push({ subject_id: "s2" });
            data.learning_item[1].subject_id = "s2";
        }
        else if (kind === "複合主キー重複")
        {
            data.prerequisite.push({ ...data.prerequisite[0] });
        }
        else
        {
            // 親が存在し、各テストの問題数も一致するが、解答だけが別テストを参照する。
            data.test.push({ test_id: "t2", item_id: "i2", question_count: 1 });
            data.question.push({ question_id: "q2", test_id: "t2", number: 1 });
            data.answer[0].question_id = "q2";
        }
        await expect(sync.pullAll()).rejects.toThrow(message);
        expect(replaceStudentData).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });

    it("同じ科目の異なる前提リンクと別テスト内の正常な解答を受信できる", async () =>
    {
        const { sync, data } = graphSetup();
        data.learning_item.push({ item_id: "i3", subject_id: "s1" });
        data.prerequisite.push({ item_id: "i1", prereq_item_id: "i3" });
        data.test.push({ test_id: "t2", item_id: "i2", question_count: 1 });
        data.question.push({ question_id: "q2", test_id: "t2", number: 1 });
        data.attempt.push({ attempt_id: "r2", test_id: "t2", attempt_no: 1 });
        data.answer.push({ answer_id: "a2", attempt_id: "r2", question_id: "q2" });
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledOnce();
    });

    const incompleteAttempts: [string, string, (data: Record<string, Record<string, unknown>[]>) => void][] = [
        [
            "解答行欠落",
            "answer の解答数不一致",
            (d) =>
            {
                d.answer = [];
            },
        ],
        [
            "一部の解答だけ受信",
            "answer の解答数不一致",
            (d) =>
            {
                d.test[0].question_count = 2;
                d.question.push({ question_id: "q2", test_id: "t1", number: 2 });
            },
        ],
        [
            "同じ問題の解答重複",
            "answer の問題重複",
            (d) =>
            {
                d.answer.push({ ...d.answer[0], answer_id: "a2" });
            },
        ],
        [
            "問題番号重複",
            "question.number の不整合",
            (d) =>
            {
                d.test[0].question_count = 2;
                d.question.push({ question_id: "q2", test_id: "t1", number: 1 });
            },
        ],
        [
            "範囲外の問題番号",
            "question.number の不整合",
            (d) =>
            {
                d.question[0].number = 2;
            },
        ],
        [
            "受験番号重複",
            "attempt.attempt_no の不整合",
            (d) =>
            {
                d.attempt.push({ attempt_id: "r2", test_id: "t1", attempt_no: 1 });
            },
        ],
        [
            "不正な受験番号",
            "attempt.attempt_no の不整合",
            (d) =>
            {
                d.attempt[0].attempt_no = 0;
            },
        ],
    ];
    it.each(incompleteAttempts)("%s の受信は置換前に拒否する", async (_label, message, change) =>
    {
        const { sync, data } = graphSetup();
        change(data);
        await expect(sync.pullAll()).rejects.toThrow(message);
        expect(replaceStudentData).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(sync.lastSyncedAt).toBeNull();
    });
    it("空解答・受験番号の欠番があっても全問の解答行があれば取り込む", async () =>
    {
        const { sync, data } = graphSetup();
        data.answer[0].student_answer = "";
        data.attempt[0].attempt_no = 3;
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledOnce();
    });
    it("問題数が不足していれば最新化しない", async () =>
    {
        const { sync, data } = graphSetup();

        data.test[0].question_count = 2;

        await expect(sync.pullAll()).rejects.toThrow("test.question_count の不一致");

        expect(replaceStudentData).not.toHaveBeenCalled();

        expect(put).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
    });
});

// SYNC-07c: 送信前に取得した端末データを置換時の条件にする。
describe("SYNC-07c：最新化中の端末データ保護", () =>
{
    it("送信より先に端末状態を取得し、置換の競合をエラーとして返す", async () =>
    {
        const { sync } = setup(true, false);
        vi.mocked(replaceStudentData).mockResolvedValueOnce(false);
        await expect(sync.pullAll()).rejects.toThrow("端末のデータを保護");
        expect(readPushSnapshot).toHaveBeenCalledWith(studentId);
        expect(vi.mocked(readPushSnapshot).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(lockedPush(sync).push).mock.invocationCallOrder[0],
        );
        expect(replaceStudentData).toHaveBeenCalledWith(
            studentId,
            expect.any(Object),
            expect.any(Object),
            expect.objectContaining({ notes: [localNote] }),
        );
        expect(sync.lastSyncedAt).toBeNull();
    });
    it("初回の端末状態取得に失敗したら送信も受信も開始しない", async () =>
    {
        const { sync, fetchMock } = setup(true, false);
        vi.mocked(readPushSnapshot).mockRejectedValueOnce(new Error("読取失敗"));
        await expect(sync.pullAll()).rejects.toThrow("読取失敗");
        expect(lockedPush(sync).push).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(replaceStudentData).not.toHaveBeenCalled();
    });
});

describe("P0：競合解決は端末の条件付き反映を経由する", () =>
{
    it("端末選択はraw putではなく取得した状態を渡す", async () =>
    {
        const { sync } = setup();
        await sync.keepMineNote(noteId);
        expect(commitNoteConflictResolution).toHaveBeenCalledWith(
            studentId,
            expect.objectContaining({ notes: [localNote] }),
            { [noteId]: oldVersion },
            [noteId],
            noteId,
            remoteVersion,
        );
        expect(put).not.toHaveBeenCalled();
    });
    it("遠隔選択は取得後の版も確認し、条件付き反映だけを使う", async () =>
    {
        const { sync, fetchMock } = setup();
        const result = await sync.takeRemoteNote(noteId);
        expect(result).toMatchObject({ noteId, studentId, itemId, updatedAt: remoteVersion });
        expect(fetchMock.mock.calls.filter(([url]) => new URL(url).pathname === "/note")).toHaveLength(2);
        expect(commitNoteConflictResolution).toHaveBeenCalledWith(
            studentId,
            expect.any(Object),
            { [noteId]: oldVersion },
            [noteId],
            noteId,
            remoteVersion,
            result,
        );
        expect(put).not.toHaveBeenCalled();
    });
    it.each(["mine", "theirs"] as const)("%s 選択で端末の条件が変われば失敗する", async (choice) =>
    {
        const { sync } = setup();
        vi.mocked(commitNoteConflictResolution).mockResolvedValueOnce(false);
        await expect(choice === "mine" ? sync.keepMineNote(noteId) : sync.takeRemoteNote(noteId)).rejects.toThrow(
            "端末の状態が変わった",
        );
        expect(put).not.toHaveBeenCalled();
    });
    it("競合情報がなければ通信前に拒否する", async () =>
    {
        const { sync, fetchMock } = setup(true, false);
        await expect(sync.takeRemoteNote(noteId)).rejects.toThrow("競合情報");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(commitNoteConflictResolution).not.toHaveBeenCalled();
    });
});

// 同一SyncManager内での競合を検証する。別端末・別タブの排他ではない。
describe("最新化と送信・競合解決の排他", () =>
{
    it("先行送信中の二重最新化を拒否し、失敗後は再試行できる", async () =>
    {
        const { sync, fetchMock } = setup(true, true);
        let release!: () => void, signal!: () => void;
        const started = new Promise<void>((resolve) =>
        {
            signal = resolve;
        });
        vi.mocked(lockedPush(sync).push).mockImplementationOnce(
            () =>
                new Promise<void>((resolve) =>
                {
                    release = resolve;
                    signal();
                }),
        );
        const first = sync.pullAll();
        await Promise.race([
            started,
            first.then(() =>
            {
                throw new Error("先行送信が開始されませんでした");
            }),
        ]);
        try
        {
            await expect(sync.pullAll()).rejects.toThrow("最新化");
            await expect(sync.keepMineNote(noteId)).rejects.toThrow("同期または競合解決中");
            expect(fetchMock).not.toHaveBeenCalled();
            expect(commitNoteConflictResolution).not.toHaveBeenCalled();
        }
        finally
        {
            release();
            await first;
        }
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledTimes(2);
    });
    it("受信中は新規送信と競合解決を拒否し、受信完了後は解除する", async () =>
    {
        const { sync, fetchMock } = setup(true, true);
        let release!: (response: Response) => void, signal!: () => void;
        const started = new Promise<void>((resolve) =>
        {
            signal = resolve;
        });
        const original = fetchMock.getMockImplementation()!;
        let deferredResponse!: Response;
        fetchMock.mockImplementationOnce(async (url, init) =>
        {
            deferredResponse = await original(url, init);
            return new Promise<Response>((resolve) =>
            {
                release = resolve;
                signal();
            });
        });
        const pull = sync.pullAll();
        await Promise.race([
            started,
            pull.then(() =>
            {
                throw new Error("受信が開始されませんでした");
            }),
        ]);
        // 公開pushChangesはモックしていない。製品コードの送信ガードを直接確認する。
        try
        {
            await expect(sync.pushChanges(studentId)).rejects.toThrow("最新化中");
            await expect(sync.takeRemoteNote(noteId)).rejects.toThrow("同期または競合解決中");
            expect(replaceStudentData).not.toHaveBeenCalled();
            expect(commitNoteConflictResolution).not.toHaveBeenCalled();
        }
        finally
        {
            release(deferredResponse);
            await pull;
        }
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledTimes(2);
    });
    it("送信失敗後は最新化を再試行できる", async () =>
    {
        const { sync } = setup(true, true);
        vi.mocked(lockedPush(sync).push).mockRejectedValueOnce(new Error("送信失敗"));
        await expect(sync.pullAll()).rejects.toThrow("送信失敗");
        expect(replaceStudentData).not.toHaveBeenCalled();
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledOnce();
    });
    it("受信失敗後は最新化を再試行できる", async () =>
    {
        const { sync, fetchMock } = setup(true, true);
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await expect(sync.pullAll()).rejects.toThrow("同期に失敗");
        expect(replaceStudentData).not.toHaveBeenCalled();
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledOnce();
    });
    it("期限確認中にアカウントが切り替わったら別学生を最新化しない", async () =>
    {
        const { sync, auth, fetchMock } = setup(true, true);
        auth.getSession.mockResolvedValueOnce(student).mockResolvedValueOnce(new Student({ studentId: "other" }));
        await expect(sync.pullIfStale()).rejects.toThrow("ログイン状態が変更");
        expect(lockedPush(sync).push).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(replaceStudentData).not.toHaveBeenCalled();
        await sync.pullAll();
        expect(replaceStudentData).toHaveBeenCalledOnce();
    });
});
