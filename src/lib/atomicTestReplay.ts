// 第35d弾：保存済み要求の再送接続試作。製品のSyncManagerからは呼ばない。
import {
    loadAtomicTestJournal,
    acknowledgeAtomicTestJournal,
    stagePreflightedAtomicTestCreate,
    stagePreflightedAtomicTestUpdate,
} from "../dao/AtomicTestJournal";
import { decodeAtomicTestReceipt, type AtomicTestRequest } from "./atomicTestOperation";
import { withSyncExclusive } from "./syncExclusive";
import { atomicTestTables, validateAtomicTestCreate } from "./atomicTestCreate";
import { decodeAtomicSnapshot } from "./atomicSnapshot";
import { collectAtomicTestBaselines, selectAtomicTestBaseline, sameAtomicTestBaseline } from "./atomicTestBaseline";
import { validateAtomicTestUpdate } from "./atomicTestUpdate";
import { assertAtomicOperationReplayWindow } from "./atomicOperationLifetime";

export interface AtomicTestReplayTransport {
    // 観測済みの認証失効を通信・端末確定へ伝える。実アダプターでは必須。
    readonly invalidationSignal?: AbortSignal;
    // sessionId はログイン世代を識別する不変値（JWTそのものではない）。
    getSession(): Promise<{ studentId: string; sessionId: string } | null>;
    // 将来の接続では認証済みRPCを使う。要求の配列順も変えない。
    send(request: AtomicTestRequest, createdAtMs: number): Promise<unknown>;
    // 過去の確定結果の照会のみ。書込みRPCに委譲しない。
    lookupReceipt?(request: AtomicTestRequest): Promise<unknown>;
    // 同じセッションでreceipt取得後に一括受信し、既存の全10表の検査を通過した原本とBeanを返す。
    readVerifiedSnapshot(): Promise<{ raw: unknown; tests: unknown[] }>;
}

/** 未接続の再送専用試作。呼出側は旧経路・他タブとの排他、初回登録前の遠隔不存在/削除ログ
 * 検査、操作IDの保持期限、真正な認証済み通信を保証すること。ここでは新規登録しない。
 * 失敗時に操作IDを再発行したり旧経路にフォールバックしたりしない。 */
export async function replayStagedAtomicTest(
    sid: string,
    tid: string,
    transport: AtomicTestReplayTransport,
    expectedSessionId?: string,
): Promise<"acknowledged" | "newer-pending" | false>
{
    if (transport.invalidationSignal?.aborted)
    {
        return false;
    }
    const initial = await transport.getSession();
    if (
        transport.invalidationSignal?.aborted ||
        !initial ||
        initial.studentId !== sid ||
        typeof initial.sessionId !== "string" ||
        !initial.sessionId.trim() ||
        (expectedSessionId !== undefined && initial.sessionId !== expectedSessionId)
    )
    {
        return false;
    }
    const sessionId = initial.sessionId;
    const sameSession = async () =>
    {
        const current = await transport.getSession();
        return !transport.invalidationSignal?.aborted && current?.studentId === sid && current.sessionId === sessionId;
    };
    const journal = await loadAtomicTestJournal(sid, tid);
    if (!journal)
    {
        return false;
    }
    assertAtomicOperationReplayWindow(journal.createdAtMs);
    if (!(await sameSession()))
    {
        return false;
    }
    // 認証取得中にも期限へ到達し得るので、通信の直前にも確認する。
    assertAtomicOperationReplayWindow(journal.createdAtMs);
    const receipt = decodeAtomicTestReceipt(
        await transport.send(structuredClone(journal.operation.request), journal.createdAtMs),
        journal.operation,
        sid,
    );
    if (!(await sameSession()))
    {
        return false;
    }
    const snapshot = structuredClone(await transport.readVerifiedSnapshot());
    if (!(await sameSession()))
    {
        return false;
    }
    return acknowledgeAtomicTestJournal(
        sid,
        journal,
        receipt,
        snapshot.raw,
        snapshot.tests,
        transport.invalidationSignal,
    );
}

/** 第35g2b弾：期限切れ・応答不明の明示的な照会専用入口（未接続）。
 * 時刻に依存せず、保存済みの同一要求で照会するだけ。欠落を未実行と断定しない。
 * 書込みRPC・操作登録・自動再送・旧経路へのフォールバックは行わない。
 * 真正な照会応答・全10表検証済み原本は世代固定アダプターの契約とする。
 */
export function resolveStagedAtomicTestExclusive(
    sid: string,
    tid: string,
    transport: AtomicTestReplayTransport,
): Promise<"acknowledged" | "newer-pending" | false>
{
    return withSyncExclusive(async (): Promise<"acknowledged" | "newer-pending" | false> =>
    {
        const signal = transport.invalidationSignal;
        const lookup = transport.lookupReceipt;
        // 照会機能や失効通知が未接続の環境では確定しない。
        if (!signal || signal.aborted || !lookup)
        {
            return false;
        }
        const initial = await transport.getSession();
        if (
            signal.aborted ||
            !initial ||
            initial.studentId !== sid ||
            typeof initial.sessionId !== "string" ||
            !initial.sessionId.trim()
        )
        {
            return false;
        }
        const generation = initial.sessionId;
        const sameSession = async () =>
        {
            if (signal.aborted)
            {
                return false;
            }
            const current = await transport.getSession();
            return !signal.aborted && current?.studentId === sid && current.sessionId === generation;
        };
        const journal = await loadAtomicTestJournal(sid, tid);
        if (!journal || !(await sameSession()))
        {
            return false;
        }
        const found = structuredClone(await lookup.call(transport, structuredClone(journal.operation.request)));
        if (!(await sameSession()) || found === null)
        {
            return false;
        }
        const receipt = decodeAtomicTestReceipt(found, journal.operation, sid);
        const snapshot = structuredClone(await transport.readVerifiedSnapshot());
        if (!(await sameSession()))
        {
            return false;
        }
        return acknowledgeAtomicTestJournal(sid, journal, receipt, snapshot.raw, snapshot.tests, signal);
    });
}

/** 未接続の再送入口。将来の初回登録→再送の連続ロックからは内側の関数を使う。 */
export function replayStagedAtomicTestExclusive(sid: string, tid: string, transport: AtomicTestReplayTransport)
{
    return withSyncExclusive(() => replayStagedAtomicTest(sid, tid, transport));
}

/** 第35e2弾：新規createの初回検査・登録・再送を共通ロックで囲む未接続の入口。
 * transportは真正な認証済み・全10表検証済みの単一スナップショットを返すこと。
 * 他所有者の不可視行・他端末の競合・セッション切替とackの排他・保持期限は別工程。
 * 保存済みcreateは不存在検査をやり直さず、元の操作ID・要求のみを再送する。
 */
export function createOrReplayAtomicTestExclusive(
    sid: string,
    tid: string,
    pendingRevision: string,
    body: unknown,
    transport: AtomicTestReplayTransport,
)
{
    // 呼出後の入力変更を取り込まない。保存済み要求の再送ではこの値を使用しない。
    const proposed = structuredClone(body);
    return withSyncExclusive(async () =>
    {
        const fail = (): never =>
        {
            throw new Error("新規テストの送信前検査に失敗しました。端末の変更は保持されています");
        };
        if (transport.invalidationSignal?.aborted)
        {
            return false;
        }
        const initial = await transport.getSession();
        if (
            transport.invalidationSignal?.aborted ||
            !initial ||
            initial.studentId !== sid ||
            typeof initial.sessionId !== "string" ||
            !initial.sessionId.trim()
        )
        {
            return false;
        }
        const sessionId = initial.sessionId;
        const sameSession = async () =>
        {
            const current = await transport.getSession();
            return !transport.invalidationSignal?.aborted && current?.studentId === sid && current.sessionId === sessionId;
        };
        const staged = await loadAtomicTestJournal(sid, tid);
        if (staged)
        {
            if (staged.operation.request.kind !== "create")
            {
                return fail();
            }
            return replayStagedAtomicTest(sid, tid, transport, sessionId);
        }
        const desired = validateAtomicTestCreate(proposed);
        if (desired.tables.test[0].test_id !== tid || !/^[a-f0-9]{32}$/.test(pendingRevision))
        {
            return fail();
        }
        if (!(await sameSession()))
        {
            return false;
        }
        const snapshot = structuredClone(await transport.readVerifiedSnapshot());
        // 不正・欠落・通信失敗を不存在に変換しない。
        collectAtomicTestBaselines(sid, snapshot.raw, snapshot.tests);
        const tables = decodeAtomicSnapshot(snapshot.raw, sid);
        const ids = { test: "test_id", question: "question_id", attempt: "attempt_id", answer: "answer_id" } as const;
        for (const table of atomicTestTables)
        {
            const occupied = new Set(tables[table].map(r => r[ids[table]]));
            if (desired.tables[table].some(r => occupied.has(r[ids[table]])))
            {
                return fail();
            }
        }
        const itemId = desired.tables.test[0].item_id;
        const item = tables.learning_item.find(r => r.item_id === itemId);
        const subjectId = item?.subject_id;
        if (
            typeof subjectId !== "string" ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(subjectId) ||
            !tables.subject.some(r => r.subject_id === subjectId)
        )
        {
            return fail();
        }
        if (!(await sameSession()))
        {
            return false;
        }
        await stagePreflightedAtomicTestCreate(sid, pendingRevision, desired, subjectId);
        // 内側の再送関数を使い、共通ロックを二重取得しない。
        return replayStagedAtomicTest(sid, tid, transport, sessionId);
    });
}

/** 第35e3弾：既存updateの初回検査・登録・再送の連続排他（製品未接続）。
 * 真正な認証済み単一スナップショット、全10表検査、操作ID保持期限、セッション切替とackの排他は呼出側/後続工程。
 * 保存済みupdateでは初回の遠隔基準照合を繰り返さない。送達済みかもしれないため、同じ要求だけ再送する。
 */
export function updateOrReplayAtomicTestExclusive(
    sid: string,
    tid: string,
    pendingRevision: string,
    body: unknown,
    transport: AtomicTestReplayTransport,
)
{
    const proposed = structuredClone(body);
    return withSyncExclusive(async () =>
    {
        const fail = (): never =>
        {
            throw new Error("既存テストの更新前検査に失敗しました。端末の変更は保持されています");
        };
        if (transport.invalidationSignal?.aborted)
        {
            return false;
        }
        const initial = await transport.getSession();
        if (
            transport.invalidationSignal?.aborted ||
            !initial ||
            initial.studentId !== sid ||
            typeof initial.sessionId !== "string" ||
            !initial.sessionId.trim()
        )
        {
            return false;
        }
        const sessionId = initial.sessionId;
        const sameSession = async () =>
        {
            const current = await transport.getSession();
            return !transport.invalidationSignal?.aborted && current?.studentId === sid && current.sessionId === sessionId;
        };
        const staged = await loadAtomicTestJournal(sid, tid);
        if (staged)
        {
            if (staged.operation.request.kind !== "update")
            {
                return fail();
            }
            return replayStagedAtomicTest(sid, tid, transport, sessionId);
        }
        const update = validateAtomicTestUpdate(proposed);
        if (update.desired.tables.test[0].test_id !== tid || !/^[a-f0-9]{32}$/.test(pendingRevision))
        {
            return fail();
        }
        if (!(await sameSession()))
        {
            return false;
        }
        const snapshot = structuredClone(await transport.readVerifiedSnapshot());
        const baselines = collectAtomicTestBaselines(sid, snapshot.raw, snapshot.tests);
        const actual = selectAtomicTestBaseline(baselines, sid, tid);
        if (!actual || !sameAtomicTestBaseline(actual, update.expected))
        {
            return fail();
        }
        const tables = decodeAtomicSnapshot(snapshot.raw, sid);
        const ids = { test: "test_id", question: "question_id", attempt: "attempt_id", answer: "answer_id" } as const;
        for (const table of atomicTestTables)
        {
            const existing = new Set(actual.tables[table].map(r => r[ids[table]]));
            const occupied = new Set(tables[table].map(r => r[ids[table]]));
            // 既存行の再利用は基準の一致と更新契約で検査済み。追加行のID衝突を拒否する。
            if (update.desired.tables[table].some(r => !existing.has(r[ids[table]]) && occupied.has(r[ids[table]])))
            {
                return fail();
            }
        }
        const itemId = update.desired.tables.test[0].item_id;
        const item = tables.learning_item.find(r => r.item_id === itemId);
        const subjectId = item?.subject_id;
        if (
            typeof subjectId !== "string" ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(subjectId) ||
            !tables.subject.some(r => r.subject_id === subjectId)
        )
        {
            return fail();
        }
        if (!(await sameSession()))
        {
            return false;
        }
        await stagePreflightedAtomicTestUpdate(sid, pendingRevision, update, subjectId);
        return replayStagedAtomicTest(sid, tid, transport, sessionId);
    });
}
