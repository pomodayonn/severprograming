// ノートの部品どうしで使う型（11/12〜。12/1 に NoteCanvas.tsx から分けた）
import type { NotePart } from "../../beans/NotePart";

export type Mode = "move" | "size" | "p1" | "p2"; // p1・p2：矢印の始まり・先の点を動かす（11/25 夕）
export interface Handlers
{
    upd: (partId: string, patch: Partial<NotePart>) => void;
    remove: (partId: string) => void;
    start: (e: React.PointerEvent, part: NotePart, mode: Mode) => void;
    /** 部品を選ぶ（11/25。書式のボタン・複製・重なり順は、選んでいる部品に効く） */
    select: (partId: string, add?: boolean) => void; // add：Shift・Ctrl を押しながら（選んでいる部品に足す・外す。11/25 夜）
}
