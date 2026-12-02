-- ノート単位で単語枠の用語欄の幅（%）を保存する
-- 既存のノートには初期値35を設定する

BEGIN;

ALTER TABLE note
ADD COLUMN IF NOT EXISTS word_term_ratio integer NOT NULL DEFAULT 35
CHECK (word_term_ratio BETWEEN 20 AND 70);

COMMIT;