// 単体テスト：SyncManager.sendAll
// ログアウト時の未同期データ消失を防止するための回帰テスト。
// 実際の Neon や IndexedDB は使用しない。

import { beforeEach, describe, expect, it, vi } from "vitest";

import { SyncManager } from "../../src/managers/SyncManager";
import { AccountManager } from "../../src/managers/AccountManager";
import { withSyncExclusive, SYNC_EXCLUSIVE_LOCK } from "../../src/lib/syncExclusive";
import { Student } from "../../src/beans/Student";
import type { NeonAuthClient } from "../../src/boundary/NeonAuthClient";
import { get, clearStudentData, readTrackedPushSnapshot, type DeletionAwarePushSnapshot } from "../../src/dao/idb";

// IndexedDB の読み取りと削除をテスト用の処理に置き換える。
vi.mock("../../src/dao/idb", async (importOriginal) =>
{
    const original = await importOriginal<typeof import("../../src/dao/idb")>();

    return {
        ...original,
        get: vi.fn(),
        clearStudentData: vi.fn(),
        readTrackedPushSnapshot: vi.fn(),
    };
});

const student = new Student({
    studentId: "student-1",
});

// テスト用の認証クライアントと同期管理クラスを作る。
function setup(enabled = true)
{
    const auth = {
        neon: enabled,
        getSession: vi.fn<() => Promise<Student | null>>().mockResolvedValue(student),
        signOut: vi.fn().mockResolvedValue(undefined),
    };

    const transition = vi.fn(async () =>
    {
        const s = await auth.getSession();
        return s ? { student: s, sessionId: "session-a" } : null;
    });
    const authClient = Object.assign(auth, { getSessionForTransition: transition }) as unknown as NeonAuthClient;

    const sync = new SyncManager(authClient, "https://example.invalid");

    // 実際のネットワーク通信を行わない。
    const push = vi.spyOn(sync, "pushChanges").mockResolvedValue(undefined);

    vi.spyOn(sync, "forgetPull").mockResolvedValue(undefined);

    const account = new AccountManager(authClient, sync);

    return { auth, sync, push, account, transition };
}

const emptySnapshot = (): DeletionAwarePushSnapshot => ({
    subjects: [],
    learningItems: [],
    prerequisites: [],
    notes: [],
    tests: [],
    deletions: [],
    allDeletions: [],
    pendingUpdates: [],
});

beforeEach(() =>
{
    vi.mocked(readTrackedPushSnapshot).mockReset();
    vi.mocked(readTrackedPushSnapshot).mockResolvedValue(emptySnapshot());
    vi.mocked(get).mockReset();
    vi.mocked(get).mockResolvedValue([]);

    vi.mocked(clearStudentData).mockReset();
    vi.mocked(clearStudentData).mockResolvedValue(undefined);
});

describe("sendAll：同期結果の確認", () =>
{
    it("同期が無効なら false を返す", async () =>
    {
        const { sync, push } = setup(false);

        expect(await sync.sendAll()).toBe(false);
        expect(push).not.toHaveBeenCalled();
    });

    it("ログインしていなければ false を返す", async () =>
    {
        const { auth, sync, push } = setup();
        auth.getSession.mockResolvedValue(null);

        expect(await sync.sendAll()).toBe(false);
        expect(push).not.toHaveBeenCalled();
    });

    it("同期に成功し競合がなければ true を返す", async () =>
    {
        const { sync } = setup();

        expect(await sync.sendAll()).toBe(true);

        expect(get).toHaveBeenCalledWith("meta", "noteConflicts:student-1");
    });

    it("要求元の学生が異なれば送信しない", async () =>
    {
        const { sync, push } = setup();
        expect(await sync.sendAll("student-2")).toBe(false);
        expect(push).not.toHaveBeenCalled();
    });

    it("送信中に新しい未送信版が残れば同期確認済みにしない", async () =>
    {
        const { sync, push } = setup();
        vi.mocked(readTrackedPushSnapshot).mockResolvedValueOnce({
            ...emptySnapshot(),
            pendingUpdates: [
                { studentId: "student-1", store: "subjects", key: JSON.stringify("s1"), revision: "a".repeat(32) },
            ],
        });
        expect(await sync.sendAll()).toBe(false);
        expect(push).toHaveBeenCalledWith("student-1", false);
        expect(readTrackedPushSnapshot).toHaveBeenCalledWith("student-1");
    });

    it("送信後に削除ログが追加されれば同期確認済みにしない", async () =>
    {
        const { sync } = setup();
        const log = {
            studentId: "student-1",
            table: "subject",
            key: "s1",
            at: "2026-11-29T00:00:00.000Z",
            revision: "a".repeat(32),
        };
        vi.mocked(readTrackedPushSnapshot).mockResolvedValueOnce({
            ...emptySnapshot(),
            deletions: [log],
            allDeletions: [log],
        });
        expect(await sync.sendAll()).toBe(false);
    });

    it("索引外の不整合ログが残る場合も同期確認済みにしない", async () =>
    {
        const { sync } = setup();
        const log = { studentId: "student-1", table: "subject", key: "s1", at: "2026-11-29T00:00:00.000Z" };
        vi.mocked(readTrackedPushSnapshot).mockResolvedValueOnce({ ...emptySnapshot(), allDeletions: [log] });
        expect(await sync.sendAll()).toBe(false);
    });

    it("残存記録の読取失敗を同期成功にしない", async () =>
    {
        const { sync } = setup();
        vi.mocked(readTrackedPushSnapshot).mockRejectedValueOnce(new Error("読取失敗"));
        expect(await sync.sendAll()).toBe(false);
    });

    it("未送信版が残れば通常の端末消去を止める", async () =>
    {
        const { account, auth } = setup();
        vi.mocked(readTrackedPushSnapshot).mockResolvedValueOnce({
            ...emptySnapshot(),
            pendingUpdates: [
                { studentId: "student-1", store: "subjects", key: JSON.stringify("s1"), revision: "a".repeat(32) },
            ],
        });
        expect(await account.logout(true, false)).toBe("unsent");
        expect(clearStudentData).not.toHaveBeenCalled();
        expect(auth.signOut).not.toHaveBeenCalled();
    });

    it("通信に失敗したら false を返す", async () =>
    {
        const { sync, push } = setup();

        push.mockRejectedValueOnce(new Error("通信エラー"));

        expect(await sync.sendAll()).toBe(false);
    });

    it("同期後に競合が残っていれば false を返す", async () =>
    {
        const { sync } = setup();

        vi.mocked(get).mockResolvedValue(["note-1"]);

        expect(await sync.sendAll()).toBe(false);
    });

    it("競合情報の取得に失敗したら false を返す", async () =>
    {
        const { sync } = setup();

        vi.mocked(get).mockRejectedValueOnce(new Error("IndexedDBエラー"));

        expect(await sync.sendAll()).toBe(false);
    });

    it("同期中にログイン状態が失われたら false を返す", async () =>
    {
        const { auth, sync } = setup();

        auth.getSession.mockResolvedValueOnce(student).mockResolvedValueOnce(null);

        expect(await sync.sendAll()).toBe(false);
    });

    it("同期中に別アカウントになったら false を返す", async () =>
    {
        const { auth, sync } = setup();

        auth.getSession.mockResolvedValueOnce(student).mockResolvedValueOnce(new Student({ studentId: "student-2" }));

        expect(await sync.sendAll()).toBe(false);
    });
});

describe("ログアウト：端末データの保護", () =>
{
    it("競合がある場合は削除もログアウトも行わない", async () =>
    {
        const { account, auth } = setup();

        vi.mocked(get).mockResolvedValue(["note-1"]);

        expect(await account.logout(true, false)).toBe("unsent");

        expect(clearStudentData).not.toHaveBeenCalled();
        expect(auth.signOut).not.toHaveBeenCalled();
    });

    it("正常に同期できた場合は削除してログアウトする", async () =>
    {
        const { account, auth } = setup();

        expect(await account.logout(true, false)).toBe("done");

        expect(clearStudentData).toHaveBeenCalledWith("student-1");

        expect(auth.signOut).toHaveBeenCalledOnce();
    });

    it("利用者が強制削除を選んだ場合は削除できる", async () =>
    {
        const { account, auth } = setup();

        vi.mocked(get).mockResolvedValue(["note-1"]);

        expect(await account.logout(true, true)).toBe("done");

        expect(clearStudentData).toHaveBeenCalledWith("student-1");

        expect(auth.signOut).toHaveBeenCalledOnce();
    });

    it("データを残すログアウトでは端末データを削除しない", async () =>
    {
        const { account, auth, push } = setup();

        expect(await account.logout(false)).toBe("done");

        expect(clearStudentData).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
        expect(auth.signOut).toHaveBeenCalledOnce();
    });
});

describe("P0：端末消去の保護結果", () =>
{
    it.each([false, true])("DAOが送達を証明できない場合はforce=%sでもログアウトを止める", async (force) =>
    {
        const { account, auth } = setup();
        vi.mocked(clearStudentData).mockRejectedValueOnce(new Error("端末データを保持しました"));
        expect(await account.logout(true, force)).toBe("unsent");
        expect(auth.signOut).not.toHaveBeenCalled();
    });
    it("同期中にアカウントが変わればforceでも消去しない", async () =>
    {
        const { account, auth } = setup();
        auth.getSession.mockResolvedValueOnce(student).mockResolvedValue(new Student({ studentId: "student-2" }));
        expect(await account.logout(true, true)).toBe("unsent");
        expect(clearStudentData).not.toHaveBeenCalled();
        expect(auth.signOut).not.toHaveBeenCalled();
    });
});

describe("第35f1弾：ログアウトの共通排他", () =>
{
    function lock()
    {
        let held = false;
        const request = vi.fn(
            async (name: string, _options: unknown, cb: (l: { name: string } | null) => Promise<unknown>) =>
            {
                expect(name).toBe(SYNC_EXCLUSIVE_LOCK);
                if (held)
                {
                    return cb(null);
                }
                held = true;
                try
                {
                    return await cb({ name });
                }
                finally
                {
                    held = false;
                }
            },
        );
        vi.stubGlobal("navigator", { locks: { request } });
        return { held: () => held, request };
    }
    it("同期中は保持ログアウトも強制消去も実行しない", async () =>
    {
        const { account, auth, sync } = setup();
        lock();
        vi.spyOn(sync, "sendAll").mockResolvedValue(false);
        try
        {
            await withSyncExclusive(async () =>
            {
                await expect(account.logout(false)).rejects.toThrow("保留");
                await expect(account.logout(true, true)).rejects.toThrow("保留");
            });
            expect(auth.signOut).not.toHaveBeenCalled();
            expect(clearStudentData).not.toHaveBeenCalled();
            expect(sync.forgetPull).not.toHaveBeenCalled();
        }
        finally
        {
            vi.unstubAllGlobals();
        }
    });
    it("先行送信のロックを再取得せず、消去とsignOutを同じロックで囲む", async () =>
    {
        const { account, auth, sync } = setup(),
            l = lock();
        vi.spyOn(sync, "sendAll").mockImplementation(async () =>
        {
            expect(l.held()).toBe(false);
            return withSyncExclusive(async () => true, false);
        });
        vi.mocked(clearStudentData).mockImplementationOnce(async () =>
        {
            expect(l.held()).toBe(true);
        });
        auth.signOut.mockImplementationOnce(async () =>
        {
            expect(l.held()).toBe(true);
            await expect(withSyncExclusive(async () =>
            {}, false)).rejects.toThrow("保留");
        });
        try
        {
            expect(await account.logout(true)).toBe("done");
            expect(l.request).toHaveBeenCalledTimes(3);
            expect(l.held()).toBe(false);
        }
        finally
        {
            vi.unstubAllGlobals();
        }
    });
    it("同じ学生でもログイン世代が変わればforceで消去しない", async () =>
    {
        const { account, auth, sync, transition } = setup();
        vi.spyOn(sync, "sendAll").mockResolvedValue(true);
        transition
            .mockResolvedValueOnce({ student, sessionId: "session-a" })
            .mockResolvedValueOnce({ student, sessionId: "session-b" });
        expect(await account.logout(true, true)).toBe("unsent");
        expect(clearStudentData).not.toHaveBeenCalled();
        expect(auth.signOut).not.toHaveBeenCalled();
    });
    it("保持ログアウトも異なるログイン世代を変更しない", async () =>
    {
        const { account, auth, transition } = setup();
        transition
            .mockResolvedValueOnce({ student, sessionId: "session-a" })
            .mockResolvedValueOnce({ student, sessionId: "session-b" });
        await expect(account.logout(false)).rejects.toThrow("ログイン状態が変わった");
        expect(auth.signOut).not.toHaveBeenCalled();
    });
    it("認証状態の取得失敗を未ログインに変換してsignOutしない", async () =>
    {
        const { account, auth, transition } = setup();
        transition.mockRejectedValueOnce(new Error("network"));
        await expect(account.logout(true, true)).rejects.toThrow("ログイン状態を確認できない");
        expect(clearStudentData).not.toHaveBeenCalled();
        expect(auth.signOut).not.toHaveBeenCalled();
    });
    it("消去失敗時にもロックを解放して保持ログアウトできる", async () =>
    {
        const { account, auth, sync } = setup(),
            l = lock();
        vi.spyOn(sync, "sendAll").mockResolvedValue(true);
        vi.mocked(clearStudentData).mockRejectedValueOnce(new Error("protected"));
        try
        {
            expect(await account.logout(true, true)).toBe("unsent");
            expect(l.held()).toBe(false);
            expect(auth.signOut).not.toHaveBeenCalled();
            expect(await account.logout(false)).toBe("done");
        }
        finally
        {
            vi.unstubAllGlobals();
        }
    });
});
