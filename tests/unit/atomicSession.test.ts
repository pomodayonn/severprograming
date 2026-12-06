import { afterEach, describe, expect, it, vi } from "vitest";
import { NeonAuthClient } from "../../src/boundary/NeonAuthClient";
import { AccountManager } from "../../src/managers/AccountManager";
import { withSyncExclusive, SYNC_EXCLUSIVE_LOCK } from "../../src/lib/syncExclusive";

const sid = "student-a";
const user = { id: sid, email: "synthetic@example.invalid", createdAt: "2026-11-30T00:00:00.000Z" };
const session = (id = "session-a", token = "synthetic-token-a", userId = sid) => ({ id, token, userId });
const response = (s: unknown = session()) => ({ data: { user, session: s }, error: null });
function setup()
{
    const auth = {
        getSession: vi.fn(async (): Promise<unknown> => response()),
        signIn: { email: vi.fn(async () => ({ data: { user }, error: null })), social: vi.fn(async () =>
        {}) },
        signUp: { email: vi.fn(async () => ({ data: { user }, error: null })) },
        signOut: vi.fn(async () =>
        {}),
    };
    const client = new NeonAuthClient("https://example.invalid");
    // 合成テスト。実SDK・認証サーバーを呼ばない。
    Object.assign(client, { client: auth });
    return { auth, client };
}
function lock()
{
    let held = false;
    const request = vi.fn(async (name: string, _opts: unknown, cb: (l: { name: string } | null) => Promise<unknown>) =>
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
    });
    vi.stubGlobal("navigator", { locks: { request } });
    return { held: () => held, request };
}
afterEach(() => vi.unstubAllGlobals());

describe("原子的同期の認証世代契約（未接続）", () =>
{
    it("学生・世代・JWTを一つの応答から取得する", async () =>
    {
        const { client, auth } = setup();
        expect(await client.getAtomicSyncSession()).toEqual({
            studentId: sid,
            sessionId: "session-a",
            token: "synthetic-token-a",
        });
        expect(auth.getSession).toHaveBeenCalledOnce();
    });
    it("JWT更新では世代IDを変えず、同一学生の再ログインでは別世代になる", async () =>
    {
        const { client, auth } = setup();
        auth.getSession
            .mockResolvedValueOnce(response(session()))
            .mockResolvedValueOnce(response(session("session-a", "synthetic-token-b")))
            .mockResolvedValueOnce(response(session("session-b", "synthetic-token-c")));
        const a = await client.getAtomicSyncSession(),
            b = await client.getAtomicSyncSession(),
            c = await client.getAtomicSyncSession();
        expect(a?.sessionId).toBe(b?.sessionId);
        expect(a?.token).not.toBe(b?.token);
        expect(c?.studentId).toBe(a?.studentId);
        expect(c?.sessionId).not.toBe(a?.sessionId);
    });
    it.each([
        { token: "t", userId: sid },
        { id: "", token: "t", userId: sid },
        { id: "t", token: "t", userId: sid },
        { id: "s", token: "t", userId: "other" },
        { id: "s", token: "t" },
        { id: "s", token: "", userId: sid },
    ])("不明・不正な世代情報で新経路を許可しない %#", async (s) =>
    {
        const { client, auth } = setup();
        auth.getSession.mockResolvedValue(response(s));
        expect(await client.getAtomicSyncSession()).toBeNull();
    });
    it("旧環境のトークンだけの応答は旧APIを維持し新経路からは拒否する", async () =>
    {
        const { client, auth } = setup();
        auth.getSession.mockResolvedValue(response({ token: "legacy" }));
        expect(await client.getSyncSession()).toEqual({ studentId: sid, token: "legacy" });
        expect(await client.getAtomicSyncSession()).toBeNull();
        expect((await client.getSessionForTransition())?.sessionId).toBeNull();
    });
    it("認証エラー・通信例外を新規セッションと見なさない", async () =>
    {
        const { client, auth } = setup();
        auth.getSession
            .mockResolvedValueOnce({ data: { user, session: session() }, error: { code: "bad" } })
            .mockRejectedValueOnce(new Error("network"))
            .mockRejectedValueOnce(new Error("network"));
        expect(await client.getAtomicSyncSession()).toBeNull();
        expect(await client.getAtomicSyncSession()).toBeNull();
        await expect(client.getSessionForTransition()).rejects.toThrow();
    });
    it("ログアウト用の世代照合にも別所有者を通さない", async () =>
    {
        const { client, auth } = setup();
        auth.getSession.mockResolvedValue(response(session("s", "t", "other")));
        await expect(client.getSessionForTransition()).rejects.toThrow();
    });
});

describe("AccountManagerの認証変更と同期の共通排他", () =>
{
    it("同期ロック中はログイン・登録・Google開始・保持ログアウトを拒否する", async () =>
    {
        const { client, auth } = setup(),
            account = new AccountManager(client);
        lock();
        await withSyncExclusive(async () =>
        {
            await expect(account.login("synthetic@example.invalid", "abc12345")).rejects.toThrow("保留");
            await expect(account.register("synthetic@example.invalid", "abc12345", "abc12345")).rejects.toThrow("保留");
            await expect(account.loginWithGoogle()).rejects.toThrow("保留");
            await expect(account.logout(false)).rejects.toThrow("保留");
        });
        expect(auth.signIn.email).not.toHaveBeenCalled();
        expect(auth.signUp.email).not.toHaveBeenCalled();
        expect(auth.signIn.social).not.toHaveBeenCalled();
        expect(auth.signOut).not.toHaveBeenCalled();
    });
    it("認証処理を囲み、ログイン後のpullはロックを再取得できる", async () =>
    {
        const { client, auth } = setup(),
            l = lock();
        const pullAll = vi.fn(async (expected?: string) =>
        {
            expect(expected).toBe(sid);
            expect(l.held()).toBe(false);
            await withSyncExclusive(async () =>
            {}, false);
        });
        const manager = new AccountManager(client, {
            enabled: true,
            pullAll,
            pullIfStale: async () =>
            {},
            forgetPull: async () =>
            {},
            sendAll: async () => true,
        });
        auth.signIn.email.mockImplementationOnce(async () =>
        {
            expect(l.held()).toBe(true);
            return { data: { user }, error: null };
        });
        expect((await manager.login("synthetic@example.invalid", "abc12345")).studentId).toBe(sid);
        expect(pullAll).toHaveBeenCalledOnce();
        expect(l.request).toHaveBeenCalledTimes(2);
        expect(l.held()).toBe(false);
    });
    it("登録とGoogle開始もロック中に処理し終了後は解放する", async () =>
    {
        const { client, auth } = setup(),
            l = lock(),
            manager = new AccountManager(client);
        vi.stubGlobal("window", { location: { origin: "https://example.invalid", pathname: "/" } });
        auth.signUp.email.mockImplementationOnce(async () =>
        {
            expect(l.held()).toBe(true);
            return { data: { user }, error: null };
        });
        auth.signIn.social.mockImplementationOnce(async () =>
        {
            expect(l.held()).toBe(true);
        });
        await manager.register("synthetic@example.invalid", "abc12345", "abc12345");
        await manager.loginWithGoogle();
        expect(l.request).toHaveBeenCalledTimes(2);
        expect(l.held()).toBe(false);
    });
    it("認証失敗でロックを解放し、後続の認証を妨げない", async () =>
    {
        const { client, auth } = setup(),
            l = lock(),
            manager = new AccountManager(client);
        auth.signIn.email.mockRejectedValueOnce(new Error("network"));
        await expect(manager.login("synthetic@example.invalid", "abc12345")).rejects.toThrow();
        expect(l.held()).toBe(false);
        expect((await manager.login("synthetic@example.invalid", "abc12345")).studentId).toBe(sid);
    });
    it("Web Locks非対応環境では旧ログインだけは従来動作する", async () =>
    {
        const { client, auth } = setup(),
            manager = new AccountManager(client);
        vi.stubGlobal("navigator", {});
        expect((await manager.login("synthetic@example.invalid", "abc12345")).studentId).toBe(sid);
        expect(auth.signIn.email).toHaveBeenCalledOnce();
    });
});
