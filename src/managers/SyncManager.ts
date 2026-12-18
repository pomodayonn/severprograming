// SyncManager（Entity Manager／フロントエンド）：端末（IndexedDB）とアカウント（Neon）のデータをそろえる
// ・Neon の Data API（PostgREST の形）を、ログインの JWT を付けて HTTP で直接呼ぶ（Render のサーバーは通さない）
// ・どの行を読み書きできるかは、Neon の RLS が JWT の学生IDで決める（db/rls.sql）
// ・.env に VITE_NEON_DATA_API_URL がなければ何もしない（端末だけで動く）
// ・資料と文字起こしは端末だけなので、同期しない
//
// 端末（IndexedDB）とクラウド（Neon）のデータをそろえる係である。
// ・pullAll（受け取る）：ログインしたとき・「クラウドから更新」を押したとき。Neon から自分のデータを全部もらい、端末のデータをそれに置き換える
//     → だから別の端末で作った科目も出てくる
//     置き換えは1つのトランザクションでする（途中で止まっても、端末のデータが空にならない）
// ・pullIfStale（古ければ受け取る）：ページを開き直したとき。前回受け取ってから30分たっていなければ受け取らず、端末のデータをそのまま使う
// ・pushChanges（送信）：未送信の変更記録と削除ログに基づいて対象データを送信する。
//     → 毎回全部を送らないので速い
// ・ノートの競合（UC-018 代替フロー(2)）：ノートは「アカウントの更新日時（updated_at）が、前回受け取った・送ったときのまま
//     （noteBases に覚えておく）なら書き換える」という条件付きで送る。書き換わらなければ、別の端末で新しく保存されたということなので、送らずに
//     競合したノートを noteConflicts に記録し、NoteConflictListener で画面に通知する。学生が採用する内容を選択する（keepMineNote・takeRemoteNote）。
//     保存したときだけでなく、ネットにつながり直して送ったとき・「クラウドから更新」のときも、見つかったらすぐ知らせる
// Neon の表は「subject_name」のような snake_case、beans は「subjectName」のような camelCase なので、ここで書き換えている。
// 「自分のデータだけ」に絞るのは Neon の RLS（db/rls.sql）。JWT の中の学生IDを見て、他人の行は返さない
import { Subject } from "../beans/Subject";
import { LearningItem } from "../beans/LearningItem";
import { Prerequisite } from "../beans/Prerequisite";
import { Note } from "../beans/Note";
import { NotePart } from "../beans/NotePart";
import { Word } from "../beans/Word";
import { Test } from "../beans/Test";
import { Question } from "../beans/Question";
import { Attempt } from "../beans/Attempt";
import { Answer } from "../beans/Answer";
import { now } from "../beans/DateTime";
import { PartType } from "../enums/PartType";
import type { TestType } from "../enums/TestType";
import type { NeonAuthClient } from "../boundary/NeonAuthClient";
import type { LearningItem as Item } from "../beans/LearningItem";
import type { NoteConflict, NoteConflictListener } from "../interfaces/NoteConflictListener";
import {
    del,
    get,
    put,
    replaceStudentData,
    readPushSnapshot,
    readTrackedPushSnapshot,
    selectPendingPushCandidates,
    prepareLocalPushPlan,
    commitNoteConflictResolution,
    acknowledgePendingUpdate,
    isRootSyncVersion,
    commitRootNameResolution,
    type Deletion,
    type PendingUpdate,
    type TestSyncVersion,
    type TestSyncBase,
    validTestSyncBase,
    commitTestConflictResolution,
    type TestConflictEdit,
    type DeletionAwarePushSnapshot,
    planTestHistoryMerge,
    commitTestHistoryMerge,
} from "../dao/idb";
import { isPullStale } from "../lib/logic";
import { withSyncExclusive } from "../lib/syncExclusive";
import { validateReceivedGraphRows } from "../lib/receivedGraph";
import { AppError } from "./common";
import { TEST_DATE_FIELDS, TEST_ROW_ID_KEYS } from "../lib/rowUtil";

type Row = Record<string, unknown>;
type TestTable = TestSyncVersion["table"];
const testRowKey = (table: TestTable, id: unknown): string => JSON.stringify([table, id]);
/** Compare timestamptz without losing the final three fractional digits. */
function sameTestField(key: string, a: unknown, b: unknown): boolean
{
    if ((!TEST_DATE_FIELDS.has(key) && key !== "updated_at") || a === null)
    {
        return a === b;
    }
    if (!isRootSyncVersion(a) || !isRootSyncVersion(b))
    {
        return false;
    }
    const micros = (v: string) => (v.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3);
    return Date.parse(a) === Date.parse(b) && micros(a) === micros(b);
}
function testDeliveryRows(t: Test): Record<TestTable, Row[]>
{
    return {
        test: [
            {
                test_id: t.testId,
                item_id: t.itemId,
                test_type: t.testType,
                question_count: t.questionCount,
                created_at: t.createdAt,
                last_taken_at: t.lastTakenAt,
            },
        ],
        question: t.questions.map(q => ({
            question_id: q.questionId,
            test_id: t.testId,
            number: q.number,
            question_text: q.questionText,
            model_answer: q.modelAnswer,
            explanation: q.explanation,
        })),
        attempt: t.attempts.map(a => ({
            attempt_id: a.attemptId,
            test_id: t.testId,
            attempt_no: a.attemptNo,
            taken_at: a.takenAt,
        })),
        answer: t.attempts.flatMap(a =>
            a.answers.map(x => ({
                answer_id: x.answerId,
                attempt_id: a.attemptId,
                question_id: x.questionId,
                student_answer: x.studentAnswer,
                correct: x.correct,
                answered_at: x.answeredAt,
            }))),
    };
}
export interface TestContentConflict {
    pending: PendingUpdate;
    snapshot: DeletionAwarePushSnapshot;
    versions: TestSyncVersion[];
    edits: TestConflictEdit[];
}
export interface TestHistoryConflict {
    pending: PendingUpdate;
    snapshot: DeletionAwarePushSnapshot;
    remote: Test;
    added: number[];
    renumbered: NonNullable<ReturnType<typeof planTestHistoryMerge>>["renumbered"];
}
export interface RootNameConflict {
    pending: PendingUpdate;
    local: Row;
    bases: unknown;
    allDeletions: unknown[];
    localName: string;
    remoteName: string;
    remoteVersion: string;
}
export class SyncError extends AppError
{}
// shape列の欠落が明示された場合だけ互換送信を許す。一般400・認証・通信失敗とは区別。
class MissingNoteShapeColumn extends SyncError
{}
function isMissingNoteShapeColumn(value: unknown, method: string): boolean
{
    if (!value || typeof value !== "object")
    {
        return false;
    }
    const { code, message } = value as Row;
    return (
        (code === "42703" && message === "column note_part.shape does not exist") ||
        (method === "POST" &&
            code === "PGRST204" &&
            message === "Could not find the 'shape' column of 'note_part' in the schema cache")
    );
}

/**
 * クラウドから受信したデータの主キーと
 * 親子関係の整合性を検証する。
 *
 * 不整合がある場合は端末データを
 * 置き換える前に処理を中止する。
 */
function validateReceivedGraph(data: Record<string, Row[]>): void
{
    validateReceivedGraphRows(data, (detail): never =>
    {
        throw new SyncError(
            `受信データの整合性を確認できません。端末のデータを保護するため最新化を中止しました（${detail}）`,
        );
    });
}

/** 削除ログ全件を検証し、通信前に対象パスを確定する。
 * 不正なログは自動修復・削除せず、その回の同期を中止する。
 */
function prepareOutgoingDeletions(sid: string, logs: Deletion[]): { log: Deletion; path: string }[]
{
    const fail = (detail: string): never =>
    {
        throw new SyncError(`削除ログの整合性を確認できません（${detail}）`);
    };
    // newId() は英数字。既存のハイフン・アンダースコア付きIDも許容する。
    // フィルタ構文に使われる文字や空欄を含むIDは安全のため保留する。
    const validId = (id: string) => id.length > 0 && !/[^A-Za-z0-9_-]/.test(id);
    const seen = new Set<string>();
    const prepared = logs.map((d) =>
    {
        if (!d || typeof d !== "object")
        {
            return fail("形式");
        }
        if (d.studentId !== sid)
        {
            return fail("所有者");
        }
        if (
            typeof d.table !== "string" ||
            (d.table !== "prerequisite" && !Object.prototype.hasOwnProperty.call(KEY, d.table))
        )
        {
            return fail("テーブル名");
        }
        if (typeof d.key !== "string")
        {
            return fail("主キー");
        }
        if (typeof d.at !== "string" || !Number.isFinite(Date.parse(d.at)) || new Date(d.at).toISOString() !== d.at)
        {
            return fail("削除日時");
        }
        if (
            d.revision !== undefined &&
            (typeof d.revision !== "string" || d.revision.length !== 32 || /[^a-f0-9]/.test(d.revision))
        )
        {
            return fail("削除ログの版");
        }
        let filter: string;
        if (d.table === "prerequisite")
        {
            const ids = d.key.split("|");
            if (ids.length !== 2 || !ids.every(validId))
            {
                return fail("複合キー");
            }
            filter = `item_id=eq.${enc(ids[0])}&prereq_item_id=eq.${enc(ids[1])}`;
        }
        else
        {
            if (!validId(d.key))
            {
                return fail("主キー");
            }
            filter = `${KEY[d.table]}=eq.${enc(d.key)}`;
        }
        const identity = JSON.stringify([d.table, d.key]);
        if (seen.has(identity))
        {
            return fail("重複");
        }
        seen.add(identity);
        return { log: d, path: `/${d.table}?${filter}` };
    });
    // 日時の形式を全件確認してから並べ替える。
    return prepared.sort((a, b) => a.log.at.localeCompare(b.log.at));
}

/** 今回送るルート行と、その親を端末の保存済みデータで検証する。
 * 親は今回の送信対象でなくてもよいが、同じ学生のものでなければならない。
 */
function validateOutgoingRoots(
    sid: string,
    allSubjects: Subject[],
    allItems: LearningItem[],
    items: LearningItem[],
    prereqs: Prerequisite[],
    notes: Note[],
    tests: Test[],
): void
{
    const subjectIds = new Set(allSubjects.filter(x => x.studentId === sid).map(x => x.subjectId));
    const itemById = new Map(allItems.filter(x => x.studentId === sid).map(x => [x.itemId, x]));
    const validId = (id: string) => typeof id === "string" && id.trim().length > 0;
    const fail = (relation: string): never =>
    {
        throw new SyncError(`送信データの参照先を確認できません（${relation}）`);
    };
    const checkSubject = (item: LearningItem) =>
    {
        if (!validId(item.subjectId) || !subjectIds.has(item.subjectId))
        {
            fail("learning_item → subject");
        }
    };
    const requireItem = (id: string, relation: string): LearningItem =>
    {
        const item = validId(id) ? itemById.get(id) : undefined;
        if (!item)
        {
            return fail(relation);
        }
        checkSubject(item);
        return item;
    };
    for (const item of items)
    {
        checkSubject(item);
    }
    for (const link of prereqs)
    {
        const item = requireItem(link.itemId, "prerequisite → item_id");
        const parent = requireItem(link.prereqItemId, "prerequisite → prereq_item_id");
        if (item.itemId === parent.itemId)
        {
            fail("prerequisite の自己参照");
        }
        if (item.subjectId !== parent.subjectId)
        {
            fail("prerequisite の科目不一致");
        }
    }
    for (const note of notes)
    {
        requireItem(note.itemId, "note → learning_item");
    }
    for (const test of tests)
    {
        requireItem(test.itemId, "test → learning_item");
    }
}

/** 保存済みの入れ子データを送信前に検証する。
 * 送信時に親IDや所有者を付け直す処理で不整合を隠さない。
 */
function validateOutgoingChildren(sid: string, notes: Note[], tests: Test[]): void
{
    const owner = (row: { studentId: string }, table: string): void =>
    {
        if (row.studentId !== sid)
        {
            throw new SyncError(`送信データの所有者が一致しません（${table}）`);
        }
    };
    const parent = (actual: string, expected: string, relation: string): void =>
    {
        if (typeof expected !== "string" || !expected.trim() || actual !== expected)
        {
            throw new SyncError(`送信データの親子関係が一致しません（${relation}）`);
        }
    };
    for (const note of notes)
    {
        for (const part of note.parts)
        {
            owner(part, "note_part");
            parent(part.noteId, note.noteId, "note_part → note");
            for (const word of part.words)
            {
                owner(word, "word");
                parent(word.partId, part.partId, "word → note_part");
            }
        }
    }
    // 不完全なテストを送って、遠隔で先行テーブルだけ成功することを防ぐ。
    // 今回送るテスト間でも子の主キーが衝突していないか確認する。
    const questionKeys = new Set<string>(),
        attemptKeys = new Set<string>(),
        answerKeys = new Set<string>();
    const invalid = (detail: string): never =>
    {
        throw new SyncError(`送信データのテスト整合性を確認できません（${detail}）`);
    };
    const uniqueKey = (keys: Set<string>, id: string, detail: string): void =>
    {
        if (typeof id !== "string" || !id.trim() || keys.has(id))
        {
            invalid(detail);
        }
        keys.add(id);
    };
    for (const test of tests)
    {
        if (
            !Number.isSafeInteger(test.questionCount) ||
            test.questionCount < 1 ||
            test.questionCount > 20 ||
            test.questions.length !== test.questionCount
        )
        {
            invalid("test.question_count の不一致");
        }
        const questionIds = new Set<string>(),
            questionNumbers = new Set<number>(),
            attemptNumbers = new Set<number>();
        for (const question of test.questions)
        {
            owner(question, "question");
            parent(question.testId, test.testId, "question → test");
            uniqueKey(questionKeys, question.questionId, "question.question_id の不整合");
            if (
                !Number.isSafeInteger(question.number) ||
                question.number < 1 ||
                question.number > test.questionCount ||
                questionNumbers.has(question.number)
            )
            {
                invalid("question.number の不整合");
            }
            questionNumbers.add(question.number);
            questionIds.add(question.questionId);
        }
        for (const attempt of test.attempts)
        {
            owner(attempt, "attempt");
            parent(attempt.testId, test.testId, "attempt → test");
            uniqueKey(attemptKeys, attempt.attemptId, "attempt.attempt_id の不整合");
            if (!Number.isSafeInteger(attempt.attemptNo) || attempt.attemptNo < 1 || attemptNumbers.has(attempt.attemptNo))
            {
                invalid("attempt.attempt_no の不整合");
            }
            attemptNumbers.add(attempt.attemptNo);
            const answered = new Set<string>();
            for (const answer of attempt.answers)
            {
                owner(answer, "answer");
                if (answer.correct !== null && typeof answer.correct !== "boolean")
                {
                    invalid("answer.correct の不整合");
                }
                parent(answer.attemptId, attempt.attemptId, "answer → attempt");
                if (typeof answer.questionId !== "string" || !answer.questionId.trim() || !questionIds.has(answer.questionId))
                {
                    throw new SyncError("送信データの親子関係が一致しません（answer → question）");
                }
                uniqueKey(answerKeys, answer.answerId, "answer.answer_id の不整合");
                if (answered.has(answer.questionId))
                {
                    invalid("answer の問題重複");
                }
                answered.add(answer.questionId);
            }
            if (answered.size !== questionIds.size)
            {
                invalid("answer の解答数不一致");
            }
        }
    }
}

export class SyncManager
{
    /** 前回同期した日時（学生ごとに端末に保存する） */
    lastSyncedAt: string | null = null;
    private running: Promise<void> | null = null;
    private resolvingNote = false;
    private pulling = false;
    private receiving = false;
    /** ノートの競合を知らせる相手（画面が Controller を通して渡す） */
    private conflictListener: NoteConflictListener | null = null;

    constructor(
        private readonly authClient: NeonAuthClient,
        private readonly dataApiUrl: string | undefined = import.meta.env.VITE_NEON_DATA_API_URL,
    )
    {}

    /** 同期できる状態か（Data API の URL があり、ログインしている） */
    get enabled(): boolean
    {
        return !!this.dataApiUrl && this.authClient.neon;
    }

    /**
   * ログインしたときに、科目・学習項目・前提項目・ノート・テストをアカウントから受け取り、端末に保存する（AccountManager から呼ぶ）。
   * 端末にまだ送っていない変更があれば、先に送ってから受け取る（端末の変更が消えないように）
   */
    async pullAll(expectedStudentId?: string): Promise<void>
    {
        if (!this.enabled)
        {
            return;
        }
        if (this.pulling || this.resolvingNote || this.running)
        {
            throw new SyncError("同期・最新化または競合解決中のため最新化を保留しました");
        }
        this.pulling = true;
        try
        {
            await withSyncExclusive(() => this.pull(expectedStudentId), false);
        }
        finally
        {
            this.receiving = false;
            this.pulling = false;
        }
    }

    private async pull(expectedStudentId?: string): Promise<void>
    {
        const student = await this.authClient.getSession();

        if (!student?.studentId)
        {
            throw new SyncError("ログイン状態を確認できないため最新化できません");
        }

        const sid = student.studentId;
        if (expectedStudentId !== undefined && sid !== expectedStudentId)
        {
            throw new SyncError("同期中にログイン状態が変更されたため最新化を中止しました");
        }
        // 送信中の編集も保護するため、先行送信より前の端末データを覚える。
        const before = await readPushSnapshot(sid);
        // pullAllの共通ロック内で直接送信する。再取得して自分自身を待たない。
        await this.push(sid);

        // 受信開始後は新しい送信を受け付けず、既に待機中の送信があれば最新化を保留する。
        // 端末への保存自体は妨げず、未送信版と既存の置換ガードで保護する。
        this.receiving = true;
        if (this.running)
        {
            throw new SyncError("別の送信が進行中のため最新化を保留しました。再度最新化してください");
        }

        const current = await this.authClient.getSession();

        if (current?.studentId !== sid)
        {
            throw new SyncError("同期中にログイン状態が変更されたため最新化を中止しました");
        }
        const [subjects, items, prereqs, notes, parts, words, tests, questions, attempts, answers] = await Promise.all(
            [
                "subject",
                "learning_item",
                "prerequisite",
                "note",
                "note_part",
                "word",
                "test",
                "question",
                "attempt",
                "answer",
            ].map(t => this.select(sid, t)),
        );
        // ---- Neon の形（スネークケース・別々のテーブル）から、端末の形（beans・入れ子）に戻す ----
        // 受信した全テーブルの所有者を確認する。
        // 不正なデータを端末用の形式へ変換する前に拒否する。
        const received = {
            subject: subjects,
            learning_item: items,
            prerequisite: prereqs,
            note: notes,
            note_part: parts,
            word: words,
            test: tests,
            question: questions,
            attempt: attempts,
            answer: answers,
        };

        for (const [table, rows] of Object.entries(received))
        {
            if (!Array.isArray(rows))
            {
                throw new SyncError(`受信データの形式が不正です（${table}）`);
            }

            if (rows.some(row => row?.student_id !== sid))
            {
                throw new SyncError(`受信データの所有者が一致しないため最新化を中止しました（${table}）`);
            }
        }
        // 親子関係が不完全な受信データで
        // 端末データを置き換えない。
        validateReceivedGraph(received);

        const wordsBy = group(words, "part_id");
        const partsBy = group(parts, "note_id");

        const qBy = group(questions, "test_id");
        const aBy = group(attempts, "test_id");
        const ansBy = group(answers, "attempt_id");
        const sub = subjects.map(
            r =>
                new Subject({
                    subjectId: s(r.subject_id),
                    studentId: sid,
                    subjectName: s(r.subject_name),
                    createdAt: s(r.created_at),
                    updatedAt: s(r.updated_at),
                }),
        );
        const its = items.map(
            r =>
                new LearningItem({
                    itemId: s(r.item_id),
                    studentId: sid,
                    subjectId: s(r.subject_id),
                    itemName: s(r.item_name),
                    createdAt: s(r.created_at),
                    updatedAt: s(r.updated_at),
                }),
        );
        const pres = prereqs.map(
            r =>
                new Prerequisite({
                    studentId: sid,
                    itemId: s(r.item_id),
                    prereqItemId: s(r.prereq_item_id),
                    updatedAt: s(r.updated_at),
                }),
        );
        const nts: Note[] = toNotes(notes, partsBy, wordsBy, sid);
        // 未解決の競合があるノートは、受信時に置き換えず、端末内の内容を保持する。
        // 覚えておく更新日時も前のままにする（そうしないと、次に保存したときに競合に気づけない）
        const oldBases = await this.getBases(sid),
            bases: Record<string, string> = {},
            conflicts: string[] = [];
        for (const r of notes)
        {
            bases[s(r.note_id)] = s(r.updated_at);
        }
        for (const id of await this.getConflicts(sid))
        {
            const i = nts.findIndex(x => x.noteId === id);
            const mine = await get<Note>("notes", id);

            if (!mine)
            {
                continue;
            }

            // 他の学生のデータが混入していないか確認する。
            if (mine.studentId !== sid)
            {
                throw new SyncError("ノートの所有者を確認できないため同期を中止しました");
            }

            // クラウドに存在しない競合ノートを消さない。
            // 端末データの置き換え自体を中止する。
            if (i < 0)
            {
                throw new SyncError(
                    "クラウドに存在しない未解決のノートがあります。端末のデータを保護するため、最新化を中止しました",
                );
            }

            nts[i] = mine;
            bases[id] = oldBases[id] ?? bases[id];
            conflicts.push(id);
        }
        const tss = tests.map(
            r =>
                new Test({
                    testId: s(r.test_id),
                    studentId: sid,
                    itemId: s(r.item_id),
                    testType: s(r.test_type) as TestType,
                    questionCount: num(r.question_count),
                    createdAt: s(r.created_at),
                    lastTakenAt: n(r.last_taken_at),
                    updatedAt: s(r.updated_at),
                    questions: (qBy[s(r.test_id)] ?? [])
                        .map(
                            q =>
                                new Question({
                                    questionId: s(q.question_id),
                                    studentId: sid,
                                    testId: s(q.test_id),
                                    number: num(q.number),
                                    questionText: s(q.question_text),
                                    modelAnswer: s(q.model_answer),
                                    explanation: n(q.explanation),
                                    updatedAt: s(q.updated_at),
                                }),
                        )
                        .sort((a, b) => a.number - b.number),
                    attempts: (aBy[s(r.test_id)] ?? [])
                        .map(
                            a =>
                                new Attempt({
                                    attemptId: s(a.attempt_id),
                                    studentId: sid,
                                    testId: s(a.test_id),
                                    attemptNo: num(a.attempt_no),
                                    takenAt: s(a.taken_at),
                                    updatedAt: s(a.updated_at),
                                    answers: (ansBy[s(a.attempt_id)] ?? []).map(
                                        x =>
                                            new Answer({
                                                answerId: s(x.answer_id),
                                                studentId: sid,
                                                attemptId: s(x.attempt_id),
                                                questionId: s(x.question_id),
                                                studentAnswer: s(x.student_answer),
                                                correct: x.correct === null || x.correct === undefined ? null : !!x.correct,
                                                answeredAt: s(x.answered_at),
                                                updatedAt: s(x.updated_at),
                                            }),
                                    ),
                                }),
                        )
                        .sort((a, b) => a.attemptNo - b.attemptNo),
                }),
        );
        // 受信中にログアウトやアカウント変更が
        // 発生していないか、置換直前に再確認する。
        const latest = await this.authClient.getSession();

        if (latest?.studentId !== sid)
        {
            throw new SyncError("同期中にログイン状態が変更されたため最新化を中止しました");
        }
        // ---- 端末のこの学生のデータを、受け取った内容に置き換える（1つのトランザクションで） ----
        const t = now();
        const replaced = await replaceStudentData(
            sid,
            { subjects: sub, learningItems: its, prerequisites: pres, notes: nts, tests: tss },
            {
                [`lastSyncedAt:${sid}`]: t,
                [`lastPulledAt:${sid}`]: t,
                [`noteBases:${sid}`]: bases,
                [`noteConflicts:${sid}`]: conflicts,
            },
            before,
        );
        if (!replaced)
        {
            throw new SyncError(
                "最新化中に端末のデータが変更されたため、端末のデータを保護して最新化を中止しました。再度最新化してください",
            );
        }
        this.lastSyncedAt = t;
    }

    /**
   * 前回受け取ってから30分以上たっていれば pullAll する。ページを開き直したときに AccountManager から呼ぶ。
   * 30分以内なら、端末のデータ（前回受け取った分＋この端末での変更）をそのまま使う
   */
    async pullIfStale(): Promise<void>
    {
        if (!this.enabled)
        {
            return;
        }
        const student = await this.authClient.getSession();
        if (!student)
        {
            return;
        }
        const last = await get<string>("meta", `lastPulledAt:${student.studentId}`);
        if (isPullStale(last, Date.now()))
        {
            await this.pullAll(student.studentId);
        }
    }

    /** 前回受け取った時刻を忘れる（ログアウトのとき）。次にログインしたら、30分以内でも必ず受け取り直す */
    async forgetPull(studentId: string): Promise<void>
    {
        await del("meta", `lastPulledAt:${studentId}`);
    }

    /**
   * 前回の同期より後に変わったデータ（updatedAt が新しいもの）と、消したデータだけをアカウントに送る。
   * SubjectManager・LearningItemManager・NoteManager・TestManager が保存したあとに呼ぶ。同時に呼ばれても1回ずつ順に送る
   */
    async pushChanges(expectedStudentId?: string, allowIndependentUpdates = false): Promise<void>
    {
        if (!this.enabled)
        {
            return;
        }

        if (this.resolvingNote)
        {
            throw new SyncError("ノートの競合解決中のため同期を保留しました");
        }
        if (this.pulling || this.receiving)
        {
            throw new SyncError("最新化中のため送信を保留しました。端末の変更は保持されています");
        }

        // 待ち行列に入った時点の学生IDを保持する。
        const requested = expectedStudentId
            ? Promise.resolve(expectedStudentId)
            : this.authClient.getSession().then(student => student?.studentId ?? null);

        const prev = this.running ?? Promise.resolve();

        const run = prev.then(async () =>
        {
            const sid = await requested;

            if (!sid)
            {
                throw new SyncError("ログイン状態を確認できないため同期できません");
            }

            await withSyncExclusive(() => this.push(sid, allowIndependentUpdates), false);
        });

        // 先行する同期が失敗しても
        // 後続の同期を実行できるようにする。
        const tail: Promise<void> = run
            .catch(() =>
            {})
            .then(() =>
            {
                if (this.running === tail)
                {
                    this.running = null;
                }
            });

        this.running = tail;

        return run;
    }

    /**
   * まだ送っていない変更をアカウントへ送る。
   * ログアウトで端末のデータを消す前に AccountManager が呼ぶ。
   *
   * 以下の場合は false を返して端末データの削除を止める。
   * ・同期の設定がない
   * ・ログイン状態を確認できない
   * ・通信や競合情報の取得に失敗した
   * ・未解決のノートの競合が残っている
   * ・同期中にアカウントが変更された
   */
    async sendAll(expectedStudentId?: string, allowIndependentUpdates = false): Promise<boolean>
    {
        if (!this.enabled)
        {
            return false;
        }

        try
        {
            // 同期対象の学生を確認する。
            const student = await this.authClient.getSession();
            if (!student || (expectedStudentId !== undefined && student.studentId !== expectedStudentId))
            {
                return false;
            }

            // 端末に保存されている変更をアカウントへ送る。
            await this.pushChanges(student.studentId, allowIndependentUpdates);

            // 未解決の競合が残っている場合は削除を許可しない。
            const conflicts = await this.getConflicts(student.studentId);
            if (conflicts.length > 0)
            {
                return false;
            }

            // 送信中に追加された未送信版・削除ログを成功扱いにしない。
            // 読み取りのみ。遠隔削除や既存ログの消費は行わない。
            const remaining = await readTrackedPushSnapshot(student.studentId);
            if (
                remaining.pendingUpdates.length > 0 ||
                remaining.deletions.length > 0 ||
                prepareLocalPushPlan(student.studentId, remaining).status === "blocked"
            )
            {
                return false;
            }

            // 同期前後でログイン中の学生が変わっていないか確認する。
            const current = await this.authClient.getSession();

            if (!current || current.studentId !== student.studentId)
            {
                return false;
            }

            return true;
        }
        catch
        {
            // 同期結果を確認できない場合はデータ保護を優先する。
            return false;
        }
    }

    /** 手動再送信の保留理由を、ログを消費せず表示する。 */
    async inspectDeletionHold(sid: string): Promise<{ deletions: number; updates: number } | null>
    {
        await this.requireSyncSession(sid);
        const snapshot = await readTrackedPushSnapshot(sid);
        const plan = prepareLocalPushPlan(sid, snapshot);
        await this.requireSyncSession(sid);
        return plan.status === "blocked"
            ? { deletions: plan.deletions.length, updates: snapshot.pendingUpdates.length }
            : null;
    }

    /** ノートの競合を知らせる相手を決める。null なら知らせない */
    setNoteConflictListener(listener: NoteConflictListener | null): void
    {
        this.conflictListener = listener;
    }

    /**
   * まだどちらにするか選んでいないノートがあれば、知らせ直す。
   * 選ぶ前にタブを閉じた場合などのために、ログインしたとき・ページを開き直したときに画面から呼ぶ
   */
    async notifyPendingConflicts(): Promise<void>
    {
        const student = await this.authClient.getSession();
        if (!student)
        {
            return;
        }
        await this.notify(await this.getConflicts(student.studentId));
    }

    /**
   * 「上書きして保存」を選んだとき。アカウントの今の更新日時を「前回見た日時」にして、競合を外す。
   * このあと NoteManager がノートを保存し直すと、この端末の内容がアカウントに送られる
   */
    async keepMineNote(noteId: string): Promise<void>
    {
        return this.withNoteResolution(async () =>
        {
            const student = await this.authClient.getSession();
            if (!student?.studentId)
            {
                throw new SyncError("ログイン状態を確認できません");
            }
            const sid = student.studentId;
            const state = await this.captureNoteConflict(sid, noteId);
            const remote = await this.remoteNoteVersion(sid, noteId);
            if (!remote)
            {
                throw new SyncError("クラウドにノートが存在しないため上書きできません。端末のノートは保持されています");
            }
            await this.requireSyncSession(sid);
            if (!(await commitNoteConflictResolution(sid, state.snapshot, state.bases, state.conflicts, noteId, remote)))
            {
                throw new SyncError("競合解決中に端末の状態が変わったためノートを保持しました");
            }
        });
    }

    /** 明示的な遠隔選択でも、通信開始後の端末編集・版を消さない。 */
    async takeRemoteNote(noteId: string): Promise<Note | null>
    {
        return this.withNoteResolution(async () =>
        {
            const student = await this.authClient.getSession();
            if (!student?.studentId)
            {
                throw new SyncError("ログイン状態を確認できません");
            }
            const sid = student.studentId;
            const state = await this.captureNoteConflict(sid, noteId);
            const id = enc(noteId);
            const rows = await this.request(sid, "GET", `/note?select=*&note_id=eq.${id}`);
            if (!Array.isArray(rows) || rows.length !== 1)
            {
                throw new SyncError("クラウドのノートを一意に確認できません。端末のノートは保持されています");
            }
            const row = rows[0] as Row;
            if (
                !row ||
                row.student_id !== sid ||
                row.note_id !== noteId ||
                row.item_id !== state.local.itemId ||
                typeof row.updated_at !== "string" ||
                !Number.isFinite(Date.parse(row.updated_at))
            )
            {
                throw new SyncError("クラウドのノートの所有者・参照・版を確認できません");
            }
            const readChildren = async (path: string, key: string, parent: string, ids: Set<string>): Promise<Row[]> =>
            {
                const values = await this.request(sid, "GET", path);
                const seen = new Set<string>();
                if (!Array.isArray(values))
                {
                    throw new SyncError("ノートの子データ一覧を確認できません");
                }
                for (const value of values)
                {
                    if (
                        !value ||
                        typeof value !== "object" ||
                        typeof value[key] !== "string" ||
                        !value[key] ||
                        /[^A-Za-z0-9_-]/.test(value[key]) ||
                        value.student_id !== sid ||
                        !ids.has(value[parent]) ||
                        seen.has(value[key])
                    )
                    {
                        throw new SyncError("ノートの子データの所有者・参照・キーを確認できません");
                    }
                    seen.add(value[key]);
                }
                return values as Row[];
            };
            const parts = await readChildren(`/note_part?select=*&note_id=eq.${id}`, "part_id", "note_id", new Set([noteId]));
            const words: Row[] = [];
            for (const batch of chunk(parts, 20))
            {
                const ids = new Set(batch.map(p => s(p.part_id)));
                words.push(
                    ...(await readChildren(
                        `/word?select=*&part_id=in.(${[...ids].map(quote).join(",")})`,
                        "word_id",
                        "part_id",
                        ids,
                    )),
                );
            }
            if (
                new Set(words.map(w => w.word_id)).size !== words.length ||
                    (await this.remoteNoteVersion(sid, noteId)) !== row.updated_at
            )
            {
                throw new SyncError("クラウドのノートが受信中に変更された可能性があるため保持しました");
            }
            const [note] = toNotes([row], group(parts, "note_id"), group(words, "part_id"), sid);
            await this.requireSyncSession(sid);
            if (
                !(await commitNoteConflictResolution(
                    sid,
                    state.snapshot,
                    state.bases,
                    state.conflicts,
                    noteId,
                    row.updated_at,
                    note,
                ))
            )
            {
                throw new SyncError("競合解決中に端末の状態が変わったためノートを保持しました");
            }
            return note;
        });
    }

    /** 再送信が保留されたときだけ、名称が異なる最初の可視行を提示する。書込みはしない。 */
    async inspectRootNameConflict(sid: string): Promise<RootNameConflict | null>
    {
        return this.withNoteResolution(async () =>
        {
            await this.requireSyncSession(sid);
            const snapshot = await readTrackedPushSnapshot(sid);
            const plan = prepareLocalPushPlan(sid, snapshot);
            if (plan.status !== "local-only")
            {
                return null;
            }
            for (const { row, pending } of [...plan.candidates.subjects, ...plan.candidates.learningItems])
            {
                const local = row as unknown as Row;
                const bases =
                    pending.store === "subjects" ? snapshot.rootSyncBases?.subjects : snapshot.rootSyncBases?.learningItems;
                if (bases !== undefined && !Array.isArray(bases))
                {
                    throw new SyncError("遠隔基準版の整合性を確認できません");
                }
                const remote = await this.readRootConflictRow(sid, pending, local);
                if (!remote)
                {
                    continue;
                }
                const localName = local[pending.store === "subjects" ? "subjectName" : "itemName"];
                if (
                    remote.name === localName ||
                    (Array.isArray(bases) && bases.some(b => b?.key === pending.key && b.version === remote.version))
                )
                {
                    continue;
                }
                await this.requireSyncSession(sid);
                return {
                    pending,
                    local,
                    bases,
                    allDeletions: snapshot.allDeletions,
                    localName: localName as string,
                    remoteName: remote.name,
                    remoteVersion: remote.version,
                };
            }
            return null;
        });
    }

    /** 表示した版を再確認してから端末側で新しい送信版を作る。遠隔への書込みは通常CASのみ。 */
    async resolveRootNameConflict(sid: string, conflict: RootNameConflict, choice: "mine" | "theirs"): Promise<void>
    {
        const c = structuredClone(conflict);
        await this.withNoteResolution(async () =>
        {
            if (c.pending.studentId !== sid || (choice !== "mine" && choice !== "theirs"))
            {
                throw new SyncError("名称競合の解決対象を確認できません");
            }
            await this.requireSyncSession(sid);
            const remote = await this.readRootConflictRow(sid, c.pending, c.local);
            if (
                !remote ||
                remote.version !== c.remoteVersion ||
                remote.name !== c.remoteName ||
                c.localName !== c.local[c.pending.store === "subjects" ? "subjectName" : "itemName"]
            )
            {
                throw new SyncError("確認中にクラウドの名称または版が変わりました。もう一度同期を再試行してください");
            }
            await this.requireSyncSession(sid);
            if (
                !(await commitRootNameResolution(
                    c.pending,
                    c.local,
                    c.bases,
                    c.allDeletions,
                    remote.version,
                    choice === "mine" ? c.localName : remote.name,
                ))
            )
            {
                throw new SyncError("確認中に端末の名称・未送信版などが変わりました。端末の変更は保持されています");
            }
        });
    }

    /** 同一履歴・同一キーの本文競合だけを提示する。欠落・追加履歴・採点差異は保留する。 */
    async inspectTestConflict(sid: string): Promise<TestContentConflict | null>
    {
        return this.withNoteResolution(async () =>
        {
            await this.requireSyncSession(sid);
            const snapshot = await readTrackedPushSnapshot(sid);
            const plan = prepareLocalPushPlan(sid, snapshot);
            if (plan.status !== "local-only")
            {
                return null;
            }
            for (const { row, pending } of plan.candidates.tests)
            {
                const conflict = await this.readTestConflict(sid, snapshot, row, pending);
                if (conflict)
                {
                    await this.requireSyncSession(sid);
                    return conflict;
                }
            }
            return null;
        });
    }

    async resolveTestConflict(sid: string, conflict: TestContentConflict, choice: "mine" | "theirs"): Promise<void>
    {
        const c = structuredClone(conflict);
        await this.withNoteResolution(async () =>
        {
            if (c.pending.studentId !== sid || (choice !== "mine" && choice !== "theirs"))
            {
                throw new SyncError("テストの解決対象を確認できません");
            }
            await this.requireSyncSession(sid);
            const local = c.snapshot.tests.find(t => t.studentId === sid && JSON.stringify(t.testId) === c.pending.key);
            const reviewed = local && (await this.readTestConflict(sid, c.snapshot, local, c.pending));
            if (
                !reviewed ||
                JSON.stringify(reviewed.versions) !== JSON.stringify(c.versions) ||
                JSON.stringify(reviewed.edits) !== JSON.stringify(c.edits)
            )
            {
                throw new SyncError("確認中にクラウドのテストが変わりました。もう一度同期を再試行してください");
            }
            await this.requireSyncSession(sid);
            if (!(await commitTestConflictResolution(c.pending, c.snapshot, c.versions, c.edits, choice)))
            {
                throw new SyncError("確認中に端末のテスト・未送信版などが変わりました。端末の変更は保持されています");
            }
        });
    }

    /** 追加履歴が完全で、本文・共通履歴が一致するときだけ確認用の計画を返す。 */
    async inspectTestHistoryMerge(sid: string): Promise<TestHistoryConflict | null>
    {
        return this.withNoteResolution(async () =>
        {
            await this.requireSyncSession(sid);
            const snapshot = await readTrackedPushSnapshot(sid),
                plan = prepareLocalPushPlan(sid, snapshot);
            if (plan.status !== "local-only")
            {
                return null;
            }
            for (const { row, pending } of plan.candidates.tests)
            {
                const remote = await this.readHistoryGraph(sid, row.testId);
                const merge = remote && planTestHistoryMerge(sid, row, remote, snapshot.testSyncBases);
                if (remote && merge)
                {
                    await this.requireSyncSession(sid);
                    return { pending, snapshot, remote, added: merge.added, renumbered: merge.renumbered };
                }
            }
            return null;
        });
    }

    async resolveTestHistoryMerge(sid: string, conflict: TestHistoryConflict): Promise<void>
    {
        const c = structuredClone(conflict);
        await this.withNoteResolution(async () =>
        {
            if (c.pending.studentId !== sid)
            {
                throw new SyncError("受験履歴の所有者を確認できません");
            }
            await this.requireSyncSession(sid);
            const remote = await this.readHistoryGraph(sid, c.remote.testId);
            if (!remote || JSON.stringify(remote) !== JSON.stringify(c.remote))
            {
                throw new SyncError("確認中にクラウドの受験履歴が変わりました");
            }
            await this.requireSyncSession(sid);
            const local = c.snapshot.tests.find(t => t.studentId === sid && JSON.stringify(t.testId) === c.pending.key);
            const reviewed = local && planTestHistoryMerge(sid, local, remote, c.snapshot.testSyncBases);
            if (
                !reviewed ||
                JSON.stringify(reviewed.added) !== JSON.stringify(c.added) ||
                JSON.stringify(reviewed.renumbered) !== JSON.stringify(c.renumbered)
            )
            {
                throw new SyncError("確認した受験番号の統合計画が一致しません");
            }
            if (!(await commitTestHistoryMerge(c.pending, c.snapshot, remote)))
            {
                throw new SyncError("確認中に端末の受験履歴または基準が変わりました");
            }
        });
    }

    private async readHistoryGraph(sid: string, id: string): Promise<Test | null>
    {
        const validId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v);
        if (!validId(id))
        {
            return null;
        }
        const read = async (table: string, filter: string): Promise<Row[] | null> =>
        {
            const values = await this.request(sid, "GET", `/${table}?select=*&${filter}`);
            return Array.isArray(values) &&
                values.every(r => r && typeof r === "object" && r.student_id === sid && isRootSyncVersion(r.updated_at))
                ? values
                : null;
        };
        const roots = await read("test", `test_id=eq.${enc(id)}`),
            qs = await read("question", `test_id=eq.${enc(id)}`),
            ats = await read("attempt", `test_id=eq.${enc(id)}`);
        if (!roots || roots.length !== 1 || !qs || !ats)
        {
            return null;
        }
        const r = roots[0];
        if (
            r.test_id !== id ||
            !validId(r.item_id) ||
            typeof r.test_type !== "string" ||
            !isRootSyncVersion(r.created_at) ||
            (r.last_taken_at !== null && !isRootSyncVersion(r.last_taken_at)) ||
            typeof r.question_count !== "number"
        )
        {
            return null;
        }
        const questions: Question[] = [],
            attempts: Attempt[] = [];
        for (const q of qs)
        {
            if (
                q.test_id !== id ||
                !validId(q.question_id) ||
                typeof q.number !== "number" ||
                typeof q.question_text !== "string" ||
                typeof q.model_answer !== "string" ||
                (q.explanation !== null && typeof q.explanation !== "string")
            )
            {
                return null;
            }
            questions.push(
                new Question({
                    questionId: q.question_id,
                    studentId: sid,
                    testId: id,
                    number: q.number,
                    questionText: q.question_text,
                    modelAnswer: q.model_answer,
                    explanation: q.explanation,
                    updatedAt: q.updated_at as string,
                }),
            );
        }
        for (const a of ats)
        {
            if (
                a.test_id !== id ||
                !validId(a.attempt_id) ||
                typeof a.attempt_no !== "number" ||
                !isRootSyncVersion(a.taken_at)
            )
            {
                return null;
            }
            const answers: Answer[] = [];
            const xs = await read("answer", `attempt_id=eq.${enc(a.attempt_id)}`);
            if (!xs)
            {
                return null;
            }
            for (const x of xs)
            {
                if (
                    x.attempt_id !== a.attempt_id ||
                    !validId(x.answer_id) ||
                    !validId(x.question_id) ||
                    typeof x.student_answer !== "string" ||
                    (x.correct !== null && typeof x.correct !== "boolean") ||
                    !isRootSyncVersion(x.answered_at)
                )
                {
                    return null;
                }
                answers.push(
                    new Answer({
                        answerId: x.answer_id,
                        studentId: sid,
                        attemptId: a.attempt_id,
                        questionId: x.question_id,
                        studentAnswer: x.student_answer,
                        correct: x.correct,
                        answeredAt: x.answered_at,
                        updatedAt: x.updated_at as string,
                    }),
                );
            }
            attempts.push(
                new Attempt({
                    attemptId: a.attempt_id,
                    studentId: sid,
                    testId: id,
                    attemptNo: a.attempt_no,
                    takenAt: a.taken_at,
                    updatedAt: a.updated_at as string,
                    answers: answers.sort((x, y) => x.answerId.localeCompare(y.answerId)),
                }),
            );
        }
        return new Test({
            testId: id,
            studentId: sid,
            itemId: r.item_id,
            testType: r.test_type as TestType,
            questionCount: r.question_count,
            createdAt: r.created_at,
            lastTakenAt: r.last_taken_at,
            updatedAt: r.updated_at as string,
            questions: questions.sort((a, b) => a.number - b.number),
            attempts: attempts.sort((a, b) => a.attemptNo - b.attemptNo),
        });
    }

    private async readTestConflict(
        sid: string,
        snapshot: DeletionAwarePushSnapshot,
        t: Test,
        pending: PendingUpdate,
    ): Promise<TestContentConflict | null>
    {
        if (
            pending.store !== "tests" ||
            pending.studentId !== sid ||
            t.studentId !== sid ||
            pending.key !== JSON.stringify(t.testId)
        )
        {
            return null;
        }
        const bases = snapshot.testSyncBases === undefined ? [] : snapshot.testSyncBases;
        if (
            !Array.isArray(bases) ||
            !bases.every(validTestSyncBase) ||
            new Set(bases.map(b => b.testId)).size !== bases.length
        )
        {
            return null;
        }
        const base = (bases as TestSyncBase[]).find(b => b.testId === t.testId);
        const baseMap = new Map((base?.versions ?? []).map(v => [testRowKey(v.table, v.id), v.version]));
        const rows = testDeliveryRows(t),
            observed = new Map<string, Row>();
        await this.checkTestDelivery(sid, t.testId, rows, false, false, undefined, observed);
        const versions: TestSyncVersion[] = [],
            edits: TestConflictEdit[] = [];
        let conflict = false;
        const fields = {
            question_text: "questionText",
            model_answer: "modelAnswer",
            explanation: "explanation",
            student_answer: "studentAnswer",
        } as const;
        for (const table of ["test", "question", "attempt", "answer"] as const)
        {
            for (const local of rows[table])
            {
                const id = local[TEST_ROW_ID_KEYS[table]];
                if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id))
                {
                    return null;
                }
                const k = testRowKey(table, id),
                    remote = observed.get(k);
                // 履歴の欠落や新規行の混在は別途安全な履歴統合が必要。ここでは再登録しない。
                if (!remote || !isRootSyncVersion(remote.updated_at))
                {
                    return null;
                }
                versions.push({ table, id, version: remote.updated_at });
                for (const field of Object.keys(local))
                {
                    if (sameTestField(field, local[field], remote[field]))
                    {
                        continue;
                    }
                    const allowed =
                        (table === "question" && ["question_text", "model_answer", "explanation"].includes(field)) ||
                        (table === "answer" && field === "student_answer" && local.correct === null && remote.correct === null);
                    const mine = local[field],
                        theirs = remote[field];
                    if (
                        !allowed ||
                        !(table === "question" || table === "answer") ||
                        (field === "explanation"
                            ? (mine !== null && typeof mine !== "string") || (theirs !== null && typeof theirs !== "string")
                            : typeof mine !== "string" || typeof theirs !== "string")
                    )
                    {
                        return null;
                    }
                    edits.push({
                        table,
                        id,
                        field: fields[field as keyof typeof fields],
                        mine: mine as string | null,
                        theirs: theirs as string | null,
                    });
                    const version = baseMap.get(k);
                    if (version === undefined || !sameTestField("updated_at", version, remote.updated_at))
                    {
                        conflict = true;
                    }
                }
            }
        }
        const keys = new Set(versions.map(v => testRowKey(v.table, v.id)));
        if (
            observed.size !== keys.size ||
            versions.length !== keys.size ||
            [...baseMap.keys()].some(k => !keys.has(k)) ||
            !conflict ||
            !edits.length
        )
        {
            return null;
        }
        return { pending, snapshot, versions, edits };
    }

    private async readRootConflictRow(
        sid: string,
        pending: PendingUpdate,
        local: Row,
    ): Promise<{ name: string; version: string } | null>
    {
        if (pending.store !== "subjects" && pending.store !== "learningItems")
        {
            return null;
        }
        const subject = pending.store === "subjects";
        const id = local[subject ? "subjectId" : "itemId"],
            name = local[subject ? "subjectName" : "itemName"];
        if (
            pending.studentId !== sid ||
            local.studentId !== sid ||
            typeof id !== "string" ||
            !/^[A-Za-z0-9_-]+$/.test(id) ||
            pending.key !== JSON.stringify(id) ||
            typeof name !== "string" ||
            !name.trim() ||
            name.length > 50 ||
            !isRootSyncVersion(local.createdAt)
        )
        {
            return null;
        }
        const rows = await this.request(
            sid,
            "GET",
            `/${subject ? "subject" : "learning_item"}?select=*&${subject ? "subject_id" : "item_id"}=eq.${enc(id)}`,
        );
        if (!Array.isArray(rows) || rows.length !== 1)
        {
            return null;
        }
        const r = rows[0];
        const subms = (v: string) => (v.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3);
        if (
            !r ||
            typeof r !== "object" ||
            r.student_id !== sid ||
            r[subject ? "subject_id" : "item_id"] !== id ||
            (!subject && r.subject_id !== local.subjectId) ||
            !isRootSyncVersion(r.created_at) ||
            Date.parse(r.created_at) !== Date.parse(local.createdAt) ||
            subms(r.created_at) !== subms(local.createdAt) ||
            !isRootSyncVersion(r.updated_at)
        )
        {
            return null;
        }
        const remoteName = r[subject ? "subject_name" : "item_name"];
        return typeof remoteName === "string" && !!remoteName.trim() && remoteName.length <= 50
            ? { name: remoteName, version: r.updated_at }
            : null;
    }

    private async withNoteResolution<T>(run: () => Promise<T>): Promise<T>
    {
        if (this.running || this.resolvingNote || this.pulling)
        {
            throw new SyncError("同期または競合解決中のためノートを保持しました");
        }
        this.resolvingNote = true;
        try
        {
            return await withSyncExclusive(run, false);
        }
        finally
        {
            this.resolvingNote = false;
        }
    }

    private async captureNoteConflict(sid: string, noteId: string)
    {
        const snapshot = await readTrackedPushSnapshot(sid);
        const local = snapshot.notes.find(n => n.noteId === noteId);
        const bases = await this.getBases(sid),
            conflicts = await this.getConflicts(sid);
        if (!local || local.studentId !== sid || !conflicts.includes(noteId) || !noteId || /[^A-Za-z0-9_-]/.test(noteId))
        {
            throw new SyncError("解決対象の端末ノートと競合情報を確認できません");
        }
        return { snapshot, local, bases, conflicts };
    }

    // ======================= ここから private =======================
    /**
   * 同期対象の学生と現在の認証情報が
   * 一致していることを確認する。
   */
    private async requireSyncSession(sid: string)
    {
        const session = await this.authClient.getSyncSession();

        if (!session?.token || session.studentId !== sid)
        {
            throw new SyncError("同期中にログイン状態が変更されたため同期を中止しました");
        }

        return session;
    }

    private async push(sid: string, allowIndependentUpdates = false): Promise<void>
    {
        await this.requireSyncSession(sid);

        // 時刻は表示・従来metaとの互換用だけに保持し、候補の抽出には使わない。
        await this.getLastSynced(sid);
        const started = now();
        const snapshot = await readTrackedPushSnapshot(sid);
        prepareOutgoingDeletions(sid, snapshot.deletions);
        let candidates = selectPendingPushCandidates(sid, snapshot);
        // 部分送信を選んだ場合にも、元の全候補の整合性検証を省略しない。
        const allNotes = candidates.notes.map(c => c.row);
        const allTests = candidates.tests.map(c => c.row);
        validateOutgoingChildren(sid, allNotes, allTests);
        validateOutgoingRoots(
            sid,
            snapshot.subjects,
            snapshot.learningItems,
            candidates.learningItems.map(c => c.row),
            candidates.prerequisites.map(c => c.row),
            allNotes,
            allTests,
        );
        const acknowledge = async (
            entries: readonly PendingUpdate[],
            remoteVersions?: ReadonlyMap<string, string>,
        ): Promise<void> =>
        {
            if (!entries.length)
            {
                return;
            }
            await this.requireSyncSession(sid);
            for (const entry of entries)
            {
                // 送信開始時に取得した版だけを消費する。通信中の編集・削除は別の版として残る。
                const remoteVersion = remoteVersions?.get(entry.key);
                if (remoteVersions && remoteVersion === undefined)
                {
                    throw new SyncError("遠隔基準版を確認できないため同期を保留しました");
                }
                const acknowledged =
                    remoteVersion === undefined
                        ? await acknowledgePendingUpdate(entry)
                        : await acknowledgePendingUpdate(entry, remoteVersion);
                if (!acknowledged)
                {
                    throw new SyncError("同期中に未送信記録が変更されたため同期を中止しました。再送信してください");
                }
            }
        };

        // 削除は従来どおり保留する。手動の明示的再送信に限り、独立した更新を試行する。
        // 正常な削除ログであっても削除の証明ではない。ログは消費せず、全体の同期成功にもしない。
        const plan = prepareLocalPushPlan(sid, snapshot);
        const partial = plan.status === "blocked";
        if (plan.status === "blocked")
        {
            if (!allowIndependentUpdates)
            {
                throw new SyncError("クラウド削除の安全性を確認できないため同期を保留しました。端末の変更は保持されています");
            }
            const deleted = (table: string, key: string) => plan.deletions.some(({ log }) => log.table === table && log.key === key);
            const independentItem = (itemId: string) =>
            {
                const item = snapshot.learningItems.find(x => x.itemId === itemId && x.studentId === sid);
                return !!item && !deleted("learning_item", itemId) && !deleted("subject", item.subjectId);
            };
            const noteBases = await this.getBases(sid);
            const noteConflicts = await this.getConflicts(sid);
            candidates = {
                subjects: candidates.subjects.filter(({ row }) => !deleted("subject", row.subjectId)),
                learningItems: candidates.learningItems.filter(({ row }) => independentItem(row.itemId)),
                // 削除保留中は旧リンクがクラウドに残り得るため、前提関係の追加も保留する。
                prerequisites: [],
                // 既存ノート部品の上書きは今回の部分送信に含めない。新規ノートに限定する。
                notes: candidates.notes.filter(({ row }) =>
                    independentItem(row.itemId) &&
                    !deleted("note", row.noteId) &&
                    !Object.prototype.hasOwnProperty.call(noteBases, row.noteId) &&
                    !noteConflicts.includes(row.noteId)),
                tests: candidates.tests.filter(({ row }) => independentItem(row.itemId) && !deleted("test", row.testId)),
            };
        }
        const subjects = candidates.subjects.map(c => c.row);
        const items = candidates.learningItems.map(c => c.row);
        const prereqs = candidates.prerequisites.map(c => c.row);
        const changedNotes = candidates.notes.map(c => c.row);
        // 部分送信では、ローカル上で独立しているだけでなく、遠隔の親の所有者・所属も確認する。
        const verifiedSubjects = new Set<string>();
        const verifySubject = async (subjectId: string): Promise<void> =>
        {
            if (verifiedSubjects.has(subjectId))
            {
                return;
            }
            const remote = await this.request(sid, "GET", "/subject?select=subject_id,student_id&subject_id=eq." + enc(subjectId));
            if (!Array.isArray(remote) || remote.length !== 1 || remote[0]?.student_id !== sid || remote[0]?.subject_id !== subjectId)
            {
                throw new SyncError("部分送信先の科目を確認できません。端末の変更は保持されています");
            }
            verifiedSubjects.add(subjectId);
        };
        const verifyItem = async (itemId: string): Promise<void> =>
        {
            const item = snapshot.learningItems.find(x => x.itemId === itemId && x.studentId === sid);
            if (!item)
            {
                throw new SyncError("部分送信先の学習項目を確認できません。端末の変更は保持されています");
            }
            await verifySubject(item.subjectId);
            const remote = await this.request(sid, "GET", "/learning_item?select=item_id,subject_id,student_id&item_id=eq." + enc(itemId));
            if (!Array.isArray(remote) || remote.length !== 1 || remote[0]?.student_id !== sid || remote[0]?.item_id !== itemId || remote[0]?.subject_id !== item.subjectId)
            {
                throw new SyncError("部分送信先の学習項目を確認できません。端末の変更は保持されています");
            }
        };
        // 2) 親から順に送る（外部キーがあるので、科目 → 学習項目 → 前提項目・ノート・テスト の順）
        const subjectVersions = await this.syncEditableRoot(
            sid,
            "subject",
            subjects.map(x => ({ subject_id: x.subjectId, subject_name: x.subjectName, created_at: x.createdAt })),
            snapshot.rootSyncBases?.subjects,
        );
        await acknowledge(
            candidates.subjects.map(c => c.pending),
            subjectVersions,
        );
        if (partial)
        {
            for (const item of items)
            {
                await verifySubject(item.subjectId);
            }
        }
        const itemVersions = await this.syncEditableRoot(
            sid,
            "learning_item",
            items.map(x => ({ item_id: x.itemId, subject_id: x.subjectId, item_name: x.itemName, created_at: x.createdAt })),
            snapshot.rootSyncBases?.learningItems,
        );
        await acknowledge(
            candidates.learningItems.map(c => c.pending),
            itemVersions,
        );
        await this.insertPrerequisites(
            sid,
            prereqs.map(x => ({ item_id: x.itemId, prereq_item_id: x.prereqItemId })),
        );
        await acknowledge(candidates.prerequisites.map(c => c.pending));
        if (partial)
        {
            for (const itemId of new Set([...candidates.notes, ...candidates.tests].map(({ row }) => row.itemId)))
            {
                await verifyItem(itemId);
            }
        }

        // ノート：削除を伴わない場合だけ送信する。クラウドの部品・単語は消さない。
        // 別の端末で新しく保存されていたら、送らずに noteConflicts に入れる（UC-018 代替フロー(2)）
        const bases = await this.getBases(sid),
            found: string[] = [];
        let conflicts = await this.getConflicts(sid);

        // 部品を含むノートを送信する前に、
        // 必要なカラムがクラウド側に存在することを確認する。
        // 確認できなければノートの更新処理を開始しない。
        let shapeAvailable = true;
        if (changedNotes.some(note => note.parts.length > 0))
        {
            shapeAvailable = await this.probeNoteShape(sid);
            if (
                !shapeAvailable &&
                changedNotes.some(note =>
                    note.parts.some(p => p.partType === PartType.SHAPE && !["", "rect", "ellipse"].includes(p.text)))
            )
            {
                throw new SyncError("図形の既存テキストを保持するため同期を保留しました");
            }
        }

        for (const { row: note, pending } of candidates.notes)
        {
            await this.checkNoteChildren(sid, note, false);
            // return=representation：保存したあとの行（Neon が入れた updated_at）を返してもらい、次に送るときのために覚えておく
            const base = bases[note.noteId];
            if (partial && (Object.prototype.hasOwnProperty.call(bases, note.noteId) || conflicts.includes(note.noteId)))
            {
                throw new SyncError("ノートの基準版または競合状態が変わりました。端末の変更は保持されています");
            }
            const savedRows = base
                ? // 前回見た更新日時のときだけ書き換える。「確かめる」と「保存する」を1回の通信でするので、通信が増えず、その間に別の端末が保存するすき間もない
                    await this.request(
                        sid,
                        "PATCH",
                        `/note?note_id=eq.${enc(note.noteId)}&updated_at=eq.${enc(base)}`,
                        { item_id: note.itemId, last_saved_at: note.lastSavedAt, word_term_ratio: note.wordTermRatio },
                        "return=representation",
                    )
                : // 基準版のないノートはINSERTのみ。既存行との衝突時に上書きしない。
                    await this.request(
                        sid,
                        "POST",
                        "/note",
                        [
                            {
                                note_id: note.noteId,
                                item_id: note.itemId,
                                last_saved_at: note.lastSavedAt,
                                word_term_ratio: note.wordTermRatio,
                            },
                        ],
                        "return=representation",
                    );
            if (!Array.isArray(savedRows) || savedRows.length > 1 || (!base && savedRows.length !== 1))
            {
                throw new SyncError("クラウドのノート本体の送達を確認できません。端末の変更は保持されています");
            }
            if (savedRows.length === 0)
            {
                // 1行も書き換わらなかった＝アカウントの更新日時が変わっていた（別の端末で保存された）
                if (!conflicts.includes(note.noteId))
                {
                    conflicts = [...conflicts, note.noteId];
                    await this.setConflicts(sid, conflicts);
                }
                found.push(note.noteId);
                continue;
            }
            const savedVersion = this.requireNoteDelivery(sid, note, savedRows);
            const partRows = note.parts.map(p => ({
                part_id: p.partId,
                note_id: note.noteId,
                part_type: p.partType,
                frame_type: p.frameType,
                shape: p.partType === PartType.SHAPE ? NotePart.shapeOf(p) : null,
                x: Math.round(p.x),
                y: Math.round(p.y),
                width: Math.max(1, Math.round(p.width)),
                height: Math.max(1, Math.round(p.height)),
                color: p.color,
                text: p.partType === PartType.SHAPE && ["", "rect", "ellipse"].includes(p.text) ? NotePart.shapeOf(p) : p.text,
                heading_level: p.headingLevel,
                style: p.style ?? "",
            }));
            // shapeだけが明示的に欠落した場合のみtextで代替。styleは必ず保持する。
            const withoutShape = () =>
                partRows.map(({ shape, ...row }) =>
                {
                    if (row.part_type === PartType.SHAPE && row.text !== shape)
                    {
                        throw new SyncError("図形の既存テキストを保持するため同期を保留しました");
                    }
                    return row;
                });
            try
            {
                await this.writeNoteChildren(sid, "note_part", shapeAvailable ? partRows : withoutShape(), partial);
            }
            catch (e)
            {
                if (!shapeAvailable || !(e instanceof MissingNoteShapeColumn))
                {
                    throw e;
                }
                // POSTで列欠落を返した場合も、再確認でshapeだけが欠落するときに限り一度再送。
                if (await this.probeNoteShape(sid))
                {
                    throw e;
                }
                shapeAvailable = false;
                await this.writeNoteChildren(sid, "note_part", withoutShape(), partial);
            }
            const wordRows = note.parts.flatMap(p =>
                p.words.map(w => ({ word_id: w.wordId, part_id: p.partId, term: w.term, meaning: w.meaning })));
            await this.writeNoteChildren(sid, "word", wordRows, partial);
            await this.checkNoteChildren(sid, note, true, shapeAvailable ? partRows : withoutShape(), wordRows);
            // 親行の版も再確認する。複数HTTPの照合であり、原子的な保証ではない。
            const remoteNote = await this.request(sid, "GET", "/note?select=*&note_id=eq." + enc(note.noteId));
            if (this.requireNoteDelivery(sid, note, remoteNote) !== savedVersion)
            {
                throw new SyncError("クラウドのノートが送信中に変更されました。端末の変更は保持されています");
            }
            await this.requireSyncSession(sid);
            // 本体・子行の遠隔照合後も、端末の版・本体・基準・競合情報が変わっていれば消費しない。
            if (
                !(await acknowledgePendingUpdate(pending, undefined, {
                    local: note,
                    bases: { ...bases },
                    conflicts: [...conflicts],
                    version: savedVersion,
                }))
            )
            {
                throw new SyncError(
                    "ノートの送達確認中に端末の状態が変わったため同期を保留しました。端末の変更は保持されています",
                );
            }
            // コミット完了後だけ次のノート用のメモリ上の状態を更新する。
            bases[note.noteId] = savedVersion;
            conflicts = conflicts.filter(x => x !== note.noteId);
        }
        await this.notify(found); // 見つかったらすぐ画面に知らせる（残りのテストなどは、このあと続けて送る）
        // テスト：変わったテストは、問題・受験・解答を丸ごと送り直す
        let testBases = snapshot.testSyncBases;
        for (const { row: t, pending } of candidates.tests)
        {
            const rows = testDeliveryRows(t);
            // 事前照合の遠隔版を勝手に新しい基準に採用しない。テスト内の全候補を検査してから書く。
            const observed = new Map<string, Row>();
            await this.checkTestDelivery(sid, t.testId, rows, false, false, undefined, observed);
            const fail = (table: string): never =>
            {
                throw new SyncError(
                    `クラウドのテスト送達を確認できません（${table}）。遠隔基準版の不明・更新競合の可能性があります。端末の変更は保持されています`,
                );
            };
            const allBases = testBases === undefined ? [] : testBases;
            if (
                !Array.isArray(allBases) ||
                !allBases.every(validTestSyncBase) ||
                new Set(allBases.map(b => b.testId)).size !== allBases.length
            )
            {
                fail("基準版");
            }
            const base = (allBases as TestSyncBase[]).find(b => b.testId === t.testId);
            const baseMap = new Map((base?.versions ?? []).map(v => [testRowKey(v.table, v.id), v.version]));
            const tables = ["test", "question", "attempt", "answer"] as const;
            const mutable: Record<TestTable, string[]> = {
                test: ["last_taken_at"],
                question: ["question_text", "model_answer", "explanation"],
                attempt: [],
                answer: ["student_answer"],
            };
            const localKeys = new Set<string>();
            const writes: { table: TestTable; local: Row; previous?: Row; version?: string; body?: Row }[] = [];
            for (const table of tables)
            {
                for (const local of rows[table])
                {
                    const id = local[TEST_ROW_ID_KEYS[table]];
                    if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id))
                    {
                        fail(table);
                    }
                    const k = testRowKey(table, id);
                    if (localKeys.has(k))
                    {
                        fail(table);
                    }
                    localKeys.add(k);
                    const previous = observed.get(k),
                        version = baseMap.get(k);
                    if (!previous)
                    {
                    // 基準があるのに見えない行を再INSERTしない。
                        if (version !== undefined)
                        {
                            fail(table);
                        }
                        writes.push({ table, local });
                        continue;
                    }
                    const differences = Object.keys(local).filter(field => !sameTestField(field, local[field], previous[field]));
                    if (!differences.length)
                    {
                        continue;
                    } // 一致済み行は再書込しない。
                    if (
                        differences.some(field => !mutable[table].includes(field)) ||
                        (table === "answer" && (local.correct !== null || previous.correct !== null)) ||
                        version === undefined ||
                        !sameTestField("updated_at", version, previous.updated_at)
                    )
                    {
                        fail(table);
                    }
                    writes.push({
                        table,
                        local,
                        previous,
                        version,
                        body: Object.fromEntries(differences.map(field => [field, local[field]])),
                    });
                }
            }
            if ([...baseMap.keys()].some(k => !localKeys.has(k)))
            {
                fail("基準版");
            }
            for (const table of tables)
            {
                const planned = writes.filter(w => w.table === table);
                const inserts = planned.filter(w => !w.previous).map(w => w.local);
                if (inserts.length)
                {
                    await this.request(sid, "POST", "/" + table, inserts, "resolution=ignore-duplicates,return=minimal");
                }
                for (const w of planned)
                {
                    if (!w.previous)
                    {
                        continue;
                    }
                    const local = w.local,
                        previous = w.previous;
                    let filter = `/${table}?${TEST_ROW_ID_KEYS[table]}=eq.${enc(local[TEST_ROW_ID_KEYS[table]] as string)}&student_id=eq.${enc(sid)}&updated_at=eq.${enc(w.version!)}`;
                    const identity =
                        table === "test"
                            ? ["item_id", "test_type", "question_count", "created_at"]
                            : table === "question"
                                ? ["test_id", "number"]
                                : ["attempt_id", "question_id", "answered_at"];
                    for (const field of identity)
                    {
                        filter += `&${field}=eq.${enc(String(previous[field]))}`;
                    }
                    if (table === "answer")
                    {
                        filter += "&correct=is.null";
                    }
                    const saved = await this.request(sid, "PATCH", filter, w.body!, "return=representation");
                    if (
                        !Array.isArray(saved) ||
                        saved.length !== 1 ||
                        !saved[0] ||
                        saved[0].student_id !== sid ||
                        !isRootSyncVersion(saved[0].updated_at) ||
                        Object.keys(local).some(field => !sameTestField(field, local[field], saved[0][field]))
                    )
                    {
                        fail(table);
                    }
                }
                if (table === "attempt" && rows.attempt.length)
                {
                    await this.checkTestDelivery(sid, t.testId, rows, true, true);
                }
            }
            // HTTP成功だけで未送信版を消費せず、見えている行のキーと送信値を照合する。
            const observedVersions: TestSyncVersion[] = [];
            await this.checkTestDelivery(sid, t.testId, rows, true, false, observedVersions);
            const versions =
                observedVersions.length === Object.values(rows).reduce((count, values) => count + values.length, 0)
                    ? observedVersions
                    : null;
            await this.requireSyncSession(sid);
            if (!(await acknowledgePendingUpdate(pending, undefined, undefined, { local: t, bases: testBases, versions })))
            {
                throw new SyncError(
                    "同期中にテストの未送信記録または基準版が変更されたため同期を中止しました。再送信してください",
                );
            }
            // 同じpush内の次のテストでも、直前に保存した基準一覧を使う。
            const merged = ((testBases as TestSyncBase[] | undefined) ?? []).filter(b => b.testId !== t.testId);
            if (versions !== null)
            {
                merged.push({ testId: t.testId, versions });
            }
            testBases = merged;
        }
        // 同期完了時にもアカウントを確認する。
        await this.requireSyncSession(sid);
        if (found.length)
        {
            throw new SyncError("未解決のノート競合があるため同期を完了できません。端末の変更は保持されています");
        }
        if (partial)
        {
            // 部分送信できた版だけackされる。削除ログと未送信版を残し、全体の同期日時を更新しない。
            throw new SyncError("独立した更新の送信を試行しましたが、クラウド削除は保留中です。端末の変更は保持されています");
        }
        await this.setLastSynced(sid, started); // 表示用。未送信候補は版で管理する。
    }

    /** 現在の学生のデータを受け取る */
    private async select(sid: string, table: string): Promise<Row[]>
    {
        return (await this.request(sid, "GET", `/${table}?select=*`)) as Row[];
    }

    private async probeNoteShape(sid: string): Promise<boolean>
    {
        try
        {
            await this.request(sid, "GET", "/note_part?select=shape,style&limit=1");
            return true;
        }
        catch (e)
        {
            if (!(e instanceof MissingNoteShapeColumn))
            {
                throw e;
            }
            await this.request(sid, "GET", "/note_part?select=style&limit=1");
            return false;
        }
    }

    /** 科目・学習項目：取得済み基準版でCAS。基準なしはINSERTのみとし、既存行は更新しない。 */
    private async syncEditableRoot(
        sid: string,
        table: "subject" | "learning_item",
        rows: Row[],
        rawBases: unknown,
    ): Promise<Map<string, string>>
    {
        const versions = new Map<string, string>();
        if (!rows.length)
        {
            return versions;
        }
        const fail = (): never =>
        {
            throw new SyncError(
                `クラウドの保存応答を確認できません（${table}）。遠隔基準版の不明・更新競合の可能性があります。端末の変更は保持されています`,
            );
        };
        const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
        const key = table === "subject" ? "subject_id" : "item_id";
        const name = table === "subject" ? "subject_name" : "item_name";
        const bases = new Map<string, string>();
        if (rawBases !== undefined)
        {
            if (!Array.isArray(rawBases))
            {
                return fail();
            }
            for (const b of rawBases)
            {
                if (!b || typeof b !== "object" || typeof b.key !== "string" || !isRootSyncVersion(b.version))
                {
                    return fail();
                }
                let id: unknown;
                try
                {
                    id = JSON.parse(b.key);
                }
                catch
                {
                    return fail();
                }
                if (!validId(id) || JSON.stringify(id) !== b.key || bases.has(id))
                {
                    return fail();
                }
                bases.set(id, b.version);
            }
        }
        const expected = new Map<string, Row>();
        for (const row of rows)
        {
            const id = row[key];
            if (
                !validId(id) ||
                expected.has(id) ||
                typeof row[name] !== "string" ||
                !isRootSyncVersion(row.created_at) ||
                (table === "learning_item" && !validId(row.subject_id))
            )
            {
                return fail();
            }
            expected.set(id, row);
        }
        // UTC時刻の表記差は許容するが、ミリ秒未満の差を無視しない。
        const micros = (v: string): string => (v.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3);
        const sameDate = (a: unknown, b: unknown): boolean =>
            isRootSyncVersion(a) && isRootSyncVersion(b) && Date.parse(a) === Date.parse(b) && micros(a) === micros(b);
        const check = (value: unknown, local: Row): string =>
        {
            if (!value || typeof value !== "object")
            {
                return fail();
            }
            const r = value as Row;
            if (r.student_id !== sid || !isRootSyncVersion(r.updated_at))
            {
                return fail();
            }
            for (const [field, v] of Object.entries(local))
            {
                if (field === "created_at" ? !sameDate(v, r[field]) : v !== r[field])
                {
                    return fail();
                }
            }
            return r.updated_at;
        };
        const readSame = async (id: string, local: Row): Promise<string> =>
        {
            let remote: unknown;
            try
            {
                remote = await this.request(sid, "GET", `/${table}?select=*&${key}=eq.${enc(id)}`);
            }
            catch
            {
                return fail();
            }
            if (!Array.isArray(remote) || remote.length !== 1)
            {
                return fail();
            }
            return check(remote[0], local);
        };
        // 既知の版は更新対象の名前だけを変更。主キー・所有者・作成日時・所属は変更しない。
        for (const [id, local] of expected)
        {
            const base = bases.get(id);
            if (base === undefined)
            {
                continue;
            }
            const filter =
                `/${table}?${key}=eq.${enc(id)}&student_id=eq.${enc(sid)}&updated_at=eq.${enc(base)}&created_at=eq.${enc(local.created_at as string)}` +
                (table === "learning_item" ? `&subject_id=eq.${enc(local.subject_id as string)}` : "");
            const saved = await this.request(sid, "PATCH", filter, { [name]: local[name] }, "return=representation");
            if (!Array.isArray(saved) || saved.length > 1)
            {
                return fail();
            }
            // 応答喪失後の再試行等では、現在の内容が完全一致する場合のみ送達を認める。
            const version = saved.length === 1 ? check(saved[0], local) : await readSame(id, local);
            versions.set(JSON.stringify(id), version);
        }
        // 基準なしの旧行に現在の遠隔版を勝手に採用して上書きしない。重複はDO NOTHING。
        const inserts = [...expected].filter(([id]) => !bases.has(id));
        if (inserts.length)
        {
            const saved = await this.request(
                sid,
                "POST",
                "/" + table,
                inserts.map(([, row]) => row),
                "resolution=ignore-duplicates,return=representation",
            );
            if (!Array.isArray(saved) || saved.length > inserts.length)
            {
                return fail();
            }
            const insertById = new Map(inserts);
            for (const r of saved)
            {
                if (!r || typeof r !== "object" || !validId(r[key]))
                {
                    return fail();
                }
                const local = insertById.get(r[key]);
                const k = JSON.stringify(r[key]);
                if (!local || versions.has(k))
                {
                    return fail();
                }
                versions.set(k, check(r, local));
            }
            for (const [id, local] of inserts)
            {
                const k = JSON.stringify(id);
                if (!versions.has(k))
                {
                    versions.set(k, await readSame(id, local));
                }
            }
        }
        if (versions.size !== expected.size)
        {
            return fail();
        }
        return versions;
    }

    /** 前提関係は変更可能な値がないため、INSERTと重複時の存在照合だけを行う。 */
    private async insertPrerequisites(sid: string, rows: Row[]): Promise<void>
    {
        if (!rows.length)
        {
            return;
        }
        const table = "prerequisite";
        const fail = (): never =>
        {
            throw new SyncError(`クラウドの保存応答を確認できません（${table}）。端末の変更は保持されています`);
        };
        const keys = ["item_id", "prereq_item_id"];
        const keyOf = (row: Row): string =>
        {
            const values = keys.map(k => row[k]);
            if (values.some(v => typeof v !== "string" || !v.trim()))
            {
                return fail();
            }
            return JSON.stringify(values);
        };
        const expected = new Map<string, Row>();
        for (const row of rows)
        {
            const key = keyOf(row);
            if (expected.has(key))
            {
                return fail();
            }
            expected.set(key, row);
        }
        const path = "/prerequisite?on_conflict=item_id,prereq_item_id";
        if (rows.some(row => keys.some(k => typeof row[k] !== "string" || !/^[A-Za-z0-9_-]+$/.test(row[k] as string))))
        {
            return fail();
        }
        const saved = await this.request(sid, "POST", path, rows, "resolution=ignore-duplicates,return=representation");
        if (!Array.isArray(saved) || saved.length > expected.size)
        {
            return fail();
        }
        const seen = new Set<string>();
        for (const row of saved)
        {
            if (!row || typeof row !== "object" || row.student_id !== sid)
            {
                return fail();
            }
            const key = keyOf(row);
            const local = expected.get(key);
            if (!local || seen.has(key))
            {
                return fail();
            }
            for (const [field, value] of Object.entries(local))
            {
                const actual = row[field];
                if (field === "created_at")
                {
                    if (
                        typeof value !== "string" ||
                        typeof actual !== "string" ||
                        !Number.isFinite(Date.parse(value)) ||
                        Date.parse(value) !== Date.parse(actual)
                    )
                    {
                        return fail();
                    }
                }
                else if (actual !== value)
                {
                    return fail();
                }
            }
            seen.add(key);
        }
        // INSERT ... ON CONFLICT DO NOTHING では既存行は応答に含まれない。
        // RLSで不可視の行や別所有者との衝突を成功にせず、正確な複合キーで存在確認する。
        for (const [key, row] of expected)
        {
            if (seen.has(key))
            {
                continue;
            }
            const existing = await this.request(
                sid,
                "GET",
                "/prerequisite?select=student_id,item_id,prereq_item_id&item_id=eq." +
                enc(row.item_id as string) +
                "&prereq_item_id=eq." +
                enc(row.prereq_item_id as string),
            );
            if (
                !Array.isArray(existing) ||
                existing.length !== 1 ||
                !existing[0] ||
                existing[0].student_id !== sid ||
                keyOf(existing[0]) !== key
            )
            {
                return fail();
            }
            seen.add(key);
        }
        if (seen.size !== expected.size)
        {
            return fail();
        }
    }

    /** 部分送信中の新規ノートでは、既存の部品・単語を上書きしない。事後照合で一致した版だけをackする。 */
    private async writeNoteChildren(sid: string, table: "note_part" | "word", rows: Row[], partial: boolean): Promise<void>
    {
        if (!partial)
        {
            await this.upsert(sid, table, rows);
            return;
        }
        if (rows.length)
        {
            await this.request(sid, "POST", "/" + table, rows, "resolution=ignore-duplicates,return=minimal");
        }
    }

    /** 所有者を固定してデータを追加・更新する */
    private async upsert(sid: string, table: string, rows: Row[], onConflict?: string): Promise<void>
    {
        if (!rows.length)
        {
            return;
        }
        await this.request(
            sid,
            "POST",
            `/${table}${onConflict ? `?on_conflict=${onConflict}` : ""}`,
            rows,
            // 受験の番号・日時・親は生成後に編集しない。既存の受験は上書きせず、
            // 呼出元の事後照合で一致した場合だけテストの未送信版を消費する。
            table === "attempt"
                ? "resolution=ignore-duplicates,return=minimal"
                : "resolution=merge-duplicates,return=minimal",
        );
    }

    /** テスト単位の可視行の事前・事後照合。複数HTTPのため原子的な送達証明ではない。 */
    private async checkTestDelivery(
        sid: string,
        testId: string,
        rows: { test: Row[]; question: Row[]; attempt: Row[]; answer: Row[] },
        complete: boolean,
        attemptOnly = false,
        versions?: TestSyncVersion[],
        observedRows?: Map<string, Row>,
    ): Promise<Map<unknown, Row>>
    {
        const observedAnswers = new Map<unknown, Row>();
        const fail = (table: string): never =>
        {
            throw new SyncError(`クラウドのテスト送達を確認できません（${table}）。端末の変更は保持されています`);
        };
        const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
        if (!validId(testId) || rows.attempt.some(a => !validId(a.attempt_id)))
        {
            fail("キー形式");
        }

        const check = async (table: string, key: string, expected: Row[], filter: string, identity: string[]) =>
        {
            const remote = await this.request(sid, "GET", `/${table}?select=*&${filter}`);
            if (!Array.isArray(remote))
            {
                return fail(table);
            }
            const byId = new Map(expected.map(r => [r[key], r]));
            const seen = new Set<unknown>();
            for (const r of remote)
            {
                if (!r || typeof r !== "object" || r.student_id !== sid || seen.has(r[key]))
                {
                    return fail(table);
                }
                const local = byId.get(r[key]);
                if (!local)
                {
                    return fail(table);
                }
                // 採点済み解答は送信前にも全内容を比較する。未採点への変更も許可しない。
                const fixedAnswer = table === "answer" && (local.correct !== null || r.correct !== null);
                const fields = complete || fixedAnswer ? Object.keys(local) : identity;
                if (fields.some(k => !sameTestField(k, local[k], r[k])))
                {
                    return fail(table);
                }
                if (!complete && observedRows)
                {
                    const observedKey = testRowKey(table as TestTable, r[key]);
                    if (observedRows.has(observedKey))
                    {
                        return fail(table);
                    }
                    observedRows.set(observedKey, r);
                }
                if (complete && versions && validId(r[key]) && isRootSyncVersion(r.updated_at))
                {
                    versions.push({ table: table as TestSyncVersion["table"], id: r[key], version: r.updated_at });
                }
                if (!complete && table === "answer")
                {
                    if (local.correct === null && r.correct === null && local.student_answer !== r.student_answer)
                    {
                        const subms = (v: string) => (v.match(/\.(\d{1,6})/)?.[1] ?? "").padEnd(6, "0").slice(3);
                        if (
                            !validId(local.answer_id) ||
                            !validId(local.attempt_id) ||
                            !validId(local.question_id) ||
                            typeof local.student_answer !== "string" ||
                            typeof r.student_answer !== "string" ||
                            !isRootSyncVersion(r.updated_at) ||
                            !isRootSyncVersion(r.answered_at) ||
                            !isRootSyncVersion(local.answered_at) ||
                            subms(r.answered_at) !== subms(local.answered_at)
                        )
                        {
                            return fail(table);
                        }
                    }
                    if (observedAnswers.has(r[key]))
                    {
                        return fail(table);
                    }
                    observedAnswers.set(r[key], r);
                }
                seen.add(r[key]);
            }
            if (complete && seen.size !== expected.length)
            {
                return fail(table);
            }
        };
        if (!attemptOnly)
        {
            await check("test", "test_id", rows.test, "test_id=eq." + enc(testId), [
                "item_id",
                "test_type",
                "question_count",
                "created_at",
            ]);
            await check("question", "question_id", rows.question, "test_id=eq." + enc(testId), ["test_id", "number"]);
        }
        await check("attempt", "attempt_id", rows.attempt, "test_id=eq." + enc(testId), [
            "test_id",
            "attempt_no",
            "taken_at",
        ]);
        if (attemptOnly)
        {
            return observedAnswers;
        }
        for (const batch of chunk(rows.attempt, 20))
        {
            const ids = new Set(batch.map(a => a.attempt_id as string));
            const expected = rows.answer.filter(a => ids.has(a.attempt_id as string));
            await check("answer", "answer_id", expected, "attempt_id=in.(" + [...ids].map(quote).join(",") + ")", [
                "attempt_id",
                "question_id",
                "answered_at",
            ]);
        }
        return observedAnswers;
    }

    /** 保存応答と読戻しの本体・所有者・版を確認する。 */
    private requireNoteDelivery(sid: string, note: Note, value: unknown): string
    {
        const fail = (): never =>
        {
            throw new SyncError("クラウドのノート本体の送達を確認できません。端末の変更は保持されています");
        };
        if (!Array.isArray(value) || value.length !== 1)
        {
            return fail();
        }
        const row = value[0];
        if (
            !row ||
            typeof row !== "object" ||
            row.student_id !== sid ||
            row.note_id !== note.noteId ||
            row.item_id !== note.itemId ||
            row.word_term_ratio !== note.wordTermRatio ||
            typeof row.updated_at !== "string" ||
            !Number.isFinite(Date.parse(row.updated_at))
        )
        {
            return fail();
        }
        const saved = row.last_saved_at;
        if (
            note.lastSavedAt === null
                ? saved !== null
                : typeof saved !== "string" ||
                    !Number.isFinite(Date.parse(note.lastSavedAt)) ||
                    Date.parse(saved) !== Date.parse(note.lastSavedAt)
        )
        {
            return fail();
        }
        return row.updated_at;
    }

    /** 可視の子データを照合する。書込後は実際に送信した全フィールドを照合する。
   * 旧shape列非対応環境では実際に送ったtext・style等を使う。RLS越しの完全性や原子性は保証しない。
   */
    private async checkNoteChildren(
        sid: string,
        note: Note,
        complete: boolean,
        partRows: Row[] = [],
        wordRows: Row[] = [],
    ): Promise<void>
    {
        const fail = (): never =>
        {
            throw new SyncError("クラウドのノート部品・単語の整合性を確認できないため同期を保留しました");
        };
        const validId = (id: unknown): boolean => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
        const allWords = note.parts.flatMap(p => p.words);
        if (
            !validId(note.noteId) ||
            note.parts.some(p => !validId(p.partId)) ||
            allWords.some(w => !validId(w.wordId)) ||
            new Set(note.parts.map(p => p.partId)).size !== note.parts.length ||
                new Set(allWords.map(w => w.wordId)).size !== allWords.length
        )
        {
            return fail();
        }
        const check = (value: unknown, keys: Map<string, string>, key: string, parent: string, expected: Row[]): void =>
        {
            if (!Array.isArray(value))
            {
                return fail();
            }
            const seen = new Set<string>();
            const byId = new Map(expected.map(r => [r[key], r]));
            for (const row of value)
            {
                if (
                    !row ||
                    typeof row !== "object" ||
                    typeof row[key] !== "string" ||
                    row.student_id !== sid ||
                    !keys.has(row[key]) ||
                    keys.get(row[key]) !== row[parent] ||
                    seen.has(row[key])
                )
                {
                    return fail();
                }
                if (complete)
                {
                    const local = byId.get(row[key]);
                    if (!local || Object.keys(local).some(k => local[k] !== row[k]))
                    {
                        return fail();
                    }
                }
                seen.add(row[key]);
            }
            if (complete && (seen.size !== keys.size || expected.length !== keys.size))
            {
                return fail();
            }
        };
        const parts = new Map(note.parts.map(p => [p.partId, note.noteId]));
        check(
            await this.request(
                sid,
                "GET",
                "/note_part?select=" + (complete ? "*" : "part_id,note_id,student_id") + "&note_id=eq." + enc(note.noteId),
            ),
            parts,
            "part_id",
            "note_id",
            partRows,
        );
        for (const group of chunk(note.parts, 20))
        {
            const words = new Map(group.flatMap(p => p.words.map(w => [w.wordId, p.partId] as const)));
            const ids = new Set(group.map(p => p.partId));
            check(
                await this.request(
                    sid,
                    "GET",
                    "/word?select=" +
                    (complete ? "*" : "word_id,part_id,student_id") +
                    "&part_id=in.(" +
                    group.map(p => quote(p.partId)).join(",") +
                    ")",
                ),
                words,
                "word_id",
                "part_id",
                wordRows.filter(w => ids.has(w.part_id as string)),
            );
        }
    }

    /**
   * 同期対象の学生と認証情報を確認し、
   * Data APIへ通信する。
   */
    private async request(sid: string, method: string, path: string, body?: unknown, prefer?: string): Promise<unknown>
    {
    // 安全なサーバー側削除条件が確立するまで、将来の呼出も含めDELETEを拒否。
        if (method.toUpperCase() === "DELETE")
        {
            throw new SyncError("クラウド削除は安全性確認まで保留されています");
        }
        const session = await this.requireSyncSession(sid);

        let payload = body;

        // POST・PATCHでは所有者を明示する。
        if (body !== undefined && (method === "POST" || method === "PATCH"))
        {
            const withOwner = (row: Row): Row =>
            {
                if (row.student_id !== undefined && row.student_id !== sid)
                {
                    throw new SyncError("送信データの所有者が一致しません");
                }

                return {
                    ...row,
                    student_id: sid,
                };
            };

            payload = Array.isArray(body) ? body.map(row => withOwner(row)) : withOwner(body as Row);
        }

        let res: Response;

        try
        {
            res = await fetch(this.dataApiUrl!.replace(/\/$/, "") + path, {
                method,

                headers: {
                    "Authorization": `Bearer ${session.token}`,

                    "Content-Type": "application/json",

                    ...(prefer ? { Prefer: prefer } : {}),
                },

                body: payload === undefined ? undefined : JSON.stringify(payload),
            });
        }
        catch
        {
            throw new SyncError("通信できないため同期できませんでした（端末には保存されています）");
        }

        if (!res.ok)
        {
            if (
                res.status === 400 &&
                ((method === "GET" && path === "/note_part?select=shape,style&limit=1") ||
                    (method === "POST" && path === "/note_part"))
            )
            {
                let error: unknown;
                try
                {
                    error = await res.json();
                }
                catch
                {
                    /* 不明な応答は通常の同期エラー */
                }
                if (isMissingNoteShapeColumn(error, method))
                {
                    throw new MissingNoteShapeColumn("図形カラムが見つかりません（400）");
                }
            }
            throw new SyncError(`同期に失敗しました（${res.status}）`);
        }

        const text = await res.text();

        return text ? JSON.parse(text) : null;
    }

    /** 競合したノートと対応する学習項目を画面に通知する。 */
    private async notify(noteIds: string[]): Promise<void>
    {
        if (!noteIds.length || !this.conflictListener)
        {
            return;
        }
        const list: NoteConflict[] = [];
        for (const noteId of noteIds)
        {
            const note = await get<Note>("notes", noteId);
            if (!note)
            {
                continue;
            }
            const item = await get<Item>("learningItems", note.itemId);
            list.push({ noteId, itemId: note.itemId, itemName: item?.itemName ?? "" });
        }
        if (list.length)
        {
            this.conflictListener.onNoteConflict(list);
        }
    }

    /** クラウドに保存されたノートの更新日時を取得する */
    private async remoteNoteVersion(sid: string, noteId: string): Promise<string | null>
    {
        const rows = await this.request(sid, "GET", `/note?select=note_id,updated_at,student_id&note_id=eq.${enc(noteId)}`);
        if (!Array.isArray(rows) || rows.length > 1)
        {
            throw new SyncError("クラウドのノートの版を一意に確認できません");
        }
        if (!rows.length)
        {
            return null;
        }
        const row = rows[0] as Row;
        if (!row || row.student_id !== sid || row.note_id !== noteId)
        {
            throw new SyncError("ノートの所有者またはキーが一致しません");
        }
        if (typeof row.updated_at !== "string" || !Number.isFinite(Date.parse(row.updated_at)))
        {
            throw new SyncError("クラウドのノートの版を確認できません");
        }
        return row.updated_at;
    }

    /** ノートごとの「前回受け取った・送ったときのアカウントの更新日時」（ノートID → 更新日時） */
    private async getBases(sid: string): Promise<Record<string, string>>
    {
        return { ...((await get<Record<string, string>>("meta", `noteBases:${sid}`)) ?? {}) };
    }

    /** 競合により送信できていないノートのID。 */
    private async getConflicts(sid: string): Promise<string[]>
    {
        return (await get<string[]>("meta", `noteConflicts:${sid}`)) ?? [];
    }

    private async setConflicts(sid: string, ids: string[]): Promise<void>
    {
        await put("meta", ids, `noteConflicts:${sid}`);
    }

    private async getLastSynced(sid: string): Promise<string | null>
    {
        this.lastSyncedAt = (await get<string>("meta", `lastSyncedAt:${sid}`)) ?? null;
        return this.lastSyncedAt;
    }

    private async setLastSynced(sid: string, at: string): Promise<void>
    {
        this.lastSyncedAt = at;
        await put("meta", at, `lastSyncedAt:${sid}`);
    }
}

const KEY: Record<string, string> = {
    subject: "subject_id",
    learning_item: "item_id",
    note: "note_id",
    test: "test_id",
};
const enc = encodeURIComponent;
const quote = (v: string) => `"${v.replace(/"/g, "\\\"")}"`;
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => Number(v ?? 0);
/** Neon の note・note_part・word の行から、ノート（部品・単語入り）の beans を作る（pullAll と takeRemoteNote で使う） */
function toNotes(notes: Row[], partsBy: Record<string, Row[]>, wordsBy: Record<string, Row[]>, sid: string): Note[]
{
    return notes.map(
        r =>
            new Note({
                noteId: s(r.note_id),
                studentId: sid,
                itemId: s(r.item_id),
                lastSavedAt: n(r.last_saved_at),
                wordTermRatio: r.word_term_ratio == null ? 35 : num(r.word_term_ratio),
                updatedAt: s(r.updated_at),
                parts: (partsBy[s(r.note_id)] ?? []).map(
                    p =>
                        new NotePart({
                            partId: s(p.part_id),
                            studentId: sid,
                            noteId: s(p.note_id),
                            partType: s(p.part_type) as PartType,
                            frameType: n(p.frame_type),
                            shape: p.shape === "rect" || p.shape === "ellipse" ? p.shape : null,
                            x: num(p.x),
                            y: num(p.y),
                            width: num(p.width),
                            height: num(p.height),
                            color: s(p.color),
                            text: s(p.text),
                            headingLevel: num(p.heading_level),
                            style: s(p.style),
                            updatedAt: s(p.updated_at),
                            words: (wordsBy[s(p.part_id)] ?? []).map(
                                w =>
                                    new Word({
                                        wordId: s(w.word_id),
                                        studentId: sid,
                                        partId: s(w.part_id),
                                        term: s(w.term),
                                        meaning: s(w.meaning),
                                        updatedAt: s(w.updated_at),
                                    }),
                            ),
                        }),
                ),
            }),
    );
}
/** 配列を size 個ずつに分ける */
const chunk = <T>(a: T[], size: number): T[][] =>
    Array.from({ length: Math.ceil(a.length / size) }, (_, i) => a.slice(i * size, (i + 1) * size));
const group = (rows: Row[], key: string) =>
    rows.reduce<Record<string, Row[]>>((m, r) =>
    {
        (m[s(r[key])] ??= []).push(r);
        return m;
    }, {});
