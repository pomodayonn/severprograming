-- R3 formal migration candidate: existing production schema audited 2026-11-29.
-- NOT a fresh-install schema. Run only once, after backup/restore and maintenance approval.
-- Confirm the selected Neon branch manually: database/role cannot distinguish branches.
-- No application-row INSERT/UPDATE/DELETE. No repair of existing 19 owner mismatches.
-- The whole transaction must be executed together. On error, ROLLBACK and stop.
-- Do not execute on the backup branch or run schema.sql/rls.sql wholesale.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL row_security = off;
SET LOCAL search_path = pg_catalog, public;
LOCK TABLE public.ai_usage, public.answer, public.attempt, public.learning_item, public.note, public.note_part, public.prerequisite, public.question, public.subject, public.test, public.word IN ACCESS EXCLUSIVE MODE;
CREATE TEMP TABLE r3_rel (
 child text, child_col text, parent text, parent_col text, old_fk text, owner_fk text,
 fixture_key text, fixture_suffix text, foreign_suffix text
) ON COMMIT DROP;
INSERT INTO pg_temp.r3_rel VALUES
  ('learning_item', 'subject_id', 'subject', 'subject_id', 'learning_item_subject_id_fkey', 'r3_owner_learning_item_subject_id_fk', 'item_id', 'i', 's'),
  ('prerequisite', 'item_id', 'learning_item', 'item_id', 'prerequisite_item_id_fkey', 'r3_owner_prerequisite_item_id_fk', 'item_id', 'i', 'i'),
  ('prerequisite', 'prereq_item_id', 'learning_item', 'item_id', 'prerequisite_prereq_item_id_fkey', 'r3_owner_prerequisite_prereq_item_id_fk', 'item_id', 'i', 'i2'),
  ('note', 'item_id', 'learning_item', 'item_id', 'note_item_id_fkey', 'r3_owner_note_item_id_fk', 'note_id', 'n', 'i2'),
  ('note_part', 'note_id', 'note', 'note_id', 'note_part_note_id_fkey', 'r3_owner_note_part_note_id_fk', 'part_id', 'p', 'n'),
  ('word', 'part_id', 'note_part', 'part_id', 'word_part_id_fkey', 'r3_owner_word_part_id_fk', 'word_id', 'w', 'p'),
  ('test', 'item_id', 'learning_item', 'item_id', 'test_item_id_fkey', 'r3_owner_test_item_id_fk', 'test_id', 't', 'i'),
  ('question', 'test_id', 'test', 'test_id', 'question_test_id_fkey', 'r3_owner_question_test_id_fk', 'question_id', 'q', 't'),
  ('attempt', 'test_id', 'test', 'test_id', 'attempt_test_id_fkey', 'r3_owner_attempt_test_id_fk', 'attempt_id', 'a', 't'),
  ('answer', 'attempt_id', 'attempt', 'attempt_id', 'answer_attempt_id_fkey', 'r3_owner_answer_attempt_id_fk', 'answer_id', 'ans', 'a'),
  ('answer', 'question_id', 'question', 'question_id', 'answer_question_id_fkey', 'r3_owner_answer_question_id_fk', 'answer_id', 'ans', 'q');
CREATE TEMP TABLE r3_report (test_name text PRIMARY KEY, result text NOT NULL) ON COMMIT DROP;
CREATE TEMP TABLE r3_baseline (table_name text PRIMARY KEY, row_count bigint, fingerprint text) ON COMMIT DROP;
-- Guard the exact known starting schema. Unexpected FK, role or invisible rows => abort.
DO $$
DECLARE r record; x record; cnt integer; rels regclass[]; mismatch bigint; total bigint := 0; missing bigint;
BEGIN
 IF current_database() <> 'neondb' OR current_user <> 'neondb_owner' THEN
   RAISE EXCEPTION 'R3: unexpected database or role';
 END IF;
 SELECT array_agg(DISTINCT ('public.'||t)::regclass) INTO rels
 FROM (SELECT child t FROM pg_temp.r3_rel UNION SELECT parent FROM pg_temp.r3_rel) s;
 SELECT count(*) INTO cnt FROM pg_constraint
 WHERE contype='f' AND (conrelid=ANY(rels) OR confrelid=ANY(rels));
 IF cnt <> 11 THEN RAISE EXCEPTION 'R3: unexpected FK count %',cnt; END IF;
 FOR r IN SELECT * FROM pg_temp.r3_rel LOOP
   IF NOT EXISTS (SELECT 1 FROM pg_constraint c
    WHERE c.conname=r.old_fk AND c.conrelid=('public.'||r.child)::regclass
      AND c.confrelid=('public.'||r.parent)::regclass
      AND c.contype='f' AND c.convalidated AND NOT c.condeferrable
      AND c.confdeltype='c' AND c.confupdtype='a' AND c.confmatchtype='s'
      AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname=r.child_col)]
      AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname=r.parent_col)]) THEN
       RAISE EXCEPTION 'R3: unexpected FK %',r.old_fk;
   END IF;
   IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid IN (('public.'||r.child)::regclass,('public.'||r.parent)::regclass)
        AND a.attname='student_id' AND NOT a.attnotnull) THEN RAISE EXCEPTION 'R3: nullable owner'; END IF;
   EXECUTE format('SELECT count(*) FILTER (WHERE p.%I IS NULL), count(*) FILTER (WHERE p.%I IS NOT NULL AND c.student_id IS DISTINCT FROM p.student_id) FROM public.%I c LEFT JOIN public.%I p ON c.%I=p.%I',r.parent_col,r.parent_col,r.child,r.parent,r.child_col,r.parent_col)
     INTO missing,mismatch;
   IF missing<>0 THEN RAISE EXCEPTION 'R3: missing parent %',r.old_fk; END IF;
   IF mismatch <> (CASE r.old_fk
     WHEN 'learning_item_subject_id_fkey' THEN 1
     WHEN 'note_part_note_id_fkey' THEN 1
     WHEN 'test_item_id_fkey' THEN 1
     WHEN 'word_part_id_fkey' THEN 16
     ELSE 0 END) THEN
     RAISE EXCEPTION 'R3: relation mismatch count changed (% / %)',r.old_fk,mismatch;
   END IF;
   total:=total+mismatch;
 END LOOP;
 IF total<>19 THEN RAISE EXCEPTION 'R3: owner mismatches changed from audit (now %)',total; END IF;
 FOR x IN SELECT DISTINCT t FROM (SELECT child t FROM pg_temp.r3_rel UNION SELECT parent FROM pg_temp.r3_rel UNION SELECT 'ai_usage') s LOOP
   IF row_security_active(('public.'||x.t)::regclass) THEN RAISE EXCEPTION 'R3: RLS limits audit'; END IF;
   IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=('public.'||x.t)::regclass AND relrowsecurity) THEN
     RAISE EXCEPTION 'R3: RLS not enabled on %', x.t;
   END IF;
 END LOOP;
 INSERT INTO pg_temp.r3_report VALUES ('starting_schema','PASS: 11 validated single-key CASCADE FKs, 19 mismatches, no missing parents');
END $$;

-- Fingerprint every row before DDL (no synthetic rows). Output only PASS/FAIL, not content.
DO $$
DECLARE t text; n bigint; h text;
BEGIN
 FOREACH t IN ARRAY ARRAY['ai_usage','answer','attempt','learning_item','note','note_part','prerequisite','question','subject','test','word'] LOOP
   EXECUTE format('SELECT count(*), md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text)::text, ''[]'')) FROM public.%I x',t) INTO n,h;
   INSERT INTO pg_temp.r3_baseline VALUES(t,n,h);
 END LOOP;
END $$;

-- Candidate: parent unique key + owner-aware CASCADE + validated single-key deferred NO ACTION.
-- Keep the single key FK for legacy orphan protection, but remove its unsafe CASCADE.
-- A legacy cross-owner child does NOT match the owner-aware cascade, and its single FK blocks commit.
DO $$
DECLARE r record; mismatch bigint; nv integer:=0;
BEGIN
 FOR r IN SELECT DISTINCT parent,parent_col FROM pg_temp.r3_rel LOOP
   EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I UNIQUE (%I,student_id)',r.parent,'r3_owner_'||r.parent||'_uq',r.parent_col);
 END LOOP;
 FOR r IN SELECT * FROM pg_temp.r3_rel LOOP
   EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I',r.child,r.old_fk);
   EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I (%I) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED',r.child,r.old_fk,r.child_col,r.parent,r.parent_col);
   EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I,student_id) REFERENCES public.%I (%I,student_id) ON DELETE CASCADE NOT VALID',r.child,r.owner_fk,r.child_col,r.parent,r.parent_col);
   EXECUTE format('SELECT count(*) FROM public.%I c JOIN public.%I p ON c.%I=p.%I WHERE c.student_id IS DISTINCT FROM p.student_id',r.child,r.parent,r.child_col,r.parent_col) INTO mismatch;
   IF mismatch=0 THEN
     EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I',r.child,r.owner_fk);
   ELSE nv:=nv+1; END IF;
 END LOOP;
 IF nv<>4 THEN RAISE EXCEPTION 'R3: expected four legacy-invalid owner FKs, got %',nv; END IF;
 INSERT INTO pg_temp.r3_report VALUES ('migration','PASS: 7 unique keys, 11 owner FKs, 7 validated / 4 NOT VALID, 11 single-key NO ACTION FKs');
END $$;

DO $$
DECLARE r record; n bigint; h text;
BEGIN
 FOR r IN SELECT * FROM pg_temp.r3_baseline LOOP
   EXECUTE format('SELECT count(*), md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text)::text, ''[]'')) FROM public.%I x',r.table_name) INTO n,h;
   IF n<>r.row_count OR h IS DISTINCT FROM r.fingerprint THEN RAISE EXCEPTION 'R3: DDL changed table data %',r.table_name; END IF;
 END LOOP;
 INSERT INTO pg_temp.r3_report VALUES ('data_preservation','PASS: all 11 table counts and fingerprints unchanged by DDL');
END $$;

-- Verify the installed FK definitions and preserved legacy mismatch counts.
DO $$
DECLARE r record; n bigint; missing bigint; mismatch bigint; expected bigint; rels regclass[];
BEGIN
 SELECT array_agg(DISTINCT ('public.'||t)::regclass) INTO rels
 FROM (SELECT child t FROM pg_temp.r3_rel UNION SELECT parent FROM pg_temp.r3_rel) s;
 SELECT count(*) INTO n FROM pg_constraint
 WHERE contype='f' AND (conrelid=ANY(rels) OR confrelid=ANY(rels));
 IF n<>22 THEN RAISE EXCEPTION 'R3: expected 22 total FKs, got %', n; END IF;
 FOR r IN SELECT * FROM pg_temp.r3_rel LOOP
   expected := CASE r.old_fk WHEN 'learning_item_subject_id_fkey' THEN 1
     WHEN 'note_part_note_id_fkey' THEN 1 WHEN 'test_item_id_fkey' THEN 1
     WHEN 'word_part_id_fkey' THEN 16 ELSE 0 END;
   IF NOT EXISTS (SELECT 1 FROM pg_constraint c
     WHERE c.conname=r.old_fk AND c.conrelid=('public.'||r.child)::regclass
       AND c.confrelid=('public.'||r.parent)::regclass AND c.contype='f'
       AND c.convalidated AND c.condeferrable AND c.condeferred
       AND c.confdeltype='a' AND c.confupdtype='a' AND c.confmatchtype='s'
       AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname=r.child_col)]
       AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname=r.parent_col)]) THEN
     RAISE EXCEPTION 'R3: unexpected single-key FK %', r.old_fk;
   END IF;
   IF NOT EXISTS (SELECT 1 FROM pg_constraint c
     WHERE c.conname=r.owner_fk AND c.conrelid=('public.'||r.child)::regclass
       AND c.confrelid=('public.'||r.parent)::regclass AND c.contype='f'
       AND c.convalidated=(expected=0) AND NOT c.condeferrable
       AND c.confdeltype='c' AND c.confupdtype='a' AND c.confmatchtype='s'
       AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname=r.child_col),
                         (SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='student_id')]
       AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname=r.parent_col),
                          (SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname='student_id')]) THEN
     RAISE EXCEPTION 'R3: unexpected owner FK %', r.owner_fk;
   END IF;
   EXECUTE format('SELECT count(*) FILTER (WHERE p.%I IS NULL), count(*) FILTER (WHERE p.%I IS NOT NULL AND c.student_id IS DISTINCT FROM p.student_id) FROM public.%I c LEFT JOIN public.%I p ON c.%I=p.%I',r.parent_col,r.parent_col,r.child,r.parent,r.child_col,r.parent_col)
     INTO missing,mismatch;
   IF missing<>0 OR mismatch<>expected THEN RAISE EXCEPTION 'R3: relation counts changed for %',r.old_fk; END IF;
 END LOOP;
 FOR r IN SELECT DISTINCT parent,parent_col FROM pg_temp.r3_rel LOOP
   IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=('public.'||r.parent)::regclass
     AND c.conname='r3_owner_'||r.parent||'_uq' AND c.contype='u' AND c.convalidated
     AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname=r.parent_col),
                        (SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='student_id')]) THEN
     RAISE EXCEPTION 'R3: missing owner unique key on %', r.parent;
   END IF;
 END LOOP;
 INSERT INTO pg_temp.r3_report VALUES ('postconditions','PASS: 22 FKs checked, 7 unique keys, 19 preserved legacy mismatches, no missing parents');
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
SELECT count(*) AS passed_checks, jsonb_agg(to_jsonb(r) ORDER BY test_name) AS migration_result FROM pg_temp.r3_report r;
COMMIT;
