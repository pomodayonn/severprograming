-- 第33弾：合成DB専用の権限境界試作。既存v1関数を再定義する。
-- Neonの実認証・ロール作成権限・Data API公開可否は未検証。本番実行禁止。
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'sabapro_atomic_qa' THEN
    RAISE EXCEPTION 'synthetic QA database only';
  END IF;
END $$;
CREATE ROLE sync_test_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
-- 公開関数だけを入口にする。実行ロールのメンバーを一般利用者に付与しない。
REVOKE CREATE ON SCHEMA public FROM PUBLIC, anonymous, authenticated;
GRANT USAGE ON SCHEMA public, auth, sync_proposal TO sync_test_executor;
GRANT EXECUTE ON FUNCTION auth.user_id() TO sync_test_executor;
-- 親の行ロックに必要な最小のUPDATE列権限。関数は親を更新しない。
GRANT SELECT ON public.subject, public.learning_item TO sync_test_executor;
GRANT UPDATE(subject_name) ON public.subject TO sync_test_executor;
GRANT UPDATE(item_name) ON public.learning_item TO sync_test_executor;
GRANT SELECT, INSERT, UPDATE ON public.test, public.question, public.attempt, public.answer TO sync_test_executor;
GRANT SELECT, INSERT ON sync_proposal.test_operation_receipt TO sync_test_executor;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['subject','learning_item','test','question','attempt','answer'] LOOP
    EXECUTE format('CREATE POLICY sync_executor_own ON public.%I FOR ALL TO sync_test_executor USING (student_id = auth.user_id()) WITH CHECK (student_id = auth.user_id())', t);
  END LOOP;
END $$;
DROP POLICY own_receipt_select ON sync_proposal.test_operation_receipt;
DROP POLICY own_receipt_insert ON sync_proposal.test_operation_receipt;
CREATE POLICY executor_receipt_select ON sync_proposal.test_operation_receipt FOR SELECT TO sync_test_executor USING (student_id = auth.user_id());
CREATE POLICY executor_receipt_insert ON sync_proposal.test_operation_receipt FOR INSERT TO sync_test_executor WITH CHECK (student_id = auth.user_id());
REVOKE ALL ON SCHEMA sync_proposal FROM PUBLIC, anonymous, authenticated;
REVOKE ALL ON sync_proposal.test_operation_receipt FROM PUBLIC, anonymous, authenticated;
-- 旧経路の書込みを閉じる。科目・学習項目からのCASCADE DELETEも防止する。
REVOKE ALL ON public.test, public.question, public.attempt, public.answer FROM PUBLIC, anonymous, authenticated;
GRANT SELECT ON public.test, public.question, public.attempt, public.answer TO authenticated;
REVOKE DELETE, TRUNCATE ON public.subject, public.learning_item FROM PUBLIC, anonymous, authenticated;

CREATE OR REPLACE FUNCTION public.sync_create_test_v1(payload jsonb)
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
  IF current_user <> 'sync_test_executor' THEN
    RAISE EXCEPTION 'sync create requires sync executor role' USING ERRCODE = '42501';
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

CREATE OR REPLACE FUNCTION public.sync_update_test_v1(expected jsonb, desired jsonb)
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
  IF current_user <> 'sync_test_executor' THEN
    RAISE EXCEPTION 'sync update requires sync executor role' USING ERRCODE = '42501';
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

CREATE OR REPLACE FUNCTION public.sync_test_operation_v1(request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET timezone = 'UTC'
AS $function$
DECLARE
  sid text;
  op text;
  kind text;
  digest text;
  tid text;
  outcome text;
  body jsonb;
  actual jsonb;
  prior sync_proposal.test_operation_receipt%ROWTYPE;
BEGIN
  IF current_user <> 'sync_test_executor' THEN
    RAISE EXCEPTION 'sync operation requires sync executor role' USING ERRCODE = '42501';
  END IF;
  sid := auth.user_id();
  IF sid IS NULL OR btrim(sid) = '' OR
     row_security_active('sync_proposal.test_operation_receipt'::regclass) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'sync operation requires authenticated identity and active RLS' USING ERRCODE = '42501';
  END IF;
  -- 待機後の旧スナップショットを使用しない。下位更新関数もread committedを要求する。
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sync operation requires read committed' USING ERRCODE = '25000';
  END IF;
  IF jsonb_typeof(request) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid sync operation' USING ERRCODE = '22023';
  END IF;
  IF octet_length(request::text) > 4195328 OR NOT (request ?& ARRAY['version','operationId','kind','body'])
     OR (SELECT count(*) FROM jsonb_object_keys(request)) <> 4
     OR request->'version' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(request->'operationId') IS DISTINCT FROM 'string'
     OR request->>'operationId' !~ '^[a-f0-9]{32}$'
     OR jsonb_typeof(request->'kind') IS DISTINCT FROM 'string'
     OR request->>'kind' NOT IN ('create','update')
     OR jsonb_typeof(request->'body') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid sync operation' USING ERRCODE = '22023';
  END IF;
  op := request->>'operationId';
  kind := request->>'kind';
  body := request->'body';
  IF kind = 'update' AND (NOT (body ?& ARRAY['expected','desired'])
      OR (SELECT count(*) FROM jsonb_object_keys(body)) <> 2) THEN
    RAISE EXCEPTION 'invalid update operation body' USING ERRCODE = '22023';
  END IF;
  -- jsonbの正規化結果をサーバーでハッシュ化。本文の複製はreceiptに残さない。
  -- 配列順序や日時文字列の変更も別要求として扱う。ハッシュ衝突耐性に依存する。
  digest := encode(sha256(convert_to(request::text,'UTF8')),'hex');
  -- 同じ所有者・操作IDの競合をDBトランザクション終了まで直列化。
  -- ハッシュ衝突は余分な競合保留を生むだけ。判定本体は完全な複合キー。
  IF NOT pg_try_advisory_xact_lock(hashtextextended(jsonb_build_array('sync_test_operation_v1',sid,op)::text,0)) THEN
    RAISE EXCEPTION 'sync operation busy; retry identical request' USING ERRCODE = '55P03';
  END IF;
  SELECT * INTO prior FROM sync_proposal.test_operation_receipt r
    WHERE r.student_id = sid AND r.operation_id = op;
  IF FOUND THEN
    IF prior.request_hash IS DISTINCT FROM digest OR prior.operation_kind IS DISTINCT FROM kind THEN
      RAISE EXCEPTION 'operation id reused with different request' USING ERRCODE = '22023';
    END IF;
    -- 過去に確定した操作の結果。現在の遠隔データと一致する証明ではない。
    RETURN jsonb_build_object('version',1,'operationId',op,'kind',kind,'testId',prior.test_id,
      'status',CASE kind WHEN 'create' THEN 'created' ELSE 'updated' END);
  END IF;
  -- 下位関数の検査・DMLとreceiptのINSERTは同じtx。途中の例外を握りつぶさない。
  IF kind = 'create' THEN
    tid := body#>>'{tables,test,0,test_id}';
    outcome := 'created';
    actual := public.sync_create_test_v1(body);
  ELSE
    tid := body#>>'{desired,tables,test,0,test_id}';
    outcome := 'updated';
    actual := public.sync_update_test_v1(body->'expected',body->'desired');
  END IF;
  IF tid IS NULL OR tid !~ '^[A-Za-z0-9_-]{1,128}$' OR actual IS DISTINCT FROM
      jsonb_build_object('version',1,'testId',tid,'status',outcome) THEN
    RAISE EXCEPTION 'unexpected sync operation result' USING ERRCODE = '40001';
  END IF;
  INSERT INTO sync_proposal.test_operation_receipt (student_id,operation_id,request_hash,operation_kind,test_id)
    VALUES (sid,op,digest,kind,tid);
  RETURN jsonb_build_object('version',1,'operationId',op,'kind',kind,'testId',tid,'status',outcome);
END;
$function$;

-- 下位関数はinvokerのまま。外部にEXECUTEしない。
REVOKE ALL ON FUNCTION public.sync_create_test_v1(jsonb), public.sync_update_test_v1(jsonb,jsonb), public.sync_test_operation_v1(jsonb) FROM PUBLIC, anonymous, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_create_test_v1(jsonb), public.sync_update_test_v1(jsonb,jsonb) TO sync_test_executor;
-- SECURITY DEFINERの所有者はデータ表の所有者ではなくRLS対象の専用ロール。
-- ALTER OWNERに必要なCREATEを一時付与し、同じtx内で取り消す。
GRANT CREATE ON SCHEMA public TO sync_test_executor;
ALTER FUNCTION public.sync_test_operation_v1(jsonb) OWNER TO sync_test_executor;
REVOKE CREATE ON SCHEMA public FROM sync_test_executor;
GRANT EXECUTE ON FUNCTION public.sync_test_operation_v1(jsonb) TO authenticated;
COMMIT;
