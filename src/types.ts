// 画面遷移と画面で使用する型。
// データモデルは src/beans の型を使用する。
/** 枠の種類（NotePart.frameType に使用する値）。 */
export type FrameType = "word" | "problem" | "formula" | "answer" | "method" | "summary";
export type Screen = "G001" | "G002" | "G003" | "G004" | "G005" | "G006" | "G007" | "G008" | "G009" | "G010" | "G011";
/** 今どの画面か。G010 の mode：new＝解き終えた直後、retry＝解き直しの直後、list＝テスト一覧から開いた */
export interface Route
{
    s: Screen;
    subjectId?: string;
    itemId?: string;
    materialId?: string;
    testId?: string;
    purpose?: "summary" | "essay";
    mode?: "new" | "retry" | "list";
    back?: Screen;
}
