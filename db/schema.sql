-- るんです。テーブル定義（Neon / PostgreSQL）
-- 担当：
-- 新規DB専用：空のアプリ用スキーマで schema.sql → rls.sql の順に実行する
-- 既存DBでは実行しない。001_owner_integrity.sql は既存本番用の一回限りの移行記録。
--
-- 決まり
-- ・同期するテーブル（科目〜解答の10個）は、すべて student_id（学生ID）を持つ。RLS で自分の行だけ読み書きできるようにする（rls.sql）
-- ・student_id は Neon Auth の学生ID（JWT の sub）。入れ忘れても auth.user_id() が自動で入る
-- ・ID はブラウザで作る文字列（端末で先に保存してから同期するため）
-- ・所有者一致の複合外部キーだけで削除を連鎖させる。ID単独の外部キーは遅延NO ACTION。
-- ・資料（Material）と文字起こしは端末だけに保存するので、ここには作らない
-- ・updated_at は遠隔の更新時刻・ノートの基準版に使用する。端末の未送信版は別に管理する。

BEGIN;
SET LOCAL search_path TO public, pg_temp;

-- 既存アプリDBへの誤実行を拒否する。既存行や制約の移行は行わない。
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['subject','learning_item','prerequisite','note','note_part','word','test','question','attempt','answer','ai_usage'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      RAISE EXCEPTION 'Fresh schema only: public.% already exists', t;
    END IF;
  END LOOP;
END $$;

-- ---------- 更新日時を自動で入れる ----------
CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------- 科目（Subject） ----------
CREATE TABLE subject (
  subject_id   text PRIMARY KEY,
  student_id   text NOT NULL DEFAULT auth.user_id(),
  subject_name text NOT NULL CHECK (char_length(subject_name) BETWEEN 1 AND 50),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subject_student_idx ON subject (student_id);

-- ---------- 学習項目（LearningItem） ----------
CREATE TABLE learning_item (
  item_id    text PRIMARY KEY,
  student_id text NOT NULL DEFAULT auth.user_id(),
  subject_id text NOT NULL REFERENCES subject (subject_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  item_name  text NOT NULL CHECK (char_length(item_name) BETWEEN 1 AND 50),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX learning_item_subject_idx ON learning_item (subject_id);
CREATE INDEX learning_item_student_idx ON learning_item (student_id);

-- ---------- 前提項目（Prerequisite）：「item_id の前提は prereq_item_id」 ----------
CREATE TABLE prerequisite (
  student_id     text NOT NULL DEFAULT auth.user_id(),
  item_id        text NOT NULL REFERENCES learning_item (item_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  prereq_item_id text NOT NULL REFERENCES learning_item (item_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, prereq_item_id),
  CHECK (item_id <> prereq_item_id) -- 自分自身は前提にできない（一周するかの確認は LearningItemManager.wouldCycle）
);
CREATE INDEX prerequisite_student_idx ON prerequisite (student_id);

-- ---------- ノート（Note）：学習項目1つにノート1枚 ----------
CREATE TABLE note (
  note_id         text PRIMARY KEY,
  student_id      text NOT NULL DEFAULT auth.user_id(),
  item_id         text NOT NULL UNIQUE REFERENCES learning_item (item_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  last_saved_at   timestamptz,
  word_term_ratio integer NOT NULL DEFAULT 35 CHECK (word_term_ratio BETWEEN 20 AND 70),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX note_student_idx ON note (student_id);

-- ---------- ノート部品（NotePart）：枠・文字・図形・矢印の1つ分 ----------
CREATE TABLE note_part (
  part_id       text PRIMARY KEY,
  student_id    text NOT NULL DEFAULT auth.user_id(),
  note_id       text NOT NULL REFERENCES note (note_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  part_type     text NOT NULL CHECK (part_type IN ('FRAME', 'TEXT', 'SHAPE', 'ARROW')),
  frame_type    text,            -- 枠の種類（最終一覧が決まるまで文字列のまま）。枠でなければ NULL
  shape         text,  -- 図形の形（rect・ellipse）。図形以外はNULL
  x             integer NOT NULL DEFAULT 0,
  y             integer NOT NULL DEFAULT 0,
  width         integer NOT NULL CHECK (width > 0),
  height        integer NOT NULL CHECK (height > 0),
  color         text,
  text          text NOT NULL DEFAULT '',
  heading_level integer NOT NULL DEFAULT 0 CHECK (heading_level BETWEEN 0 AND 3),
  style         text NOT NULL DEFAULT '',  -- 11/25：文字の書式（JSON。形は src/lib/rich.ts）。書式がなければ ''
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (part_type = 'FRAME' OR frame_type IS NULL)
);
CREATE INDEX note_part_note_idx ON note_part (note_id);
CREATE INDEX note_part_student_idx ON note_part (student_id);

-- shapeには図形の場合のみrectまたはellipseを設定できる
ALTER TABLE public.note_part
  ADD CONSTRAINT note_part_shape_rules_check
  CHECK (shape IS NULL OR (part_type = 'SHAPE' AND shape IN ('rect', 'ellipse')));

-- ---------- 単語（Word）：単語枠の中の用語と意味 ----------
CREATE TABLE word (
  word_id    text PRIMARY KEY,
  student_id text NOT NULL DEFAULT auth.user_id(),
  part_id    text NOT NULL REFERENCES note_part (part_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  term       text NOT NULL DEFAULT '',
  meaning    text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX word_part_idx ON word (part_id);
CREATE INDEX word_student_idx ON word (student_id);

-- ---------- テスト（Test） ----------
CREATE TABLE test (
  test_id        text PRIMARY KEY,
  student_id     text NOT NULL DEFAULT auth.user_id(),
  item_id        text NOT NULL REFERENCES learning_item (item_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  test_type      text NOT NULL CHECK (test_type IN ('MEANING_TO_TERM', 'TERM_TO_MEANING', 'ESSAY')),
  question_count integer NOT NULL CHECK (question_count BETWEEN 1 AND 20), -- 単語が足りないときは5問未満もある
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_taken_at  timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX test_item_idx ON test (item_id);
CREATE INDEX test_student_idx ON test (student_id);

-- ---------- 問題（Question） ----------
CREATE TABLE question (
  question_id   text PRIMARY KEY,
  student_id    text NOT NULL DEFAULT auth.user_id(),
  test_id       text NOT NULL REFERENCES test (test_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  number        integer NOT NULL CHECK (number >= 1),
  question_text text NOT NULL,
  model_answer  text NOT NULL,
  explanation   text,           -- 「解説」を押したときだけ作る
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (test_id, number)
);
CREATE INDEX question_student_idx ON question (student_id);

-- ---------- 受験（Attempt）：1回解いた分。初回も解き直しも、解くたびに1つ増える ----------
CREATE TABLE attempt (
  attempt_id text PRIMARY KEY,
  student_id text NOT NULL DEFAULT auth.user_id(),
  test_id    text NOT NULL REFERENCES test (test_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  attempt_no integer NOT NULL CHECK (attempt_no >= 1),
  taken_at   timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (test_id, attempt_no)
);
CREATE INDEX attempt_student_idx ON attempt (student_id);

-- ---------- 解答（Answer）：1回の受験の中で、1問につき1つ ----------
CREATE TABLE answer (
  answer_id      text PRIMARY KEY,
  student_id     text NOT NULL DEFAULT auth.user_id(),
  attempt_id     text NOT NULL REFERENCES attempt (attempt_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  question_id    text NOT NULL REFERENCES question (question_id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  student_answer text NOT NULL DEFAULT '',
  correct        boolean,       -- 採点するのは「意味→用語」だけ。ほかは NULL
  answered_at    timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, question_id)
);
CREATE INDEX answer_student_idx ON answer (student_id);

-- ---------- AI利用回数（AiUsage）：サーバー（Render）だけが読み書きする ----------
CREATE TABLE ai_usage (
  student_id text NOT NULL,
  use_date   date NOT NULL,     -- 日本時間の日付
  count      integer NOT NULL DEFAULT 0 CHECK (count BETWEEN 0 AND 20),
  PRIMARY KEY (student_id, use_date)
);

-- ---------- R3：所有者を含む外部キー（新規DBでは全制約を有効な状態で作成する） ----------
ALTER TABLE public.subject ADD CONSTRAINT r3_owner_subject_uq UNIQUE (subject_id,student_id);
ALTER TABLE public.learning_item ADD CONSTRAINT r3_owner_learning_item_uq UNIQUE (item_id,student_id);
ALTER TABLE public.note ADD CONSTRAINT r3_owner_note_uq UNIQUE (note_id,student_id);
ALTER TABLE public.note_part ADD CONSTRAINT r3_owner_note_part_uq UNIQUE (part_id,student_id);
ALTER TABLE public.test ADD CONSTRAINT r3_owner_test_uq UNIQUE (test_id,student_id);
ALTER TABLE public.attempt ADD CONSTRAINT r3_owner_attempt_uq UNIQUE (attempt_id,student_id);
ALTER TABLE public.question ADD CONSTRAINT r3_owner_question_uq UNIQUE (question_id,student_id);

ALTER TABLE public.learning_item ADD CONSTRAINT r3_owner_learning_item_subject_id_fk FOREIGN KEY (subject_id,student_id) REFERENCES public.subject (subject_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.prerequisite ADD CONSTRAINT r3_owner_prerequisite_item_id_fk FOREIGN KEY (item_id,student_id) REFERENCES public.learning_item (item_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.prerequisite ADD CONSTRAINT r3_owner_prerequisite_prereq_item_id_fk FOREIGN KEY (prereq_item_id,student_id) REFERENCES public.learning_item (item_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.note ADD CONSTRAINT r3_owner_note_item_id_fk FOREIGN KEY (item_id,student_id) REFERENCES public.learning_item (item_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.note_part ADD CONSTRAINT r3_owner_note_part_note_id_fk FOREIGN KEY (note_id,student_id) REFERENCES public.note (note_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.word ADD CONSTRAINT r3_owner_word_part_id_fk FOREIGN KEY (part_id,student_id) REFERENCES public.note_part (part_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.test ADD CONSTRAINT r3_owner_test_item_id_fk FOREIGN KEY (item_id,student_id) REFERENCES public.learning_item (item_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.question ADD CONSTRAINT r3_owner_question_test_id_fk FOREIGN KEY (test_id,student_id) REFERENCES public.test (test_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.attempt ADD CONSTRAINT r3_owner_attempt_test_id_fk FOREIGN KEY (test_id,student_id) REFERENCES public.test (test_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.answer ADD CONSTRAINT r3_owner_answer_attempt_id_fk FOREIGN KEY (attempt_id,student_id) REFERENCES public.attempt (attempt_id,student_id) ON DELETE CASCADE;
ALTER TABLE public.answer ADD CONSTRAINT r3_owner_answer_question_id_fk FOREIGN KEY (question_id,student_id) REFERENCES public.question (question_id,student_id) ON DELETE CASCADE;

-- rls.sql でポリシーと権限を設定する前も、RLSを無効にしない。
ALTER TABLE public.subject ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.learning_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prerequisite ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.note ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.note_part ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.word ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.test ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.answer ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage ENABLE ROW LEVEL SECURITY;

-- ---------- 更新日時のトリガー（同期する10テーブル） ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['subject','learning_item','prerequisite','note','note_part','word','test','question','attempt','answer'] LOOP
    EXECUTE format('CREATE TRIGGER %I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;
END $$;

COMMIT;
