// Note（ノート）（Entity Bean／フロントエンド）：学習項目1つにノート1枚
// 持つデータはクラス一覧（11/10版）のとおり
// 【このファイルで何が起きているか】
// 「ノート1枚」のデータを入れておく入れ物（Bean）です。中身を入れるだけで、計算や保存はしません。
// ・作る ：Manager（NoteManager）が new Note({ ... }) で作る
// ・しまう：DAO（NoteDAO）が端末の IndexedDB に保存する
// ・送る ：SyncManager が Neon（クラウド）の note テーブルに同期する（列の名前は snake_case になる）
// ・見せる：画面は Controller を通して受け取る
// ノートの中身（枠・文字など）は parts に、NotePart として並んでいる
import type { DateTime } from "./DateTime";
import type { NotePart } from "./NotePart";

export class Note
{
    /** ノートID */
    noteId: string = "";
    /** 学生ID */
    studentId: string = "";
    /** 学習項目ID */
    itemId: string = "";
    /** 最終保存日時（まだ保存していなければ null） */
    lastSavedAt: DateTime | null = null;
    /** 単語枠の用語欄の幅（%）。初期値35、範囲20〜70 */
    wordTermRatio: number = 35;
    /** 部品のリスト */
    parts: NotePart[] = [];
    /** 最終更新日時（同期で「前回より新しい行」を見分ける。Neon の updated_at） */
    updatedAt: DateTime = "";

    /** 渡した分だけ値を入れて作る。例：new Note({ noteId: "..." }) */
    constructor(init?: Partial<Note>)
    {
        Object.assign(this, init);
    }
}
