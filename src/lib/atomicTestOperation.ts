// 第31弾：未接続の再送契約。永続化・ネットワーク・送達ackは別工程。
import { validateAtomicTestCreate, type AtomicTestCreate } from "./atomicTestCreate";
import { validateAtomicTestUpdate, type AtomicTestUpdate } from "./atomicTestUpdate";
type Row = Record<string, unknown>;
export type AtomicTestRequest =
    | { version: 1; operationId: string; kind: "create"; body: AtomicTestCreate }
    | { version: 1; operationId: string; kind: "update"; body: AtomicTestUpdate };
export type AtomicTestOperation = { studentId: string; request: AtomicTestRequest };
export type AtomicTestReceipt = {
    version: 1;
    operationId: string;
    kind: "create" | "update";
    testId: string;
    status: "created" | "updated";
};
const object = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v: Row, ks: readonly string[]) =>
    Object.keys(v).length === ks.length && ks.every(k => Object.prototype.hasOwnProperty.call(v, k));
const fail = (): never =>
{
    throw new Error("一括保存の操作ID・再送内容を確認できません。未送信データを保持してください");
};
const id = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
function canonical(value: unknown): string
{
    if (Array.isArray(value))
    {
        return "[" + value.map(canonical).join(",") + "]";
    }
    if (object(value))
    {
        return (
            "{" +
            Object.keys(value)
                .sort()
                .map(k => JSON.stringify(k) + ":" + canonical(value[k]))
                .join(",") +
                "}"
        );
    }
    return JSON.stringify(value);
}
/** 操作IDは呼出側で安全に生成し、初回通信より前に本人の未送信版とこの要求を永続化すること。 */
export function prepareAtomicTestOperation(studentId: string, input: unknown): AtomicTestOperation
{
    if (
        typeof studentId !== "string" ||
        !studentId.trim() ||
        !object(input) ||
        !keys(input, ["version", "operationId", "kind", "body"]) ||
        input.version !== 1 ||
        !id(input.operationId)
    )
    {
        return fail();
    }
    let request: AtomicTestRequest;
    if (input.kind === "create")
    {
        request = {
            version: 1,
            operationId: input.operationId,
            kind: "create",
            body: validateAtomicTestCreate(input.body),
        };
    }
    else if (input.kind === "update")
    {
        request = {
            version: 1,
            operationId: input.operationId,
            kind: "update",
            body: validateAtomicTestUpdate(input.body),
        };
    }
    else
    {
        return fail();
    }
    if (new TextEncoder().encode(JSON.stringify(request)).length > 4195328)
    {
        return fail();
    }
    return { studentId, request };
}
/** 応答不明時は保存済みの同一要求だけを再送する。現在の編集から再構成しない。 */
export function resumeAtomicTestOperation(
    stored: unknown,
    currentStudentId: string,
    proposed?: unknown,
): AtomicTestOperation
{
    if (!object(stored) || !keys(stored, ["studentId", "request"]) || stored.studentId !== currentStudentId)
    {
        return fail();
    }
    const previous = prepareAtomicTestOperation(currentStudentId, stored.request);
    if (proposed !== undefined)
    {
        const next = prepareAtomicTestOperation(currentStudentId, proposed);
        if (canonical(previous.request) !== canonical(next.request))
        {
            return fail();
        }
    }
    return previous;
}
/** 識別子が一致する過去の操作結果を読み取るだけ。現時点の遠隔送達やローカルackの証拠ではない。 */
export function decodeAtomicTestReceipt(value: unknown, stored: unknown, currentStudentId: string): AtomicTestReceipt
{
    const { request } = resumeAtomicTestOperation(stored, currentStudentId);
    const graph = request.kind === "create" ? request.body : request.body.desired;
    const testId = graph.tables.test[0].test_id;
    if (
        !object(value) ||
        !keys(value, ["version", "operationId", "kind", "testId", "status"]) ||
        value.version !== 1 ||
        value.operationId !== request.operationId ||
        value.kind !== request.kind ||
        value.testId !== testId ||
        value.status !== (request.kind === "create" ? "created" : "updated")
    )
    {
        return fail();
    }
    return structuredClone(value) as AtomicTestReceipt;
}
