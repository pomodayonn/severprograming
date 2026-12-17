// NoteConflictListener（インターフェース／フロントエンド）：ノートの競合を知らせてもらう係（UC-018 代替フロー(2)）
//
// Java の ActionListener と同じ考え方。画面がこれを実装したものを Controller.setNoteConflictListener() に渡しておくと、
// SyncManager がノートをアカウントに送ろうとして「別の端末でより新しく保存されている」と分かったときに onNoteConflict が呼ばれる。
// 画面は「上書きして保存」「別の端末の内容にする」を出して、選ばれたほうで Controller の G004:resolveNoteConflict を呼ぶ。
// 保存時、通信復旧時、「クラウドから更新」などの同期処理で競合を検出した場合に通知する。
export interface NoteConflict {
    /** ノートID */
    noteId: string;
    /** 学習項目ID（G004:resolveNoteConflict に渡す） */
    itemId: string;
    /** 学習項目名（どのノートか、画面に出すため） */
    itemName: string;
}

export interface NoteConflictListener {
    /** ノートの競合を検出したときに呼び出す。 */
    onNoteConflict(conflicts: NoteConflict[]): void;
}
