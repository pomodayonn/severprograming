import type { Route } from "../types";
import type { StudentData } from "../controller/Controller";

// タブ内の画面位置だけを保存する。本文・下書き・認証情報は保存しない。
const key = (sid: string) => `runndesu:lastRoute:${encodeURIComponent(sid)}`;
export function rememberRoute(sid: string, route: Route): void
{
    try
    {
        sessionStorage.setItem(key(sid), JSON.stringify(route));
    }
    catch
    {
        /* 保存不可でも通常遷移は継続 */
    }
}
export function readRememberedRoute(sid: string): string | null
{
    try
    {
        return sessionStorage.getItem(key(sid));
    }
    catch
    {
        return null;
    }
}
export function forgetRememberedRoute(sid: string): void
{
    try
    {
        sessionStorage.removeItem(key(sid));
    }
    catch
    {
        /* 保存不可 */
    }
}

type RouteData = Pick<StudentData, "subjects" | "items" | "tests" | "materials">;
/** 読み込み済みの本人データで存在と親子関係を確認してから画面を復元する。 */
export function restoreRoute(raw: string | null, sid: string, data: RouteData): Route
{
    const home: Route = { s: "G003" };
    if (!raw || !sid)
    {
        return home;
    }
    try
    {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value))
        {
            return home;
        }
        const r = value as Record<string, unknown>;
        const subject = data.subjects.find(s => s.studentId === sid && s.subjectId === r.subjectId);
        const item =
            subject &&
            data.items.find(i => i.studentId === sid && i.subjectId === subject.subjectId && i.itemId === r.itemId);
        const test =
            item && data.tests.find(t => t.studentId === sid && t.itemId === item.itemId && t.testId === r.testId);
        const material =
            item &&
            data.materials.find(m => m.studentId === sid && m.itemId === item.itemId && m.materialId === r.materialId);
        if (r.s === "G003")
        {
            return subject ? { s: "G003", subjectId: subject.subjectId } : home;
        }
        if (!subject)
        {
            return home;
        }
        const base = { subjectId: subject.subjectId, ...(item ? { itemId: item.itemId } : {}) };
        const study: Route = { s: "G004", ...base };
        switch (r.s)
        {
            case "G004":
                return study;
            case "G005":
                return material ? { s: "G005", ...base, materialId: material.materialId } : study;
            case "G010":
                return test ? { s: "G010", ...base, testId: test.testId, mode: "list" } : { s: "G011", ...base };
            case "G011":
                return { s: "G011", ...base };
            // 未保存の入力を復元済みと誤認させない。編集・受験途中は安全な一覧へ戻す。
            case "G009":
                return { s: "G011", ...base };
            case "G006":
            case "G007":
            case "G008":
                return study;
            default:
                return home;
        }
    }
    catch
    {
        return home;
    }
}
