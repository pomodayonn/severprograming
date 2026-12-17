// ノートの部品間で共有する型。
import type { NotePart } from "../../beans/NotePart";

export type Mode = "move" | "size" | "p1" | "p2"; // p1・p2：矢印の始まり・先の点を動かす
export interface Handlers
{
    upd: (partId: string, patch: Partial<NotePart>) => void;
    remove: (partId: string) => void;
    start: (e: React.PointerEvent, part: NotePart, mode: Mode) => void;
    /** 部品を選ぶ（書式のボタン・複製・重なり順は、選んでいる部品に効く） */
    select: (partId: string, add?: boolean) => void; // add：Shift・Ctrl による選択対象の追加・解除
}
