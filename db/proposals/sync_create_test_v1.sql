-- 第29弾: 新規テストの4表を単一トランザクションで保存する試作。
-- 未適用。既存DB・復旧ブランチ・製品の同期経路には接続しない。
-- 既存行のUPDATE/DELETEやUPSERTは行わない。応答不明時の自動再送・ackは禁止。
-- RPC公開は別工程。authenticatedへのEXECUTEもこの試作では付与しない。
BEGIN;
CREATE FUNCTION public.sync_create_test_v1(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $function$
DECLARE
  sid text;
  t text;
  rows_json jsonb;
  r jsonb;
  root public.test%ROWTYPE;
  qs public.question[];
  ats public.attempt[];
  ans public.answer[];
BEGIN
  IF current_user <> 'authenticated' THEN
    RAISE EXCEPTION 'sync create requires authenticated role' USING ERRCODE = '42501';
  END IF;
  sid := auth.user_id();
  IF sid IS NULL OR btrim(sid) = '' THEN
    RAISE EXCEPTION 'sync create requires authenticated identity' USING ERRCODE = '42501';
  END IF;
  FOREACH t IN ARRAY ARRAY['subject','learning_item','test','question','attempt','answer'] LOOP
    IF row_security_active(to_regclass('public.' || t)) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'sync create requires active RLS' USING ERRCODE = '42501';
    END IF;
  END LOOP;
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

  -- 本人の科目と学習項目を照合。所有者はJWTから決める。
  PERFORM 1 FROM public.learning_item i JOIN public.subject s
    ON s.subject_id = i.subject_id AND s.student_id = i.student_id
    WHERE i.item_id = root.item_id AND i.student_id = sid
    FOR KEY SHARE OF i, s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'test parent unavailable' USING ERRCODE = '42501';
  END IF;

  -- INSERTのみ。既存ID/番号衝突・FK違反・途中例外なら全INSERTを失敗させる。
  -- SECURITY INVOKERのまま実行する。RLSを回避する権限や例外握りつぶしは使わない。
  INSERT INTO public.test (test_id,student_id,item_id,test_type,question_count,created_at,last_taken_at)
    VALUES (root.test_id,sid,root.item_id,root.test_type,root.question_count,root.created_at,root.last_taken_at);
  INSERT INTO public.question (question_id,student_id,test_id,number,question_text,model_answer,explanation)
    SELECT q.question_id,sid,q.test_id,q.number,q.question_text,q.model_answer,q.explanation FROM unnest(qs) q;
  INSERT INTO public.attempt (attempt_id,student_id,test_id,attempt_no,taken_at)
    SELECT a.attempt_id,sid,a.test_id,a.attempt_no,a.taken_at FROM unnest(ats) a;
  INSERT INTO public.answer (answer_id,student_id,attempt_id,question_id,student_answer,correct,answered_at)
    SELECT a.answer_id,sid,a.attempt_id,a.question_id,a.student_answer,a.correct,a.answered_at FROM unnest(ans) a;
  -- 挿入成功の識別子のみ。これだけで送達ackしてはならない。
  RETURN jsonb_build_object('version',1,'testId',root.test_id,'status','created');
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_create_test_v1(jsonb) FROM PUBLIC, anonymous, authenticated;
COMMIT;
