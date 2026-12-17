-- 操作IDによる再送制御の試作。新規テスト保存・既存テスト更新の試作関数を作成済みの合成データDB専用。
-- 未適用。既存DB・復旧ブランチ・製品経路に接続しない。全ての実行権限を保留する。
BEGIN;
CREATE SCHEMA sync_proposal;
REVOKE ALL ON SCHEMA sync_proposal FROM PUBLIC, anonymous, authenticated;
CREATE TABLE sync_proposal.test_operation_receipt (
  student_id text NOT NULL,
  operation_id text NOT NULL CHECK (operation_id ~ '^[a-f0-9]{32}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  operation_kind text NOT NULL CHECK (operation_kind IN ('create','update')),
  test_id text NOT NULL CHECK (test_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (student_id,operation_id)
);
ALTER TABLE sync_proposal.test_operation_receipt ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_receipt_select ON sync_proposal.test_operation_receipt FOR SELECT TO authenticated
  USING (student_id = auth.user_id());
CREATE POLICY own_receipt_insert ON sync_proposal.test_operation_receipt FOR INSERT TO authenticated
  WITH CHECK (student_id = auth.user_id());
REVOKE ALL ON TABLE sync_proposal.test_operation_receipt FROM PUBLIC, anonymous, authenticated;

CREATE FUNCTION public.sync_test_operation_v1(request jsonb)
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
  op text;
  kind text;
  digest text;
  tid text;
  outcome text;
  body jsonb;
  actual jsonb;
  prior sync_proposal.test_operation_receipt%ROWTYPE;
BEGIN
  IF current_user <> 'authenticated' THEN
    RAISE EXCEPTION 'sync operation requires authenticated role' USING ERRCODE = '42501';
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
REVOKE ALL ON FUNCTION public.sync_test_operation_v1(jsonb) FROM PUBLIC, anonymous, authenticated;
-- SECURITY INVOKERの権限設計は未確定。ここではGRANTしない。
COMMIT;
