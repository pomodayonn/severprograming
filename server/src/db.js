// db.js：Neon（PostgreSQL）につなぐ窓口
//
// 環境変数 DATABASE_URL を使用し、SQL を実行する関数を生成する。
// 使い方：await sql`SELECT * FROM ai_usage WHERE student_id = ${id}`
// タグ付きテンプレートの ${ } に渡した値はパラメーターとして処理される。
// サーバーは ai_usage にアクセスできるデータベース接続権限を使用する。
import { neon } from "@neondatabase/serverless";

const url = process.env.DATABASE_URL;
if (!url)
{
    console.warn("DATABASE_URL がないので、AIの利用回数を数えられません");
}

/** SQL を送る関数。DATABASE_URL がなければ null */
export const sql = url ? neon(url) : null;
