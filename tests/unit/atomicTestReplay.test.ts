import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { replayStagedAtomicTest, replayStagedAtomicTestExclusive } from "../../src/lib/atomicTestReplay";
import type { Test } from "../../src/beans/Test";
import { openDb, put, get, replaceStudentData, getAll, readTrackedPushSnapshot, acknowledgePendingUpdate, commitTestConflictResolution, commitTestHistoryMerge, planTestHistoryMerge, type PendingUpdate } from "../../src/dao/idb";
import { stageAtomicTestJournal, loadAtomicTestJournal, type AtomicTestJournal } from "../../src/dao/AtomicTestJournal";
import { atomicTestTables } from "../../src/lib/atomicTestCreate";
import { atomicSnapshotTables } from "../../src/lib/atomicSnapshot";
const sid="student-a", other="student-b", at="2026-11-30T00:00:00.123456Z", rev="a".repeat(32);
const fixture=()=>{
  const test={studentId:sid,testId:"t1",itemId:"i1",testType:"ESSAY",questionCount:1,createdAt:at,lastTakenAt:at,updatedAt:at,questions:[{studentId:sid,questionId:"q1",testId:"t1",number:1,questionText:"Q",modelAnswer:"A",explanation:null,updatedAt:at}],attempts:[{studentId:sid,attemptId:"a1",testId:"t1",attemptNo:1,takenAt:at,updatedAt:at,answers:[{studentId:sid,answerId:"r1",attemptId:"a1",questionId:"q1",studentAnswer:"A",correct:null,answeredAt:at,updatedAt:at}]}]};
  const data={subjects:[{studentId:sid,subjectId:"s1",subjectName:"S",createdAt:at,updatedAt:at}],learningItems:[{studentId:sid,itemId:"i1",subjectId:"s1",itemName:"I",createdAt:at,updatedAt:at}],prerequisites:[],notes:[],tests:[test]};
  const tables=Object.fromEntries(atomicSnapshotTables.map(t=>[t,[] as Record<string,unknown>[]]));
  tables.subject.push({student_id:sid,subject_id:"s1",subject_name:"S",created_at:at,updated_at:at});
  tables.learning_item.push({student_id:sid,item_id:"i1",subject_id:"s1",item_name:"I",created_at:at,updated_at:at});
  tables.test.push({student_id:sid,test_id:"t1",item_id:"i1",test_type:"ESSAY",question_count:1,created_at:at,last_taken_at:at,updated_at:at});
  tables.question.push({student_id:sid,question_id:"q1",test_id:"t1",number:1,question_text:"Q",model_answer:"A",explanation:null,updated_at:at});
  tables.attempt.push({student_id:sid,attempt_id:"a1",test_id:"t1",attempt_no:1,taken_at:at,updated_at:at});
  tables.answer.push({student_id:sid,answer_id:"r1",attempt_id:"a1",question_id:"q1",student_answer:"A",correct:null,answered_at:at,updated_at:at});
  return {data,raw:{version:1,tables}};
};
const pending: PendingUpdate={studentId:sid,store:"tests",key:JSON.stringify("t1"),revision:rev};
const mk=`atomicTestJournal:v1:${JSON.stringify([sid,"t1"])}`;
const nextAt="2026-11-30T00:00:01.123457+00:00";
const payload=(f:ReturnType<typeof fixture>)=>({version:1,tables:Object.fromEntries(atomicTestTables.map(t=>[t,f.raw.tables[t].map(({student_id:_,updated_at:__,...r})=>r)]))});
const receipt=(r:AtomicTestJournal)=>({version:1,operationId:r.operation.request.operationId,kind:r.operation.request.kind,testId:r.testId,status:r.operation.request.kind==="create"?"created":"updated"});
const remote=()=>{const f=fixture();for(const t of atomicTestTables)for(const r of f.raw.tables[t])r.updated_at=nextAt;const t=f.data.tests[0];t.updatedAt=nextAt;t.questions[0].updatedAt=nextAt;t.attempts[0].updatedAt=nextAt;t.attempts[0].answers[0].updatedAt=nextAt;return f;};
const create=async()=>{const f=fixture(), initial=fixture();initial.data.tests=[];for(const t of atomicTestTables)initial.raw.tables[t]=[];expect(await replaceStudentData(sid,initial.data,{},undefined,initial.raw)).toBe(true);await put("tests",f.data.tests[0]);await put("pendingUpdates",pending);return stageAtomicTestJournal(sid,rev,"create",payload(f));};
const snapshot=()=>Promise.all([getAll("tests"),getAll("pendingUpdates"),getAll("meta"),getAll("deletions")]);
const stores=["subjects","learningItems","prerequisites","notes","tests","materials","materialContents","deletions","pendingUpdates","meta"] as const;
beforeEach(async()=>{const db=await openDb(),tx=db.transaction([...stores],"readwrite");const done=new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});for(const s of stores)tx.objectStore(s).clear();await done;});
const adapter=(r:AtomicTestJournal)=>{
  const f=remote();
  return {getSession:vi.fn(async():Promise<{studentId:string;sessionId:string}|null>=>({studentId:sid,sessionId:"session-a"})),send:vi.fn(async(_request:unknown):Promise<unknown>=>receipt(r)),readVerifiedSnapshot:vi.fn(async()=>({raw:f.raw,tests:f.data.tests}))};
};
async function captured(){
  const f=fixture();expect(await replaceStudentData(sid,f.data)).toBe(true);
  await put("pendingUpdates",pending);const before=await readTrackedPushSnapshot(sid);
  const r=await stageAtomicTestJournal(sid,rev,"create",payload(f));
  return {f,before,r};
}
const versions=atomicTestTables.map((table,i)=>({table,id:["t1","q1","a1","r1"][i],version:nextAt}));

describe("共通排他つき再送試作",()=>{
  it("ロック非対応では保存済み操作を送信しない",async()=>{const r=await create(),t=adapter(r);vi.stubGlobal("navigator",{});try{await expect(replayStagedAtomicTestExclusive(sid,"t1",t)).rejects.toThrow("利用できません");expect(t.send).not.toHaveBeenCalled();expect(await loadAtomicTestJournal(sid,"t1")).toEqual(r);}finally{vi.unstubAllGlobals();}});
  it("ロックを確保してから再送しack完了まで保持する",async()=>{const r=await create(),t=adapter(r);let held=false;const request=vi.fn(async(name:string,_options:unknown,cb:(lock:{name:string;mode:string})=>Promise<unknown>)=>{held=true;try{return await cb({name,mode:"exclusive"});}finally{held=false;}});vi.stubGlobal("navigator",{locks:{request}});t.send.mockImplementation(async()=>{expect(held).toBe(true);return receipt(r);});try{expect(await replayStagedAtomicTestExclusive(sid,"t1",t)).toBe("acknowledged");expect(await loadAtomicTestJournal(sid,"t1")).toBeUndefined();expect(request).toHaveBeenCalledOnce();expect(held).toBe(false);}finally{vi.unstubAllGlobals();}});
});

describe("旧経路の保護と保存済み操作の再送接続（未接続）",()=>{
  it("操作記録がなければ旧スナップショットを取得できる",async()=>{expect((await readTrackedPushSnapshot(sid)).tests).toEqual([]);});
  it("本人の操作記録があれば旧スナップショットを拒否する",async()=>{await create();await expect(readTrackedPushSnapshot(sid)).rejects.toThrow("未確定");});
  it("正常な他所有者の記録では本人の旧スナップショットを妨げない",async()=>{await create();expect((await readTrackedPushSnapshot(other)).pendingUpdates).toEqual([]);});
  it("破損キーでは旧スナップショットを拒否する",async()=>{await put("meta",{},"atomicTestJournal:v1:broken");await expect(readTrackedPushSnapshot(sid)).rejects.toThrow();});
  it("旧汎用ackでは本人の未確定操作のpendingを消さない",async()=>{await create();const before=await snapshot();expect(await acknowledgePendingUpdate(pending)).toBe(false);expect(await snapshot()).toEqual(before);});
  it("旧テスト専用ackでも操作記録・基準・pendingを変更しない",async()=>{await create();const before=await snapshot();expect(await acknowledgePendingUpdate(pending,undefined,undefined,{local:fixture().data.tests[0],bases:[],versions})).toBe(false);expect(await snapshot()).toEqual(before);});
  it("操作登録前に取得した本文競合も確定txで拒否する",async()=>{const {before}=await captured();const state=await snapshot();expect(await commitTestConflictResolution(pending,before,versions,[{table:"question",id:"q1",field:"questionText",mine:"Q",theirs:"remote"}],"theirs")).toBe(false);expect(await snapshot()).toEqual(state);});
  it("操作登録前に取得した受験履歴統合も確定txで拒否する",async()=>{const {f,before}=await captured();const local=f.data.tests[0] as unknown as Test;const remote=structuredClone(local);const a=structuredClone(remote.attempts[0]);a.attemptId="a2";a.attemptNo=2;a.takenAt=nextAt;a.answers[0].attemptId="a2";a.answers[0].answerId="r2";a.answers[0].answeredAt=nextAt;remote.attempts.push(a);remote.lastTakenAt=nextAt;expect(planTestHistoryMerge(sid,local,remote,before.testSyncBases)).not.toBeNull();const state=await snapshot();expect(await commitTestHistoryMerge(pending,before,remote)).toBe(false);expect(await snapshot()).toEqual(state);});
  it("保存済みの同じ要求だけを送りreceipt取得後の原本で確定する",async()=>{const r=await create(),t=adapter(r);expect(await replayStagedAtomicTest(sid,"t1",t)).toBe("acknowledged");expect(t.send).toHaveBeenCalledTimes(1);expect(t.send).toHaveBeenCalledWith(r.operation.request);expect(t.send.mock.invocationCallOrder[0]).toBeLessThan(t.readVerifiedSnapshot.mock.invocationCallOrder[0]);expect(await loadAtomicTestJournal(sid,"t1")).toBeUndefined();});
  it("通信エラー後も記録を保持し同じ操作IDで再送する",async()=>{const r=await create(),t=adapter(r);t.send.mockRejectedValueOnce(new Error("network"));await expect(replayStagedAtomicTest(sid,"t1",t)).rejects.toThrow("network");expect(await loadAtomicTestJournal(sid,"t1")).toEqual(r);expect(await replayStagedAtomicTest(sid,"t1",t)).toBe("acknowledged");expect(t.send.mock.calls).toEqual([[r.operation.request],[r.operation.request]]);});
  it("誤ったreceiptでは遠隔再取得もackも行わない",async()=>{const r=await create(),t=adapter(r);t.send.mockResolvedValueOnce({...receipt(r),operationId:"f".repeat(32)});await expect(replayStagedAtomicTest(sid,"t1",t)).rejects.toThrow();expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();expect(await loadAtomicTestJournal(sid,"t1")).toEqual(r);});
  it("送信中に同一学生のログイン世代が変われば確定しない",async()=>{const r=await create(),t=adapter(r);t.getSession.mockResolvedValueOnce({studentId:sid,sessionId:"session-a"}).mockResolvedValueOnce({studentId:sid,sessionId:"session-a"}).mockResolvedValueOnce({studentId:sid,sessionId:"session-b"});expect(await replayStagedAtomicTest(sid,"t1",t)).toBe(false);expect(t.readVerifiedSnapshot).not.toHaveBeenCalled();expect(await loadAtomicTestJournal(sid,"t1")).toEqual(r);});
  it("遠隔再取得中の別所有者への切替では確定しない",async()=>{const r=await create(),t=adapter(r);for(let i=0;i<3;i++)t.getSession.mockResolvedValueOnce({studentId:sid,sessionId:"session-a"});t.getSession.mockResolvedValueOnce({studentId:other,sessionId:"session-b"});expect(await replayStagedAtomicTest(sid,"t1",t)).toBe(false);expect(await loadAtomicTestJournal(sid,"t1")).toEqual(r);});
  it("操作記録がない場合は新規IDを作らず通信しない",async()=>{const t=adapter({} as AtomicTestJournal);expect(await replayStagedAtomicTest(sid,"t1",t)).toBe(false);expect(t.send).not.toHaveBeenCalled();});
});
