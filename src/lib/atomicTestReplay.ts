// 第35d弾：保存済み要求の再送接続試作。製品のSyncManagerからは呼ばない。
import { loadAtomicTestJournal, acknowledgeAtomicTestJournal, stagePreflightedAtomicTestCreate } from "../dao/AtomicTestJournal";
import { decodeAtomicTestReceipt, type AtomicTestRequest } from "./atomicTestOperation";
import { withSyncExclusive } from "./syncExclusive";
import { atomicTestTables, validateAtomicTestCreate } from "./atomicTestCreate";
import { decodeAtomicSnapshot } from "./atomicSnapshot";
import { collectAtomicTestBaselines } from "./atomicTestBaseline";

export interface AtomicTestReplayTransport {
  // sessionId はログイン世代を識別する不変値（JWTそのものではない）。
  getSession(): Promise<{studentId:string;sessionId:string} | null>;
  // 将来の接続では認証済みRPCを使う。要求の配列順も変えない。
  send(request: AtomicTestRequest): Promise<unknown>;
  // 同じセッションでreceipt取得後に一括受信し、既存の全10表の検査を通過した原本とBeanを返す。
  readVerifiedSnapshot(): Promise<{raw:unknown;tests:unknown[]}>;
}

/** 未接続の再送専用試作。呼出側は旧経路・他タブとの排他、初回登録前の遠隔不存在/削除ログ
 * 検査、操作IDの保持期限、真正な認証済み通信を保証すること。ここでは新規登録しない。
 * 失敗時に操作IDを再発行したり旧経路にフォールバックしたりしない。 */
export async function replayStagedAtomicTest(sid:string, tid:string, transport:AtomicTestReplayTransport, expectedSessionId?:string):Promise<"acknowledged"|"newer-pending"|false> {
  const initial=await transport.getSession();
  if (!initial || initial.studentId!==sid || typeof initial.sessionId!=="string" || !initial.sessionId.trim() || (expectedSessionId!==undefined && initial.sessionId!==expectedSessionId)) return false;
  const sessionId=initial.sessionId;
  const sameSession=async()=>{const current=await transport.getSession();return current?.studentId===sid && current.sessionId===sessionId;};
  const journal=await loadAtomicTestJournal(sid,tid);
  if (!journal || !await sameSession()) return false;
  const receipt=decodeAtomicTestReceipt(await transport.send(structuredClone(journal.operation.request)),journal.operation,sid);
  if (!await sameSession()) return false;
  const snapshot=structuredClone(await transport.readVerifiedSnapshot());
  if (!await sameSession()) return false;
  return acknowledgeAtomicTestJournal(sid,journal,receipt,snapshot.raw,snapshot.tests);
}

/** 未接続の再送入口。将来の初回登録→再送の連続ロックからは内側の関数を使う。 */
export function replayStagedAtomicTestExclusive(sid:string, tid:string, transport:AtomicTestReplayTransport) {
  return withSyncExclusive(() => replayStagedAtomicTest(sid,tid,transport));
}

/** 第35e2弾：新規createの初回検査・登録・再送を共通ロックで囲む未接続の入口。
 * transportは真正な認証済み・全10表検証済みの単一スナップショットを返すこと。
 * 他所有者の不可視行・他端末の競合・セッション切替とackの排他・保持期限は別工程。
 * 保存済みcreateは不存在検査をやり直さず、元の操作ID・要求のみを再送する。
 */
export function createOrReplayAtomicTestExclusive(sid:string, tid:string, pendingRevision:string, body:unknown, transport:AtomicTestReplayTransport) {
  // 呼出後の入力変更を取り込まない。保存済み要求の再送ではこの値を使用しない。
  const proposed = structuredClone(body);
  return withSyncExclusive(async () => {
    const fail = (): never => { throw new Error("新規テストの送信前検査に失敗しました。端末の変更は保持されています"); };
    const initial = await transport.getSession();
    if (!initial || initial.studentId !== sid || typeof initial.sessionId !== "string" || !initial.sessionId.trim()) return false;
    const sessionId = initial.sessionId;
    const sameSession = async () => { const current = await transport.getSession(); return current?.studentId === sid && current.sessionId === sessionId; };
    const staged = await loadAtomicTestJournal(sid,tid);
    if (staged) {
      if (staged.operation.request.kind !== "create") return fail();
      return replayStagedAtomicTest(sid,tid,transport,sessionId);
    }
    const desired = validateAtomicTestCreate(proposed);
    if (desired.tables.test[0].test_id !== tid || !/^[a-f0-9]{32}$/.test(pendingRevision)) return fail();
    if (!await sameSession()) return false;
    const snapshot = structuredClone(await transport.readVerifiedSnapshot());
    // 不正・欠落・通信失敗を不存在に変換しない。
    collectAtomicTestBaselines(sid,snapshot.raw,snapshot.tests);
    const tables = decodeAtomicSnapshot(snapshot.raw,sid);
    const ids = {test:"test_id",question:"question_id",attempt:"attempt_id",answer:"answer_id"} as const;
    for (const table of atomicTestTables) {
      const occupied = new Set(tables[table].map(r => r[ids[table]]));
      if (desired.tables[table].some(r => occupied.has(r[ids[table]]))) return fail();
    }
    const itemId = desired.tables.test[0].item_id;
    const item = tables.learning_item.find(r => r.item_id === itemId);
    const subjectId = item?.subject_id;
    if (typeof subjectId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(subjectId) || !tables.subject.some(r => r.subject_id === subjectId)) return fail();
    if (!await sameSession()) return false;
    await stagePreflightedAtomicTestCreate(sid,pendingRevision,desired,subjectId);
    // 内側の再送関数を使い、共通ロックを二重取得しない。
    return replayStagedAtomicTest(sid,tid,transport,sessionId);
  });
}
