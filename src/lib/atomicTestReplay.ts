// 第35d弾：保存済み要求の再送接続試作。製品のSyncManagerからは呼ばない。
import { loadAtomicTestJournal, acknowledgeAtomicTestJournal } from "../dao/AtomicTestJournal";
import { decodeAtomicTestReceipt, type AtomicTestRequest } from "./atomicTestOperation";
import { withSyncExclusive } from "./syncExclusive";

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
export async function replayStagedAtomicTest(sid:string, tid:string, transport:AtomicTestReplayTransport):Promise<"acknowledged"|"newer-pending"|false> {
  const initial=await transport.getSession();
  if (!initial || initial.studentId!==sid || typeof initial.sessionId!=="string" || !initial.sessionId.trim()) return false;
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
