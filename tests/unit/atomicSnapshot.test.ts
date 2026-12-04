import { describe, expect, it } from "vitest";
import { atomicSnapshotTables, decodeAtomicSnapshot } from "../../src/lib/atomicSnapshot";
const sid = "student-a";
const envelope = () => ({
    version: 1,
    tables: Object.fromEntries(atomicSnapshotTables.map(t => [t, [] as unknown[]])),
});
describe("一括受信RPCのv1応答契約", () =>
{
    it("本人の10表を受理し応答から切り離す", () =>
    {
        const e = envelope();
        e.tables.subject.push({ student_id: sid, subject_id: "s1" });
        const d = decodeAtomicSnapshot(e, sid);
        expect(d.subject).toEqual(e.tables.subject);
        e.tables.subject.length = 0;
        expect(d.subject).toHaveLength(1);
    });
    it("正当な空アカウントは受理する", () => expect(decodeAtomicSnapshot(envelope(), sid)).toEqual(envelope().tables));
    it("未知の版は拒否する", () => expect(() => decodeAtomicSnapshot({ ...envelope(), version: 2 }, sid)).toThrow());
    it("テーブル欠落は拒否する", () =>
    {
        const e = envelope();
        delete e.tables.answer;
        expect(() => decodeAtomicSnapshot(e, sid)).toThrow();
    });
    it("想定外のテーブルを拒否する", () =>
    {
        const e = envelope();
        e.tables.ai_usage = [];
        expect(() => decodeAtomicSnapshot(e, sid)).toThrow();
    });
    it("配列でないテーブルを拒否する", () =>
    {
        const e = envelope();
        expect(() => decodeAtomicSnapshot({ ...e, tables: { ...e.tables, note: {} } }, sid)).toThrow();
    });
    it("他人の行を拒否する", () =>
    {
        const e = envelope();
        e.tables.note_part.push({ student_id: "student-b" });
        expect(() => decodeAtomicSnapshot(e, sid)).toThrow();
    });
    it("所有者欠落や不正な行を拒否する", () =>
    {
        for (const row of [null, [], {}, 1])
        {
            const e = envelope();
            e.tables.word.push(row);
            expect(() => decodeAtomicSnapshot(e, sid)).toThrow();
        }
    });
    it("不明な応答形式と未認証の呼出を拒否する", () =>
    {
        expect(() => decodeAtomicSnapshot([envelope()], sid)).toThrow();
        expect(() => decodeAtomicSnapshot(envelope(), "")).toThrow();
        expect(() => decodeAtomicSnapshot({ ...envelope(), extra: true }, sid)).toThrow();
    });
});
