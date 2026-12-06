// ApiController（Controller／バックエンド）：Render のサーバーの入口。ブラウザから HTTP で呼ばれる
//
// 【このファイルで何が起きているか】
// どのメソッドも、だいたい同じ順番で動きます（docs/API.md のとおり）
// 1. TokenVerifier で JWT を確かめて学生IDを取り出す。だめなら 401
// 2. 送られた形を確かめる。おかしければ 400、長すぎれば 413
// 3. 何回分使うかを数え、AiUsageManager で先に予約する。今日の残りが足りなければ AI を呼ばずに 429
// 4. AiService で AI を呼ぶ。どの AI もだめなら予約を戻して 503（＝失敗したときは数えない）
// 5. 成功したら remaining（予約したあとの残り）と limit（20）を付けて返す
// エラーは { error: { code: "..." } } の形で返す（フロントの services/api.ts がこれを読む）
// Java でいうと、サーブレットの doGet / doPost を URL ごとに分けたものです
import { DAILY_LIMIT } from "../managers/AiUsageManager.js";
import { AiUnavailableError } from "../boundary/AiService.js";
import {
    FRAME_TYPES,
    MAX_COUNT,
    SEND_LIMIT,
    lengthOf,
    countCalls,
    splitText,
    shareCount,
    mergeProposals,
    buildOrganize,
    readOrganize,
    buildEssay,
    readEssay,
    buildExplain,
    readExplain,
    buildRegenerate,
    readRegenerate,
} from "../service/AiPrompts.js";

/** エラーを決まった形で返す（message は開発者向け。画面には出さない） */
export function sendError(res, status, code, message)
{
    res.status(status).json({ error: message ? { code, message } : { code } });
}

/**
 * HTTP のエラーとして返す例外の親。status（HTTP の番号）と code（フロントが読む種類）を持つ
 * （message は開発者向け。画面には出さない）
 */
class HttpError extends Error
{
    constructor(status, code, message)
    {
        super(message);
        this.status = status;
        this.code = code;
    }
}
/** 送られた形がおかしいときに投げる（400） */
class BadRequest extends HttpError
{
    constructor(message)
    {
        super(400, "BAD_REQUEST", message);
    }
}
/** 長すぎるときに投げる（413） */
class TooLong extends HttpError
{
    constructor(message)
    {
        super(413, "TOO_LONG", message);
    }
}
/** 今日の残りの回数が足りないときに投げる（429） */
class LimitExceeded extends HttpError
{
    constructor(message)
    {
        super(429, "LIMIT_EXCEEDED", message);
    }
}

const isText = v => typeof v === "string" && v.trim().length > 0;

/** { q, a } の形か確かめる */
function questionOf(v)
{
    if (!v || !isText(v.q) || !isText(v.a))
    {
        throw new BadRequest("question には q と a（文字列）が必要です");
    }
    return { q: v.q, a: v.a };
}

/** extra（追加の指示）は省略してよい。あるなら文字列 */
function extraOf(v)
{
    if (v === undefined || v === null)
    {
        return "";
    }
    if (typeof v !== "string")
    {
        throw new BadRequest("extra は文字列にしてください");
    }
    return v.trim();
}

export class ApiController
{
    /**
   * @param {Pick<import("../service/TokenVerifier.js").TokenVerifier, "verify">} tokenVerifier
   * @param {Pick<import("../managers/AiUsageManager.js").AiUsageManager, "getRemaining" | "reserve" | "release">} aiUsageManager
   * @param {Pick<import("../boundary/AiService.js").AiService, "send">} aiService
   */
    constructor(tokenVerifier, aiUsageManager, aiService)
    {
        this.tokenVerifier = tokenVerifier;
        this.aiUsageManager = aiUsageManager;
        this.aiService = aiService;
    }

    /** JWT を確かめて学生IDを返す。だめなら 401 を返して null（呼んだ側はそこで終わる） */
    async studentIdOf(req, res)
    {
        const studentId = await this.tokenVerifier.verify(req.headers.authorization);
        if (!studentId)
        {
            sendError(res, 401, "UNAUTHORIZED");
        }
        return studentId;
    }

    /**
   * AIを使う4つのAPIで共通の流れ（上の 1〜5）
   * @param {(body: any) => { calls: number, run: () => Promise<object> }} prepare
   *   body を確かめて「何回分か」と「AIを呼ぶ処理」を返す関数
   */
    async useAi(req, res, prepare)
    {
        const studentId = await this.studentIdOf(req, res);
        if (!studentId)
        {
            return;
        }
        try
        {
            const { calls, run } = prepare(req.body ?? {});
            if (calls > DAILY_LIMIT)
            {
                throw new TooLong(`1日の上限（${DAILY_LIMIT}回）を超える長さです`);
            }
            // 先に予約する（残りの確認と足し算を DB の1文でやるので、同時に来ても上限を超えない）
            const reservation = await this.aiUsageManager.reserve(studentId, calls);
            if (!reservation)
            {
                throw new LimitExceeded(`${calls}回分が必要ですが、今日の残りが足りません`);
            }
            let result;
            try
            {
                result = await run();
            }
            catch (e)
            {
                // AIが失敗したので予約を戻す（戻すのに失敗しても、AIのエラーのほうを返す）
                await this.aiUsageManager
                    .release(studentId, reservation.useDate, calls)
                    .catch(err => console.error("[API] 予約を戻せませんでした:", err));
                throw e;
            }
            res.json({ ...result, remaining: reservation.remaining, limit: DAILY_LIMIT });
        }
        catch (e)
        {
            if (e instanceof HttpError)
            {
                return sendError(res, e.status, e.code, e.message);
            }
            if (e instanceof AiUnavailableError)
            {
                return sendError(res, 503, "AI_UNAVAILABLE", e.message);
            }
            console.error("[API] 思いがけないエラー:", e);
            sendError(res, 500, "SERVER");
        }
    }

    /** GET /api/remaining：今日あと何回AIを使えるか */
    async getRemaining(req, res)
    {
        const studentId = await this.studentIdOf(req, res);
        if (!studentId)
        {
            return;
        }
        try
        {
            res.json({ remaining: await this.aiUsageManager.getRemaining(studentId), limit: DAILY_LIMIT });
        }
        catch (e)
        {
            console.error("[API] 残り回数を読めませんでした:", e);
            sendError(res, 500, "SERVER");
        }
    }

    /** POST /api/organize：ノートまとめ（G007） */
    organize(req, res)
    {
        return this.useAi(req, res, (body) =>
        {
            const { text, frameTypes, frames = [] } = body;
            if (!isText(text))
            {
                throw new BadRequest("text が空です");
            }
            if (
                !Array.isArray(frameTypes) ||
                !frameTypes.length ||
                !frameTypes.every(ft => typeof ft === "string" && Object.prototype.hasOwnProperty.call(FRAME_TYPES, ft))
            )
            {
                throw new BadRequest(`frameTypes は ${Object.keys(FRAME_TYPES).join("・")} から1つ以上`);
            }
            if (!Array.isArray(frames) || !frames.every(f => f && typeof f.id === "string"))
            {
                throw new BadRequest("frames は { id, ft } の配列にしてください");
            }
            return {
                calls: countCalls(text),
                run: async () =>
                {
                    // ふつうはフロントが1万文字ごとに分けて送ってくるので、chunks は1つだけ
                    const lists = [];
                    for (const chunk of splitText(text))
                    {
                        lists.push(
                            await this.aiService.send(buildOrganize(chunk, frameTypes), r => readOrganize(r, frameTypes, frames)),
                        );
                    }
                    return { proposals: mergeProposals(lists) };
                },
            };
        });
    }

    /** POST /api/essay-test：記述テストを作る（G008） */
    makeEssayTest(req, res)
    {
        return this.useAi(req, res, (body) =>
        {
            const { text, count } = body;

            if (!isText(text))
            {
                throw new BadRequest("text が空です");
            }

            if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT)
            {
                throw new BadRequest(`count は 1〜${MAX_COUNT} の整数`);
            }

            const chunks = splitText(text);

            // 送信されない文章が発生する設定は、
            // 利用回数を予約する前に拒否する。
            if (chunks.length > count)
            {
                throw new BadRequest("問題数を増やすか、送る内容を減らしてください");
            }

            const counts = shareCount(count, chunks.length);

            return {
                calls: chunks.length,

                run: async () =>
                {
                    const questions = [];

                    for (let i = 0; i < chunks.length; i++)
                    {
                        questions.push(
                            ...(await this.aiService.send(buildEssay(chunks[i], counts[i]), r => readEssay(r, counts[i]))),
                        );
                    }

                    return { questions };
                },
            };
        });
    }

    /** POST /api/explain：解説（G010） */
    explain(req, res)
    {
        return this.useAiForQuestion(req, res, "explanation", buildExplain, readExplain);
    }

    /** POST /api/regenerate-question：記述テストの1問を作り直す（G010・G011） */
    regenerateQuestion(req, res)
    {
        return this.useAiForQuestion(req, res, "question", buildRegenerate, readRegenerate);
    }

    /**
   * 1問分（{ question: { q, a }, extra }）を受け取ってAIを1回使うAPIで共通の流れ（explain・regenerateQuestion）。
   * 2つの違いは「どんなプロンプトを作るか」「返事をどう読むか」「どの名前で返すか」だけなので、それを引数で受け取る
   * （Java でいうと、違う部分だけをインターフェースで渡すストラテジーパターン）
   * @param {string} key 返すときの名前（"explanation" か "question"）
   * @param {(question: { q: string, a: string }, extra: string) => string} build プロンプトを作る関数
   * @param {(reply: string) => any} read AIの返事を読む関数
   */
    useAiForQuestion(req, res, key, build, read)
    {
        return this.useAi(req, res, (body) =>
        {
            const question = questionOf(body.question);
            const extra = extraOf(body.extra);
            if (lengthOf(question.q + question.a + extra) > SEND_LIMIT)
            {
                throw new TooLong("問題と追加の指示で1万文字を超えています");
            }
            return {
                calls: 1,
                run: async () => ({ [key]: await this.aiService.send(build(question, extra), read) }),
            };
        });
    }
}
