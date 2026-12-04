// SYNC-13 / SYNC-15a：旧経路と原子的受信の共通グラフ検査。
type Row = Record<string, unknown>;
export function validateReceivedGraphRows(data: Record<string, Row[]>, fail: (detail: string) => never): void
{
    // 主キーの形式と重複を検証する。
    const index = (table: string, key: string): Map<string, Row> =>
    {
        const result = new Map<string, Row>();

        for (const row of data[table])
        {
            const id = row[key];

            if (typeof id !== "string" || !id.trim())
            {
                fail(`${table}.${key} の欠落`);
            }

            const validId = id as string;

            if (result.has(validId))
            {
                fail(`${table}.${key} の重複`);
            }

            result.set(validId, row);
        }

        return result;
    };

    const subjects = index("subject", "subject_id");

    const items = index("learning_item", "item_id");

    const notes = index("note", "note_id");

    const parts = index("note_part", "part_id");

    index("word", "word_id");

    const tests = index("test", "test_id");

    const questions = index("question", "question_id");

    const attempts = index("attempt", "attempt_id");

    index("answer", "answer_id");

    // 子データが参照する親が存在するか確認する。
    const check = (table: string, key: string, parents: Map<string, Row>, relation: string): void =>
    {
        for (const row of data[table])
        {
            const id = row[key];

            if (typeof id !== "string" || !parents.has(id))
            {
                fail(relation);
            }
        }
    };

    check("learning_item", "subject_id", subjects, "learning_item → subject");

    check("prerequisite", "item_id", items, "prerequisite → learning_item");

    check("prerequisite", "prereq_item_id", items, "prerequisite → prerequisite_item");

    check("note", "item_id", items, "note → learning_item");

    check("note_part", "note_id", notes, "note_part → note");

    check("word", "part_id", parts, "word → note_part");

    check("test", "item_id", items, "test → learning_item");

    check("question", "test_id", tests, "question → test");

    check("attempt", "test_id", tests, "attempt → test");

    check("answer", "attempt_id", attempts, "answer → attempt");

    check("answer", "question_id", questions, "answer → question");

    // SYNC-15a: 親の存在だけでは検出できない参照関係を検証する。
    const prerequisiteKeys = new Set<string>();
    for (const row of data.prerequisite)
    {
        const itemId = String(row.item_id);
        const prereqId = String(row.prereq_item_id);
        if (itemId === prereqId)
        {
            fail("prerequisite の自己参照");
        }
        // 上の check() で両方の親IDの存在を確認済み。
        if (items.get(itemId)!.subject_id !== items.get(prereqId)!.subject_id)
        {
            fail("prerequisite の科目不一致");
        }
        const key = JSON.stringify([itemId, prereqId]);
        if (prerequisiteKeys.has(key))
        {
            fail("prerequisite の複合主キー重複");
        }
        prerequisiteKeys.add(key);
    }

    for (const row of data.answer)
    {
        const attempt = attempts.get(String(row.attempt_id))!;
        const question = questions.get(String(row.question_id))!;
        if (attempt.test_id !== question.test_id)
        {
            fail("answer のテスト不一致");
        }
    }

    // テストに設定された問題数と
    // 実際に受信した問題数を比較する。
    const counts = new Map<string, number>();

    for (const question of data.question)
    {
        const id = String(question.test_id);

        counts.set(id, (counts.get(id) ?? 0) + 1);
    }

    for (const [id, test] of tests)
    {
        const expected = test.question_count;
        const actual = counts.get(id) ?? 0;

        if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 1 || expected !== actual)
        {
            fail("test.question_count の不一致");
        }
    }

    // 問題数だけでなく問題番号・受験番号・受験ごとの解答集合を確認する。
    // 全問の解答行は空文字の解答を含めて受験時に保存される。
    const questionNumbers = new Set<string>();
    for (const q of data.question)
    {
        const number = q.number;
        const total = tests.get(String(q.test_id))!.question_count as number;
        const key = JSON.stringify([q.test_id, number]);
        if (
            typeof number !== "number" ||
            !Number.isSafeInteger(number) ||
            number < 1 ||
            number > total ||
            questionNumbers.has(key)
        )
        {
            fail("question.number の不整合");
        }
        questionNumbers.add(key);
    }
    const attemptNumbers = new Set<string>();
    for (const a of data.attempt)
    {
        const number = a.attempt_no;
        const key = JSON.stringify([a.test_id, number]);
        if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || attemptNumbers.has(key))
        {
            fail("attempt.attempt_no の不整合");
        }
        attemptNumbers.add(key);
    }
    const answered = new Map<string, Set<string>>();
    for (const a of data.answer)
    {
        const id = String(a.attempt_id),
            qid = String(a.question_id);
        const keys = answered.get(id) ?? new Set<string>();
        if (keys.has(qid))
        {
            fail("answer の問題重複");
        }
        keys.add(qid);
        answered.set(id, keys);
    }
    for (const [id, a] of attempts)
    {
        if ((answered.get(id)?.size ?? 0) !== counts.get(String(a.test_id)))
        {
            fail("answer の解答数不一致");
        }
    }
}
