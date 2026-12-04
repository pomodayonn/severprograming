// 第34〜35c弾：未接続の操作ジャーナル。RPC通信はまだ行わない。
import {
    openDb,
    get,
    validTestSyncBase,
    validatePushDeletionLogs,
    atomicJournalReads,
    atomicJournalAllows,
    type TestSyncBase,
} from "./idb";
import {
    atomicTestBaselineKey,
    selectAtomicTestBaseline,
    sameAtomicTestBaseline,
    collectAtomicTestBaselines,
    type AtomicTestBaselines,
} from "../lib/atomicTestBaseline";
import { decodeAtomicSnapshot } from "../lib/atomicSnapshot";
import {
    prepareAtomicTestOperation,
    resumeAtomicTestOperation,
    decodeAtomicTestReceipt,
    type AtomicTestOperation,
    type AtomicTestRequest,
} from "../lib/atomicTestOperation";
import { validateAtomicTestCreate, atomicTestTables, type AtomicTestCreate } from "../lib/atomicTestCreate";

import { isAtomicOperationTimestamp } from "../lib/atomicOperationLifetime";

type Row = Record<string, unknown>;
export type AtomicTestJournal = {
    studentId: string;
    testId: string;
    pendingRevision: string;
    createdAtMs: number;
    operation: AtomicTestOperation;
};
const fail = (): never =>
{
    throw new Error("一括保存の端末記録を確認できません。未送信データを保持してください");
};
const obj = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const rev = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const owner = (sid: unknown): sid is string => typeof sid === "string" && !!sid.trim();
const key = (sid: string, tid: string) => `atomicTestJournal:v1:${JSON.stringify([sid, tid])}`;
const canonical = (v: unknown): string =>
    Array.isArray(v)
        ? "[" + v.map(canonical).join(",") + "]"
        : obj(v)
            ? "{" +
            Object.keys(v)
                .sort()
                .map(k => JSON.stringify(k) + ":" + canonical(v[k]))
                .join(",") +
                "}"
            : JSON.stringify(v);
const desired = (op: AtomicTestOperation) => (op.request.kind === "create" ? op.request.body : op.request.body.desired);
function readRecord(raw: unknown, sid: string, tid: string): AtomicTestJournal
{
    if (
        !obj(raw) ||
        Object.keys(raw).length !== 5 ||
        raw.studentId !== sid ||
        raw.testId !== tid ||
        !rev(raw.pendingRevision) ||
        !isAtomicOperationTimestamp(raw.createdAtMs)
    )
    {
        return fail();
    }
    const operation = resumeAtomicTestOperation(raw.operation, sid);
    if (desired(operation).tables.test[0].test_id !== tid)
    {
        return fail();
    }
    return { studentId: sid, testId: tid, pendingRevision: raw.pendingRevision, createdAtMs: raw.createdAtMs, operation };
}
/** ローカルの実データを送信契約へ変換。所有者・親の不一致は補完しない。 */
function localGraph(value: unknown, sid: string)
{
    if (!obj(value) || value.studentId !== sid || !Array.isArray(value.questions) || !Array.isArray(value.attempts))
    {
        return fail();
    }
    const question: Row[] = [],
        attempt: Row[] = [],
        answer: Row[] = [];
    for (const q of value.questions)
    {
        if (!obj(q) || q.studentId !== sid)
        {
            return fail();
        }
        question.push({
            question_id: q.questionId,
            test_id: q.testId,
            number: q.number,
            question_text: q.questionText,
            model_answer: q.modelAnswer,
            explanation: q.explanation,
        });
    }
    for (const a of value.attempts)
    {
        if (!obj(a) || a.studentId !== sid || !Array.isArray(a.answers))
        {
            return fail();
        }
        attempt.push({ attempt_id: a.attemptId, test_id: a.testId, attempt_no: a.attemptNo, taken_at: a.takenAt });
        for (const x of a.answers)
        {
            if (!obj(x) || x.studentId !== sid || x.attemptId !== a.attemptId)
            {
                return fail();
            }
            answer.push({
                answer_id: x.answerId,
                attempt_id: x.attemptId,
                question_id: x.questionId,
                student_answer: x.studentAnswer,
                correct: x.correct,
                answered_at: x.answeredAt,
            });
        }
    }
    return validateAtomicTestCreate({
        version: 1,
        tables: {
            test: [
                {
                    test_id: value.testId,
                    item_id: value.itemId,
                    test_type: value.testType,
                    question_count: value.questionCount,
                    created_at: value.createdAt,
                    last_taken_at: value.lastTakenAt,
                },
            ],
            question,
            attempt,
            answer,
        },
    });
}

/** 初回要求を現在の本体・pending版と同じreadwrite txで照合し、addで固定する。
 * 既存操作は上書きしない。戻り値はtx完了後だけ返す。これだけで送信可能とは判定しない。
 */
export async function stageAtomicTestJournal(
    sid: string,
    pendingRevision: string,
    kind: AtomicTestRequest["kind"],
    body: unknown,
): Promise<AtomicTestJournal>
{
    return stageJournal(sid, pendingRevision, kind, body);
}

/** 遠隔事前検査と同じ共通ロック内でのみ呼ぶ。親・削除ログ・旧基準を登録tx内で再確認する。 */
export function stagePreflightedAtomicTestCreate(
    sid: string,
    pendingRevision: string,
    body: unknown,
    subjectId: string,
): Promise<AtomicTestJournal>
{
    if (!id(subjectId))
    {
        return Promise.reject(new Error("科目の識別子を確認できません"));
    }
    return stageJournal(sid, pendingRevision, "create", body, subjectId);
}

/** 遠隔完全基準を照合済みのupdate専用。共通ロック内でのみ呼ぶ。 */
export function stagePreflightedAtomicTestUpdate(
    sid: string,
    pendingRevision: string,
    body: unknown,
    subjectId: string,
): Promise<AtomicTestJournal>
{
    if (!id(subjectId))
    {
        return Promise.reject(new Error("科目の識別子を確認できません"));
    }
    return stageJournal(sid, pendingRevision, "update", body, subjectId);
}

async function stageJournal(
    sid: string,
    pendingRevision: string,
    kind: AtomicTestRequest["kind"],
    body: unknown,
    subjectId?: string,
): Promise<AtomicTestJournal>
{
    if (!owner(sid) || !rev(pendingRevision))
    {
        return fail();
    }
    const createdAtMs = Date.now();
    if (!isAtomicOperationTimestamp(createdAtMs))
    {
        return fail();
    }
    const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join(
        "",
    );
    const operation = prepareAtomicTestOperation(sid, { version: 1, operationId, kind, body });
    const tid = desired(operation).tables.test[0].test_id;
    if (!id(tid))
    {
        return fail();
    }
    const record: AtomicTestJournal = { studentId: sid, testId: tid, pendingRevision, createdAtMs, operation };
    const db = await openDb();
    const tx = db.transaction(
        subjectId === undefined
            ? ["tests", "pendingUpdates", "meta"]
            : ["tests", "pendingUpdates", "meta", "deletions", "learningItems", "subjects"],
        "readwrite",
    );
    return new Promise((resolve, reject) =>
    {
        let failure: unknown;
        tx.oncomplete = () => resolve(structuredClone(record));
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("操作記録の保存が中止されました"));
        try
        {
            const meta = tx.objectStore("meta");
            const row = tx.objectStore("tests").get(tid);
            const pending = tx.objectStore("pendingUpdates").get([sid, "tests", JSON.stringify(tid)]);
            const old = meta.get(key(sid, tid));
            const basis = operation.request.kind === "update" ? meta.get(atomicTestBaselineKey(sid)) : undefined;
            const itemId = desired(operation).tables.test[0].item_id as string;
            const strict =
                subjectId === undefined
                    ? undefined
                    : {
                            item: tx.objectStore("learningItems").get(itemId),
                            subject: tx.objectStore("subjects").get(subjectId),
                            logs: tx.objectStore("deletions").getAll(),
                            ownLogs: tx.objectStore("deletions").index("studentId").getAll(sid),
                            full: meta.get(atomicTestBaselineKey(sid)),
                            versions: meta.get(`testSyncBases:${sid}`),
                            verified: meta.get(`verifiedSnapshot:${sid}`),
                            journals: atomicJournalReads(tx),
                        };
            const extra = strict
                ? [
                        strict.item,
                        strict.subject,
                        strict.logs,
                        strict.ownLogs,
                        strict.full,
                        strict.versions,
                        strict.verified,
                        strict.journals.keys,
                        strict.journals.values,
                    ]
                : [];
            let remaining = (basis ? 4 : 3) + extra.length;
            const check = () =>
            {
                if (--remaining !== 0)
                {
                    return;
                }
                try
                {
                    if (
                        old.result !== undefined ||
                        canonical(pending.result) !==
                        canonical({ studentId: sid, store: "tests", key: JSON.stringify(tid), revision: pendingRevision }) ||
                        canonical(localGraph(row.result, sid)) !== canonical(desired(operation))
                    )
                    {
                        return fail();
                    }
                    if (
                        operation.request.kind === "update" &&
                        (!basis ||
                            !sameAtomicTestBaseline(
                                selectAtomicTestBaseline(basis.result, sid, tid),
                                operation.request.body.expected,
                            ))
                    )
                    {
                        return fail();
                    }
                    if (strict)
                    {
                        if (!atomicJournalAllows(strict.journals, sid))
                        {
                            return fail();
                        }
                        const item = strict.item.result,
                            subject = strict.subject.result;
                        if (
                            !obj(item) ||
                            item.studentId !== sid ||
                            item.itemId !== itemId ||
                            item.subjectId !== subjectId ||
                            !obj(subject) ||
                            subject.studentId !== sid ||
                            subject.subjectId !== subjectId
                        )
                        {
                            return fail();
                        }
                        const logs = validatePushDeletionLogs(sid, {
                            subjects: [],
                            learningItems: [],
                            prerequisites: [],
                            notes: [],
                            tests: [],
                            pendingUpdates: [],
                            deletions: strict.ownLogs.result,
                            allDeletions: strict.logs.result,
                        });
                        if (
                            logs.own.length ||
                            logs.foreign.some(
                                d =>
                                    (d.table === "test" && d.key === tid) ||
                                    (d.table === "learning_item" && d.key === itemId) ||
                                    (d.table === "subject" && d.key === subjectId),
                            )
                        )
                        {
                            return fail();
                        }
                        // createとupdateを相互に降格させない。既存の完全基準と版一覧も同一txで確認。
                        const saved = selectAtomicTestBaseline(strict.full.result, sid, tid);
                        const versions: unknown = strict.versions.result === undefined ? [] : strict.versions.result;
                        if (
                            !Array.isArray(versions) ||
                            !versions.every(validTestSyncBase) ||
                            new Set(versions.map(v => v.testId)).size !== versions.length
                        )
                        {
                            return fail();
                        }
                        const previous = versions.find(v => v.testId === tid);
                        const history: unknown = strict.verified.result;
                        if (history !== undefined && !obj(history))
                        {
                            return fail();
                        }
                        const known = obj(history) ? history.tests : undefined;
                        if (
                            known !== undefined &&
                            (!Array.isArray(known) ||
                                !known.every(t => obj(t) && t.studentId === sid && id(t.testId)) ||
                                new Set(known.map(t => t.testId)).size !== known.length)
                        )
                        {
                            return fail();
                        }
                        const oldTest = Array.isArray(known) ? known.find(t => t.testId === tid) : undefined;
                        if (operation.request.kind === "create")
                        {
                            if (saved || previous || oldTest)
                            {
                                return fail();
                            }
                        }
                        else
                        {
                            const expected = operation.request.body.expected;
                            if (
                                !saved ||
                                !previous ||
                                !sameAtomicTestBaseline(saved, expected) ||
                                !sameVersions(previous, versionsFor(saved))
                            )
                            {
                                return fail();
                            }
                            if (!oldTest || deliveryContent(localGraph(oldTest, sid)) !== deliveryContent(saved))
                            {
                                return fail();
                            }
                        }
                    }
                    meta.add(record, key(sid, tid));
                }
                catch (e)
                {
                    failure = e;
                    tx.abort();
                }
            };
            row.onsuccess = pending.onsuccess = old.onsuccess = check;
            if (basis)
            {
                basis.onsuccess = check;
            }
            for (const req of extra)
            {
                req.onsuccess = check;
            }
        }
        catch (e)
        {
            failure = e;
            tx.abort();
        }
    });
}

/** 再送候補は保存済み要求のみ。後続のローカル編集で置換しない。
 * 送信許可ではない。欠落・破損・別所有者の値を新規操作へ自動変換しない。
 */
export async function loadAtomicTestJournal(sid: string, tid: string): Promise<AtomicTestJournal | undefined>
{
    if (!owner(sid) || !id(tid))
    {
        return fail();
    }
    const db = await openDb();
    const tx = db.transaction("meta", "readonly");
    return new Promise((resolve, reject) =>
    {
        const req = tx.objectStore("meta").get(key(sid, tid));
        tx.onabort = () => reject(tx.error ?? new Error("操作記録の読取が中止されました"));
        tx.oncomplete = () =>
        {
            try
            {
                resolve(req.result === undefined ? undefined : readRecord(req.result, sid, tid));
            }
            catch (e)
            {
                reject(e);
            }
        };
    });
}

/** 完全基準は原本付き受信txの記録だけ。取得値は送信許可ではない。 */
export async function loadAtomicTestBaseline(sid: string, tid: string)
{
    if (!owner(sid) || !id(tid))
    {
        return fail();
    }
    return selectAtomicTestBaseline(await get("meta", atomicTestBaselineKey(sid)), sid, tid);
}

const rowId = { test: "test_id", question: "question_id", attempt: "attempt_id", answer: "answer_id" } as const;
const dateFields = new Set(["created_at", "last_taken_at", "taken_at", "answered_at"]);
// PostgreSQL UTCの表記差のみ吸収。マイクロ秒をDateのミリ秒へ丸めない。
function normalizedField(k: string, v: unknown): unknown
{
    if (!dateFields.has(k) || typeof v !== "string")
    {
        return v;
    }
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(v);
    return m ? m[1] + "." + (m[2] ?? "").padEnd(6, "0") + "Z" : v;
}
function deliveryContent(graph: AtomicTestCreate): string
{
    const tables = {} as AtomicTestCreate["tables"];
    for (const t of atomicTestTables)
    {
        tables[t] = graph.tables[t]
            .map(({ updated_at: _, ...r }) =>
                Object.fromEntries(Object.entries(r).map(([k, v]) => [k, normalizedField(k, v)])))
            .sort((a, b) =>
                String(a[rowId[t]]) < String(b[rowId[t]]) ? -1 : String(a[rowId[t]]) > String(b[rowId[t]]) ? 1 : 0);
    }
    return canonical(validateAtomicTestCreate({ version: 1, tables }));
}
function versionsFor(graph: AtomicTestCreate): TestSyncBase
{
    const result: TestSyncBase = { testId: graph.tables.test[0].test_id as string, versions: [] };
    for (const table of atomicTestTables)
    {
        for (const r of graph.tables[table])
        {
            result.versions.push({ table, id: r[rowId[table]] as string, version: r.updated_at as string });
        }
    }
    if (!validTestSyncBase(result))
    {
        return fail();
    }
    return result;
}
function sameVersions(a: TestSyncBase, b: TestSyncBase): boolean
{
    const sort = (v: TestSyncBase) =>
        canonical(
            v.versions.slice().sort((x, y) =>
            {
                const l = JSON.stringify([x.table, x.id]),
                    r = JSON.stringify([y.table, y.id]);
                return l < r ? -1 : l > r ? 1 : 0;
            }),
        );
    return a.testId === b.testId && sort(a) === sort(b);
}

/** 未接続: 認証済み同一セッションでreceipt取得後に一括受信し、既存の全10表検査を
 * 通過した原本とBean全件を渡すこと。ここでは通信・認証・取得順序の真正性は証明しない。
 * 遠隔全4表が要求と一致した時だけ、対象の基準・pending・journalを同一txで確定する。
 * 後続編集があれば旧操作のみ確定し、新しいpendingと端末本体は保持する。
 */
export async function acknowledgeAtomicTestJournal(
    sid: string,
    sent: AtomicTestJournal,
    receipt: unknown,
    raw: unknown,
    receivedTests: unknown[],
    invalidationSignal?: AbortSignal,
): Promise<"acknowledged" | "newer-pending" | false>
{
    if (invalidationSignal?.aborted)
    {
        return false;
    }
    let record: AtomicTestJournal,
        remote: AtomicTestCreate,
        actual: AtomicTestBaselines,
        remoteBean: unknown,
        subjectId: string;
    try
    {
        if (!owner(sid) || !obj(sent) || !id(sent.testId))
        {
            return false;
        }
        record = readRecord(structuredClone(sent), sid, sent.testId);
        decodeAtomicTestReceipt(structuredClone(receipt), record.operation, sid);
        raw = structuredClone(raw);
        receivedTests = structuredClone(receivedTests);
        actual = collectAtomicTestBaselines(sid, raw, receivedTests);
        const found = selectAtomicTestBaseline(actual, sid, record.testId);
        if (!found || deliveryContent(found) !== deliveryContent(desired(record.operation)))
        {
            return false;
        }
        remote = found;
        remoteBean = receivedTests.find(t => obj(t) && t.testId === record.testId);
        if (!remoteBean)
        {
            return false;
        }
        const tables = decodeAtomicSnapshot(raw, sid),
            item = tables.learning_item.find(r => r.item_id === remote.tables.test[0].item_id);
        if (!item || !id(item.subject_id))
        {
            return false;
        }
        subjectId = item.subject_id;
    }
    catch
    {
        return false;
    }
    const tid = record.testId,
        itemId = remote.tables.test[0].item_id as string;
    const db = await openDb();
    if (invalidationSignal?.aborted)
    {
        return false;
    }
    const tx = db.transaction(["tests", "pendingUpdates", "meta", "deletions", "learningItems", "subjects"], "readwrite");
    return new Promise((resolve, reject) =>
    {
        let result: "acknowledged" | "newer-pending" | false = false,
            failure: unknown;
        const invalidate = () =>
        {
            // まだ確定していないtxだけを中止する。既にcommit済みの結果は取り消せない。
            try
            {
                tx.abort();
            }
            catch (e)
            {
                if (!(e instanceof DOMException) || e.name !== "InvalidStateError")
                {
                    throw e;
                }
            }
        };
        const cleanup = () => invalidationSignal?.removeEventListener("abort", invalidate);
        tx.oncomplete = () =>
        {
            cleanup();
            resolve(result);
        };
        tx.onabort = () =>
        {
            cleanup();
            reject(failure ?? tx.error ?? new Error("一括保存の送達確認が中止されました"));
        };
        invalidationSignal?.addEventListener("abort", invalidate, { once: true });
        if (invalidationSignal?.aborted)
        {
            invalidate();
            return;
        }
        try
        {
            const meta = tx.objectStore("meta"),
                pending = tx.objectStore("pendingUpdates"),
                pk = [sid, "tests", JSON.stringify(tid)];
            const journal = meta.get(key(sid, tid)),
                row = tx.objectStore("tests").get(tid),
                p = pending.get(pk);
            const fullKey = atomicTestBaselineKey(sid),
                versionKey = `testSyncBases:${sid}`,
                verifiedKey = `verifiedSnapshot:${sid}`;
            const full = meta.get(fullKey),
                versions = meta.get(versionKey),
                verified = meta.get(verifiedKey);
            const item = tx.objectStore("learningItems").get(itemId),
                subject = tx.objectStore("subjects").get(subjectId);
            const deletions = tx.objectStore("deletions"),
                logs = deletions.getAll(),
                ownLogs = deletions.index("studentId").getAll(sid);
            const reads = [journal, row, p, full, versions, verified, item, subject, logs, ownLogs];
            let remaining = reads.length;
            const check = () =>
            {
                if (--remaining !== 0)
                {
                    return;
                }
                if (invalidationSignal?.aborted)
                {
                    invalidate();
                    return;
                }
                let nextFull: AtomicTestBaselines, nextVersions: TestSyncBase[], nextVerified: Row, sameRevision: boolean;
                try
                {
                    if (
                        canonical(readRecord(journal.result, sid, tid)) !== canonical(record) ||
                        !obj(p.result) ||
                        !rev(p.result.revision) ||
                        canonical(p.result) !==
                        canonical({ studentId: sid, store: "tests", key: JSON.stringify(tid), revision: p.result.revision })
                    )
                    {
                        return;
                    }
                    const current = localGraph(row.result, sid);
                    if (
                        current.tables.test[0].test_id !== tid ||
                        current.tables.test[0].item_id !== itemId ||
                        !obj(item.result) ||
                        item.result.studentId !== sid ||
                        item.result.itemId !== itemId ||
                        item.result.subjectId !== subjectId ||
                        !obj(subject.result) ||
                        subject.result.studentId !== sid ||
                        subject.result.subjectId !== subjectId
                    )
                    {
                        return;
                    }
                    const logSet = validatePushDeletionLogs(sid, {
                        subjects: [],
                        learningItems: [],
                        prerequisites: [],
                        notes: [],
                        tests: [],
                        pendingUpdates: [],
                        deletions: ownLogs.result,
                        allDeletions: logs.result,
                    });
                    if (
                        logSet.own.length ||
                        logSet.foreign.some(
                            d =>
                                (d.table === "test" && d.key === tid) ||
                                (d.table === "learning_item" && d.key === itemId) ||
                                (d.table === "subject" && d.key === subjectId),
                        )
                    )
                    {
                        return;
                    }
                    sameRevision = p.result.revision === record.pendingRevision;
                    if (sameRevision && deliveryContent(current) !== deliveryContent(remote))
                    {
                        return;
                    }
                    // 後続版の内容を送達済みにしない。親・不変ルートが変わった場合は保留。
                    for (const field of ["test_id", "item_id", "test_type", "question_count", "created_at"])
                    {
                        if (
                            normalizedField(field, current.tables.test[0][field]) !==
                            normalizedField(field, remote.tables.test[0][field])
                        )
                        {
                            return;
                        }
                    }
                    const previous = selectAtomicTestBaseline(full.result, sid, tid);
                    const oldVersions: unknown = versions.result === undefined ? [] : versions.result;
                    if (
                        !Array.isArray(oldVersions) ||
                        !oldVersions.every(validTestSyncBase) ||
                        new Set(oldVersions.map(v => v.testId)).size !== oldVersions.length
                    )
                    {
                        return;
                    }
                    const previousVersions = oldVersions.find(v => v.testId === tid);
                    if (record.operation.request.kind === "update")
                    {
                        if (
                            !previous ||
                            !previousVersions ||
                            !sameAtomicTestBaseline(previous, record.operation.request.body.expected) ||
                            !sameVersions(previousVersions, versionsFor(previous))
                        )
                        {
                            return;
                        }
                    }
                    else if (previous || previousVersions)
                    {
                        return;
                    }
                    const graphs = full.result === undefined ? [] : (full.result as AtomicTestBaselines).graphs;
                    nextFull = { studentId: sid, graphs: [...graphs.filter(g => g.tables.test[0].test_id !== tid), remote] };
                    nextVersions = [...oldVersions.filter(v => v.testId !== tid), versionsFor(remote)];
                    const history: unknown = verified.result === undefined ? {} : verified.result;
                    if (
                        !obj(history) ||
                        (history.tests !== undefined &&
                            (!Array.isArray(history.tests) ||
                                !history.tests.every(t => obj(t) && t.studentId === sid && id(t.testId)) ||
                                new Set(history.tests.map(t => t.testId)).size !== history.tests.length))
                    )
                    {
                        return;
                    }
                    const oldTests = (history.tests ?? []) as Row[];
                    nextVerified = {
                        ...history,
                        tests: [...oldTests.filter(t => t.testId !== tid), sameRevision ? row.result : remoteBean],
                    };
                }
                catch
                {
                    return;
                }
                try
                {
                    if (invalidationSignal?.aborted)
                    {
                        invalidate();
                        return;
                    }
                    meta.put(nextFull, fullKey);
                    meta.put(nextVersions, versionKey);
                    meta.put(nextVerified, verifiedKey);
                    if (sameRevision)
                    {
                        pending.delete(pk);
                    }
                    meta.delete(key(sid, tid));
                    result = sameRevision ? "acknowledged" : "newer-pending";
                }
                catch (e)
                {
                    failure = e;
                    tx.abort();
                }
            };
            for (const request of reads)
            {
                request.onsuccess = check;
            }
        }
        catch (e)
        {
            failure = e;
            tx.abort();
        }
    });
}
