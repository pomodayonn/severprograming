// P0: fake-indexeddbの合成データのみ。実環境のDBには接続しない。
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { openDb, get, getAll, put, putTracked, acknowledgePendingUpdate, readPushSnapshot, replaceStudentData, clearStudentData, type StoreName, type SyncedStore } from "../../src/dao/idb";

const sid = "student-a", other = "student-b";
const at = "2026-11-25T00:00:00.000Z";
const subject = { subjectId: "s1", studentId: sid, subjectName: "端末", createdAt: at, updatedAt: at };
const metaKey = `lastSyncedAt:${sid}`;
const stores: StoreName[] = ["subjects", "learningItems", "prerequisites", "notes", "tests", "materials", "materialContents", "deletions", "meta", "pendingUpdates"];
const incoming = (): Record<SyncedStore, unknown[]> => ({ subjects: [{ ...subject, subjectName: "受信" }], learningItems: [], prerequisites: [], notes: [], tests: [] });
const snapshot = () => Promise.all(stores.map(store => getAll(store)));
const log = (studentId: unknown) => ({ table: "test", key: "deleted-test", studentId, at });
const pending = (studentId: unknown) => ({ studentId, store: "subjects", key: '"s1"', revision: "a".repeat(32) });
const complete = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error("aborted"));
});
beforeEach(async () => {
  const db = await openDb(), tx = db.transaction(stores, "readwrite"), done = complete(tx);
  for (const store of stores) tx.objectStore(store).clear();
  await done;
  await put("subjects", subject);
  await put("learningItems", { itemId: "i1", studentId: sid, subjectId: "s1" });
  await put("materials", { materialId: "m1", itemId: "i1", studentId: sid });
  await put("materialContents", "保持する資料", "m1");
  await put("meta", "old", metaKey);
});
async function assertReplaceBlocked(expected?: Awaited<ReturnType<typeof readPushSnapshot>>) {
  const before = await snapshot();
  expect(await replaceStudentData(sid, incoming(), { [metaKey]: "new" }, expected)).toBe(false);
  expect(await snapshot()).toEqual(before);
  expect(await get("meta", metaKey)).toBe("old");
}
async function assertClearBlocked() {
  const before = await snapshot();
  await expect(clearStudentData(sid)).rejects.toThrow("端末データを保持しました");
  expect(await snapshot()).toEqual(before);
  expect(await get("materialContents", "m1")).toBe("保持する資料");
  expect(await get("meta", metaKey)).toBe("old");
}

describe("P0：未送信記録を残したまま端末を置換・消去しない", () => {
  it("同じ時刻・同じ値でも未送信版があれば条件付き置換を拒否する", async () => {
    await putTracked("subjects", subject);
    await assertReplaceBlocked(await readPushSnapshot(sid));
  });
  it("基準snapshotなしでも自分の未送信版を保護する", async () => {
    await putTracked("subjects", subject);
    await assertReplaceBlocked();
  });
  it("本体がない孤立未送信版も黙って消費しない", async () => {
    await put("pendingUpdates", { ...pending(sid), key: '"missing"' });
    await assertReplaceBlocked();
  });
  it("snapshot取得後に同じ内容で保存した版も保護する", async () => {
    const before = await readPushSnapshot(sid);
    await putTracked("subjects", subject);
    await assertReplaceBlocked(before);
  });
  it("基準snapshotなしでも自分の削除ログを保護する", async () => {
    await put("deletions", log(sid));
    await assertReplaceBlocked();
  });
  it("索引に載らない所有者欠損の削除ログを保護する", async () => {
    await put("deletions", { table: "test", key: "unknown", at });
    await assertReplaceBlocked(await readPushSnapshot(sid));
    await assertClearBlocked();
  });
  it("数値の所有者を持つ異常な未送信記録を保護する", async () => {
    await put("pendingUpdates", pending(123));
    await assertReplaceBlocked();
    await assertClearBlocked();
  });
  it("未送信版があれば端末消去を拒否し資料とmetaも保持する", async () => {
    await putTracked("subjects", subject);
    await assertClearBlocked();
  });
  it("未処理の削除ログがあれば端末消去を拒否する", async () => {
    await put("deletions", log(sid));
    await assertClearBlocked();
  });
  it("無関係な正常別所有者の記録は置換・消去で変更しない", async () => {
    const otherPending = { ...pending(other), key: '"other-subject"' };
    const otherLog = log(other);
    await put("subjects", { ...subject, studentId: other, subjectId: "other-subject" });
    await put("pendingUpdates", otherPending);
    await put("deletions", otherLog);
    expect(await replaceStudentData(sid, incoming(), { [metaKey]: "new" }, await readPushSnapshot(sid))).toBe(true);
    await clearStudentData(sid);
    expect(await getAll("pendingUpdates")).toEqual([otherPending]);
    expect(await getAll("deletions")).toEqual([otherLog]);
    expect(await get("subjects", "other-subject")).toBeDefined();
    expect(await get("subjects", "s1")).toBeUndefined();
  });
  it("合成テストで一致する版を消費した後は通常の置換ができる", async () => {
    const version = await putTracked("subjects", subject);
    expect(await acknowledgePendingUpdate(version)).toBe(true);
    expect(await replaceStudentData(sid, incoming(), { [metaKey]: "new" }, await readPushSnapshot(sid))).toBe(true);
    expect(await get("subjects", "s1")).toEqual(incoming().subjects[0]);
  });
  it("先行する未送信書込txを後続置換と端末消去が見落とさない", async () => {
    const before = await readPushSnapshot(sid);
    const db = await openDb(), tx = db.transaction("pendingUpdates", "readwrite"), done = complete(tx);
    tx.objectStore("pendingUpdates").put(pending(sid));
    const replaced = replaceStudentData(sid, incoming(), { [metaKey]: "new" }, before);
    await done;
    expect(await replaced).toBe(false);
    await assertClearBlocked();
    expect(await get("subjects", "s1")).toEqual(subject);
  });
});
