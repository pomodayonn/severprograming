// IndexedDB（ブラウザの中のデータベース）を使うための共通部分。dao/ の各クラスがここを使う
// 担当s
//
// 入れ物（オブジェクトストア）
//   subjects・learningItems・prerequisites・notes（部品と単語ごと）・tests（問題・受験・解答ごと）：Neon と同期する
//   materials（資料の情報）・materialContents（資料の中身）：端末だけ。同期しない
//   deletions：Neon にまだ伝えていない削除（SyncManager.pushChanges で送る）
//   meta：前回同期した日時・前回受け取った日時（11/23）など
import type { Material } from "../beans/Material";
import type { LearningItem } from "../beans/LearningItem";
import type { Prerequisite } from "../beans/Prerequisite";
import type { Link } from "../lib/logic";
import type { Test } from "../beans/Test";
import type { Subject } from "../beans/Subject";
import type { Note } from "../beans/Note";
import {
    atomicTestBaselineKey,
    atomicTestBaselinePrefix,
    collectAtomicTestBaselines,
    type AtomicTestBaselines,
} from "../lib/atomicTestBaseline";
// 前に使っていた "runndesu" という名前のデータベースは、services/db.ts の removeOldData() が消している
export const DB_NAME = "runndesu-data";
const DB_VERSION = 3; // SYNC-07f-a1: 未送信管理ストアの追加（開発ブランチのみ）

export type StoreName =
    | "subjects"
    | "learningItems"
    | "prerequisites"
    | "notes"
    | "tests"
    | "materials"
    | "materialContents"
    | "deletions"
    | "meta"
    | "pendingUpdates";

let opening: Promise<IDBDatabase> | null = null;

/** データベースを開く（初めてのときは入れ物を作る） */
export function openDb(): Promise<IDBDatabase>
{
    if (opening)
    {
        return opening;
    }
    opening = new Promise((resolve, reject) =>
    {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () =>
        {
            const db = req.result;
            // まだない入れ物だけ作る（途中まで作られたデータベースでも直せるように）
            const make = (name: StoreName, opts?: IDBObjectStoreParameters, idx: [string, boolean?][] = []) =>
            {
                if (db.objectStoreNames.contains(name))
                {
                    return;
                }
                const os = db.createObjectStore(name, opts);
                idx.forEach(([k, unique]) => os.createIndex(k, k, { unique: !!unique }));
            };
            make("subjects", { keyPath: "subjectId" }, [["studentId"]]);
            make("learningItems", { keyPath: "itemId" }, [["subjectId"], ["studentId"]]);
            make("prerequisites", { keyPath: ["itemId", "prereqItemId"] }, [["itemId"], ["studentId"]]);
            make("notes", { keyPath: "noteId" }, [["itemId", true], ["studentId"]]);
            make("tests", { keyPath: "testId" }, [["itemId"], ["studentId"]]);
            make("materials", { keyPath: "materialId" }, [["itemId"]]);
            make("materialContents"); // キーは資料ID、値は文字列か Blob
            make("deletions", { keyPath: ["table", "key"] }, [["studentId"]]);
            make("meta"); // キーは "lastSyncedAt:学生ID" など
            // 既存行は変更しない。空の未送信記録は旧行の送達証明ではない。
            make("pendingUpdates", { keyPath: ["studentId", "store", "key"] }, [["studentId"]]);
        };
        req.onsuccess = () =>
        {
            const db = req.result;
            // ほかのタブで新しい版に上げるとき・データベースを消すときは、閉じて次回開き直す
            db.onversionchange = () =>
            {
                db.close();
                opening = null;
            };
            db.onclose = () =>
            {
                opening = null;
            };
            resolve(db);
        };
        req.onerror = () =>
        {
            opening = null;
            reject(req.error);
        };
    });
    return opening;
}

const wrap = <T>(req: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) =>
    {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
const done = (tx: IDBTransaction) =>
    new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });

/** 1件読む */
export async function get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined>
{
    const db = await openDb();
    return wrap(db.transaction(store).objectStore(store).get(key)) as Promise<T | undefined>;
}
/** 索引（index）で探す */
export async function getAllBy<T>(store: StoreName, index: string, value: IDBValidKey): Promise<T[]>
{
    const db = await openDb();
    return wrap(db.transaction(store).objectStore(store).index(index).getAll(value)) as Promise<T[]>;
}
/** 全部読む */
export async function getAll<T>(store: StoreName): Promise<T[]>
{
    const db = await openDb();
    return wrap(db.transaction(store).objectStore(store).getAll()) as Promise<T[]>;
}
/** SYNC-07b: 送信に使う6ストアの読み取り結果。 */
export interface PushSnapshot {
    subjects: Subject[];
    learningItems: LearningItem[];
    prerequisites: Prerequisite[];
    notes: Note[];
    tests: Test[];
    deletions: Deletion[];
}

/** 同じreadonlyトランザクションで全ストアを読み、完了後に返す。
 * HTTP通信はトランザクションの外で行う。差分抽出と参照検証は呼出側で行う。
 */
export async function readPushSnapshot(studentId: string): Promise<PushSnapshot>
{
    const db = await openDb();
    const stores: StoreName[] = ["subjects", "learningItems", "prerequisites", "notes", "tests", "deletions"];
    const tx = db.transaction(stores, "readonly");
    const read = <T>(store: StoreName): Promise<T[]> => wrap(tx.objectStore(store).getAll());
    // すべてのリクエストをawait前に登録する。
    const [subjects, learningItems, prerequisites, notes, tests, deletions] = await Promise.all([
        read<Subject>("subjects"),
        read<LearningItem>("learningItems"),
        read<Prerequisite>("prerequisites"),
        read<Note>("notes"),
        read<Test>("tests"),
        wrap(tx.objectStore("deletions").index("studentId").getAll(studentId)) as Promise<Deletion[]>,
        done(tx),
    ]);
    return { subjects, learningItems, prerequisites, notes, tests, deletions };
}

/** SYNC-07f-b1: 送信候補と未送信版を同じスナップショットで取得する。 */
export interface TrackedPushSnapshot extends PushSnapshot {
    pendingUpdates: PendingUpdate[];
}

/** SYNC-07f-b2b2a: 所有者・索引外の削除ログも同じtxで取得する。 */
export interface DeletionAwarePushSnapshot extends TrackedPushSnapshot {
    // 不正な旧ログも取得するため、後段で実行時に検証する。
    allDeletions: unknown[];
    // 送信する本体・未送信版と同じ読取txの遠隔基準版。
    rootSyncBases?: { subjects: unknown; learningItems: unknown };
    testSyncBases?: unknown;
}

/** 新しい送信経路用の読取専用API。現行の同期・最新化はまだ切り替えない。 */
export async function readTrackedPushSnapshot(studentId: string): Promise<DeletionAwarePushSnapshot>
{
    if (typeof studentId !== "string" || !studentId.trim())
    {
        throw new Error("送信対象の所有者を確認できません");
    }
    const db = await openDb();
    const stores: StoreName[] = [
        "subjects",
        "learningItems",
        "prerequisites",
        "notes",
        "tests",
        "deletions",
        "pendingUpdates",
        "meta",
    ];
    const tx = db.transaction(stores, "readonly");
    const completed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("送信スナップショットの取得に失敗しました"));
    });
    const read = <T>(store: StoreName): Promise<T[]> => wrap(tx.objectStore(store).getAll());
    // ルート行と全削除ログは全件、従来のログと未送信版は指定学生の索引から取得する。
    // 時刻・版・孤立記録による選別はここでは行わない。
    const journals = atomicJournalReads(tx);
    const [
        subjects,
        learningItems,
        prerequisites,
        notes,
        tests,
        deletions,
        allDeletions,
        pendingUpdates,
        subjectBases,
        itemBases,
        testBases,
    ] = await Promise.all([
        read<Subject>("subjects"),
        read<LearningItem>("learningItems"),
        read<Prerequisite>("prerequisites"),
        read<Note>("notes"),
        read<Test>("tests"),
        wrap(tx.objectStore("deletions").index("studentId").getAll(studentId)) as Promise<Deletion[]>,
        read<unknown>("deletions"),
        wrap(tx.objectStore("pendingUpdates").index("studentId").getAll(studentId)) as Promise<PendingUpdate[]>,
        wrap(tx.objectStore("meta").get(rootSyncBasesKey(studentId, "subjects"))) as Promise<unknown>,
        wrap(tx.objectStore("meta").get(rootSyncBasesKey(studentId, "learningItems"))) as Promise<unknown>,
        wrap(tx.objectStore("meta").get(testSyncBasesKey(studentId))) as Promise<unknown>,
        wrap(journals.keys),
        wrap(journals.values),
        completed,
    ]);
    // 旧送信経路・競合確認は未確定操作と混在させない。同一読取txの結果を使用する。
    if (!atomicJournalAllows(journals, studentId))
    {
        throw new Error("未確定の一括保存操作があるため従来の同期を保留しました");
    }
    return {
        subjects,
        learningItems,
        prerequisites,
        notes,
        tests,
        deletions,
        pendingUpdates,
        allDeletions,
        rootSyncBases: { subjects: subjectBases, learningItems: itemBases },
        testSyncBases: testBases,
    };
}

/** 保存する（同じキーがあれば上書き）。key は keyPath がない入れ物だけで使う */
export async function put(store: StoreName, value: unknown, key?: IDBValidKey): Promise<void>
{
    const db = await openDb();
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(structuredClone(value), key);
    return done(tx);
}
/** まとめて保存する */
export async function putMany(store: StoreName, values: unknown[]): Promise<void>
{
    if (!values.length)
    {
        return;
    }
    const db = await openDb();
    const tx = db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    values.forEach(v => os.put(structuredClone(v)));
    return done(tx);
}
/** 同期管理用meta専用。同期行・削除ログ・資料は専用の原子化処理を使う。 */
export async function del(store: "meta", key: IDBValidKey | IDBKeyRange): Promise<void>
{
    if (store !== "meta")
    {
        throw new Error("meta以外の直接削除はできません");
    }
    const db = await openDb();

    const tx = db.transaction(store, "readwrite");

    tx.objectStore(store).delete(key);

    await done(tx);
}
/**
 * 資料情報とファイル本体を同時に保存する。
 * 所有者は端末に保存されている学習項目から取得する。
 */
export async function putMaterialWithContent(material: Material, content: Blob | string): Promise<void>
{
    const db = await openDb();

    const tx = db.transaction(["learningItems", "materials", "materialContents"], "readwrite");

    let missingOwner = false;

    const req = tx.objectStore("learningItems").get(material.itemId);

    req.onsuccess = () =>
    {
        const item = req.result as { studentId: string } | undefined;

        if (!item?.studentId)
        {
            missingOwner = true;
            tx.abort();
            return;
        }

        tx.objectStore("materials").put(
            structuredClone({
                ...material,
                studentId: item.studentId,
            }),
        );

        tx.objectStore("materialContents").put(structuredClone(content), material.materialId);
    };

    try
    {
        await done(tx);
    }
    catch (e)
    {
        if (missingOwner)
        {
            throw new Error("資料の学習項目または所有者が見つかりません");
        }

        throw e;
    }
}

/** 資料情報とファイル本体を同時に削除する */
export async function deleteMaterialWithContent(materialId: string): Promise<void>
{
    const db = await openDb();

    const tx = db.transaction(["materials", "materialContents"], "readwrite");

    tx.objectStore("materials").delete(materialId);

    tx.objectStore("materialContents").delete(materialId);

    await done(tx);
}

/**
 * 文字起こしの内容と資料情報を同時に更新する。
 * 読み込み・存在確認・更新を同一トランザクションで行う。
 */
export async function updateMaterialText(materialId: string, text: string): Promise<void>
{
    const db = await openDb();

    const tx = db.transaction(["materials", "materialContents"], "readwrite");

    const materials = tx.objectStore("materials");
    const contents = tx.objectStore("materialContents");

    let failure: unknown;

    const req = materials.get(materialId);

    req.onsuccess = () =>
    {
        try
        {
            const material = req.result as Material | undefined;

            if (!material)
            {
                throw new Error("資料が見つかりません");
            }

            if (material.fileType !== "text" && material.fileType !== "transcript")
            {
                throw new Error("直せるのは文字起こしだけです");
            }

            materials.put({
                ...material,
                fileSize: new Blob([text]).size,
            });

            contents.put(text, materialId);
        }
        catch (e)
        {
            failure = e;
            tx.abort();
        }
    };

    try
    {
        await done(tx);
    }
    catch (e)
    {
        throw failure ?? e ?? new Error("資料の更新に失敗しました");
    }
}

/**
 * この端末にある、その学生のデータを全部消す（ログアウトのときに「この端末のデータも消す」を選んだとき。11/21）
 * ・科目・学習項目・前提項目・ノート・テスト・まだ送っていない削除の記録・前回同期した日時
 * ・資料と中身（学生IDで所有者を判定する。
 *   旧形式の資料は学習項目から所有者を確認する）
 * ほかの学生のデータは消さない。Neon（アカウント）のデータも消さない（次にログインすれば受け取れる）
 */
export async function clearStudentData(studentId: string): Promise<void>
{
    const db = await openDb();

    const stores = ["subjects", "learningItems", "prerequisites", "notes", "tests", "deletions"] as const;

    const tx = db.transaction([...stores, "materials", "materialContents", "meta", "pendingUpdates"], "readwrite");

    // 確認と削除を同一readwrite txに閉じ込める。送信成功の申告やforceだけでは消さない。
    let applied = false;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("端末データの削除に失敗しました"));
    });
    const apply = () =>
    {
        applied = true;
        // 学習項目を消す前に、その学生の項目IDを取得する。
        const itemReq = tx.objectStore("learningItems").index("studentId").getAllKeys(studentId);

        itemReq.onsuccess = () =>
        {
            const itemIds = new Set(itemReq.result);

            const materials = tx.objectStore("materials");

            const contents = tx.objectStore("materialContents");

            const req = materials.getAll();

            req.onsuccess = () =>
            {
                for (const m of req.result as Material[])
                {
                    // 新しい資料は学生IDで判定する。
                    // 旧形式は親の学習項目から所有者を判定する。
                    const owned = m.studentId === studentId || (!m.studentId && itemIds.has(m.itemId));

                    if (!owned)
                    {
                        continue;
                    }

                    materials.delete(m.materialId);
                    contents.delete(m.materialId);
                }
            };
        };

        // その学生の同期データを削除する。
        for (const store of stores)
        {
            const os = tx.objectStore(store);

            const req = os.index("studentId").getAllKeys(studentId);

            req.onsuccess = () =>
            {
                for (const key of req.result)
                {
                    os.delete(key);
                }
            };
        }

        const meta = tx.objectStore("meta");

        meta.delete(`lastSyncedAt:${studentId}`);
        meta.delete(`lastPulledAt:${studentId}`);
        meta.delete(`noteBases:${studentId}`);
        meta.delete(`noteConflicts:${studentId}`);
        meta.delete(`verifiedSnapshot:${studentId}`);
        meta.delete(testSyncBasesKey(studentId));
        meta.delete(atomicTestBaselineKey(studentId));
        for (const store of ["subjects", "learningItems"] as const)
        {
            meta.delete(rootSyncBasesKey(studentId, store));
        }
    };
    checkUnresolvedSync(tx, studentId, (allowed) =>
    {
        if (allowed)
        {
            checkVerifiedHistory(tx, studentId, Object.keys(pendingKeyPaths) as SyncedStore[], undefined, (ok) =>
            {
                if (ok)
                {
                    apply();
                }
            });
        }
    });
    await committed;
    if (!applied)
    {
        throw new Error("未送信記録または送達を確認できないデータが残っているため、端末データを保持しました");
    }
}

// 未確定操作の所有者を同じtxのmetaで確認する。破損したキーや所有者不一致は全員について保留する。
// 本人の操作は対象テストにかかわらず破壊的操作を保留する（解決APIができるまでの安全側の方針）。
/** @internal 初回登録txでも同じ記録範囲を検査する。 */
export function atomicJournalReads(tx: IDBTransaction)
{
    const range = IDBKeyRange.bound("atomicTestJournal:v1:", "atomicTestJournal:v1;", false, true);
    const meta = tx.objectStore("meta");
    return { keys: meta.getAllKeys(range), values: meta.getAll(range) };
}
/** @internal 初回登録・旧経路の共通ガード。 */
export function atomicJournalAllows(reads: ReturnType<typeof atomicJournalReads>, sid: string): boolean
{
    try
    {
        const keys = reads.keys.result,
            values = reads.values.result;
        if (typeof sid !== "string" || !sid.trim() || keys.length !== values.length)
        {
            return false;
        }
        for (let i = 0; i < keys.length; i++)
        {
            const k = keys[i],
                raw = values[i];
            if (typeof k !== "string" || !k.startsWith("atomicTestJournal:v1:"))
            {
                return false;
            }
            const pair: unknown = JSON.parse(k.slice("atomicTestJournal:v1:".length));
            if (
                !Array.isArray(pair) ||
                pair.length !== 2 ||
                typeof pair[0] !== "string" ||
                !pair[0].trim() ||
                typeof pair[1] !== "string" ||
                !/^[A-Za-z0-9_-]{1,128}$/.test(pair[1]) ||
                k !== "atomicTestJournal:v1:" + JSON.stringify(pair)
            )
            {
                return false;
            }
            if (pair[0] === sid)
            {
                return false;
            }
            if (
                !raw ||
                typeof raw !== "object" ||
                raw.studentId !== pair[0] ||
                raw.testId !== pair[1] ||
                typeof raw.pendingRevision !== "string" ||
                !/^[a-f0-9]{32}$/.test(raw.pendingRevision) ||
                raw.operation?.studentId !== pair[0]
            )
            {
                return false;
            }
        }
        return true;
    }
    catch
    {
        return false;
    }
}

/** P0: 所有者索引で見えない異常記録も確認し、同じtx内で破壊的な端末操作を保留する。 */
function checkUnresolvedSync(tx: IDBTransaction, studentId: string, checked: (allowed: boolean) => void): void
{
    let remaining = 4;
    let allowed = typeof studentId === "string" && !!studentId.trim();
    const journals = atomicJournalReads(tx);
    const complete = () =>
    {
        if (--remaining === 0)
        {
            checked(allowed && atomicJournalAllows(journals, studentId));
        }
    };
    journals.keys.onsuccess = journals.values.onsuccess = complete;
    for (const name of ["pendingUpdates", "deletions"] as const)
    {
        const req = tx.objectStore(name).getAll();
        req.onsuccess = () =>
        {
            // 所有者不明の記録は誰の未送信データか証明できない。補正も消費もしない。
            if (
                req.result.some((row: unknown) =>
                {
                    const owner = row && typeof row === "object" ? (row as Record<string, unknown>).studentId : undefined;
                    return typeof owner !== "string" || !owner.trim() || owner === studentId;
                })
            )
            {
                allowed = false;
            }
            complete();
        };
    }
}

/** replaceStudentData で入れ替える入れ物（学生IDの索引があり、Neon と同期するもの） */
export type SyncedStore = "subjects" | "learningItems" | "prerequisites" | "notes" | "tests";

/** SYNC-07c: 保存済みBeanの値を比較する。日時だけでなく入れ子の内容も比較する。
 * IndexedDBから取得する配列・プレーンオブジェクト・プリミティブを対象とする。
 * 想定外のオブジェクト形式は同一扱いせず、安全側に倒す。
 */
function sameStoredValue(a: unknown, b: unknown, comparePayload = false): boolean
{
    if (Object.is(a, b))
    {
        return true;
    }
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object")
    {
        return false;
    }
    if (Array.isArray(a) !== Array.isArray(b))
    {
        return false;
    }
    if (Array.isArray(a) && Array.isArray(b))
    {
        if (a.length !== b.length)
        {
            return false;
        }
    }
    else if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype)
    {
        return false;
    }
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    // 受信内容照合だけで、図形のshape/textの互換表現を同一視する。
    // 任意の本文や異なる形は除外しない。厳密な端末版照合は変更しない。
    const shapeKind = (p: Record<string, unknown>): string | undefined =>
    {
        if (
            p.partType !== "SHAPE" ||
            typeof p.partId !== "string" ||
            ![null, "rect", "ellipse"].includes(p.shape as null | string) ||
            !["", "rect", "ellipse"].includes(p.text as string)
        )
        {
            return undefined;
        }
        return p.shape === "rect" || p.shape === "ellipse" ? p.shape : p.text === "ellipse" ? "ellipse" : "rect";
    };
    const kind = comparePayload ? shapeKind(left) : undefined;
    const sameShape = kind !== undefined && kind === shapeKind(right);
    const keys = Object.keys(left);
    return (
        keys.length === Object.keys(right).length &&
        keys.every(
            k =>
                Object.prototype.hasOwnProperty.call(right, k) &&
                ((sameShape && (k === "shape" || k === "text")) ||
                    (comparePayload && sameServerField(k, left[k], right[k])) ||
                    sameStoredValue(left[k], right[k], comparePayload)),
        )
    );
}

/** サーバーが生成する更新時刻と、同じUTC時刻の表記差だけを内容照合で除外する。 */
function sameServerField(key: string, a: unknown, b: unknown): boolean
{
    if (typeof a !== "string" || typeof b !== "string")
    {
        return false;
    }
    if (key === "updatedAt")
    {
        return true;
    }
    if (!["createdAt", "lastSavedAt", "lastTakenAt", "takenAt", "answeredAt"].includes(key))
    {
        return false;
    }
    const utc = (v: string): string | undefined =>
    {
        const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/.exec(v);
        return m && Number.isFinite(Date.parse(v)) ? m[1] + "." + (m[2] ?? "").replace(/0+$/, "") : undefined;
    };
    const left = utc(a),
        right = utc(b);
    return left !== undefined && left === right;
}

/** P0: 未送信記録が空でも旧行を送達済みとみなさない。前回受信した値または今回の受信内容と照合する。 */
function checkVerifiedHistory(
    tx: IDBTransaction,
    studentId: string,
    stores: readonly SyncedStore[],
    incoming: Partial<Record<SyncedStore, unknown[]>> | undefined,
    checked: (allowed: boolean) => void,
): void
{
    const baseline = tx.objectStore("meta").get(`verifiedSnapshot:${studentId}`);
    const current = stores.map(store => ({ store, request: tx.objectStore(store).index("studentId").getAll(studentId) }));
    let remaining = current.length + 1;
    const complete = () =>
    {
        if (--remaining !== 0)
        {
            return;
        }
        let allowed = false;
        try
        {
            const proof = baseline.result as Partial<Record<SyncedStore, unknown[]>> | undefined;
            allowed = current.every(({ store, request }) =>
            {
                const previous = proof?.[store];
                const received = incoming?.[store];
                if (previous !== undefined && !Array.isArray(previous))
                {
                    return false;
                }
                return request.result.every(
                    (row: unknown) =>
                        (previous ?? []).some(v => sameStoredValue(row, v)) ||
                        (received ?? []).some(v => sameStoredValue(row, v, true)),
                );
            });
        }
        catch
        {
            /* 不明な旧データの形式は送達証明に使わない。 */
        }
        checked(allowed);
    };
    baseline.onsuccess = complete;
    for (const { request } of current)
    {
        request.onsuccess = complete;
    }
}

/**
 * その学生の同期データを、受け取った内容にまるごと入れ替える（11/23）。
 * 「古い分を消す」「新しい分を入れる」「同期した時刻を書く」を1つのトランザクションでするので、
 * 途中でタブを閉じたりエラーになったりしても、全部入れ替わるか、何も変わらないかのどちらかになる
 * （Java の JDBC で setAutoCommit(false) → 最後に commit、失敗したら rollback するのと同じ考え方）
 * @param meta 同じトランザクションで meta に書く値（キー → 値）。前回同期した日時など
 * @param expected 最新化開始時の端末データ。指定時は変更・未送信削除がない場合だけ置換する。
 * @returns 置換が完了した場合はtrue、端末側に変更があれば何も書かずfalse。
 */
export async function replaceStudentData(
    studentId: string,
    data: Record<SyncedStore, unknown[]>,
    meta: Record<string, unknown> = {},
    expected?: PushSnapshot,
    atomicTestSnapshot?: unknown,
): Promise<boolean>
{
    // 呼出側の変更が照合と書込みの間に入らないよう、受信値を固定する。
    data = structuredClone(data);
    meta = structuredClone(meta);
    expected = structuredClone(expected);
    if (Object.keys(meta).some(k => k.startsWith("atomicTestJournal:v1:") || k.startsWith(atomicTestBaselinePrefix)))
    {
        return false;
    }
    const stores = Object.keys(data) as SyncedStore[];
    // 呼出側は認証済みRPCの原本を渡す。旧GETや端末データから基準を推定しない。
    let completeTestBases: AtomicTestBaselines | undefined;
    if (atomicTestSnapshot !== undefined)
    {
        if (!stores.includes("tests"))
        {
            return false;
        }
        try
        {
            completeTestBases = collectAtomicTestBaselines(studentId, structuredClone(atomicTestSnapshot), data.tests);
        }
        catch
        {
            return false;
        }
    }
    const verified: Partial<Record<SyncedStore, unknown[]>> = {};
    const conflicts = meta[`noteConflicts:${studentId}`];
    if (conflicts !== undefined && (!Array.isArray(conflicts) || !conflicts.every(id => typeof id === "string")))
    {
        return false;
    }
    const conflicted = new Set<string>((conflicts as string[] | undefined) ?? []);
    for (const store of stores)
    {
        if (!Object.prototype.hasOwnProperty.call(pendingKeyPaths, store) || !Array.isArray(data[store]))
        {
            return false;
        }
        if (
            data[store].some(
                row => !row || typeof row !== "object" || (row as Record<string, unknown>).studentId !== studentId,
            )
        )
        {
            return false;
        }
        // 競合で端末から戻したノートを遠隔送達の証拠にしない。
        verified[store] =
            store === "notes" ? data[store].filter(row => !conflicted.has((row as Note).noteId)) : data[store];
    }

    const db = await openDb();

    const tx = db.transaction([...stores, "materials", "meta", "deletions", "pendingUpdates"], "readwrite");

    let applied = false;
    const apply = () =>
    {
        for (const store of stores)
        {
            const os = tx.objectStore(store);

            const req = os.index("studentId").getAllKeys(studentId);

            req.onsuccess = () =>
            {
                if (store === "learningItems")
                {
                    // 親の学習項目が消える前に、
                    // 旧形式の資料へ所有者情報を補完する。
                    const oldItemIds = new Set(req.result);

                    const materials = tx.objectStore("materials");

                    const materialReq = materials.getAll();

                    materialReq.onsuccess = () =>
                    {
                        for (const m of materialReq.result as Material[])
                        {
                            if (!m.studentId && oldItemIds.has(m.itemId))
                            {
                                materials.put({
                                    ...m,
                                    studentId,
                                });
                            }
                        }
                    };
                }

                // その学生の同期データを入れ替える。
                for (const key of req.result)
                {
                    os.delete(key);
                }

                for (const v of data[store])
                {
                    // 自分の旧行だけを削除済み。残存キー・unique索引の衝突は全体をabortする。
                    os.add(structuredClone(v));
                }
            };
        }

        const ms = tx.objectStore("meta");

        for (const [k, v] of Object.entries(meta))
        {
            ms.put(v, k);
        }
        // 受信データと送達確認用の値を同じtxで保存する。旧行から勝手に基準を作らない。
        ms.put(verified, `verifiedSnapshot:${studentId}`);
        if (stores.includes("tests"))
        {
            ms.put(receivedTestSyncBases(studentId, verified.tests ?? []), testSyncBasesKey(studentId));
            if (completeTestBases)
            {
                ms.put(completeTestBases, atomicTestBaselineKey(studentId));
            }
            else
            {
                ms.delete(atomicTestBaselineKey(studentId));
            }
        }
        // 基準版は今回受信した遠隔行からのみ作る。端末の編集日時や旧行から推定しない。
        for (const store of ["subjects", "learningItems"] as const)
        {
            if (stores.includes(store))
            {
                ms.put(receivedRootSyncBases(store, verified[store] ?? []), rootSyncBasesKey(studentId, store));
            }
        }
        applied = true;
    };

    if (expected)
    {
    // 全照合を終えるまで書き込み要求を発行しない。
    // 比較と置換を同じreadwrite txに入れて、比較直後の編集との競合も防ぐ。
        let remaining = stores.length + 2;
        let matches = true;
        const checked = (ok: boolean) =>
        {
            matches = matches && ok;
            if (--remaining === 0 && matches)
            {
                apply();
            }
        };
        for (const store of stores)
        {
            const before = expected[store].filter(row => row.studentId === studentId);
            const req = tx.objectStore(store).index("studentId").getAll(studentId);
            req.onsuccess = () => checked(sameStoredValue(before, req.result));
        }
        checkUnresolvedSync(tx, studentId, checked);
        checkVerifiedHistory(tx, studentId, stores, verified, checked);
    }
    else
    {
    // expectedなしでも送達を確認できない旧行は上書き・削除しない。
        checkUnresolvedSync(tx, studentId, (allowed) =>
        {
            if (allowed)
            {
                checkVerifiedHistory(tx, studentId, stores, verified, (ok) =>
                {
                    if (ok)
                    {
                        apply();
                    }
                });
            }
        });
    }

    // ConstraintError等はabort完了後に返す。リクエストエラーの既定のabortを妨げない。
    await new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("最新化の保存に失敗しました"));
    });
    return applied;
}

/** P0: 明示的な競合解決のときだけ、取得時の端末行・版・競合情報が同じなら原子的に反映する。
 * remoteなしは端末を再保存せず送信版を付け直す。remoteありは選択された旧版だけを置換する。
 * 受信済み基準は更新しない。遠隔全体の送達・同時更新を証明するAPIではない。
 */
export async function commitNoteConflictResolution(
    studentId: string,
    snapshot: DeletionAwarePushSnapshot,
    bases: Record<string, string>,
    conflicts: string[],
    noteId: string,
    version: string,
    remote?: Note,
): Promise<boolean>
{
    snapshot = structuredClone(snapshot);
    bases = structuredClone(bases);
    conflicts = structuredClone(conflicts);
    remote = structuredClone(remote);
    if (typeof version !== "string" || !version || !Number.isFinite(Date.parse(version)))
    {
        return false;
    }
    const notes = snapshot.notes.filter(n => n.noteId === noteId);
    if (notes.length !== 1 || notes[0].studentId !== studentId || !conflicts.includes(noteId))
    {
        return false;
    }
    const local = notes[0],
        identity = pendingIdentity("notes", local);
    const items = snapshot.learningItems.filter(i => i.itemId === local.itemId);
    if (items.length !== 1 || items[0].studentId !== studentId)
    {
        return false;
    }
    const item = items[0],
        subjects = snapshot.subjects.filter(s => s.subjectId === item.subjectId);
    if (subjects.length !== 1 || subjects[0].studentId !== studentId)
    {
        return false;
    }
    const subject = subjects[0];
    if (remote && (remote.noteId !== noteId || remote.studentId !== studentId || remote.itemId !== local.itemId))
    {
        return false;
    }
    const logs = validatePushDeletionLogs(studentId, snapshot);
    if (
        logs.own.length ||
        logs.foreign.some(
            d =>
                (d.table === "note" && d.key === noteId) ||
                (d.table === "learning_item" && d.key === item.itemId) ||
                (d.table === "subject" && d.key === subject.subjectId),
        )
    )
    {
        return false;
    }
    const entries = snapshot.pendingUpdates.filter(p => p.store === "notes" && p.key === identity.key);
    if (
        entries.length > 1 ||
        entries.some(p => p.studentId !== studentId || typeof p.revision !== "string" || !/^[a-f0-9]{32}$/.test(p.revision))
    )
    {
        return false;
    }
    if (remote)
    {
        const pending: PendingUpdate = { studentId, store: "notes", key: identity.key, revision: "a".repeat(32) };
        validateTrackedPushChildren(
            studentId,
            { ...snapshot, notes: snapshot.notes.map(n => (n.noteId === noteId ? remote! : n)) },
            { subjects: [], learningItems: [], prerequisites: [], notes: [{ row: remote, pending }], tests: [] },
        );
    }
    const db = await openDb();
    const tx = db.transaction(["notes", "pendingUpdates", "deletions", "learningItems", "subjects", "meta"], "readwrite");
    let applied = false,
        failure: unknown;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("競合解決の保存に失敗しました"));
    });
    try
    {
        const ns = tx.objectStore("notes"),
            ps = tx.objectStore("pendingUpdates"),
            ms = tx.objectStore("meta");
        const baseKey = `noteBases:${studentId}`,
            conflictKey = `noteConflicts:${studentId}`;
        const row = ns.getAll(),
            pending = ps.getAll(),
            deleted = tx.objectStore("deletions").getAll();
        const parent = tx.objectStore("learningItems").get(item.itemId),
            root = tx.objectStore("subjects").get(subject.subjectId);
        const base = ms.get(baseKey),
            conflict = ms.get(conflictKey);
        const requests = [row, pending, deleted, parent, root, base, conflict];
        let remaining = requests.length;
        const check = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                if (
                    !sameStoredValue(row.result, snapshot.notes) ||
                    !sameStoredValue(parent.result, item) ||
                    !sameStoredValue(root.result, subject) ||
                    !sameStoredValue(base.result ?? {}, bases) ||
                    !sameStoredValue(conflict.result ?? [], conflicts) ||
                    !sameStoredValue(deleted.result, snapshot.allDeletions)
                )
                {
                    return;
                }
                const current = pending.result.filter((p: PendingUpdate) => p?.store === "notes" && p.key === identity.key);
                if (!sameStoredValue(current, entries))
                {
                    return;
                }
                if (remote)
                {
                    ns.put(remote);
                    if (entries.length)
                    {
                        ps.delete([studentId, "notes", identity.key]);
                    }
                }
                else
                {
                    // 古い画面のノートを再保存しない。現在の行にだけ新しい版を割り当てる。
                    ps.put({ studentId, store: "notes", key: identity.key, revision: deletionRevision() });
                }
                ms.put({ ...bases, [noteId]: version }, baseKey);
                ms.put(
                    conflicts.filter(id => id !== noteId),
                    conflictKey,
                );
                applied = true;
            }
            catch (error)
            {
                failure = error;
                tx.abort();
            }
        };
        for (const request of requests)
        {
            request.onsuccess = check;
        }
    }
    catch (error)
    {
        failure = error;
        tx.abort();
    }
    await committed;
    return applied;
}

/** Neon にまだ伝えていない削除を記録する（SyncManager.pushChanges で送る） */
export interface Deletion {
    table: string;
    key: string;
    studentId: string;
    at: string;
    revision?: string;
}

// 同一ミリ秒の再登録でも別の削除ログとして区別する。旧ログのrevision欠落は許容する。
function deletionRevision(): string
{
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}

/** SYNC-07f-a: ローカル保存の未送信版。旧行の同期済み証明には使わない。 */
export interface PendingUpdate {
    studentId: string;
    store: SyncedStore;
    key: string; // 実際のIndexedDBキーをJSON化（前提関係は配列）
    revision: string;
}

const pendingKeyPaths: Record<SyncedStore, string | readonly string[]> = {
    subjects: "subjectId",
    learningItems: "itemId",
    prerequisites: ["itemId", "prereqItemId"],
    notes: "noteId",
    tests: "testId",
};

function pendingIdentity(
    store: SyncedStore,
    input: unknown,
): { studentId: string; rawKey: string | string[]; key: string }
{
    if (!Object.prototype.hasOwnProperty.call(pendingKeyPaths, store) || !input || typeof input !== "object")
    {
        throw new Error("未送信記録の対象が不正です");
    }
    const row = input as Record<string, unknown>;
    const studentId = row.studentId;
    if (typeof studentId !== "string" || !studentId.trim())
    {
        throw new Error("保存対象の所有者を確認できません");
    }
    const path = pendingKeyPaths[store];
    const ids = (typeof path === "string" ? [path] : path).map(p => row[p]);
    if (!ids.every((id): id is string => typeof id === "string" && !!id && !/[^A-Za-z0-9_-]/.test(id)))
    {
        throw new Error("保存対象のキーが不正です");
    }
    const rawKey = typeof path === "string" ? ids[0] : ids;
    return { studentId, rawKey, key: JSON.stringify(rawKey) };
}

/** SYNC-07f-b2a: 本体と未送信版の対応付け。まだ送信許可を表すものではない。 */
export type PendingPushCandidate<R> = { row: R; pending: PendingUpdate };
export type PendingPushCandidates = {
    [S in SyncedStore]: PendingPushCandidate<PushSnapshot[S][number]>[];
};

/**
 * 取得済みsnapshotだけで候補を抽出する。時刻・通信・DB書込みには依存しない。
 * 全未送信記録を検証し、1件でも不正・孤立・所有者衝突があれば結果を返さない。
 * 旧行は送信候補に加えないが、同期済みと判定するわけではない。
 * 親子・削除ログ・旧行の照合は後段で行うため、この結果だけで送信してはいけない。
 */
export function selectPendingPushCandidates(studentId: string, snapshot: TrackedPushSnapshot): PendingPushCandidates
{
    const fail = (detail: string): never =>
    {
        throw new Error(`未送信候補の整合性を確認できません（${detail}）`);
    };
    const validId = (id: unknown): id is string => typeof id === "string" && !!id && !/[^A-Za-z0-9_-]/.test(id);
    if (typeof studentId !== "string" || !studentId.trim())
    {
        return fail("所有者");
    }
    if (!Array.isArray(snapshot.pendingUpdates))
    {
        return fail("記録一覧");
    }
    const byStore: Record<SyncedStore, Map<string, PendingUpdate>> = {
        subjects: new Map(),
        learningItems: new Map(),
        prerequisites: new Map(),
        notes: new Map(),
        tests: new Map(),
    };
    for (const entry of snapshot.pendingUpdates)
    {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
        {
            return fail("記録形式");
        }
        if (entry.studentId !== studentId)
        {
            return fail("記録の所有者");
        }
        if (typeof entry.store !== "string" || !Object.prototype.hasOwnProperty.call(pendingKeyPaths, entry.store))
        {
            return fail("ストア");
        }
        if (typeof entry.revision !== "string" || entry.revision.length !== 32 || /[^a-f0-9]/.test(entry.revision))
        {
            return fail("版");
        }
        if (typeof entry.key !== "string")
        {
            return fail("主キー");
        }
        let rawKey: unknown;
        try
        {
            rawKey = JSON.parse(entry.key);
        }
        catch
        {
            return fail("主キー");
        }
        const compound = entry.store === "prerequisites";
        if (compound ? !Array.isArray(rawKey) || rawKey.length !== 2 || !rawKey.every(validId) : !validId(rawKey))
        {
            return fail("主キー");
        }
        if (JSON.stringify(rawKey) !== entry.key)
        {
            return fail("正規キー");
        }
        const entries = byStore[entry.store];
        if (entries.has(entry.key))
        {
            return fail("記録の重複");
        }
        entries.set(entry.key, entry);
    }
    const collect = <R extends { studentId: string }>(
        store: SyncedStore,
        rows: readonly R[],
    ): PendingPushCandidate<R>[] =>
    {
        const entries = byStore[store];
        const matched = new Set<string>();
        const result: PendingPushCandidate<R>[] = [];
        if (!entries.size)
        {
            return result;
        }
        const path = pendingKeyPaths[store];
        for (const row of rows)
        {
            if (!row || typeof row !== "object")
            {
                continue;
            }
            const values = row as unknown as Record<string, unknown>;
            const ids = (typeof path === "string" ? [path] : path).map(p => values[p]);
            if (!ids.every(validId))
            {
                continue;
            }
            const key = JSON.stringify(typeof path === "string" ? ids[0] : ids);
            const pending = entries.get(key);
            if (!pending)
            {
                continue;
            }
            // 他所有者の同一キーを先に除外すると衝突を見落とすため、全行から照合する。
            if (row.studentId !== studentId)
            {
                return fail("本体の所有者");
            }
            if (matched.has(key))
            {
                return fail("本体の重複");
            }
            const identity = pendingIdentity(store, row);
            if (identity.key !== pending.key || identity.studentId !== pending.studentId)
            {
                return fail("本体の主キー");
            }
            matched.add(key);
            result.push(structuredClone({ row, pending }));
        }
        if (matched.size !== entries.size)
        {
            return fail("本体が存在しません");
        }
        return result;
    };
    return {
        subjects: collect("subjects", snapshot.subjects),
        learningItems: collect("learningItems", snapshot.learningItems),
        prerequisites: collect("prerequisites", snapshot.prerequisites),
        notes: collect("notes", snapshot.notes),
        tests: collect("tests", snapshot.tests),
    };
}

/** SYNC-07f-b2b1: 候補のローカル親子参照を検証する。クラウド送達の証明ではない。 */
export function selectParentCheckedPushCandidates(
    studentId: string,
    snapshot: TrackedPushSnapshot,
): PendingPushCandidates
{
    const candidates = selectPendingPushCandidates(studentId, snapshot);
    const fail = (detail: string): never =>
    {
        throw new Error(`送信候補の親子関係を確認できません（${detail}）`);
    };
    const validId = (id: unknown): id is string => typeof id === "string" && !!id && !/[^A-Za-z0-9_-]/.test(id);
    // 所有者で先に絞らない。同じキーの別所有者や重複を見落とさないため。
    const index = <R extends { studentId: string }>(rows: readonly R[], key: keyof R): Map<string, R[]> =>
    {
        const result = new Map<string, R[]>();
        for (const row of rows)
        {
            if (!row || typeof row !== "object")
            {
                continue;
            }
            const id = row[key];
            if (!validId(id))
            {
                continue;
            }
            const group = result.get(id);
            if (group)
            {
                group.push(row);
            }
            else
            {
                result.set(id, [row]);
            }
        }
        return result;
    };
    const subjects = index(snapshot.subjects, "subjectId");
    const items = index(snapshot.learningItems, "itemId");
    const requireParent = <R extends { studentId: string }>(
        parents: Map<string, R[]>,
        id: unknown,
        relation: string,
    ): R =>
    {
        if (!validId(id))
        {
            return fail(`${relation}: 主キー`);
        }
        const rows = parents.get(id);
        if (!rows?.length)
        {
            return fail(`${relation}: 親が存在しません`);
        }
        if (rows.length !== 1)
        {
            return fail(`${relation}: 親の重複`);
        }
        if (rows[0].studentId !== studentId)
        {
            return fail(`${relation}: 親の所有者`);
        }
        return rows[0];
    };
    const checkSubject = (item: LearningItem): void =>
    {
        requireParent(subjects, item.subjectId, "learning_item → subject");
    };
    const requireItem = (id: unknown, relation: string): LearningItem =>
    {
        const item = requireParent(items, id, relation);
        checkSubject(item);
        return item;
    };
    for (const { row } of candidates.learningItems)
    {
        checkSubject(row);
    }
    for (const { row } of candidates.prerequisites)
    {
        const item = requireItem(row.itemId, "prerequisite → item_id");
        const prerequisite = requireItem(row.prereqItemId, "prerequisite → prereq_item_id");
        if (item.itemId === prerequisite.itemId)
        {
            return fail("前提関係の自己参照");
        }
        if (item.subjectId !== prerequisite.subjectId)
        {
            return fail("前提関係の科目不一致");
        }
    }
    for (const { row } of candidates.notes)
    {
        requireItem(row.itemId, "note → learning_item");
    }
    for (const { row } of candidates.tests)
    {
        requireItem(row.itemId, "test → learning_item");
    }
    // 未追跡の親は参照確認に使うだけで送信候補に追加しない。
    // 削除ログ・入れ子・旧行の送達状態は後段で検証する。
    return candidates;
}

// 削除ログのキーはpendingUpdatesのJSONキーとは別形式。直接対応するログだけを照合する。
const deletionTables: Record<SyncedStore, string> = {
    subjects: "subject",
    learningItems: "learning_item",
    prerequisites: "prerequisite",
    notes: "note",
    tests: "test",
};
/** SYNC-07f-b2b2b: 形式検証済みログ。削除許可を表すものではない。 */
export interface ValidatedPushDeletionLogs {
    own: Deletion[];
    foreign: Deletion[];
}

/** 全ログと指定学生の索引結果を照合する純粋関数。不明なログは補正せず全体を保留する。 */
export function validatePushDeletionLogs(
    studentId: string,
    snapshot: DeletionAwarePushSnapshot,
): ValidatedPushDeletionLogs
{
    const fail = (detail: string): never =>
    {
        throw new Error(`削除ログの整合性を確認できません（${detail}）`);
    };
    const validId = (id: unknown): id is string => typeof id === "string" && !!id && !/[^A-Za-z0-9_-]/.test(id);
    const validOwner = (id: unknown): id is string => typeof id === "string" && !!id.trim();
    if (!validOwner(studentId))
    {
        return fail("指定学生の所有者");
    }
    if (!Array.isArray(snapshot.allDeletions) || !Array.isArray(snapshot.deletions))
    {
        return fail("ログ一覧");
    }
    const allowedTables = new Set(Object.values(deletionTables));
    const parse = (value: unknown): Deletion =>
    {
        if (!value || typeof value !== "object" || Array.isArray(value))
        {
            return fail("形式");
        }
        const d = value as Record<string, unknown>;
        if (!validOwner(d.studentId))
        {
            return fail("所有者");
        }
        if (typeof d.table !== "string" || !allowedTables.has(d.table))
        {
            return fail("テーブル名");
        }
        if (typeof d.key !== "string")
        {
            return fail("主キー");
        }
        if (d.table === "prerequisite")
        {
            const ids = d.key.split("|");
            if (ids.length !== 2 || !ids.every(validId))
            {
                return fail("複合キー");
            }
        }
        else if (!validId(d.key))
        {
            return fail("主キー");
        }
        if (typeof d.at !== "string" || !Number.isFinite(Date.parse(d.at)) || new Date(d.at).toISOString() !== d.at)
        {
            return fail("削除日時");
        }
        // revision欠落は旧ログとして区別し、ここでは形式上許容する。送信可否は後段で判定する。
        if (
            d.revision !== undefined &&
            (typeof d.revision !== "string" || d.revision.length !== 32 || /[^a-f0-9]/.test(d.revision))
        )
        {
            return fail("削除ログの版");
        }
        return structuredClone(value) as Deletion;
    };
    const identity = (d: Deletion): string => JSON.stringify([d.table, d.key]);
    const all = new Map<string, Deletion>();
    const own = new Map<string, Deletion>();
    const foreign: Deletion[] = [];
    // 所有者で除外する前に全ログを検証する。別所有者の正常ログも衝突確認用に保持する。
    for (const value of snapshot.allDeletions)
    {
        const d = parse(value),
            key = identity(d);
        if (all.has(key))
        {
            return fail("全ログの重複");
        }
        all.set(key, d);
        if (d.studentId === studentId)
        {
            own.set(key, d);
        }
        else
        {
            foreign.push(d);
        }
    }
    const indexed = new Set<string>();
    for (const value of snapshot.deletions)
    {
        const d = parse(value),
            key = identity(d);
        if (d.studentId !== studentId)
        {
            return fail("索引ログの所有者");
        }
        if (indexed.has(key))
        {
            return fail("索引ログの重複");
        }
        indexed.add(key);
        const expected = own.get(key);
        // 順序ではなく識別子と同期に使用する全フィールドを比較する。
        if (!expected || expected.at !== d.at || expected.revision !== d.revision)
        {
            return fail("全ログと索引ログの不一致");
        }
    }
    if (indexed.size !== own.size)
    {
        return fail("全ログと索引ログの不一致");
    }
    return { own: [...own.values()], foreign };
}

function directDeletionKey(store: SyncedStore, rawKey: string | string[]): [string, string]
{
    return [deletionTables[store], Array.isArray(rawKey) ? rawKey.join("|") : rawKey];
}
/** SYNC-07f-b2b2c: ローカルの直接キー照合。削除・再作成の許可ではない。 */
export interface PushDeletionCollision {
    log: Deletion;
    localState: "absent" | "tracked" | "untracked";
}

/** 自分の削除ログを本体の有無と未送信版で分類する。所有者衝突は全体を拒否する。 */
export function classifyPushDeletionCollisions(
    studentId: string,
    snapshot: DeletionAwarePushSnapshot,
): PushDeletionCollision[]
{
    const fail = (detail: string): never =>
    {
        throw new Error(`削除ログと本体の整合性を確認できません（${detail}）`);
    };
    const validId = (id: unknown): id is string => typeof id === "string" && !!id && !/[^A-Za-z0-9_-]/.test(id);
    const logs = validatePushDeletionLogs(studentId, snapshot);
    const candidates = selectParentCheckedPushCandidates(studentId, snapshot);
    const identity = (d: Deletion): string => JSON.stringify([d.table, d.key]);
    const byKey = new Map([...logs.own, ...logs.foreign].map(d => [identity(d), d]));
    const matched = new Set<string>();
    const states = new Map<string, PushDeletionCollision["localState"]>();
    for (const store of Object.keys(pendingKeyPaths) as SyncedStore[])
    {
        const pending = new Set(candidates[store].map(c => c.pending.key));
        const path = pendingKeyPaths[store];
        const rows: readonly unknown[] = snapshot[store];
        if (!Array.isArray(rows))
        {
            return fail("本体一覧");
        }
        for (const value of rows)
        {
            if (!value || typeof value !== "object")
            {
                continue;
            }
            const row = value as Record<string, unknown>;
            const ids = (typeof path === "string" ? [path] : path).map(p => row[p]);
            if (!ids.every(validId))
            {
                continue;
            }
            const rawKey = typeof path === "string" ? ids[0] : ids;
            const key = JSON.stringify(directDeletionKey(store, rawKey));
            const log = byKey.get(key);
            if (!log)
            {
                continue;
            }
            // 全所有者の行を照合し、別所有者や所有者不明の本体を隠さない。
            if (row.studentId !== log.studentId)
            {
                return fail("本体の所有者");
            }
            if (matched.has(key))
            {
                return fail("本体の重複");
            }
            matched.add(key);
            if (log.studentId === studentId)
            {
                states.set(key, pending.has(JSON.stringify(rawKey)) ? "tracked" : "untracked");
            }
        }
    }
    // absentは端末に同一キーがないだけ。trackedも再作成の意図・順序・送達を証明しない。
    // 親子への削除波及・遠隔データ・旧ログの扱いは後段で判断する。いずれも削除許可ではない。
    return logs.own.map(log => ({ log, localState: states.get(identity(log)) ?? "absent" }));
}

/** SYNC-07f-b2b2d: ローカルで確認できる削除波及。遠隔の削除許可ではない。 */
export interface PushDeletionDescendant {
    store: Exclude<SyncedStore, "subjects">;
    key: string; // pendingUpdatesと同じJSONキー
    localState: "tracked" | "untracked";
}
export interface PushAncestorCollision extends PushDeletionCollision {
    descendants: PushDeletionDescendant[];
}

/** 科目・学習項目の削除ログから、現存する子孫を全所有者の行で照合する。 */
export function classifyPushAncestorCollisions(
    studentId: string,
    snapshot: DeletionAwarePushSnapshot,
): PushAncestorCollision[]
{
    const fail = (detail: string): never =>
    {
        throw new Error(`祖先の削除ログと本体の整合性を確認できません（${detail}）`);
    };
    const direct = classifyPushDeletionCollisions(studentId, snapshot);
    const logs = validatePushDeletionLogs(studentId, snapshot);
    const identity = (d: Deletion): string => JSON.stringify([d.table, d.key]);
    const parents = [...logs.own, ...logs.foreign].filter(d => d.table === "subject" || d.table === "learning_item");
    const byKey = new Map(parents.map(d => [identity(d), d]));
    const result = new Map<string, PushAncestorCollision>();
    for (const c of direct)
    {
        if (byKey.has(identity(c.log)))
        {
            result.set(identity(c.log), { ...c, descendants: [] });
        }
    }
    const pending = new Set(snapshot.pendingUpdates.map(p => JSON.stringify([p.store, p.key])));
    const validId = (v: unknown): v is string => typeof v === "string" && !!v && !/[^A-Za-z0-9_-]/.test(v);
    const objectRow = (v: unknown): Record<string, unknown> | undefined =>
        v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
    const keyOf = (store: SyncedStore, row: Record<string, unknown>): string | undefined =>
    {
        const path = pendingKeyPaths[store];
        const ids = (typeof path === "string" ? [path] : path).map(p => row[p]);
        return ids.every(validId) ? JSON.stringify(typeof path === "string" ? ids[0] : ids) : undefined;
    };
    const stores = ["learningItems", "prerequisites", "notes", "tests"] as const;
    const counts = new Map<string, number>();
    for (const store of stores)
    {
        for (const value of snapshot[store])
        {
            const row = objectRow(value),
                key = row && keyOf(store, row);
            if (key === undefined)
            {
                continue;
            }
            const id = JSON.stringify([store, key]);
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    const record = (
        store: PushDeletionDescendant["store"],
        row: Record<string, unknown>,
        ancestors: readonly Deletion[],
    ): void =>
    {
        if (!ancestors.length)
        {
            return;
        }
        const key = keyOf(store, row);
        if (key === undefined)
        {
            return fail("子孫の主キー");
        }
        const id = JSON.stringify([store, key]);
        if (counts.get(id) !== 1)
        {
            return fail("子孫の重複");
        }
        for (const d of new Map(ancestors.map(log => [identity(log), log])).values())
        {
            if (row.studentId !== d.studentId)
            {
                return fail("子孫の所有者");
            }
            result.get(identity(d))?.descendants.push({ store, key, localState: pending.has(id) ? "tracked" : "untracked" });
        }
    };
    const lookup = (table: string, id: unknown): Deletion | undefined =>
        validId(id) ? byKey.get(JSON.stringify([table, id])) : undefined;
    const subjectByItem = new Map<string, Deletion>();
    for (const value of snapshot.learningItems)
    {
        const row = objectRow(value);
        if (!row)
        {
            continue;
        }
        const parent = lookup("subject", row.subjectId);
        if (!parent)
        {
            continue;
        }
        record("learningItems", row, [parent]);
        // recordで主キー・所有者・重複確認済み。
        if (validId(row.itemId))
        {
            subjectByItem.set(row.itemId, parent);
        }
    }
    for (const store of ["prerequisites", "notes", "tests"] as const)
    {
        for (const value of snapshot[store])
        {
            const row = objectRow(value);
            if (!row)
            {
                continue;
            }
            const ancestors: Deletion[] = [];
            const refs = store === "prerequisites" ? [row.itemId, row.prereqItemId] : [row.itemId];
            for (const ref of refs)
            {
                const item = lookup("learning_item", ref);
                const subject = validId(ref) ? subjectByItem.get(ref) : undefined;
                if (item)
                {
                    ancestors.push(item);
                }
                if (subject)
                {
                    ancestors.push(subject);
                }
            }
            record(store, row, ancestors);
        }
    }
    // 中間行が欠損した先の科目、遠隔にのみある子孫、入れ子はここでは証明できない。
    // 空のdescendantsも安全なCASCADEを意味しない。ログ・本体・版は変更しない。
    return [...result.values()];
}

/** SYNC-07f-b2c: ローカル送信候補の入れ子の形式・所有者・参照・キー衝突を検証する。 */
function validateTrackedPushChildren(
    studentId: string,
    snapshot: DeletionAwarePushSnapshot,
    candidates: PendingPushCandidates,
): void
{
    const fail = (detail: string): never =>
    {
        throw new Error(`送信候補の入れ子を確認できません（${detail}）`);
    };
    const validId = (v: unknown): v is string => typeof v === "string" && !!v && !/[^A-Za-z0-9_-]/.test(v);
    const object = (v: unknown): Record<string, unknown> | undefined =>
        v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    const rows = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
    const counts = new Map<string, number>();
    const identity = (table: string, id: string) => JSON.stringify([table, id]);
    const count = (table: string, key: string, value: unknown): void =>
    {
        const id = object(value)?.[key];
        if (!validId(id))
        {
            return;
        }
        const k = identity(table, id);
        counts.set(k, (counts.get(k) ?? 0) + 1);
    };
    // 候補以外・別所有者の行にある同一キーも数える。無関係な旧行の修復はしない。
    for (const note of snapshot.notes)
    {
        for (const part of rows(object(note)?.parts))
        {
            count("note_part", "partId", part);
            for (const word of rows(object(part)?.words))
            {
                count("word", "wordId", word);
            }
        }
    }
    for (const test of snapshot.tests)
    {
        for (const question of rows(object(test)?.questions))
        {
            count("question", "questionId", question);
        }
        for (const attempt of rows(object(test)?.attempts))
        {
            count("attempt", "attemptId", attempt);
            for (const answer of rows(object(attempt)?.answers))
            {
                count("answer", "answerId", answer);
            }
        }
    }
    const array = (value: unknown, table: string): unknown[] => (Array.isArray(value) ? value : fail(`${table}: 一覧`));
    const check = (
        value: unknown,
        table: string,
        key: string,
        parentKey: string,
        parentId: string,
    ): { row: Record<string, unknown>; id: string } =>
    {
        const row = object(value);
        if (!row)
        {
            return fail(`${table}: 形式`);
        }
        const id = row[key];
        if (!validId(id))
        {
            return fail(`${table}: 主キー`);
        }
        if (row.studentId !== studentId)
        {
            return fail(`${table}: 所有者`);
        }
        if (row[parentKey] !== parentId)
        {
            return fail(`${table}: 親子関係`);
        }
        if (counts.get(identity(table, id)) !== 1)
        {
            return fail(`${table}: 重複`);
        }
        return { row, id };
    };
    for (const { row: note } of candidates.notes)
    {
        for (const value of array(note.parts, "note_part"))
        {
            const part = check(value, "note_part", "partId", "noteId", note.noteId);
            for (const word of array(part.row.words, "word"))
            {
                check(word, "word", "wordId", "partId", part.id);
            }
        }
    }
    for (const { row: test } of candidates.tests)
    {
        const questions = new Set<string>();
        for (const value of array(test.questions, "question"))
        {
            questions.add(check(value, "question", "questionId", "testId", test.testId).id);
        }
        for (const value of array(test.attempts, "attempt"))
        {
            const attempt = check(value, "attempt", "attemptId", "testId", test.testId);
            for (const value of array(attempt.row.answers, "answer"))
            {
                const answer = check(value, "answer", "answerId", "attemptId", attempt.id).row;
                if (!validId(answer.questionId) || !questions.has(answer.questionId))
                {
                    return fail("answer: 問題参照");
                }
            }
        }
    }
}

/** 削除の保留理由。遠隔の整合性・所有者・CASCADEの証明は別工程。 */
export interface BlockedPushDeletion extends PushDeletionCollision {
    descendants: PushDeletionDescendant[];
    reasons: ("remote-proof-required" | "legacy-revision" | "local-body" | "local-descendants")[];
}
export type LocalPushPlan =
    | { status: "blocked"; deletions: BlockedPushDeletion[] }
    | { status: "local-only"; candidates: PendingPushCandidates };

/** 読取済みsnapshotからローカル計画を構築する。どちらの結果もHTTP送信・ackを許可しない。 */
export function prepareLocalPushPlan(studentId: string, snapshot: DeletionAwarePushSnapshot): LocalPushPlan
{
    const direct = classifyPushDeletionCollisions(studentId, snapshot);
    const ancestors = classifyPushAncestorCollisions(studentId, snapshot);
    const candidates = selectParentCheckedPushCandidates(studentId, snapshot);
    validateTrackedPushChildren(studentId, snapshot, candidates);
    const identity = (d: Deletion) => JSON.stringify([d.table, d.key]);
    const byKey = new Map(ancestors.map(c => [identity(c.log), c.descendants]));
    if (direct.length)
    {
    // ローカルに本体・子孫がなくても遠隔に残っている可能性がある。葉ログも所有者の遠隔確認が必要。
    // 不確かな削除を含む計画は部分的な更新送信にも渡さない。ログと版を保持する。
        const deletions = direct.map((c) =>
        {
            const descendants = byKey.get(identity(c.log)) ?? [];
            const reasons: BlockedPushDeletion["reasons"] = ["remote-proof-required"];
            if (c.log.revision === undefined)
            {
                reasons.push("legacy-revision");
            }
            if (c.localState !== "absent")
            {
                reasons.push("local-body");
            }
            if (descendants.length)
            {
                reasons.push("local-descendants");
            }
            return { ...c, descendants, reasons };
        });
        return { status: "blocked", deletions };
    }
    // 未追跡の親の遠隔送達、旧行・別所有者pending・一般循環・遠隔の入れ子は未証明。
    return { status: "local-only", candidates };
}

function requireDeletionOwner(previous: Deletion | undefined, studentId: string): void
{
    if (previous !== undefined && previous?.studentId !== studentId)
    {
        throw new Error("削除ログの所有者が一致しません");
    }
}

/** ローカル編集専用。受信行の保存には使わない。 */
export async function putTracked(storeName: SyncedStore, input: unknown): Promise<PendingUpdate>
{
    const row = structuredClone(input);
    const { studentId, rawKey, key } = pendingIdentity(storeName, row);
    const entry: PendingUpdate = { studentId, store: storeName, key, revision: deletionRevision() };
    const db = await openDb();
    const tx = db.transaction([storeName, "pendingUpdates", "deletions"], "readwrite");
    let failure: unknown;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("未送信記録の保存に失敗しました"));
    });
    try
    {
        const store = tx.objectStore(storeName);
        const pending = tx.objectStore("pendingUpdates");
        // 同一txで先にログを読み、後続の行読込が完了してから照合する。
        const logReq = tx.objectStore("deletions").get(directDeletionKey(storeName, rawKey));
        const old = store.get(rawKey);
        old.onsuccess = () =>
        {
            try
            {
                if (old.result !== undefined && old.result?.studentId !== studentId)
                {
                    throw new Error("保存対象の所有者が一致しません");
                }
                requireDeletionOwner(logReq.result as Deletion | undefined, studentId);
                // 同じ所有者のログは送達確認まで保持し、保存した行を新版として記録する。
                store.put(row);
                pending.put(entry);
            }
            catch (error)
            {
                failure = error;
                tx.abort();
            }
        };
    }
    catch (error)
    {
        failure = error;
        tx.abort();
    }
    await committed;
    return entry;
}

/** 科目・学習項目の遠隔基準版。時刻は比較用に丸めずサーバーの文字列を保持する。 */
export type RootSyncStore = "subjects" | "learningItems";
export interface RootSyncBase {
    key: string;
    version: string;
}
const rootSyncBasesKey = (studentId: string, store: RootSyncStore): string => `rootSyncBases:${studentId}:${store}`;
export function isRootSyncVersion(value: unknown): value is string
{
    return (
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
        Number.isFinite(Date.parse(value))
    );
}
function isRootSyncKey(value: unknown): value is string
{
    if (typeof value !== "string")
    {
        return false;
    }
    try
    {
        const id: unknown = JSON.parse(value);
        return typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) && JSON.stringify(id) === value;
    }
    catch
    {
        return false;
    }
}
function receivedRootSyncBases(store: RootSyncStore, rows: unknown[]): RootSyncBase[]
{
    const key = store === "subjects" ? "subjectId" : "itemId";
    const result: RootSyncBase[] = [];
    for (const value of rows)
    {
        if (!value || typeof value !== "object")
        {
            continue;
        }
        const row = value as Record<string, unknown>;
        if (typeof row[key] === "string" && isRootSyncKey(JSON.stringify(row[key])) && isRootSyncVersion(row.updatedAt))
        {
            result.push({ key: JSON.stringify(row[key]), version: row.updatedAt });
        }
    }
    return result;
}
function mergeRootSyncBase(previous: unknown, entry: RootSyncBase): RootSyncBase[]
{
    if (previous === undefined)
    {
        return [entry];
    }
    if (!Array.isArray(previous))
    {
        throw new Error("遠隔基準版の整合性を確認できません");
    }
    const seen = new Set<string>();
    const result: RootSyncBase[] = [];
    for (const row of previous)
    {
        if (
            !row ||
            typeof row !== "object" ||
            !isRootSyncKey(row.key) ||
            !isRootSyncVersion(row.version) ||
            seen.has(row.key)
        )
        {
            throw new Error("遠隔基準版の整合性を確認できません");
        }
        seen.add(row.key);
        if (row.key !== entry.key)
        {
            result.push({ key: row.key, version: row.version });
        }
    }
    result.push(entry);
    return result;
}

/** 明示的な名称競合解決。表示した端末版・基準・削除ログが変わっていれば何も変更しない。
 * 遠隔版の検証は呼出側の責務。新しい未送信版を残し、通常のCASでのみ送信する。
 */
export async function commitRootNameResolution(
    sent: PendingUpdate,
    local: unknown,
    bases: unknown,
    allDeletions: unknown[],
    remoteVersion: string,
    nextName: string,
): Promise<boolean>
{
    sent = structuredClone(sent);
    local = structuredClone(local);
    bases = structuredClone(bases);
    allDeletions = structuredClone(allDeletions);
    if (
        (sent.store !== "subjects" && sent.store !== "learningItems") ||
        !isRootSyncVersion(remoteVersion) ||
        typeof nextName !== "string" ||
        !nextName.trim() ||
        nextName.length > 50 ||
        !/^[a-f0-9]{32}$/.test(sent.revision)
    )
    {
        return false;
    }
    const identity = pendingIdentity(sent.store, local);
    if (identity.studentId !== sent.studentId || identity.key !== sent.key)
    {
        return false;
    }
    const field = sent.store === "subjects" ? "subjectName" : "itemName";
    const basisKey = rootSyncBasesKey(sent.studentId, sent.store);
    const db = await openDb();
    const tx = db.transaction([sent.store, "pendingUpdates", "deletions", "meta"], "readwrite");
    let matched = false,
        failure: unknown;
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("名称競合の解決に失敗しました"));
    });
    try
    {
        const store = tx.objectStore(sent.store),
            pending = tx.objectStore("pendingUpdates"),
            meta = tx.objectStore("meta");
        const pk = [sent.studentId, sent.store, sent.key];
        const basis = meta.get(basisKey),
            logs = tx.objectStore("deletions").getAll();
        const row = store.get(identity.rawKey),
            siblings = store.index("studentId").getAll(sent.studentId);
        const req = pending.get(pk);
        req.onsuccess = () =>
        {
            try
            {
                if (
                    !sameStoredValue(req.result, sent) ||
                    !sameStoredValue(row.result, local) ||
                    !sameStoredValue(basis.result, bases) ||
                    !sameStoredValue(logs.result, allDeletions) ||
                    logs.result.some(
                        d => !d || typeof d.studentId !== "string" || !d.studentId.trim() || d.studentId === sent.studentId,
                    )
                )
                {
                    return;
                }
                if (
                    siblings.result.some(
                        r =>
                            r !== undefined &&
                            r[field] === nextName &&
                            (sent.store === "subjects"
                                ? r.subjectId !== row.result.subjectId
                                : r.itemId !== row.result.itemId && r.subjectId === row.result.subjectId),
                    )
                )
                {
                    return;
                }
                const merged = mergeRootSyncBase(basis.result, { key: sent.key, version: remoteVersion });
                // 「クラウド名を採用」も端末で明示的に選んだ編集。勝手に送達済みにはしない。
                if (row.result[field] !== nextName)
                {
                    store.put({ ...row.result, [field]: nextName, updatedAt: new Date().toISOString() });
                }
                meta.put(merged, basisKey);
                pending.put({ ...sent, revision: deletionRevision() });
                matched = true;
            }
            catch (e)
            {
                failure = e;
                tx.abort();
            }
        };
    }
    catch (e)
    {
        failure = e;
        tx.abort();
    }
    await done;
    return matched;
}

/** 遠隔ノート本体・部品・単語の送達を確認した後だけ渡す証明。遠隔の原子性は保証しない。 */
export interface NoteDeliveryProof {
    local: unknown;
    bases: Record<string, string>;
    conflicts: string[];
    version: string;
}

async function acknowledgeNoteDelivery(sent: PendingUpdate, proof: NoteDeliveryProof): Promise<boolean>
{
    sent = structuredClone(sent);
    proof = structuredClone(proof);
    if (
        sent.store !== "notes" ||
        !isRootSyncKey(sent.key) ||
        !/^[a-f0-9]{32}$/.test(sent.revision) ||
        !isRootSyncVersion(proof.version) ||
        !proof.bases ||
        Object.getPrototypeOf(proof.bases) !== Object.prototype ||
        Object.values(proof.bases).some(v => !isRootSyncVersion(v)) ||
        !Array.isArray(proof.conflicts) ||
        proof.conflicts.some(id => typeof id !== "string" || !id.trim()) ||
        new Set(proof.conflicts).size !== proof.conflicts.length
    )
    {
        return false;
    }
    const identity = pendingIdentity("notes", proof.local);
    if (identity.studentId !== sent.studentId || identity.key !== sent.key || typeof identity.rawKey !== "string")
    {
        return false;
    }
    const noteId = identity.rawKey;
    const baseKey = `noteBases:${sent.studentId}`,
        conflictKey = `noteConflicts:${sent.studentId}`;
    const db = await openDb();
    const tx = db.transaction(["notes", "pendingUpdates", "meta"], "readwrite");
    let matched = false,
        failure: unknown;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("ノートの送達確認の保存に失敗しました"));
    });
    try
    {
        const pending = tx.objectStore("pendingUpdates"),
            meta = tx.objectStore("meta");
        const key = [sent.studentId, sent.store, sent.key];
        const row = tx.objectStore("notes").get(noteId),
            base = meta.get(baseKey),
            conflict = meta.get(conflictKey),
            req = pending.get(key);
        const requests = [row, base, conflict, req];
        let remaining = requests.length;
        const check = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                if (
                    !sameStoredValue(req.result, sent) ||
                    !sameStoredValue(row.result, proof.local) ||
                    !sameStoredValue(base.result ?? {}, proof.bases) ||
                    !sameStoredValue(conflict.result ?? [], proof.conflicts)
                )
                {
                    return;
                }
                meta.put({ ...proof.bases, [noteId]: proof.version }, baseKey);
                meta.put(
                    proof.conflicts.filter(id => id !== noteId),
                    conflictKey,
                );
                pending.delete(key);
                matched = true;
            }
            catch (error)
            {
                failure = error;
                tx.abort();
            }
        };
        for (const request of requests)
        {
            request.onsuccess = check;
        }
    }
    catch (error)
    {
        failure = error;
        tx.abort();
    }
    await committed;
    return matched;
}

/** テストの遠隔版はローカルの編集時刻とは別に保存する。 */
export interface TestSyncVersion {
    table: "test" | "question" | "attempt" | "answer";
    id: string;
    version: string;
}
export interface TestSyncBase {
    testId: string;
    versions: TestSyncVersion[];
}
const testSyncBasesKey = (studentId: string): string => `testSyncBases:${studentId}`;
const validTestSyncId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v);
const testSyncIdentity = (v: Pick<TestSyncVersion, "table" | "id">): string => JSON.stringify([v.table, v.id]);
/** 本体と全子行の所有者・参照・キーを確認する。時刻は別途検証する。 */
function testSyncGraph(sid: string, value: unknown): { testId: string; rows: TestSyncVersion[] } | null
{
    if (!value || typeof value !== "object")
    {
        return null;
    }
    const t = value as Test;
    if (
        !validTestSyncId(t.testId) ||
        t.studentId !== sid ||
        !validTestSyncId(t.itemId) ||
        !Array.isArray(t.questions) ||
        !Array.isArray(t.attempts)
    )
    {
        return null;
    }
    const rows: TestSyncVersion[] = [];
    const seen = new Set<string>();
    const add = (
        table: TestSyncVersion["table"],
        id: unknown,
        row: { studentId?: unknown; updatedAt?: unknown },
    ): boolean =>
    {
        if (!validTestSyncId(id) || row.studentId !== sid)
        {
            return false;
        }
        const v = { table, id, version: typeof row.updatedAt === "string" ? row.updatedAt : "" };
        const key = testSyncIdentity(v);
        if (seen.has(key))
        {
            return false;
        }
        seen.add(key);
        rows.push(v);
        return true;
    };
    if (!add("test", t.testId, t))
    {
        return null;
    }
    const questionIds = new Set<string>();
    for (const q of t.questions)
    {
        if (!q || q.testId !== t.testId || !add("question", q.questionId, q))
        {
            return null;
        }
        questionIds.add(q.questionId);
    }
    for (const a of t.attempts)
    {
        if (!a || a.testId !== t.testId || !Array.isArray(a.answers) || !add("attempt", a.attemptId, a))
        {
            return null;
        }
        for (const x of a.answers)
        {
            if (!x || x.attemptId !== a.attemptId || !questionIds.has(x.questionId) || !add("answer", x.answerId, x))
            {
                return null;
            }
        }
    }
    return { testId: t.testId, rows };
}
function receivedTestSyncBases(sid: string, values: unknown[]): TestSyncBase[]
{
    const bases: TestSyncBase[] = [];
    for (const value of values)
    {
        const graph = testSyncGraph(sid, value);
        // 版が欠落したグラフは一部分だけ基準にしない。旧データの時刻も補完しない。
        if (graph && graph.rows.every(r => isRootSyncVersion(r.version)))
        {
            bases.push({ testId: graph.testId, versions: graph.rows });
        }
    }
    return bases;
}
export function validTestSyncBase(value: unknown): value is TestSyncBase
{
    if (!value || typeof value !== "object")
    {
        return false;
    }
    const b = value as TestSyncBase;
    if (!validTestSyncId(b.testId) || !Array.isArray(b.versions))
    {
        return false;
    }
    const seen = new Set<string>();
    let root = 0;
    for (const v of b.versions)
    {
        if (
            !v ||
            !["test", "question", "attempt", "answer"].includes(v.table) ||
            !validTestSyncId(v.id) ||
            !isRootSyncVersion(v.version)
        )
        {
            return false;
        }
        const key = testSyncIdentity(v);
        if (seen.has(key))
        {
            return false;
        }
        seen.add(key);
        if (v.table === "test")
        {
            if (v.id !== b.testId)
            {
                return false;
            }
            root++;
        }
    }
    return root === 1;
}
export interface TestConflictEdit {
    table: "question" | "answer";
    id: string;
    field: "questionText" | "modelAnswer" | "explanation" | "studentAnswer";
    mine: string | null;
    theirs: string | null;
}
/** 明示的に確認した本文だけを解決し、遠隔基準・本体・新しい未送信版を一括保存する。 */
export async function commitTestConflictResolution(
    sent: PendingUpdate,
    snapshot: DeletionAwarePushSnapshot,
    versions: TestSyncVersion[],
    edits: TestConflictEdit[],
    choice: "mine" | "theirs",
): Promise<boolean>
{
    sent = structuredClone(sent);
    snapshot = structuredClone(snapshot);
    versions = structuredClone(versions);
    edits = structuredClone(edits);
    if (
        sent.store !== "tests" ||
        !/^[a-f0-9]{32}$/.test(sent.revision) ||
        !edits.length ||
        (choice !== "mine" && choice !== "theirs")
    )
    {
        return false;
    }
    const sid = sent.studentId;
    const matches = snapshot.tests.filter(t => JSON.stringify(t.testId) === sent.key && t.studentId === sid);
    if (matches.length !== 1 || !snapshot.pendingUpdates.some(p => sameStoredValue(p, sent)))
    {
        return false;
    }
    const local = matches[0],
        graph = testSyncGraph(sid, local);
    if (!graph || !validTestSyncBase({ testId: graph.testId, versions }) || versions.length !== graph.rows.length)
    {
        return false;
    }
    const keys = new Set(graph.rows.map(testSyncIdentity));
    if (versions.some(v => !keys.has(testSyncIdentity(v))))
    {
        return false;
    }
    const bases = snapshot.testSyncBases === undefined ? [] : snapshot.testSyncBases;
    if (
        !Array.isArray(bases) ||
        !bases.every(validTestSyncBase) ||
        new Set(bases.map(b => b.testId)).size !== bases.length ||
            bases.some(b => b.testId === graph.testId && b.versions.some(v => !keys.has(testSyncIdentity(v))))
    )
    {
        return false;
    }
    const plan = prepareLocalPushPlan(sid, snapshot);
    if (plan.status !== "local-only" || !plan.candidates.tests.some(c => sameStoredValue(c.pending, sent)))
    {
        return false;
    }
    const item = snapshot.learningItems.find(i => i.itemId === local.itemId && i.studentId === sid);
    const subject = item && snapshot.subjects.find(s => s.subjectId === item.subjectId && s.studentId === sid);
    if (!item || !subject)
    {
        return false;
    }
    const next = structuredClone(local),
        changed = new Set<string>(),
        time = new Date().toISOString();
    for (const e of edits)
    {
        const key = JSON.stringify([e.table, e.id, e.field]);
        if (changed.has(key) || e.mine === e.theirs)
        {
            return false;
        }
        changed.add(key);
        if (e.table === "question")
        {
            const q = next.questions.find(q => q.questionId === e.id);
            if (
                !q ||
                (e.field !== "questionText" && e.field !== "modelAnswer" && e.field !== "explanation") ||
                q[e.field] !== e.mine ||
                (e.field === "explanation" ? e.theirs !== null && typeof e.theirs !== "string" : typeof e.theirs !== "string")
            )
            {
                return false;
            }
            if (choice === "theirs")
            {
                if (e.field === "explanation")
                {
                    q.explanation = e.theirs;
                }
                else if (typeof e.theirs === "string")
                {
                    q[e.field] = e.theirs;
                }
                q.updatedAt = time;
            }
        }
        else if (e.table === "answer")
        {
            const attempt = next.attempts.find(a => a.answers.some(x => x.answerId === e.id));
            const answer = attempt?.answers.find(x => x.answerId === e.id);
            if (
                !attempt ||
                !answer ||
                e.field !== "studentAnswer" ||
                answer.correct !== null ||
                answer.studentAnswer !== e.mine ||
                typeof e.theirs !== "string"
            )
            {
                return false;
            }
            if (choice === "theirs")
            {
                answer.studentAnswer = e.theirs;
                answer.updatedAt = time;
                attempt.updatedAt = time;
            }
        }
        else
        {
            return false;
        }
    }
    if (choice === "theirs")
    {
        next.updatedAt = time;
    }
    const db = await openDb();
    const tx = db.transaction(["tests", "pendingUpdates", "meta", "deletions", "learningItems", "subjects"], "readwrite");
    let matched = false,
        failure: unknown;
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("テスト競合の保存に失敗しました"));
    });
    try
    {
        const store = tx.objectStore("tests"),
            pending = tx.objectStore("pendingUpdates"),
            meta = tx.objectStore("meta");
        const pk = [sid, sent.store, sent.key],
            basisKey = testSyncBasesKey(sid);
        const row = store.get(graph.testId),
            base = meta.get(basisKey),
            req = pending.get(pk);
        const logs = tx.objectStore("deletions").getAll(),
            parent = tx.objectStore("learningItems").get(item.itemId),
            root = tx.objectStore("subjects").get(subject.subjectId);
        const journals = atomicJournalReads(tx);
        const requests = [row, base, req, logs, parent, root, journals.keys, journals.values];
        let remaining = requests.length;
        const check = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                if (
                    !atomicJournalAllows(journals, sid) ||
                    !sameStoredValue(row.result, local) ||
                    !sameStoredValue(base.result, snapshot.testSyncBases) ||
                    !sameStoredValue(req.result, sent) ||
                    !sameStoredValue(logs.result, snapshot.allDeletions) ||
                    !sameStoredValue(parent.result, item) ||
                    !sameStoredValue(root.result, subject)
                )
                {
                    return;
                }
                if (choice === "theirs")
                {
                    store.put(next);
                }
                meta.put([...bases.filter(b => b.testId !== graph.testId), { testId: graph.testId, versions }], basisKey);
                meta.delete(atomicTestBaselineKey(sid));
                pending.put({ ...sent, revision: deletionRevision() });
                matched = true;
            }
            catch (e)
            {
                failure = e;
                tx.abort();
            }
        };
        for (const r of requests)
        {
            r.onsuccess = check;
        }
    }
    catch (e)
    {
        failure = e;
        tx.abort();
    }
    await done;
    return matched;
}

export interface TestAttemptRenumber {
    id: string;
    from: number;
    to: number;
}
/** 共通履歴を保護し、確認対象の端末のみの受験番号衝突だけを解消する計画。 */
export function planTestHistoryMerge(
    sid: string,
    localInput: Test,
    remoteInput: Test,
    rawBases: unknown,
): { next: Test; versions: TestSyncVersion[]; added: number[]; renumbered: TestAttemptRenumber[] } | null
{
    const local = structuredClone(localInput),
        remote = structuredClone(remoteInput);
    const lg = testSyncGraph(sid, local),
        rg = testSyncGraph(sid, remote);
    if (!lg || !rg || lg.testId !== rg.testId || !rg.rows.every(v => isRootSyncVersion(v.version)))
    {
        return null;
    }
    const bases = rawBases === undefined ? [] : rawBases;
    if (
        !Array.isArray(bases) ||
        !bases.every(validTestSyncBase) ||
        new Set(bases.map(b => b.testId)).size !== bases.length
    )
    {
        return null;
    }
    const remoteKeys = new Set(rg.rows.map(testSyncIdentity));
    const localKeys = new Set(lg.rows.map(testSyncIdentity));
    const base = bases.find(b => b.testId === local.testId);
    if (base?.versions.some(v => !remoteKeys.has(testSyncIdentity(v)) || !localKeys.has(testSyncIdentity(v))))
    {
        return null;
    }
    const sorted = <T extends { questionId: string }>(rows: T[]) =>
        [...rows].sort((a, b) => a.questionId.localeCompare(b.questionId));
    const shape = (t: Test) => ({ ...t, questions: sorted(t.questions), attempts: [], lastTakenAt: null });
    if (
        !sameStoredValue(shape(local), shape(remote), true) ||
        !Number.isSafeInteger(local.questionCount) ||
        local.questionCount < 1 ||
        local.questionCount > 20 ||
        local.questions.length !== local.questionCount
    )
    {
        return null;
    }
    const qids = new Set(local.questions.map(q => q.questionId)),
        nums = new Set(local.questions.map(q => q.number));
    if (
        nums.size !== local.questionCount ||
        local.questions.some(
            q =>
                !Number.isSafeInteger(q.number) ||
                q.number < 1 ||
                q.number > local.questionCount ||
                typeof q.questionText !== "string" ||
                typeof q.modelAnswer !== "string" ||
                (q.explanation !== null && typeof q.explanation !== "string"),
        )
    )
    {
        return null;
    }
    const validAttempts = (t: Test) =>
        new Set(t.attempts.map(a => a.attemptNo)).size === t.attempts.length &&
            t.attempts.every(
                a =>
                    Number.isSafeInteger(a.attemptNo) &&
                    a.attemptNo > 0 &&
                    isRootSyncVersion(a.takenAt) &&
                    a.answers.length === qids.size &&
                    new Set(a.answers.map(x => x.questionId)).size === qids.size &&
                        a.answers.every(
                            x =>
                                qids.has(x.questionId) &&
                                typeof x.studentAnswer === "string" &&
                                (x.correct === null || typeof x.correct === "boolean") &&
                                isRootSyncVersion(x.answeredAt),
                        ),
            );
    if (!validAttempts(local) || !validAttempts(remote))
    {
        return null;
    }
    const compareDate = (a: string, b: string) =>
        Date.parse(a) - Date.parse(b) ||
        Number((a.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3)) -
        Number((b.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3));
    const last = (t: Test) =>
        t.attempts.reduce<string | null>((v, a) => (v === null || compareDate(a.takenAt, v) > 0 ? a.takenAt : v), null);
    const validLast = (t: Test) =>
    {
        const v = last(t);
        return v === null
            ? t.lastTakenAt === null
            : isRootSyncVersion(t.lastTakenAt) && compareDate(v, t.lastTakenAt) === 0;
    };
    if (!validLast(local))
    {
        return null;
    }
    if (!validLast(remote))
    {
    // 親testのlast_taken_atだけが先に送達され、受験INSERTが競合した場合を扱う。
    // 時刻を推測・補正しない。端末に実在する未送信受験の最新日時で説明できる場合だけ許す。
    // 既知の欠落行・問題差分・採点差分などの既存ガードは維持する。
        const advertised = remote.lastTakenAt,
            delivered = last(remote);
        if (
            !base ||
            !isRootSyncVersion(advertised) ||
            !isRootSyncVersion(local.lastTakenAt) ||
            compareDate(advertised, local.lastTakenAt) !== 0 ||
            (delivered !== null && compareDate(advertised, delivered) <= 0)
        )
        {
            return null;
        }
        const known = new Set(base.versions.map(testSyncIdentity));
        if (local.questions.some(q => !known.has(testSyncIdentity({ table: "question", id: q.questionId }))))
        {
            return null;
        }
        const explains = local.attempts.some((a) =>
        {
            const key = testSyncIdentity({ table: "attempt", id: a.attemptId });
            return (
                compareDate(a.takenAt, advertised) === 0 &&
                !remoteKeys.has(key) &&
                !known.has(key) &&
                a.answers.every(
                    x =>
                        !known.has(testSyncIdentity({ table: "answer", id: x.answerId })) &&
                        !remoteKeys.has(testSyncIdentity({ table: "answer", id: x.answerId })),
                )
            );
        });
        if (!explains)
        {
            return null;
        }
    }
    const byId = new Map(local.attempts.map(a => [a.attemptId, a]));
    const remoteIds = new Set(remote.attempts.map(a => a.attemptId));
    const remoteNumbers = new Set(remote.attempts.map(a => a.attemptNo));
    const additions: Test["attempts"] = [];
    for (const a of remote.attempts)
    {
        const old = byId.get(a.attemptId);
        if (old)
        {
            // 共通IDは番号も含めて変更しない。採点・本文差分は別工程で解決する。
            if (!sameStoredValue({ ...old, answers: sorted(old.answers) }, { ...a, answers: sorted(a.answers) }, true))
            {
                return null;
            }
        }
        else
        {
            if (a.answers.some(x => localKeys.has(testSyncIdentity({ table: "answer", id: x.answerId }))))
            {
                return null;
            }
            additions.push(a);
        }
    }
    if (!additions.length || (!base && lg.rows.some(v => !remoteKeys.has(testSyncIdentity(v)))))
    {
        return null;
    }
    const renumbered: TestAttemptRenumber[] = [];
    // DBのinteger上限を守り、既存番号の穴埋めや遠隔行の番号変更は行わない。
    let high = [...local.attempts, ...remote.attempts].reduce((n, a) => Math.max(n, a.attemptNo), 0);
    if (high > 2147483647)
    {
        return null;
    }
    const baseKeys = new Set((base?.versions ?? []).map(testSyncIdentity));
    for (const a of [...local.attempts].sort((x, y) => x.attemptNo - y.attemptNo))
    {
        if (remoteIds.has(a.attemptId) || !remoteNumbers.has(a.attemptNo))
        {
            continue;
        }
        // 既知の問題集合に基づく端末のみの行に限定する。送達済み基準のある受験・解答は再番号付けしない。
        if (
            !base ||
            local.questions.some(q => !baseKeys.has(testSyncIdentity({ table: "question", id: q.questionId }))) ||
            baseKeys.has(testSyncIdentity({ table: "attempt", id: a.attemptId })) ||
            a.answers.some(x => baseKeys.has(testSyncIdentity({ table: "answer", id: x.answerId }))) ||
            high >= 2147483647
        )
        {
            return null;
        }
        const from = a.attemptNo,
            to = ++high;
        a.attemptNo = to;
        renumbered.push({ id: a.attemptId, from, to });
    }
    const next = { ...local, attempts: [...local.attempts, ...additions].sort((a, b) => a.attemptNo - b.attemptNo) };
    next.lastTakenAt = last(next);
    if (!testSyncGraph(sid, next) || !validAttempts(next))
    {
        return null;
    }
    return { next, versions: rg.rows, added: additions.map(a => a.attemptNo).sort((a, b) => a - b), renumbered };
}

/** 確認済み遠隔履歴を追加し、必要な端末のみの番号を再割り当てする。未送信版は消費せず、通常のCASで再送信する。 */
export async function commitTestHistoryMerge(
    sent: PendingUpdate,
    snapshot: DeletionAwarePushSnapshot,
    remote: Test,
): Promise<boolean>
{
    sent = structuredClone(sent);
    snapshot = structuredClone(snapshot);
    remote = structuredClone(remote);
    const sid = sent.studentId;
    if (sent.store !== "tests" || !/^[a-f0-9]{32}$/.test(sent.revision))
    {
        return false;
    }
    const plan = prepareLocalPushPlan(sid, snapshot);
    if (plan.status !== "local-only")
    {
        return false;
    }
    const candidate = plan.candidates.tests.find(c => sameStoredValue(c.pending, sent));
    if (!candidate)
    {
        return false;
    }
    const local = candidate.row,
        merge = planTestHistoryMerge(sid, local, remote, snapshot.testSyncBases);
    if (!merge)
    {
        return false;
    }
    const next = { ...merge.next, updatedAt: new Date().toISOString() };
    // 別テスト・別所有者の子キーとの衝突も検査する。
    const proposed = { ...snapshot, tests: snapshot.tests.map(t => (t.testId === local.testId ? next : t)) };
    if (prepareLocalPushPlan(sid, proposed).status !== "local-only")
    {
        return false;
    }
    const bases = (snapshot.testSyncBases ?? []) as TestSyncBase[];
    const db = await openDb(),
        tx = db.transaction(["tests", "pendingUpdates", "meta", "deletions", "learningItems", "subjects"], "readwrite");
    let matched = false,
        failure: unknown;
    const done = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("受験履歴の統合に失敗しました"));
    });
    try
    {
        const store = tx.objectStore("tests"),
            pending = tx.objectStore("pendingUpdates"),
            meta = tx.objectStore("meta");
        const pk = [sid, sent.store, sent.key],
            bk = testSyncBasesKey(sid);
        const checks: [IDBRequest, unknown][] = [
            [store.getAll(), snapshot.tests],
            [pending.index("studentId").getAll(sid), snapshot.pendingUpdates],
            [meta.get(bk), snapshot.testSyncBases],
            [tx.objectStore("deletions").getAll(), snapshot.allDeletions],
            [tx.objectStore("learningItems").getAll(), snapshot.learningItems],
            [tx.objectStore("subjects").getAll(), snapshot.subjects],
        ];
        const journals = atomicJournalReads(tx);
        const reads = [...checks.map(([req]) => req), journals.keys, journals.values];
        let remaining = reads.length;
        for (const req of reads)
        {
            req.onsuccess = () =>
            {
                if (--remaining !== 0)
                {
                    return;
                }
                try
                {
                    if (!atomicJournalAllows(journals, sid) || checks.some(([r, v]) => !sameStoredValue(r.result, v)))
                    {
                        return;
                    }
                    store.put(next);
                    meta.put(
                        [...bases.filter(b => b.testId !== local.testId), { testId: local.testId, versions: merge.versions }],
                        bk,
                    );
                    meta.delete(atomicTestBaselineKey(sid));
                    pending.put({ ...sent, revision: deletionRevision() });
                    matched = true;
                }
                catch (e)
                {
                    failure = e;
                    tx.abort();
                }
            };
        }
    }
    catch (e)
    {
        failure = e;
        tx.abort();
    }
    await done;
    return matched;
}

export interface TestDeliveryProof {
    local: unknown;
    bases: unknown;
    // 遠隔照合で全版が確認できなければnull。古い基準を新しい基準に見せない。
    versions: TestSyncVersion[] | null;
}
async function acknowledgeTestDelivery(sent: PendingUpdate, proof: TestDeliveryProof): Promise<boolean>
{
    sent = structuredClone(sent);
    proof = structuredClone(proof);
    if (sent.store !== "tests" || !/^[a-f0-9]{32}$/.test(sent.revision))
    {
        return false;
    }
    const graph = testSyncGraph(sent.studentId, proof.local);
    if (!graph || sent.key !== JSON.stringify(graph.testId))
    {
        return false;
    }
    const bases = proof.bases === undefined ? [] : proof.bases;
    if (
        !Array.isArray(bases) ||
        !bases.every(validTestSyncBase) ||
        new Set(bases.map(b => b.testId)).size !== bases.length
    )
    {
        return false;
    }
    const next = { testId: graph.testId, versions: proof.versions };
    if (proof.versions !== null)
    {
        if (!validTestSyncBase(next) || next.versions.length !== graph.rows.length)
        {
            return false;
        }
        const expected = new Set(graph.rows.map(testSyncIdentity));
        if (next.versions.some(v => !expected.has(testSyncIdentity(v))))
        {
            return false;
        }
    }
    const db = await openDb();
    const tx = db.transaction(["tests", "pendingUpdates", "meta"], "readwrite");
    let matched = false,
        failure: unknown;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("テストの送達確認の保存に失敗しました"));
    });
    try
    {
        const pending = tx.objectStore("pendingUpdates"),
            meta = tx.objectStore("meta");
        const key = [sent.studentId, sent.store, sent.key],
            basisKey = testSyncBasesKey(sent.studentId);
        const row = tx.objectStore("tests").get(graph.testId),
            base = meta.get(basisKey),
            req = pending.get(key);
        const journals = atomicJournalReads(tx);
        const requests = [row, base, req, journals.keys, journals.values];
        let remaining = requests.length;
        const check = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                if (
                    !atomicJournalAllows(journals, sent.studentId) ||
                    !sameStoredValue(req.result, sent) ||
                    !sameStoredValue(row.result, proof.local) ||
                    !sameStoredValue(base.result, proof.bases)
                )
                {
                    return;
                }
                const merged = bases.filter(b => b.testId !== graph.testId);
                if (proof.versions !== null)
                {
                    merged.push({ testId: graph.testId, versions: proof.versions });
                }
                meta.put(merged, basisKey);
                meta.delete(atomicTestBaselineKey(sent.studentId));
                pending.delete(key);
                matched = true;
            }
            catch (error)
            {
                failure = error;
                tx.abort();
            }
        };
        for (const request of requests)
        {
            request.onsuccess = check;
        }
    }
    catch (error)
    {
        failure = error;
        tx.abort();
    }
    await committed;
    return matched;
}

/** 送達確認は呼出側の責務。遠隔基準版・競合情報と未送信版の消費を同一txで行う。 */
export async function acknowledgePendingUpdate(
    sent: PendingUpdate,
    remoteVersion?: string,
    noteProof?: NoteDeliveryProof,
    testProof?: TestDeliveryProof,
): Promise<boolean>
{
    if (testProof !== undefined)
    {
        if (remoteVersion !== undefined || noteProof !== undefined || sent.store !== "tests")
        {
            throw new Error("テストの送達確認の形式が不正です");
        }
        return acknowledgeTestDelivery(sent, testProof);
    }
    if (noteProof !== undefined)
    {
        if (remoteVersion !== undefined || sent.store !== "notes")
        {
            throw new Error("ノートの送達確認の形式が不正です");
        }
        return acknowledgeNoteDelivery(sent, noteProof);
    }
    const expected = structuredClone(sent);
    const key = [expected.studentId, expected.store, expected.key];
    const rootStore = expected.store === "subjects" || expected.store === "learningItems" ? expected.store : undefined;
    if (
        remoteVersion !== undefined &&
        (!rootStore || !isRootSyncVersion(remoteVersion) || !isRootSyncKey(expected.key))
    )
    {
        throw new Error("遠隔基準版の形式を確認できません");
    }
    const basisKey =
        rootStore && remoteVersion !== undefined ? rootSyncBasesKey(expected.studentId, rootStore) : undefined;
    const db = await openDb();
    const tx = db.transaction(
        basisKey || expected.store === "tests" ? ["pendingUpdates", "meta"] : "pendingUpdates",
        "readwrite",
    );
    let failure: unknown;
    let matched = false;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("未送信記録の確認に失敗しました"));
    });
    try
    {
        const pending = tx.objectStore("pendingUpdates");
        const basis = basisKey ? tx.objectStore("meta").get(basisKey) : undefined;
        const journals = expected.store === "tests" ? atomicJournalReads(tx) : undefined;
        const req = pending.get(key);
        const reads = journals ? [req, journals.keys, journals.values] : [req];
        let remaining = reads.length;
        const check = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                if (journals && !atomicJournalAllows(journals, expected.studentId))
                {
                    return;
                }
                const current = req.result as PendingUpdate | undefined;
                if (
                    current &&
                    current.studentId === expected.studentId &&
                    current.store === expected.store &&
                    current.key === expected.key &&
                    current.revision === expected.revision
                )
                {
                    if (basisKey && basis && remoteVersion !== undefined)
                    {
                        tx.objectStore("meta").put(
                            mergeRootSyncBase(basis.result, { key: expected.key, version: remoteVersion }),
                            basisKey,
                        );
                    }
                    if (expected.store === "tests")
                    {
                        tx.objectStore("meta").delete(atomicTestBaselineKey(expected.studentId));
                    }
                    pending.delete(key);
                    matched = true;
                }
            }
            catch (error)
            {
                failure = error;
                tx.abort();
            }
        };
        for (const r of reads)
        {
            r.onsuccess = check;
        }
    }
    catch (error)
    {
        failure = error;
        tx.abort();
    }
    await committed;
    return matched;
}

/** SYNC-07d-1: 単独のテスト・前提リンクの削除と削除ログ登録を同じtxで行う。 */
export function deleteSyncedLeaf(storeName: "tests", key: string): Promise<void>;
export function deleteSyncedLeaf(storeName: "prerequisites", key: [string, string]): Promise<void>;
export async function deleteSyncedLeaf(
    storeName: "tests" | "prerequisites",
    key: string | [string, string],
): Promise<void>
{
    const ids = typeof key === "string" ? [key] : key;
    if (
        (storeName === "tests" ? typeof key !== "string" : !Array.isArray(key) || key.length !== 2) ||
        !ids.every(id => typeof id === "string" && id.length > 0 && !/[^A-Za-z0-9_-]/.test(id))
    )
    {
        throw new Error("削除対象のキーが不正です");
    }
    const table = storeName === "tests" ? "test" : "prerequisite";
    const logKey = ids.join("|");
    const db = await openDb();
    const tx = db.transaction(
        storeName === "tests"
            ? [storeName, "deletions", "pendingUpdates", "meta"]
            : [storeName, "deletions", "pendingUpdates"],
        "readwrite",
    );
    const store = tx.objectStore(storeName);
    const logs = tx.objectStore("deletions");
    let failure: unknown;
    // リクエストエラー時もabortの完了まで待ち、ロールバック後に失敗を返す。
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("削除の保存に失敗しました"));
    });
    const abort = (error: unknown) =>
    {
        failure = error;
        tx.abort();
    };
    const rowReq = store.get(key);
    rowReq.onsuccess = () =>
    {
        const row = rowReq.result as { studentId?: string } | undefined;
        if (!row)
        {
            return;
        } // 存在しなければ従来どおり何も変更しない。
        if (typeof row.studentId !== "string" || !row.studentId.trim())
        {
            abort(new Error("削除対象の所有者を確認できません"));
            return;
        }
        const owner = row.studentId;
        const logReq = logs.get([table, logKey]);
        const journals = storeName === "tests" ? atomicJournalReads(tx) : undefined;
        let remaining = journals ? 3 : 1;
        const checked = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                if (journals && !atomicJournalAllows(journals, owner))
                {
                    throw new Error("未確定の一括保存操作があるため端末データを保持しました");
                }
                const previous = logReq.result as Deletion | undefined;
                if (previous && previous.studentId !== owner)
                {
                    throw new Error("削除ログの所有者が一致しません");
                }
                const log: Deletion = {
                    table,
                    key: logKey,
                    studentId: owner,
                    at: new Date().toISOString(),
                    revision: deletionRevision(),
                };
                store.delete(key);
                tx.objectStore("pendingUpdates").delete([owner, storeName, JSON.stringify(key)]);
                logs.put(log);
            }
            catch (error)
            {
                abort(error);
            }
        };
        logReq.onsuccess = checked;
        if (journals)
        {
            journals.keys.onsuccess = journals.values.onsuccess = checked;
        }
    };
    await committed;
}

/** SYNC-07d-3: 選択されたテスト全件の削除とログ登録を同じtxで行う。
 * 対象が1件でも存在しない場合は何も変更せずfalseを返す。
 */
export async function deleteTestBatch(testIds: readonly string[]): Promise<boolean>
{
    const ids = [...new Set(testIds)];
    if (!ids.length)
    {
        throw new Error("消すテストを選んでください");
    }
    if (ids.some(id => typeof id !== "string" || !id || /[^A-Za-z0-9_-]/.test(id)))
    {
        throw new Error("削除対象のキーが不正です");
    }
    const db = await openDb();
    const tx = db.transaction(["tests", "deletions", "pendingUpdates", "meta"], "readwrite");
    const tests = tx.objectStore("tests");
    const logs = tx.objectStore("deletions");
    let failure: unknown;
    let applied = false;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("テストの削除に失敗しました"));
    });
    try
    {
        const rows = ids.map(id => tests.get(id));
        const previous = ids.map(id => logs.get(["test", id]));
        const journals = atomicJournalReads(tx);
        const reads = [...rows, ...previous, journals.keys, journals.values];
        let remaining = reads.length;
        const checked = () =>
        {
            if (--remaining !== 0)
            {
                return;
            }
            try
            {
                const selected = rows.map(req => req.result as Test | undefined);
                if (selected.some(row => !row))
                {
                    return;
                }
                const owner = selected[0]!.studentId;
                if (typeof owner !== "string" || !owner.trim())
                {
                    throw new Error("削除対象の所有者を確認できません");
                }
                if (!atomicJournalAllows(journals, owner))
                {
                    throw new Error("未確定の一括保存操作があるため端末データを保持しました");
                }
                const requireOwner = (row: { studentId: string }, relation: string) =>
                {
                    if (row.studentId !== owner)
                    {
                        throw new Error("削除対象の所有者が一致しません（" + relation + "）");
                    }
                };
                const requireParent = (actual: string, expected: string, relation: string) =>
                {
                    if (!expected || actual !== expected)
                    {
                        throw new Error("削除対象の参照先が一致しません（" + relation + "）");
                    }
                };
                for (const row of selected)
                {
                    const t = row!;
                    requireOwner(t, "test");
                    const questions = new Set(t.questions.map(q => q.questionId));
                    for (const q of t.questions)
                    {
                        requireOwner(q, "question");
                        requireParent(q.testId, t.testId, "question → test");
                    }
                    for (const a of t.attempts)
                    {
                        requireOwner(a, "attempt");
                        requireParent(a.testId, t.testId, "attempt → test");
                        for (const x of a.answers)
                        {
                            requireOwner(x, "answer");
                            requireParent(x.attemptId, a.attemptId, "answer → attempt");
                            if (!x.questionId || !questions.has(x.questionId))
                            {
                                throw new Error("削除対象の参照先が一致しません（answer → question）");
                            }
                        }
                    }
                }
                for (const req of previous)
                {
                    const log = req.result as Deletion | undefined;
                    if (log)
                    {
                        requireOwner(log, "deletions");
                    }
                }
                // 全対象の検証とログ生成が終わってから書込要求を発行する。
                const at = new Date().toISOString();
                const entries: Deletion[] = ids.map(key => ({
                    table: "test",
                    key,
                    studentId: owner,
                    at,
                    revision: deletionRevision(),
                }));
                for (const id of ids)
                {
                    tests.delete(id);
                    tx.objectStore("pendingUpdates").delete([owner, "tests", JSON.stringify(id)]);
                }
                for (const entry of entries)
                {
                    logs.put(entry);
                }
                applied = true;
            }
            catch (error)
            {
                failure = error;
                tx.abort();
            }
        };
        for (const req of reads)
        {
            req.onsuccess = checked;
        }
    }
    catch (error)
    {
        failure = error;
        tx.abort();
    }
    await committed;
    return applied;
}

/** SYNC-07d-2a: 学習項目と関連行・資料本体・削除ログをまとめて削除する。 */
export async function deleteLearningItemTree(itemId: string): Promise<void>
{
    await deleteLocalTree("learningItems", itemId);
}

/** SYNC-07d-2b: 科目内の全学習項目を一括削除する。 */
export async function deleteSubjectTree(subjectId: string): Promise<void>
{
    await deleteLocalTree("subjects", subjectId);
}

/** 共通の検証・削除を同じreadwrite txに閉じ込める。 */
async function deleteLocalTree(rootStore: "subjects" | "learningItems", id: string): Promise<void>
{
    const validId = (value: string) => typeof value === "string" && value.length > 0 && !/[^A-Za-z0-9_-]/.test(value);
    if (!validId(id))
    {
        throw new Error("削除対象のキーが不正です");
    }
    const db = await openDb();
    const stores: StoreName[] = [
        "subjects",
        "learningItems",
        "prerequisites",
        "notes",
        "tests",
        "materials",
        "materialContents",
        "deletions",
        "pendingUpdates",
        "meta",
    ];
    const tx = db.transaction(stores, "readwrite");
    const os = (name: StoreName) => tx.objectStore(name);
    let failure: unknown;
    const committed = new Promise<void>((resolve, reject) =>
    {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error("科目または学習項目の削除に失敗しました"));
    });
    const abort = (error: unknown) =>
    {
        failure = error;
        tx.abort();
    };
    const rootReq = os(rootStore).get(id);
    rootReq.onsuccess = () =>
    {
        try
        {
            const root = rootReq.result as Subject | LearningItem | undefined;
            // 親がない場合は所属が確認できない孤立データを消さない。
            if (!root)
            {
                return;
            }
            const owner = root.studentId;
            if (typeof owner !== "string" || !owner.trim())
            {
                throw new Error("削除対象の所有者を確認できません");
            }
            const wholeSubject = rootStore === "subjects";
            const subjectId = wholeSubject ? id : (root as LearningItem).subjectId;
            const parentReq = os("subjects").get(subjectId);
            const itemsReq = os("learningItems").getAll();
            const linksReq = os("prerequisites").getAll();
            // 科目削除時は全候補を読み、後で対象の学習項目IDだけに絞る。
            // 資料本体は読み込まず、削除対象のキーだけを使う。
            const children = (name: "notes" | "tests" | "materials") =>
                wholeSubject ? os(name).getAll() : os(name).index("itemId").getAll(id);
            const notesReq = children("notes");
            const testsReq = children("tests");
            const materialsReq = children("materials");
            const logsReq = os("deletions").getAll();
            const journals = atomicJournalReads(tx);
            const reads = [
                parentReq,
                itemsReq,
                linksReq,
                notesReq,
                testsReq,
                materialsReq,
                logsReq,
                journals.keys,
                journals.values,
            ];
            let remaining = reads.length;
            const checked = () =>
            {
                if (--remaining !== 0)
                {
                    return;
                }
                try
                {
                    const requireOwner = (row: { studentId: string } | undefined, relation: string) =>
                    {
                        if (!row || row.studentId !== owner)
                        {
                            throw new Error("削除対象の所有者が一致しません（" + relation + "）");
                        }
                    };
                    if (!atomicJournalAllows(journals, owner))
                    {
                        throw new Error("未確定の一括保存操作があるため端末データを保持しました");
                    }
                    requireOwner(parentReq.result as Subject | undefined, "subject");
                    const items = new Map((itemsReq.result as LearningItem[]).map(i => [i.itemId, i]));
                    const targets = Array.from(items.values()).filter(i =>
                        wholeSubject ? i.subjectId === subjectId : i.itemId === id);
                    for (const item of targets)
                    {
                        requireOwner(item, "learning_item");
                        if (!validId(item.itemId))
                        {
                            throw new Error("削除対象のキーが不正です（learning_item）");
                        }
                    }
                    const targetIds = new Set(targets.map(i => i.itemId));
                    const links = (linksReq.result as Prerequisite[]).filter(
                        p => targetIds.has(p.itemId) || targetIds.has(p.prereqItemId),
                    );
                    const notes = (notesReq.result as Note[]).filter(n => targetIds.has(n.itemId));
                    const tests = (testsReq.result as Test[]).filter(t => targetIds.has(t.itemId));
                    const materials = (materialsReq.result as Material[]).filter(m => targetIds.has(m.itemId));
                    const logKeys = targets.map(i => ({ table: "learning_item", key: i.itemId }));
                    if (wholeSubject)
                    {
                        logKeys.push({ table: "subject", key: id });
                    }
                    const existing = new Map((logsReq.result as Deletion[]).map(d => [JSON.stringify([d.table, d.key]), d]));
                    for (const entry of logKeys)
                    {
                        const previous = existing.get(JSON.stringify([entry.table, entry.key]));
                        if (previous)
                        {
                            requireOwner(previous, "deletions");
                        }
                    }
                    for (const p of links)
                    {
                        requireOwner(p, "prerequisite");
                        for (const id of [p.itemId, p.prereqItemId])
                        {
                            const peer = items.get(id);
                            requireOwner(peer, "prerequisite → learning_item");
                            if (peer?.subjectId !== subjectId)
                            {
                                throw new Error("削除対象の所属科目が一致しません（prerequisite）");
                            }
                        }
                    }
                    const requireParent = (actual: string, expected: string, relation: string) =>
                    {
                        if (!expected || actual !== expected)
                        {
                            throw new Error("削除対象の参照先が一致しません（" + relation + "）");
                        }
                    };
                    for (const n of notes)
                    {
                        requireOwner(n, "note");
                        for (const p of n.parts)
                        {
                            requireOwner(p, "note_part");
                            requireParent(p.noteId, n.noteId, "note_part → note");
                            for (const w of p.words)
                            {
                                requireOwner(w, "word");
                                requireParent(w.partId, p.partId, "word → note_part");
                            }
                        }
                    }
                    for (const t of tests)
                    {
                        requireOwner(t, "test");
                        const questions = new Set(t.questions.map(q => q.questionId));
                        for (const q of t.questions)
                        {
                            requireOwner(q, "question");
                            requireParent(q.testId, t.testId, "question → test");
                        }
                        for (const a of t.attempts)
                        {
                            requireOwner(a, "attempt");
                            requireParent(a.testId, t.testId, "attempt → test");
                            for (const x of a.answers)
                            {
                                requireOwner(x, "answer");
                                requireParent(x.attemptId, a.attemptId, "answer → attempt");
                                if (!x.questionId || !questions.has(x.questionId))
                                {
                                    throw new Error("削除対象の参照先が一致しません（answer → question）");
                                }
                            }
                        }
                    }
                    for (const m of materials)
                    {
                        // 所有者欄がない旧形式は、同じtxで確認済みの親からのみ判断する。
                        if (m.studentId !== undefined && m.studentId !== "")
                        {
                            requireOwner(m, "material");
                        }
                    }
                    // 検証がすべて成功するまで削除・書込リクエストを発行しない。
                    const at = new Date().toISOString();
                    const logs: Deletion[] = logKeys.map(entry => ({
                        ...entry,
                        studentId: owner,
                        at,
                        revision: deletionRevision(),
                    }));
                    // 検証済みの所有者・主キーに対応する更新記録だけを同じtxで消す。
                    const remove = (store: SyncedStore, key: string | string[]) =>
                    {
                        os(store).delete(key);
                        os("pendingUpdates").delete([owner, store, JSON.stringify(key)]);
                    };
                    for (const p of links)
                    {
                        remove("prerequisites", [p.itemId, p.prereqItemId]);
                    }
                    for (const n of notes)
                    {
                        remove("notes", n.noteId);
                    }
                    for (const t of tests)
                    {
                        remove("tests", t.testId);
                    }
                    for (const m of materials)
                    {
                        os("materials").delete(m.materialId);
                        os("materialContents").delete(m.materialId);
                    }
                    for (const item of targets)
                    {
                        remove("learningItems", item.itemId);
                    }
                    if (wholeSubject)
                    {
                        remove("subjects", id);
                    }
                    // 従来どおり学習項目と科目のログを残す。他の既存ログは消さない。
                    // クラウドの子孫は既存のCASCADEに任せる。
                    for (const log of logs)
                    {
                        os("deletions").put(log);
                    }
                }
                catch (error)
                {
                    abort(error);
                }
            };
            for (const req of reads)
            {
                req.onsuccess = checked;
            }
        }
        catch (error)
        {
            abort(error);
        }
    };
    await committed;
}

/** SYNC-07a: 送信した版と現在の版が一致する場合だけ削除ログを消費する。 */
export async function acknowledgeDeletion(sent: Deletion): Promise<boolean>
{
    const db = await openDb();
    const tx = db.transaction("deletions", "readwrite");
    const store = tx.objectStore("deletions");
    const key = [sent.table, sent.key];
    let matched = false;
    const req = store.get(key);
    req.onsuccess = () =>
    {
        const current = req.result as Deletion | undefined;
        if (
            current &&
            current.table === sent.table &&
            current.key === sent.key &&
            current.studentId === sent.studentId &&
            current.at === sent.at &&
            current.revision === sent.revision
        )
        {
            store.delete(key);
            matched = true;
        }
    };
    // 読み取りと削除を同じトランザクションで行い、コミット後に返す。
    await done(tx);
    return matched;
}

/** 前提関係の変更計画を作る関数 */
export type PrerequisiteEdit = (
    items: LearningItem[],
    links: Prerequisite[],
) => {
    studentId: string;
    add: Link[];
    remove: Link[];
};

/**
 * 前提関係の検証・追加・削除・削除記録を
 * 同一トランザクションで処理する。
 */
export async function editPrerequisites(plan: PrerequisiteEdit): Promise<void>
{
    const db = await openDb();

    const tx = db.transaction(["learningItems", "prerequisites", "deletions", "pendingUpdates"], "readwrite");

    const items = tx.objectStore("learningItems");
    const links = tx.objectStore("prerequisites");
    const deletions = tx.objectStore("deletions");
    const pending = tx.objectStore("pendingUpdates");

    let failure: unknown;

    // 同じreadwrite txで先に削除ログを読む。後続のitem/link読込までに結果が確定する。
    const logReq = deletions.getAll();
    const itemReq = items.getAll();

    itemReq.onsuccess = () =>
    {
        const linkReq = links.getAll();

        linkReq.onsuccess = () =>
        {
            try
            {
                // planに渡す前の所有者を記録する。対象外の行には触れない。
                const owners = new Map(
                    (linkReq.result as Prerequisite[]).map(
                        l => [JSON.stringify([l.itemId, l.prereqItemId]), l.studentId] as const,
                    ),
                );
                const changes = plan(itemReq.result as LearningItem[], linkReq.result as Prerequisite[]);

                const previousLogs = new Map(
                    (logReq.result as Deletion[]).map(d => [JSON.stringify([d.table, d.key]), d] as const),
                );
                const requireLogOwner = (l: Link, studentId: string) =>
                {
                    const previous = previousLogs.get(JSON.stringify(["prerequisite", `${l.itemId}|${l.prereqItemId}`]));
                    if (previous && previous.studentId !== studentId)
                    {
                        throw new Error("削除ログの所有者が一致しません");
                    }
                };
                const t = new Date().toISOString();

                for (const l of changes.remove)
                {
                    const identity = pendingIdentity("prerequisites", { ...l, studentId: changes.studentId });
                    if (!owners.has(identity.key) || owners.get(identity.key) !== identity.studentId)
                    {
                        throw new Error("削除対象の前提関係の所有者が一致しません");
                    }
                    requireLogOwner(l, identity.studentId);
                    links.delete(identity.rawKey);
                    // 削除ログへの移行も同じtxで行う。
                    pending.delete([identity.studentId, "prerequisites", identity.key]);

                    deletions.put({
                        table: "prerequisite",
                        key: `${l.itemId}|${l.prereqItemId}`,
                        studentId: changes.studentId,
                        at: t,
                        revision: deletionRevision(),
                    } satisfies Deletion);
                }

                for (const l of changes.add)
                {
                    const row: Prerequisite = {
                        itemId: l.itemId,
                        prereqItemId: l.prereqItemId,
                        studentId: changes.studentId,
                        updatedAt: t,
                    };
                    const identity = pendingIdentity("prerequisites", row);
                    if (owners.has(identity.key) && owners.get(identity.key) !== identity.studentId)
                    {
                        throw new Error("追加対象の前提関係の所有者が一致しません");
                    }
                    requireLogOwner(l, identity.studentId);
                    // 同一所有者の旧削除ログは送達確認まで保持する。再追加は別の新版にする。
                    links.put(row);
                    pending.put({
                        studentId: identity.studentId,
                        store: "prerequisites",
                        key: identity.key,
                        revision: deletionRevision(),
                    } satisfies PendingUpdate);
                }
            }
            catch (e)
            {
                failure = e;
                tx.abort();
            }
        };
    };

    try
    {
        await new Promise<void>((resolve, reject) =>
        {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
    }
    catch (e)
    {
        throw failure ?? e ?? new Error("前提関係の保存に失敗しました");
    }
}
/**
 * テストの読み込みと更新を
 * 同一トランザクションで行う。
 */
export async function editStoredTest<T>(
    testId: string,
    edit: (row: Test) => {
        test: Test;
        result: T;
    },
): Promise<T>
{
    const db = await openDb();

    const tx = db.transaction(["tests", "pendingUpdates", "deletions"], "readwrite");

    const store = tx.objectStore("tests");
    const pending = tx.objectStore("pendingUpdates");

    let failure: unknown;
    let result!: T;

    const logReq = tx.objectStore("deletions").get(directDeletionKey("tests", testId));
    const req = store.get(testId);

    req.onsuccess = () =>
    {
        try
        {
            const row = req.result as Test | undefined;

            if (!row)
            {
                throw new Error("テストが見つかりません");
            }

            // コールバックが元の行を変更する場合も、元の所有者・キーを比較する。
            const before = pendingIdentity("tests", row);
            requireDeletionOwner(logReq.result as Deletion | undefined, before.studentId);
            const updated = edit(row);
            const saved = structuredClone(updated.test);
            const identity = pendingIdentity("tests", saved);
            if (before.rawKey !== testId || identity.key !== before.key || identity.studentId !== before.studentId)
            {
                throw new Error("テストの所有者またはキーを変更できません");
            }
            store.put(saved);
            pending.put({
                studentId: identity.studentId,
                store: "tests",
                key: identity.key,
                revision: deletionRevision(),
            } satisfies PendingUpdate);

            result = updated.result;
        }
        catch (e)
        {
            failure = e;
            tx.abort();
        }
    };

    try
    {
        await new Promise<void>((resolve, reject) =>
        {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
    }
    catch (e)
    {
        throw failure ?? e ?? new Error("テストの保存に失敗しました");
    }

    return result;
}
