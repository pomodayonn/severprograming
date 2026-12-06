// 第35f2弾：未接続の認証世代固定アダプター。RPCの実装・外部認証イベント購読は別工程。
import type { AtomicSyncSession, NeonAuthClient } from "../boundary/NeonAuthClient";
import type { AtomicTestReplayTransport } from "./atomicTestReplay";
import type { AtomicTestRequest } from "./atomicTestOperation";
import { assertAtomicOperationReplayWindow } from "./atomicOperationLifetime";

type Identity = Pick<AtomicSyncSession, "studentId" | "sessionId">;
export interface AtomicSessionRpc {
    // この認証応答のJWTだけを使い、内部で別のセッションを取り直さないこと。
    send(request: AtomicTestRequest, session: Readonly<AtomicSyncSession>, signal: AbortSignal): Promise<unknown>;
    // sync_test_operation_receipt_v1 専用。書込みを行わない。
    lookupReceipt?(
        request: AtomicTestRequest,
        session: Readonly<AtomicSyncSession>,
        signal: AbortSignal,
    ): Promise<unknown>;
    readVerifiedSnapshot(
        session: Readonly<AtomicSyncSession>,
        signal: AbortSignal,
    ): Promise<{ raw: unknown; tests: unknown[] }>;
}
const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const failure = () => new Error("一括同期の認証または通信を確認できません。端末の変更は保持されています");

/** 呼出側が取得した世代を固定し、通信ごとに同じ世代の最新JWTを取得する。
 * lifetime は試行ごとに新設し、観測した外部失効/切替で abort する。自動復活しない。
 * 共通ロック付き入口で使う。キャッシュされた認証応答や未観測の失効を検出する保証ではない。
 */
export function createSessionBoundAtomicTransport(
    expected: Identity,
    auth: Pick<NeonAuthClient, "getAtomicSyncSession">,
    rpc: AtomicSessionRpc,
    lifetime: AbortController,
): AtomicTestReplayTransport
{
    const sid = expected.studentId,
        generation = expected.sessionId,
        signal = lifetime.signal;
    if (!nonempty(sid) || !nonempty(generation))
    {
        throw failure();
    }
    const stop = () =>
    {
        lifetime.abort();
        return null;
    };
    const current = async (): Promise<Readonly<AtomicSyncSession> | null> =>
    {
        if (signal.aborted)
        {
            return null;
        }
        try
        {
            const s = await auth.getAtomicSyncSession();
            if (
                signal.aborted ||
                !s ||
                s.studentId !== sid ||
                s.sessionId !== generation ||
                !nonempty(s.token) ||
                s.token === generation
            )
            {
                return stop();
            }
            return Object.freeze({ studentId: sid, sessionId: generation, token: s.token });
        }
        catch
        {
            return stop();
        }
    };
    const dispatch = async <T>(run: (session: Readonly<AtomicSyncSession>) => Promise<T>): Promise<T> =>
    {
        const session = await current();
        if (!session || signal.aborted)
        {
            throw failure();
        }
        try
        {
            const result = structuredClone(await run(session));
            if (!(await current()) || signal.aborted)
            {
                throw failure();
            }
            return result;
        }
        catch
        {
            stop();
            throw failure();
        }
    };
    const lookup = rpc.lookupReceipt?.bind(rpc);
    return {
        invalidationSignal: signal,
        ...(lookup
            ? {
                    lookupReceipt(request: AtomicTestRequest)
                    {
                        const fixed = structuredClone(request);
                        return dispatch(s => lookup(fixed, s, signal));
                    },
                }
            : {}),
        async getSession()
        {
            const s = await current();
            return s ? { studentId: s.studentId, sessionId: s.sessionId } : null;
        },
        async send(request, createdAtMs)
        {
            assertAtomicOperationReplayWindow(createdAtMs);
            const fixed = structuredClone(request);
            return dispatch((s) =>
            {
                // dispatch内の認証取得を待った後、実RPCに渡す直前にも確認する。
                assertAtomicOperationReplayWindow(createdAtMs);
                return rpc.send(fixed, s, signal);
            });
        },
        readVerifiedSnapshot()
        {
            return dispatch(s => rpc.readVerifiedSnapshot(s, signal));
        },
    };
}
