// 第34弾：未接続の操作ジャーナル。送信・ack・削除はまだ行わない。
import { openDb, get } from "./idb";
import { atomicTestBaselineKey, selectAtomicTestBaseline, sameAtomicTestBaseline } from "../lib/atomicTestBaseline";
import { prepareAtomicTestOperation, resumeAtomicTestOperation, type AtomicTestOperation, type AtomicTestRequest } from "../lib/atomicTestOperation";
import { validateAtomicTestCreate } from "../lib/atomicTestCreate";

type Row = Record<string, unknown>;
export type AtomicTestJournal = { studentId: string; testId: string; pendingRevision: string; operation: AtomicTestOperation };
const fail = (): never => { throw new Error("一括保存の端末記録を確認できません。未送信データを保持してください"); };
const obj = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const rev = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const owner = (sid: unknown): sid is string => typeof sid === "string" && !!sid.trim();
const key = (sid: string, tid: string) => `atomicTestJournal:v1:${JSON.stringify([sid, tid])}`;
const canonical = (v: unknown): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : obj(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v);
const desired = (op: AtomicTestOperation) => op.request.kind === "create" ? op.request.body : op.request.body.desired;
function readRecord(raw: unknown, sid: string, tid: string): AtomicTestJournal {
  if (!obj(raw) || Object.keys(raw).length !== 4 || raw.studentId !== sid || raw.testId !== tid || !rev(raw.pendingRevision)) return fail();
  const operation = resumeAtomicTestOperation(raw.operation, sid);
  if (desired(operation).tables.test[0].test_id !== tid) return fail();
  return { studentId: sid, testId: tid, pendingRevision: raw.pendingRevision, operation };
}
/** ローカルの実データを送信契約へ変換。所有者・親の不一致は補完しない。 */
function localGraph(value: unknown, sid: string) {
  if (!obj(value) || value.studentId !== sid || !Array.isArray(value.questions) || !Array.isArray(value.attempts)) return fail();
  const question: Row[] = [], attempt: Row[] = [], answer: Row[] = [];
  for (const q of value.questions) {
    if (!obj(q) || q.studentId !== sid) return fail();
    question.push({question_id:q.questionId,test_id:q.testId,number:q.number,question_text:q.questionText,model_answer:q.modelAnswer,explanation:q.explanation});
  }
  for (const a of value.attempts) {
    if (!obj(a) || a.studentId !== sid || !Array.isArray(a.answers)) return fail();
    attempt.push({attempt_id:a.attemptId,test_id:a.testId,attempt_no:a.attemptNo,taken_at:a.takenAt});
    for (const x of a.answers) {
      if (!obj(x) || x.studentId !== sid || x.attemptId !== a.attemptId) return fail();
      answer.push({answer_id:x.answerId,attempt_id:x.attemptId,question_id:x.questionId,student_answer:x.studentAnswer,correct:x.correct,answered_at:x.answeredAt});
    }
  }
  return validateAtomicTestCreate({version:1,tables:{test:[{test_id:value.testId,item_id:value.itemId,test_type:value.testType,question_count:value.questionCount,created_at:value.createdAt,last_taken_at:value.lastTakenAt}],question,attempt,answer}});
}

/** 初回要求を現在の本体・pending版と同じreadwrite txで照合し、addで固定する。
 * 既存操作は上書きしない。戻り値はtx完了後だけ返す。これだけで送信可能とは判定しない。
 */
export async function stageAtomicTestJournal(sid: string, pendingRevision: string, kind: AtomicTestRequest["kind"], body: unknown): Promise<AtomicTestJournal> {
  if (!owner(sid) || !rev(pendingRevision)) return fail();
  const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
  const operation = prepareAtomicTestOperation(sid, {version:1,operationId,kind,body});
  const tid = desired(operation).tables.test[0].test_id;
  if (!id(tid)) return fail();
  const record: AtomicTestJournal = {studentId:sid,testId:tid,pendingRevision,operation};
  const db = await openDb();
  const tx = db.transaction(["tests","pendingUpdates","meta"], "readwrite");
  return new Promise((resolve,reject) => {
    let failure: unknown;
    tx.oncomplete = () => resolve(structuredClone(record));
    tx.onabort = () => reject(failure ?? tx.error ?? new Error("操作記録の保存が中止されました"));
    try {
      const meta = tx.objectStore("meta");
      const row = tx.objectStore("tests").get(tid);
      const pending = tx.objectStore("pendingUpdates").get([sid,"tests",JSON.stringify(tid)]);
      const old = meta.get(key(sid,tid));
      const basis = operation.request.kind === "update" ? meta.get(atomicTestBaselineKey(sid)) : undefined;
      let remaining = basis ? 4 : 3;
      const check = () => {
        if (--remaining !== 0) return;
        try {
          if (old.result !== undefined || canonical(pending.result) !== canonical({studentId:sid,store:"tests",key:JSON.stringify(tid),revision:pendingRevision}) || canonical(localGraph(row.result,sid)) !== canonical(desired(operation))) return fail();
          if (operation.request.kind === "update" && (!basis || !sameAtomicTestBaseline(selectAtomicTestBaseline(basis.result,sid,tid),operation.request.body.expected))) return fail();
          meta.add(record,key(sid,tid));
        } catch(e) { failure=e; tx.abort(); }
      };
      row.onsuccess = pending.onsuccess = old.onsuccess = check;
      if (basis) basis.onsuccess = check;
    } catch(e) { failure=e; tx.abort(); }
  });
}

/** 再送候補は保存済み要求のみ。後続のローカル編集で置換しない。
 * 送信許可ではない。欠落・破損・別所有者の値を新規操作へ自動変換しない。
 */
export async function loadAtomicTestJournal(sid: string, tid: string): Promise<AtomicTestJournal | undefined> {
  if (!owner(sid) || !id(tid)) return fail();
  const db = await openDb();
  const tx = db.transaction("meta", "readonly");
  return new Promise((resolve,reject) => {
    const req = tx.objectStore("meta").get(key(sid,tid));
    tx.onabort = () => reject(tx.error ?? new Error("操作記録の読取が中止されました"));
    tx.oncomplete = () => {
      try { resolve(req.result === undefined ? undefined : readRecord(req.result,sid,tid)); }
      catch(e) { reject(e); }
    };
  });
}

/** 完全基準は原本付き受信txの記録だけ。取得値は送信許可ではない。 */
export async function loadAtomicTestBaseline(sid: string, tid: string) {
  if (!owner(sid) || !id(tid)) return fail();
  return selectAtomicTestBaseline(await get("meta",atomicTestBaselineKey(sid)),sid,tid);
}
