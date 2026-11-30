-- 第30弾: 既存テストの完全基準付き条件更新（試作のみ、未適用）。
-- 第29弾と同じグラフ検証。全行の基準本文・updated_atを比較する。
-- 公開禁止。既存同期経路、復旧ブランチ、本番DBには接続しない。
BEGIN;
CREATE FUNCTION public.sync_update_test_v1(expected jsonb, desired jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET timezone = 'UTC'
AS $function$
DECLARE
  sid text;
  t text;
  rows_json jsonb;
  r jsonb;
  payload jsonb;
  base_tables jsonb := '{}'::jsonb;
  base_payload jsonb;
  root public.test%ROWTYPE;
  qs public.question[];
  ats public.attempt[];
  ans public.answer[];
  old_root public.test%ROWTYPE;
BEGIN
  IF current_user <> 'authenticated' THEN
    RAISE EXCEPTION 'sync update requires authenticated role' USING ERRCODE = '42501';
  END IF;
  sid := auth.user_id();
  IF sid IS NULL OR btrim(sid) = '' THEN
    RAISE EXCEPTION 'sync update requires authenticated identity' USING ERRCODE = '42501';
  END IF;
  FOREACH t IN ARRAY ARRAY['subject','learning_item','test','question','attempt','answer'] LOOP
    IF row_security_active(to_regclass('public.' || t)) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'sync update requires active RLS' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- 完全な遠隔基準は同じ入力列に実際のupdated_atを加えたもの。
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sync update requires read committed' USING ERRCODE = '25000';
  END IF;
  IF jsonb_typeof(expected) IS DISTINCT FROM 'object' OR jsonb_typeof(desired) IS DISTINCT FROM 'object'
     OR octet_length(expected::text) + octet_length(desired::text) > 4194304 THEN
    RAISE EXCEPTION 'invalid update envelope' USING ERRCODE = '22023';
  END IF;
  IF NOT (expected ?& ARRAY['version','tables']) OR (SELECT count(*) FROM jsonb_object_keys(expected)) <> 2
     OR expected->'version' IS DISTINCT FROM '1'::jsonb OR jsonb_typeof(expected->'tables') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid expected graph' USING ERRCODE = '22023';
  END IF;
  IF NOT (expected->'tables' ?& ARRAY['test','question','attempt','answer'])
     OR (SELECT count(*) FROM jsonb_object_keys(expected->'tables')) <> 4 THEN
    RAISE EXCEPTION 'invalid expected tables' USING ERRCODE = '22023';
  END IF;
  FOREACH t IN ARRAY ARRAY['test','question','attempt','answer'] LOOP
    rows_json := expected->'tables'->t;
    IF jsonb_typeof(rows_json) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'invalid expected rows' USING ERRCODE = '22023';
    END IF;
    FOR r IN SELECT value FROM jsonb_array_elements(rows_json) LOOP
      IF jsonb_typeof(r) IS DISTINCT FROM 'object' OR jsonb_typeof(r->'updated_at') IS DISTINCT FROM 'string'
         OR r->>'updated_at' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
        RAISE EXCEPTION 'invalid expected version' USING ERRCODE = '22023';
      END IF;
      IF NOT isfinite((r->>'updated_at')::timestamptz) THEN
        RAISE EXCEPTION 'invalid expected version' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    base_tables := jsonb_set(base_tables, ARRAY[t], (SELECT COALESCE(jsonb_agg(value - 'updated_at'), '[]'::jsonb) FROM jsonb_array_elements(rows_json)));
  END LOOP;
  base_payload := jsonb_build_object('version',1,'tables',base_tables);
  -- 基準と変更案の両方を新規グラフと同じ厳格な形式で検査。
  FOREACH payload IN ARRAY ARRAY[base_payload, desired] LOOP
    IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid test graph envelope' USING ERRCODE = '22023';
    END IF;
    IF octet_length(payload::text) > 2097152 OR NOT (payload ?& ARRAY['version','tables'])
       OR (SELECT count(*) FROM jsonb_object_keys(payload)) <> 2
       OR payload->'version' IS DISTINCT FROM '1'::jsonb
       OR jsonb_typeof(payload->'tables') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid test graph envelope' USING ERRCODE = '22023';
    END IF;
    IF NOT (payload->'tables' ?& ARRAY['test','question','attempt','answer'])
       OR (SELECT count(*) FROM jsonb_object_keys(payload->'tables')) <> 4 THEN
      RAISE EXCEPTION 'invalid test graph tables' USING ERRCODE = '22023';
    END IF;
    FOREACH t IN ARRAY ARRAY['test','question','attempt','answer'] LOOP
      rows_json := payload->'tables'->t;
      IF jsonb_typeof(rows_json) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'invalid test graph array' USING ERRCODE = '22023';
      END IF;
      IF (t = 'test' AND jsonb_array_length(rows_json) <> 1)
         OR (t = 'question' AND jsonb_array_length(rows_json) NOT BETWEEN 1 AND 20)
         OR (t = 'attempt' AND jsonb_array_length(rows_json) > 1000)
         OR (t = 'answer' AND jsonb_array_length(rows_json) > 20000) THEN
        RAISE EXCEPTION 'invalid test graph size' USING ERRCODE = '22023';
      END IF;
      FOR r IN SELECT value FROM jsonb_array_elements(rows_json) LOOP
        IF jsonb_typeof(r) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid test graph row' USING ERRCODE = '22023';
        END IF;
        CASE t
          WHEN 'test' THEN
            IF NOT (r ?& ARRAY['test_id','item_id','test_type','question_count','created_at','last_taken_at'])
               OR (SELECT count(*) FROM jsonb_object_keys(r)) <> 6
               OR (jsonb_typeof(r->'test_id') IS DISTINCT FROM 'string' OR r->>'test_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'item_id') IS DISTINCT FROM 'string' OR r->>'item_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'test_type') IS DISTINCT FROM 'string' OR r->>'test_type' NOT IN ('ESSAY','MEANING_TO_TERM','TERM_TO_MEANING'))
               OR (jsonb_typeof(r->'question_count') IS DISTINCT FROM 'number' OR r->>'question_count' !~ '^[1-9][0-9]{0,9}$' OR (r->>'question_count')::numeric > 2147483647)
               OR (jsonb_typeof(r->'created_at') IS DISTINCT FROM 'string' OR r->>'created_at' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$')
               OR ((r->'last_taken_at' <> 'null'::jsonb AND (jsonb_typeof(r->'last_taken_at') IS DISTINCT FROM 'string' OR r->>'last_taken_at' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$')))
            THEN
              RAISE EXCEPTION 'invalid test graph row' USING ERRCODE = '22023';
            END IF;
          WHEN 'question' THEN
            IF NOT (r ?& ARRAY['question_id','test_id','number','question_text','model_answer','explanation'])
               OR (SELECT count(*) FROM jsonb_object_keys(r)) <> 6
               OR (jsonb_typeof(r->'question_id') IS DISTINCT FROM 'string' OR r->>'question_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'test_id') IS DISTINCT FROM 'string' OR r->>'test_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'number') IS DISTINCT FROM 'number' OR r->>'number' !~ '^[1-9][0-9]{0,9}$' OR (r->>'number')::numeric > 2147483647)
               OR (jsonb_typeof(r->'question_text') IS DISTINCT FROM 'string')
               OR (jsonb_typeof(r->'model_answer') IS DISTINCT FROM 'string')
               OR ((r->'explanation' <> 'null'::jsonb AND (jsonb_typeof(r->'explanation') IS DISTINCT FROM 'string')))
            THEN
              RAISE EXCEPTION 'invalid test graph row' USING ERRCODE = '22023';
            END IF;
          WHEN 'attempt' THEN
            IF NOT (r ?& ARRAY['attempt_id','test_id','attempt_no','taken_at'])
               OR (SELECT count(*) FROM jsonb_object_keys(r)) <> 4
               OR (jsonb_typeof(r->'attempt_id') IS DISTINCT FROM 'string' OR r->>'attempt_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'test_id') IS DISTINCT FROM 'string' OR r->>'test_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'attempt_no') IS DISTINCT FROM 'number' OR r->>'attempt_no' !~ '^[1-9][0-9]{0,9}$' OR (r->>'attempt_no')::numeric > 2147483647)
               OR (jsonb_typeof(r->'taken_at') IS DISTINCT FROM 'string' OR r->>'taken_at' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$')
            THEN
              RAISE EXCEPTION 'invalid test graph row' USING ERRCODE = '22023';
            END IF;
          WHEN 'answer' THEN
            IF NOT (r ?& ARRAY['answer_id','attempt_id','question_id','student_answer','correct','answered_at'])
               OR (SELECT count(*) FROM jsonb_object_keys(r)) <> 6
               OR (jsonb_typeof(r->'answer_id') IS DISTINCT FROM 'string' OR r->>'answer_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'attempt_id') IS DISTINCT FROM 'string' OR r->>'attempt_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'question_id') IS DISTINCT FROM 'string' OR r->>'question_id' !~ '^[A-Za-z0-9_-]{1,128}$')
               OR (jsonb_typeof(r->'student_answer') IS DISTINCT FROM 'string')
               OR ((r->'correct' <> 'null'::jsonb AND (jsonb_typeof(r->'correct') IS DISTINCT FROM 'boolean')))
               OR (jsonb_typeof(r->'answered_at') IS DISTINCT FROM 'string' OR r->>'answered_at' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$')
            THEN
              RAISE EXCEPTION 'invalid test graph row' USING ERRCODE = '22023';
            END IF;
        END CASE;
      END LOOP;
    END LOOP;

    -- 型変換・グラフ検査を全て先行させる。DB側で日付型・整数型も検査する。
    SELECT * INTO STRICT root FROM jsonb_populate_record(NULL::public.test, payload->'tables'->'test'->0);
    SELECT ARRAY(SELECT q FROM jsonb_populate_recordset(NULL::public.question, payload->'tables'->'question') q) INTO qs;
    SELECT ARRAY(SELECT a FROM jsonb_populate_recordset(NULL::public.attempt, payload->'tables'->'attempt') a) INTO ats;
    SELECT ARRAY(SELECT a FROM jsonb_populate_recordset(NULL::public.answer, payload->'tables'->'answer') a) INTO ans;
    IF root.question_count <> cardinality(qs) OR NOT isfinite(root.created_at)
       OR EXISTS (SELECT 1 FROM unnest(qs) q WHERE q.test_id <> root.test_id OR q.number > root.question_count)
       OR (SELECT count(DISTINCT q.question_id) FROM unnest(qs) q) <> cardinality(qs)
       OR (SELECT count(DISTINCT q.number) FROM unnest(qs) q) <> cardinality(qs)
       OR EXISTS (SELECT 1 FROM unnest(ats) a WHERE a.test_id <> root.test_id OR NOT isfinite(a.taken_at))
       OR (SELECT count(DISTINCT a.attempt_id) FROM unnest(ats) a) <> cardinality(ats)
       OR (SELECT count(DISTINCT a.attempt_no) FROM unnest(ats) a) <> cardinality(ats)
       OR root.last_taken_at IS DISTINCT FROM (SELECT max(a.taken_at) FROM unnest(ats) a)
       OR cardinality(ans) <> cardinality(qs) * cardinality(ats)
       OR (SELECT count(DISTINCT a.answer_id) FROM unnest(ans) a) <> cardinality(ans)
       OR (SELECT count(DISTINCT (a.attempt_id,a.question_id)) FROM unnest(ans) a) <> cardinality(ans)
       OR EXISTS (SELECT 1 FROM unnest(ans) a WHERE
         NOT isfinite(a.answered_at)
         OR NOT EXISTS (SELECT 1 FROM unnest(ats) at WHERE at.attempt_id = a.attempt_id)
         OR NOT EXISTS (SELECT 1 FROM unnest(qs) q WHERE q.question_id = a.question_id)
         OR (root.test_type = 'MEANING_TO_TERM' AND a.correct IS NULL)
         OR (root.test_type <> 'MEANING_TO_TERM' AND a.correct IS NOT NULL)) THEN
      RAISE EXCEPTION 'invalid test graph relation' USING ERRCODE = '22023';
    END IF;

  END LOOP;

  -- 試作では粗粒度の表ロックを使用する。個別書込みの割込みも拒否するが、
  -- 全ユーザーに影響するため本番には未適用。NOWAITで混雑時は全体を中止する。
  LOCK TABLE public.test, public.question, public.attempt, public.answer IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  SELECT * INTO old_root FROM public.test WHERE test_id = root.test_id AND student_id = sid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'test base changed or unavailable' USING ERRCODE = '40001';
  END IF;
  PERFORM 1 FROM public.learning_item i JOIN public.subject s
    ON s.subject_id = i.subject_id AND s.student_id = i.student_id
    WHERE i.item_id = old_root.item_id AND i.student_id = sid
    FOR SHARE OF i, s NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'test parent unavailable' USING ERRCODE = '42501';
  END IF;

  -- RLSで見える実際の全行と基準を型付きで比較する。updated_atの一致だけに依存しない。
  -- answerはattempt・questionの双方から到達する行を含め、交差参照を隠さない。
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' ORDER BY c.test_id), '[]'::jsonb)
      FROM public.test c WHERE c.student_id = sid AND c.test_id = root.test_id)
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' ORDER BY b.test_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.test, expected->'tables'->'test') b) THEN
    RAISE EXCEPTION 'test base changed or unavailable (test)' USING ERRCODE = '40001';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' ORDER BY c.question_id), '[]'::jsonb)
      FROM public.question c WHERE c.student_id = sid AND c.test_id = root.test_id)
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' ORDER BY b.question_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.question, expected->'tables'->'question') b) THEN
    RAISE EXCEPTION 'test base changed or unavailable (question)' USING ERRCODE = '40001';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' ORDER BY c.attempt_id), '[]'::jsonb)
      FROM public.attempt c WHERE c.student_id = sid AND c.test_id = root.test_id)
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' ORDER BY b.attempt_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.attempt, expected->'tables'->'attempt') b) THEN
    RAISE EXCEPTION 'test base changed or unavailable (attempt)' USING ERRCODE = '40001';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' ORDER BY c.answer_id), '[]'::jsonb)
      FROM public.answer c WHERE c.student_id = sid AND (EXISTS (SELECT 1 FROM public.attempt a WHERE a.attempt_id = c.attempt_id AND a.test_id = root.test_id AND a.student_id = sid) OR EXISTS (SELECT 1 FROM public.question q WHERE q.question_id = c.question_id AND q.test_id = root.test_id AND q.student_id = sid)))
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' ORDER BY b.answer_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.answer, expected->'tables'->'answer') b) THEN
    RAISE EXCEPTION 'test base changed or unavailable (answer)' USING ERRCODE = '40001';
  END IF;

  -- 既存の問題ID・番号、受験ID・番号・日時、解答ID・参照・採点値は固定。
  IF (old_root.item_id, old_root.test_type, old_root.question_count, old_root.created_at)
       IS DISTINCT FROM (root.item_id, root.test_type, root.question_count, root.created_at)
     OR EXISTS (SELECT 1 FROM public.question c WHERE c.student_id = sid AND c.test_id = root.test_id
       AND NOT EXISTS (SELECT 1 FROM unnest(qs) q WHERE q.question_id = c.question_id AND q.test_id = c.test_id AND q.number = c.number
         AND (root.test_type = 'ESSAY' OR (q.question_text, q.model_answer) IS NOT DISTINCT FROM (c.question_text, c.model_answer))))
     OR EXISTS (SELECT 1 FROM public.attempt c WHERE c.student_id = sid AND c.test_id = root.test_id
       AND NOT EXISTS (SELECT 1 FROM unnest(ats) a WHERE a.attempt_id = c.attempt_id AND a.test_id = c.test_id AND a.attempt_no = c.attempt_no AND a.taken_at = c.taken_at))
     OR EXISTS (SELECT 1 FROM public.answer c JOIN public.attempt ca ON ca.attempt_id = c.attempt_id AND ca.student_id = c.student_id
       WHERE c.student_id = sid AND ca.test_id = root.test_id
       AND NOT EXISTS (SELECT 1 FROM unnest(ans) a WHERE a.answer_id = c.answer_id AND a.attempt_id = c.attempt_id AND a.question_id = c.question_id
         AND a.answered_at = c.answered_at AND a.correct IS NOT DISTINCT FROM c.correct AND (c.correct IS NULL OR a.student_answer = c.student_answer))) THEN
    RAISE EXCEPTION 'immutable test history changed' USING ERRCODE = '22023';
  END IF;
  -- 過去の問題・解答の削除・置換は不可。新規受験の完全な追加だけを許す。
  -- 全グラフ検証と上の既存行の包含検査によって既存受験への別解答追加も拒否される。
  UPDATE public.test c SET last_taken_at = root.last_taken_at
    WHERE c.test_id = root.test_id AND c.student_id = sid AND c.last_taken_at IS DISTINCT FROM root.last_taken_at;
  UPDATE public.question c SET question_text = q.question_text, model_answer = q.model_answer, explanation = q.explanation
    FROM unnest(qs) q WHERE c.question_id = q.question_id AND c.test_id = root.test_id AND c.student_id = sid
      AND (c.question_text,c.model_answer,c.explanation) IS DISTINCT FROM (q.question_text,q.model_answer,q.explanation);
  UPDATE public.answer c SET student_answer = a.student_answer
    FROM unnest(ans) a WHERE c.answer_id = a.answer_id AND c.attempt_id = a.attempt_id AND c.question_id = a.question_id
      AND c.student_id = sid AND c.correct IS NULL AND c.student_answer IS DISTINCT FROM a.student_answer
      AND EXISTS (SELECT 1 FROM public.attempt ca WHERE ca.attempt_id = c.attempt_id AND ca.test_id = root.test_id AND ca.student_id = sid);
  INSERT INTO public.attempt (attempt_id,student_id,test_id,attempt_no,taken_at)
    SELECT a.attempt_id,sid,a.test_id,a.attempt_no,a.taken_at FROM unnest(ats) a
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(expected->'tables'->'attempt') b WHERE b->>'attempt_id' = a.attempt_id);
  INSERT INTO public.answer (answer_id,student_id,attempt_id,question_id,student_answer,correct,answered_at)
    SELECT a.answer_id,sid,a.attempt_id,a.question_id,a.student_answer,a.correct,a.answered_at FROM unnest(ans) a
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(expected->'tables'->'answer') b WHERE b->>'answer_id' = a.answer_id);
  -- トリガーやRLSで変更が欠落した場合も、コミット前に検出する。
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' - 'updated_at' ORDER BY c.test_id), '[]'::jsonb)
      FROM public.test c WHERE c.student_id = sid AND c.test_id = root.test_id)
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' - 'updated_at' ORDER BY b.test_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.test, desired->'tables'->'test') b) THEN
    RAISE EXCEPTION 'test delivery check failed (test)' USING ERRCODE = '40001';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' - 'updated_at' ORDER BY c.question_id), '[]'::jsonb)
      FROM public.question c WHERE c.student_id = sid AND c.test_id = root.test_id)
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' - 'updated_at' ORDER BY b.question_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.question, desired->'tables'->'question') b) THEN
    RAISE EXCEPTION 'test delivery check failed (question)' USING ERRCODE = '40001';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' - 'updated_at' ORDER BY c.attempt_id), '[]'::jsonb)
      FROM public.attempt c WHERE c.student_id = sid AND c.test_id = root.test_id)
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' - 'updated_at' ORDER BY b.attempt_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.attempt, desired->'tables'->'attempt') b) THEN
    RAISE EXCEPTION 'test delivery check failed (attempt)' USING ERRCODE = '40001';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'student_id' - 'updated_at' ORDER BY c.answer_id), '[]'::jsonb)
      FROM public.answer c WHERE c.student_id = sid AND (EXISTS (SELECT 1 FROM public.attempt a WHERE a.attempt_id = c.attempt_id AND a.test_id = root.test_id AND a.student_id = sid) OR EXISTS (SELECT 1 FROM public.question q WHERE q.question_id = c.question_id AND q.test_id = root.test_id AND q.student_id = sid)))
     IS DISTINCT FROM
     (SELECT COALESCE(jsonb_agg(to_jsonb(b) - 'student_id' - 'updated_at' ORDER BY b.answer_id), '[]'::jsonb)
      FROM jsonb_populate_recordset(NULL::public.answer, desired->'tables'->'answer') b) THEN
    RAISE EXCEPTION 'test delivery check failed (answer)' USING ERRCODE = '40001';
  END IF;
  -- 送達証明・冪等性の永続化は未実装。この応答でpendingをackしない。
  RETURN jsonb_build_object('version',1,'testId',root.test_id,'status','updated');
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_update_test_v1(jsonb,jsonb) FROM PUBLIC, anonymous, authenticated;
COMMIT;
