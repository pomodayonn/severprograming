-- 第35g2a弾：合成DB専用。第33弾の権限境界を適用した後だけ使用する。
-- 本番への適用禁止。保持契約と照会専用RPCの試作。端末からは未接続。
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'sabapro_atomic_qa' THEN
    RAISE EXCEPTION 'synthetic QA database only';
  END IF;
END $$;

-- v1 receiptは無期限保持（通常経路での削除・変更・TRUNCATE禁止）。
-- 管理者のDDLや復元による消失まで保証するものではない。
CREATE FUNCTION sync_proposal.reject_receipt_mutation_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  RAISE EXCEPTION 'operation receipts are append-only' USING ERRCODE = '55000';
END;
$function$;
CREATE TRIGGER receipt_append_only_v1
  BEFORE UPDATE OR DELETE OR TRUNCATE ON sync_proposal.test_operation_receipt
  FOR EACH STATEMENT EXECUTE FUNCTION sync_proposal.reject_receipt_mutation_v1();
ALTER TABLE sync_proposal.test_operation_receipt ENABLE ALWAYS TRIGGER receipt_append_only_v1;
REVOKE ALL ON FUNCTION sync_proposal.reject_receipt_mutation_v1() FROM PUBLIC, anonymous, authenticated, sync_test_executor;

-- 照会は元の操作要求全体を使う。同一ID・別本文を成功扱いしない。
-- 書込みRPCと同じ所有者/操作IDロックを使う。見つからない場合でも再実行はしない。
CREATE FUNCTION public.sync_test_operation_receipt_v1(request jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
SET timezone = 'UTC'
AS $function$
DECLARE
  sid text;
  op text;
  kind text;
  tid text;
  digest text;
  body jsonb;
  prior sync_proposal.test_operation_receipt%ROWTYPE;
BEGIN
  IF current_user <> 'sync_test_executor' THEN
    RAISE EXCEPTION 'receipt lookup requires sync executor role' USING ERRCODE = '42501';
  END IF;
  sid := auth.user_id();
  IF sid IS NULL OR btrim(sid) = '' OR
     row_security_active('sync_proposal.test_operation_receipt'::regclass) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'receipt lookup requires authenticated identity and active RLS' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'receipt lookup requires read committed' USING ERRCODE = '25000';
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
  IF kind = 'create' THEN tid := body#>>'{tables,test,0,test_id}';
  ELSE tid := body#>>'{desired,tables,test,0,test_id}'; END IF;
  IF tid IS NULL OR tid !~ '^[A-Za-z0-9_-]{1,128}$' THEN
    RAISE EXCEPTION 'invalid test identifier' USING ERRCODE = '22023';
  END IF;
  digest := encode(sha256(convert_to(request::text,'UTF8')),'hex');
  IF NOT pg_try_advisory_xact_lock(hashtextextended(jsonb_build_array('sync_test_operation_v1',sid,op)::text,0)) THEN
    RAISE EXCEPTION 'sync operation busy; lookup later' USING ERRCODE = '55P03';
  END IF;
  SELECT * INTO prior FROM sync_proposal.test_operation_receipt r
    WHERE r.student_id = sid AND r.operation_id = op;
  IF NOT FOUND THEN RETURN 'null'::jsonb; END IF;
  IF prior.request_hash IS DISTINCT FROM digest OR prior.operation_kind IS DISTINCT FROM kind
     OR prior.test_id IS DISTINCT FROM tid THEN
    RAISE EXCEPTION 'operation id reused with different request' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object('version',1,'operationId',op,'kind',kind,'testId',prior.test_id,
    'status',CASE kind WHEN 'create' THEN 'created' ELSE 'updated' END);
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_test_operation_receipt_v1(jsonb) FROM PUBLIC, anonymous, authenticated;
GRANT CREATE ON SCHEMA public TO sync_test_executor;
ALTER FUNCTION public.sync_test_operation_receipt_v1(jsonb) OWNER TO sync_test_executor;
REVOKE CREATE ON SCHEMA public FROM sync_test_executor;
GRANT EXECUTE ON FUNCTION public.sync_test_operation_receipt_v1(jsonb) TO authenticated;
COMMIT;
