-- 第28弾 設計候補: 同一MVCCスナップショットで同期10テーブルを読み取る。
-- 未適用・未承認の試作。自動マイグレーションに含めない。本番では実行しない。
-- 隔離環境で実際のData API認証・RPC応答形式・RLS・件数・並行更新を検証するまで有効化しない。
BEGIN;

CREATE FUNCTION public.sync_read_snapshot_v1()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $function$
DECLARE
  sid text;
  t text;
BEGIN
  IF current_user <> 'authenticated' THEN
    RAISE EXCEPTION 'sync snapshot requires authenticated role' USING ERRCODE = '42501';
  END IF;
  sid := auth.user_id();
  IF sid IS NULL OR btrim(sid) = '' THEN
    RAISE EXCEPTION 'sync snapshot requires authenticated identity' USING ERRCODE = '42501';
  END IF;
  FOREACH t IN ARRAY ARRAY['subject', 'learning_item', 'prerequisite', 'note', 'note_part', 'word', 'test', 'question', 'attempt', 'answer'] LOOP
    IF NOT row_security_active(to_regclass('public.' || t)) THEN
      RAISE EXCEPTION 'sync snapshot requires active RLS' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- STABLE関数の呼出時スナップショットで全10表を読む。
  -- 所有者条件はRLSに加えて明示する。親が見えない子行も除外しない。
  -- クライアントの既存グラフ検査を必ず通し、不整合を隠さない。
  RETURN jsonb_build_object('version', 1, 'tables', jsonb_build_object(
      'subject', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.subject_id), '[]'::jsonb)
        FROM (SELECT subject_id, student_id, subject_name, created_at, updated_at
              FROM public.subject WHERE student_id = sid) r
      ),
      'learning_item', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.item_id), '[]'::jsonb)
        FROM (SELECT item_id, student_id, subject_id, item_name, created_at, updated_at
              FROM public.learning_item WHERE student_id = sid) r
      ),
      'prerequisite', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.item_id, r.prereq_item_id), '[]'::jsonb)
        FROM (SELECT student_id, item_id, prereq_item_id, updated_at
              FROM public.prerequisite WHERE student_id = sid) r
      ),
      'note', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.note_id), '[]'::jsonb)
        FROM (SELECT note_id, student_id, item_id, last_saved_at, updated_at
              FROM public.note WHERE student_id = sid) r
      ),
      'note_part', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.part_id), '[]'::jsonb)
        FROM (SELECT part_id, student_id, note_id, part_type, frame_type, shape, x, y, width, height, color, text, heading_level, style, updated_at
              FROM public.note_part WHERE student_id = sid) r
      ),
      'word', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.word_id), '[]'::jsonb)
        FROM (SELECT word_id, student_id, part_id, term, meaning, updated_at
              FROM public.word WHERE student_id = sid) r
      ),
      'test', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.test_id), '[]'::jsonb)
        FROM (SELECT test_id, student_id, item_id, test_type, question_count, created_at, last_taken_at, updated_at
              FROM public.test WHERE student_id = sid) r
      ),
      'question', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.question_id), '[]'::jsonb)
        FROM (SELECT question_id, student_id, test_id, number, question_text, model_answer, explanation, updated_at
              FROM public.question WHERE student_id = sid) r
      ),
      'attempt', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.attempt_id), '[]'::jsonb)
        FROM (SELECT attempt_id, student_id, test_id, attempt_no, taken_at, updated_at
              FROM public.attempt WHERE student_id = sid) r
      ),
      'answer', (
        SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.answer_id), '[]'::jsonb)
        FROM (SELECT answer_id, student_id, attempt_id, question_id, student_answer, correct, answered_at, updated_at
              FROM public.answer WHERE student_id = sid) r
      )
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_read_snapshot_v1() FROM PUBLIC, anonymous;
GRANT EXECUTE ON FUNCTION public.sync_read_snapshot_v1() TO authenticated;
COMMIT;
