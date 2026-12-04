// 第35h弾：未接続のData API RPC通信境界。既存の同期経路を呼ばない。
import type { AtomicSyncSession } from "../boundary/NeonAuthClient";
import type { AtomicSessionRpc } from "./atomicSessionTransport";
import { prepareAtomicTestOperation, decodeAtomicTestReceipt, type AtomicTestRequest } from "./atomicTestOperation";
import { verifyAtomicSnapshot } from "./verifiedAtomicSnapshot";

const TIMEOUT_MS = 60_000;
const SNAPSHOT_LIMIT = 32 * 1024 * 1024;
const RECEIPT_LIMIT = 64 * 1024;
const fail = () => new Error("一括同期の通信または応答を確認できません。端末の変更は保持されています");
type RpcName = "sync_test_operation_v1" | "sync_test_operation_receipt_v1" | "sync_read_snapshot_v1";

function baseUrl(value: string): string
{
    try
    {
        if (typeof value !== "string" || value !== value.trim() || /[\\?#]/.test(value))
        {
            throw fail();
        }
        const url = new URL(value);
        if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash)
        {
            throw fail();
        }
        return url.href.replace(/\/+$/, "");
    }
    catch
    {
        throw fail();
    }
}

async function readJson(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown>
{
    if (!response.body)
    {
        throw fail();
    }
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
    {
        throw fail();
    }
    const reader = response.body.getReader();
    const cancel = () =>
    {
        void reader.cancel().catch(() =>
        {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted)
    {
        cancel();
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks: string[] = [];
    let bytes = 0,
        complete = false;
    try
    {
        while (true)
        {
            if (signal.aborted)
            {
                throw fail();
            }
            const next = await reader.read();
            if (signal.aborted)
            {
                throw fail();
            }
            if (next.done)
            {
                complete = true;
                break;
            }
            bytes += next.value.byteLength;
            if (bytes > maxBytes)
            {
                throw fail();
            }
            chunks.push(decoder.decode(next.value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return JSON.parse(chunks.join(""));
    }
    finally
    {
        signal.removeEventListener("abort", cancel);
        if (!complete)
        {
            cancel();
        }
        reader.releaseLock();
    }
}

/** 明示的に与えたHTTPS Data APIだけに送る。認証再取得・自動再送・旧経路への迂回はしない。
 * PostgREST形式のJSONスカラー応答を仮定する未接続試作。実Neonでの契約確認は別工程。
 */
export function createAtomicHttpRpc(
    dataApiUrl: string,
    fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): AtomicSessionRpc & Required<Pick<AtomicSessionRpc, "lookupReceipt">>
{
    const base = baseUrl(dataApiUrl);
    async function post(
        name: RpcName,
        body: unknown,
        session: Readonly<AtomicSyncSession>,
        signal: AbortSignal,
        limit: number,
    ): Promise<unknown>
    {
        if (
            signal.aborted ||
            typeof session.studentId !== "string" ||
            !session.studentId.trim() ||
            typeof session.sessionId !== "string" ||
            !session.sessionId.trim() ||
            typeof session.token !== "string" ||
            !/^[A-Za-z0-9._~+\/-]+=*$/.test(session.token) ||
            session.token === session.sessionId
        )
        {
            throw fail();
        }
        const ctl = new AbortController();
        const invalidate = () => ctl.abort();
        signal.addEventListener("abort", invalidate, { once: true });
        if (signal.aborted)
        {
            invalidate();
        }
        const timer = setTimeout(invalidate, TIMEOUT_MS);
        let onAbort!: () => void;
        const interrupted = new Promise<never>((_, reject) =>
        {
            onAbort = () => reject(fail());
            ctl.signal.addEventListener("abort", onAbort, { once: true });
            if (ctl.signal.aborted)
            {
                onAbort();
            }
        });
        const endpoint = `${base}/rpc/${name}`;
        const work = async () =>
        {
            if (ctl.signal.aborted)
            {
                throw fail();
            }
            const response = await fetcher(endpoint, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${session.token}`,
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                body: JSON.stringify(body),
                signal: ctl.signal,
                redirect: "error",
                credentials: "omit",
                cache: "no-store",
                referrerPolicy: "no-referrer",
            });
            try
            {
                if (
                    ctl.signal.aborted ||
                    response.status !== 200 ||
                    response.headers.has("content-range") ||
                    response.redirected ||
                    (response.url && response.url !== endpoint) ||
                    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
                )
                {
                    throw fail();
                }
                return await readJson(response, limit, ctl.signal);
            }
            catch (e)
            {
                if (response.body && !response.body.locked)
                {
                    void response.body.cancel().catch(() =>
                    {});
                }
                throw e;
            }
        };
        try
        {
            const result = await Promise.race([interrupted, work()]);
            if (ctl.signal.aborted)
            {
                throw fail();
            }
            return result;
        }
        catch
        {
            ctl.abort();
            throw fail();
        }
        finally
        {
            clearTimeout(timer);
            signal.removeEventListener("abort", invalidate);
            ctl.signal.removeEventListener("abort", onAbort);
        }
    }
    const operation = async (
        name: "sync_test_operation_v1" | "sync_test_operation_receipt_v1",
        request: AtomicTestRequest,
        session: Readonly<AtomicSyncSession>,
        signal: AbortSignal,
    ) =>
    {
        try
        {
            const sid = session.studentId;
            const saved = prepareAtomicTestOperation(sid, request);
            const raw = await post(name, { request: saved.request }, session, signal, RECEIPT_LIMIT);
            if (signal.aborted)
            {
                throw fail();
            }
            if (name === "sync_test_operation_receipt_v1" && raw === null)
            {
                return null;
            }
            return decodeAtomicTestReceipt(raw, saved, sid);
        }
        catch
        {
            throw fail();
        }
    };
    return {
        send(request, session, signal)
        {
            return operation("sync_test_operation_v1", request, session, signal);
        },
        lookupReceipt(request, session, signal)
        {
            return operation("sync_test_operation_receipt_v1", request, session, signal);
        },
        async readVerifiedSnapshot(session, signal)
        {
            try
            {
                const sid = session.studentId;
                const raw = await post("sync_read_snapshot_v1", {}, session, signal, SNAPSHOT_LIMIT);
                if (signal.aborted)
                {
                    throw fail();
                }
                return verifyAtomicSnapshot(raw, sid);
            }
            catch
            {
                throw fail();
            }
        },
    };
}
