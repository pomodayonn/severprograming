// 第35f3弾：未接続の試行寿命管理。SDK固有の通知APIを仮定しない。
import type { AtomicSyncSession, NeonAuthClient } from "../boundary/NeonAuthClient";
import { createSessionBoundAtomicTransport, type AtomicSessionRpc } from "./atomicSessionTransport";
import type { AtomicTestReplayTransport } from "./atomicTestReplay";

type Identity = Pick<AtomicSyncSession, "studentId" | "sessionId">;
export interface AtomicSessionObservation {
    // null は失効・状態不明・再確認が必要な通知。JWTは通知に含めない。
    subscribe(listener: (identity: Identity | null) => void): () => void;
}

/** ブラウザの観測可能な状態変化を安全側の中止理由にする。認証失効そのものの証明ではない。 */
export function browserAtomicSessionObservation(): AtomicSessionObservation
{
    return {
        subscribe(listener)
        {
            const w = globalThis.window,
                d = globalThis.document;
            if (!w || !d)
            {
                throw new Error("ブラウザの状態を確認できません");
            }
            const invalidate = () => listener(null);
            const cleanups: (() => void)[] = [];
            const watch = (target: EventTarget, type: string) =>
            {
                target.addEventListener(type, invalidate);
                cleanups.push(() => target.removeEventListener(type, invalidate));
            };
            const cleanup = () =>
            {
                for (const remove of cleanups.splice(0))
                {
                    remove();
                }
            };
            try
            {
                watch(w, "pagehide");
                watch(w, "offline");
                watch(w, "storage");
                watch(d, "visibilitychange");
                if (d.visibilityState !== "visible" || globalThis.navigator?.onLine === false)
                {
                    invalidate();
                }
                return cleanup;
            }
            catch (e)
            {
                cleanup();
                throw e;
            }
        },
    };
}

/** 試行単位で通知購読と定期照合を開始し、共通ロック付き入口の完了まで維持する。
 * run は replay/create/update の Exclusive 入口を呼ぶこと。ここでロックを二重取得しない。
 * SDK固有の通知源は将来注入する。pollはキャッシュ回避や未観測の失効を保証しない。
 * 通知が失効を示す場合は同期的にabortし、確定済みackの結果は書き換えない。
 */
export async function runObservedAtomicSession<T>(
    expected: Readonly<Identity>,
    auth: Pick<NeonAuthClient, "getAtomicSyncSession">,
    rpc: AtomicSessionRpc,
    run: (transport: AtomicTestReplayTransport) => Promise<T>,
    sources: readonly AtomicSessionObservation[] = [browserAtomicSessionObservation()],
): Promise<T | false>
{
    const lifetime = new AbortController();
    const fixed = Object.freeze({ studentId: expected.studentId, sessionId: expected.sessionId });
    const transport = createSessionBoundAtomicTransport(fixed, auth, rpc, lifetime);
    const cleanups: (() => void)[] = [];
    let active = true,
        timer: ReturnType<typeof setTimeout> | undefined;
    const clearScheduled = () =>
    {
        if (timer !== undefined)
        {
            clearTimeout(timer);
            timer = undefined;
        }
    };
    lifetime.signal.addEventListener("abort", clearScheduled, { once: true });
    const observe = (identity: Identity | null) =>
    {
        if (active && (!identity || identity.studentId !== fixed.studentId || identity.sessionId !== fixed.sessionId))
        {
            lifetime.abort();
        }
    };
    const schedule = () =>
    {
        if (!active || lifetime.signal.aborted)
        {
            return;
        }
        timer = setTimeout(() =>
        {
            timer = undefined;
            // 一つの定期照合が終わるまでは次の定期照合を開始しない。
            void transport
                .getSession()
                .then(observe, () => observe(null))
                .finally(schedule);
        }, 5000);
    };
    try
    {
        if (!sources.length)
        {
            return false;
        }
        try
        {
            for (const source of sources)
            {
                const cleanup = source.subscribe(observe);
                if (typeof cleanup !== "function")
                {
                    throw new Error("購読解除を確認できません");
                }
                cleanups.push(cleanup);
                if (lifetime.signal.aborted)
                {
                    return false;
                }
            }
        }
        catch
        {
            lifetime.abort();
            return false;
        }
        if (!(await transport.getSession()) || lifetime.signal.aborted)
        {
            return false;
        }
        schedule();
        return await run(transport);
    }
    finally
    {
        active = false;
        clearScheduled();
        lifetime.abort(); // 終了した試行のtransportを再利用させない。
        for (const cleanup of cleanups.reverse())
        {
            try
            {
                cleanup();
            }
            catch
            {
                /* 既に確定した結果を購読解除の失敗で覆さない。通知も無効化済み。 */
            }
        }
    }
}
