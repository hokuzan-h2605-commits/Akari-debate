/*  ディベート練習アプリ — ゲスト専用版（記録を保存しない入り口版）
 *  ------------------------------------------------------------------
 *  この版の特徴：
 *   - 個別ID・ログイン・練習記録・データベースは使いません。
 *   - パスワード（APP_PASSWORD）を知っている人だけが、ゲストとして練習できます。
 *   - サーバーの役割は次の3つだけです。
 *       1) index.html（アプリ本体）をブラウザに配信する
 *       2) AIへの依頼を、APIキーを付けて Anthropic（Claude）に中継する
 *       3) （任意）OpenAI の音声APIで文字起こし／読み上げをする
 *
 *  公開環境では、APIキーをコードに書かず、環境変数に設定してください。
 *    ANTHROPIC_API_KEY … Claude用（必須）
 *    OPENAI_API_KEY    … 音声を使う場合のみ（任意）
 *    APP_PASSWORD      … パスワード（Renderでは必須）
 *  ローカル開発時のみ apikey.txt / openai-key.txt も読み込めます。
 */

const http = require("http");
const fs   = require("fs");
const path = require("path");
const crypto = require("crypto");

/* ===== 設定 ===== */
const PORT = Number(process.env.PORT || 8787);
const HOST = "0.0.0.0";

const MODEL     = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001";
const STT_MODEL = process.env.STT_MODEL || "gpt-transcribe";
const TTS_MODEL = process.env.TTS_MODEL || "gpt-4o-mini-tts";
const TTS_VOICE = process.env.TTS_VOICE || "marin";
const TTS_INSTRUCTIONS = (process.env.TTS_INSTRUCTIONS ||
  "Speak clear, natural English for Japanese secondary-school students. Use a calm debate-coach tone, moderate pace, and distinct sentence endings.").trim();
const TTS_RESPONSE_FORMAT = process.env.TTS_RESPONSE_FORMAT || "mp3";
const UPSTREAM_TIMEOUT_MS = 60_000;
// Deployが反映されたか確認するための版数です。
const BUILD = "2026-08-15n-serverprompt";

/* 同時に使える人数の上限（1分あたりの回数）
   学校のネットワークからだと全員が同じIPアドレスに見えるため、
   この回数はクラス全体で共有されます。
   既定値は同時に5〜6人までを想定しています。
   1クラスで一斉に使うときは、Renderの環境変数で
   RATE_LIMIT_AUDIO=120 / RATE_LIMIT_AI=100 のように上げてください。
   0を指定すると制限しません。 */
const RATE_LIMIT_AI    = Number(process.env.RATE_LIMIT_AI    ?? 30);
const RATE_LIMIT_AUDIO = Number(process.env.RATE_LIMIT_AUDIO ?? 10);

// ローカルの画面確認だけは未設定でも可能。Renderでは起動前に必須チェックします。
const APP_PASSWORD = (process.env.APP_PASSWORD || "").trim();
/* =============== */

function getApiKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY.trim();
  try { return fs.readFileSync(path.join(__dirname, "apikey.txt"), "utf8").trim(); }
  catch (_) { return ""; }
}
function keyLooksValid(k) {
  return typeof k === "string" && k.startsWith("sk-ant-");
}
function getOpenAIKey() {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY.trim();
  try { return fs.readFileSync(path.join(__dirname, "openai-key.txt"), "utf8").trim(); }
  catch (_) { return ""; }
}
function openaiKeyLooksValid(k) {
  return typeof k === "string" && k.startsWith("sk-") && !k.startsWith("sk-ant-");
}
function validateProductionConfig({
  isRender = Boolean(process.env.RENDER),
  appPassword = APP_PASSWORD,
  anthropicKey = getApiKey()
} = {}) {
  if (!isRender) return;
  if (!appPassword) throw new Error("Renderでは APP_PASSWORD の設定が必須です。");
  if (!keyLooksValid(anthropicKey)) throw new Error("Renderでは ANTHROPIC_API_KEY の設定が必須です。");
}
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function baseHeaders(extra = {}) {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "SAMEORIGIN",
    ...extra
  };
}
function sendJson(res, status, obj, extra = {}) {
  res.writeHead(status, baseHeaders({ "Content-Type": "application/json; charset=utf-8", ...extra }));
  res.end(JSON.stringify(obj));
}
function sendText(res, status, text, extra = {}) {
  res.writeHead(status, baseHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra }));
  res.end(text);
}

function readJson(req, maxBytes = 200_000) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", c => {
      body += c;
      if (Buffer.byteLength(body, "utf8") > maxBytes) { reject(new Error("request too large")); req.destroy(); }
    });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
function readBuffer(req, maxBytes = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > maxBytes) { reject(new Error("request too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/* ===== パスワードチェック（ゲスト） ===== */
const rateBuckets = new Map();
function clientAddress(req) {
  if (process.env.RENDER) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || "unknown";
}
function checkRateLimit(req, res, name, limit, windowMs = 60_000) {
  if (!Number.isFinite(limit) || limit <= 0) return true; // 0以下なら制限しません
  const now = Date.now();
  const bucketKey = `${name}:${clientAddress(req)}`;
  const current = rateBuckets.get(bucketKey);
  const bucket = !current || current.resetAt <= now
    ? { count: 0, resetAt: now + windowMs }
    : current;
  bucket.count += 1;
  rateBuckets.set(bucketKey, bucket);

  if (rateBuckets.size > 1000) {
    for (const [key, value] of rateBuckets) {
      if (value.resetAt <= now) rateBuckets.delete(key);
    }
  }
  if (bucket.count <= limit) return true;

  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  sendJson(
    res,
    429,
    { error: { message: "短時間の利用回数が上限に達しました。少し待ってからもう一度お試しください。" } },
    { "Retry-After": String(retryAfter) }
  );
  return false;
}
function passOk(req) {
  if (!APP_PASSWORD) return true; // Renderでは起動前に拒否。ローカル画面確認用のみ。
  const given = String(req.headers["x-app-password"] || "");
  return given.length > 0 && safeEqual(given, APP_PASSWORD);
}
function requireGuest(req, res) {
  if (passOk(req)) return true;
  if (!checkRateLimit(req, res, "auth-failure", 10)) return false;
  sendJson(res, 401, { error: { message: "パスワードが正しくありません。" } });
  return false;
}

/* ===== 静的配信 ===== */
function serveIndex(req, res) {
  fs.readFile(path.join(__dirname, "index.html"), (err, data) => {
    if (err) return sendText(res, 500, "index.html が見つかりません");
    res.writeHead(200, baseHeaders({ "Content-Type": "text/html; charset=utf-8" }));
    res.end(data);
  });
}

/* ===== AI / 音声の中継 ===== */
/* =========================================================
 *  練習用プロンプト（サーバー内に固定）
 *  ---------------------------------------------------------
 *  ブラウザからは「どの練習か（task）」と、論題や生徒の発話などの
 *  項目だけを受け取ります。AIへの指示文はすべてこのファイルの中にあり、
 *  ブラウザからは差し替えられません。
 *  これにより、パスワードが漏れた場合でも、このサーバーを
 *  「何でも答える汎用のAI窓口」として使うことはできません。
 * ======================================================= */
const LEVELS = {
  j12:  { label: "中1〜2",   cefr: "A1–A2", note: "very simple, short sentences and basic everyday words; mostly present tense" },
  j3h1: { label: "中3〜高1", cefr: "A2–B1", note: "simple, clear sentences and common vocabulary" },
  h23:  { label: "高2〜高3", cefr: "B1–B2", note: "natural sentences with connectives (however, therefore) and a slightly wider vocabulary" }
};
const RANK_NAMES = { beginner: "Beginner", intermediate: "Intermediate", advanced: "Advanced" };

function levelOf(key) { return LEVELS[key] || LEVELS.j3h1; }
function rankOf(key) { return RANK_NAMES[key] ? key : "beginner"; }
function sideLabel(s) { return s === "aff" ? "Affirmative" : "Negative"; }
function sideJa(s) { return s === "aff" ? "肯定側" : "否定側"; }
function oppOf(s) { return s === "aff" ? "neg" : "aff"; }

function gradeRubric(rankKey) {
  const rank = rankOf(rankKey);
  const shared = `The learner's EVALUATION RANK is ${RANK_NAMES[rank]}. This rank controls grading strictness. It is separate from the selected English language level.
Prioritise the quality and relevance of the learner's ideas, completion of the assigned debate task, and real engagement with the other side. Judge whether the English communicates the meaning at the selected language level. Do not demand harder vocabulary or grammar than that language level. Minor grammar, spelling, or article errors must not lower the grade when the meaning is clear.
Give exactly one overall grade. Use the full A-E range and do not automatically default to C or D. The grade value must be exactly one capital letter.`;
  if (rank === "beginner") return `${shared}
BEGINNER rubric — deliberately encouraging and content-first:
A: The learner completes the core task, stays relevant, communicates one clear central idea, and gives at least one understandable reason, example, consequence, or connection. Simple or short English can earn A.
B: The response is relevant and understandable with a clear idea, but one part of the task or its support is only partly developed.
C: A relevant attempt is visible and the basic meaning can be understood, but important parts are incomplete, very brief, or weakly connected.
D: Only a small part of the task is attempted, or the response is mostly unclear or off-topic.
E: Blank, unusably incomplete, or unrelated to the task.
When the response satisfies the Beginner A description, award A even if the English is simple.`;
  if (rank === "intermediate") return `${shared}
INTERMEDIATE rubric — moderately demanding:
A: The full task is completed; the main idea is clear and relevant; reasons or impacts are developed; and the learner responds accurately to the debate context or opposing argument.
B: Clear, relevant, and mostly complete, with one noticeable weakness in development, interaction, or precision.
C: The basic task is completed and understandable, but reasoning, support, or response to the other side remains limited.
D: Partly completed, unclear, or weakly connected to the debate.
E: Very limited, unusably incomplete, or mostly off-task.`;
  return `${shared}
ADVANCED rubric — demanding but still fair to the selected English level:
A: The response is accurate, complete, logically developed, and strategically engaged with the opposing reasoning. It uses specific reasons or impacts and makes a meaningful comparison, prioritisation, or explanation of why the point matters.
B: Strong and relevant with clear reasoning, but missing one element of precision, depth, comparison, or strategic response.
C: Understandable and basically complete, but development, weighing, or engagement with the other side is limited.
D: Partly completed, unclear, insufficiently supported, or weakly connected to the central clash.
E: Very limited, unusably incomplete, or mostly off-task.`;
}

/* ブラウザから受け取ってよい項目だけを、長さを制限して取り出します。 */
const TEXT_LIMITS = {
  motion: 300, speech: 3000, question: 1000, answer: 2000, rebuttal: 2000,
  stance: 1500, qa: 4000, affCase: 3000, negCase: 3000, verdict: 2000,
  prevArgument: 2000, prev1: 2000, prev4: 2000,
  t1summary: 1500, t1refutation: 1500, t1argument: 1500,
  t4summary: 1500, t4refutation: 1500, t4argument: 1500
};
function cleanVars(raw) {
  const v = {};
  const src = raw && typeof raw === "object" ? raw : {};
  for (const key of Object.keys(TEXT_LIMITS)) {
    const s = typeof src[key] === "string" ? src[key] : "";
    v[key] = s.replace(/\s+/g, " ").trim().slice(0, TEXT_LIMITS[key]);
  }
  v.level = LEVELS[src.level] ? src.level : "j3h1";
  v.rank = rankOf(src.rank);
  v.side = src.side === "neg" ? "neg" : "aff";
  v.srSide = src.srSide === "neg" ? "neg" : "aff";
  return v;
}

/* task ごとに、AIへの指示文（system）と、生徒側の入力（user）を組み立てます。 */
const DEBATE_TASKS = {
  speech(v) {
    const opp = oppOf(v.side);
    const labels = opp === "aff" ? ["Problem", "Solution", "Importance"] : ["Present Situation", "Cause", "Seriousness"];
    return {
      maxTokens: 1000,
      system: `You are an English debate speaker for Japanese senior high school students.
You speak on the ${sideLabel(opp)} side of the motion.
Write a constructive speech with exactly these three body sections in order: ${labels.join(", ")}.
Keep the English simple (CEFR A2-B1). Total 110-150 words. One or two short sentences per section.
Return ONLY valid JSON, no markdown, shape:
{"greeting":"...","signpost":"...","body":[{"label":"${labels[0]}","text":"..."},{"label":"${labels[1]}","text":"..."},{"label":"${labels[2]}","text":"..."}],"closing":"..."}`,
      user: `Motion: "${v.motion}". Give your ${sideLabel(opp)} constructive speech.`
    };
  },
  answer(v) {
    const opp = oppOf(v.side);
    return {
      maxTokens: 1000,
      system: `You are an English debate speaker on the ${sideLabel(opp)} side. A student asked a question about your speech.
Answer in 2-3 short sentences, defending your case, in simple clear English (CEFR A2-B1). Plain text only.`,
      user: `Motion: "${v.motion}".\nYour speech: "${v.speech}"\nStudent's question: "${v.question}"\nAnswer it.`
    };
  },
  feedback(v) {
    return {
      maxTokens: 1000,
      system: `You are a warm, encouraging English debate coach for Japanese senior high school students.
Evaluate the student's QUESTION and REBUTTAL. Comments in Japanese; model rebuttal in simple English (A2-B1, 2-3 sentences).
${gradeRubric(v.rank)}
Return ONLY valid JSON: {"grade":"B","good":"日本語","next":"日本語","english":"日本語","modelRebuttal":"English"}`,
      user: `Motion: "${v.motion}"
Student side: ${sideLabel(v.side)} (${sideJa(v.side)})
Opponent's speech: "${v.speech}"
Student's question: "${v.question}"
Opponent's answer: "${v.answer}"
Student's rebuttal: "${v.rebuttal}"
Give feedback.`
    };
  },
  stanceQuestions(v) {
    const opp = oppOf(v.side);
    return {
      maxTokens: 1000,
      system: `You are a sharp but fair debate opponent on the ${sideLabel(opp)} side, questioning a Japanese high school student who argued the ${sideLabel(v.side)} side.
Ask exactly TWO short probing questions (Points of Information) in simple English (A2-B1) that challenge the weak spots of the student's point.
Return ONLY valid JSON: {"questions":["...","..."]}`,
      user: `Motion: "${v.motion}"\nStudent's ${sideLabel(v.side)} point: "${v.stance}"\nAsk your two questions.`
    };
  },
  defendFeedback(v) {
    return {
      maxTokens: 1000,
      system: `You are a warm English debate coach for Japanese high school students. Evaluate how well the student DEFENDED their case when answering the opponent's questions.
Comments in Japanese; model answer in simple English (A2-B1).
${gradeRubric(v.rank)}
Return ONLY valid JSON: {"grade":"B","good":"日本語","next":"日本語","english":"日本語","model":"English model answer to the hardest question"}`,
      user: `Motion: "${v.motion}"\nStudent side: ${sideLabel(v.side)}\nStudent's point: "${v.stance}"\n${v.qa}\nGive feedback.`
    };
  },
  judgeCases(v) {
    return {
      maxTokens: 1000,
      system: `You are a debate demonstrator for Japanese high school students. Give a SHORT affirmative case and a SHORT negative case on the motion.
Each case: 2 labelled points, one simple sentence each (CEFR A2-B1).
Return ONLY valid JSON: {"aff":{"signpost":"...","body":[{"label":"...","text":"..."},{"label":"...","text":"..."}]},"neg":{"signpost":"...","body":[{"label":"...","text":"..."},{"label":"...","text":"..."}]}}`,
      user: `Motion: "${v.motion}". Give both cases.`
    };
  },
  judgeFeedback(v) {
    return {
      maxTokens: 1000,
      system: `You are a head debate adjudicator for Japanese high school students.
First give your own decision: which side won and the single most important reason. Then identify the main clash, and comment on the student's judgement (did they find and weigh the clash?).
The student may write their verdict in Japanese or in English. Judge the content of their reasoning, not the language they chose.
All comments in Japanese.
${gradeRubric(v.rank)}
Return ONLY valid JSON: {"grade":"B","decision":"日本語：勝った側と理由","clash":"日本語：主な対立点","comment":"日本語：生徒の判定へのコメント","tip":"日本語：次に意識するジャッジのコツ"}`,
      user: `Motion: "${v.motion}"
Affirmative case: "${v.affCase}"
Negative case: "${v.negCase}"
Student's verdict: "${v.verdict}"
Give your adjudication and feedback.`
    };
  },
  srOpen(v) {
    return {
      maxTokens: 1000,
      system: `You are Speaker 1 (Affirmative) in a "Summary & Refute" speaking activity for Japanese students.
Give ONE clear affirmative argument that supports the motion. Keep it about 50-70 words so it takes ~30 seconds to read aloud.
Return ONLY valid JSON: {"signpost":"My argument is ... (a short noun-phrase headline)","argument":"one or two simple sentences explaining the argument"}`,
      user: `Motion: "${v.motion}". Give Speaker 1's opening argument.`
    };
  },
  srTurn(v) {
    const s = v.srSide;
    return {
      maxTokens: 1000,
      system: `You are a speaker on the ${sideLabel(s)} side in a "Summary & Refute" speaking activity for Japanese students.
Do THREE things in order:
1) SUMMARY: briefly summarise the previous speaker's argument ("The previous speaker said that ...").
2) REFUTATION: refute it. Choose ONE frame — it is [ not true / not always true / not important / not relevant ] — and give a "because" reason. End with "Therefore, his or her argument does not stand."
3) ARGUMENT: give ONE new ${sideLabel(s)} argument ("Let me move on to my argument. My argument is ...").
Keep the whole speech about 90-120 words (~30-50 seconds read aloud).
Return ONLY valid JSON: {"summary":"...","refutation":"...","signpost":"Let me move on to my argument. My argument is ...","argument":"..."}`,
      user: `Motion: "${v.motion}"\nThe previous speaker's new argument (summarise and refute THIS): "${v.prevArgument}"\nGive your speech on the ${sideLabel(s)} side.`
    };
  },
  srFeedback(v) {
    return {
      maxTokens: 1000,
      system: `You are a warm, encouraging English debate coach for Japanese students doing a "Summary & Refute" activity.
The student took the 2nd-speaker role twice: once Negative, once Affirmative.
Evaluate their SUMMARY (did it capture the previous argument?), REFUTATION (clear frame + a real reason?), and NEW ARGUMENT (clear and on their side?). Comment on English too.
Write all comments in Japanese, warm and specific. Give a short model version (in English, at the learner's level) of ONE full Summary & Refute turn.
${gradeRubric(v.rank)}
Return ONLY valid JSON: {"grade":"B","summary":"日本語","refutation":"日本語","argument":"日本語","english":"日本語","model":"English model: summary + refutation + new argument (3-4 sentences)"}`,
      user: `Motion: "${v.motion}"

[Turn 1 — you were Negative]
Previous speaker's argument: "${v.prev1}"
Your summary: "${v.t1summary}"
Your refutation: "${v.t1refutation}"
Your new argument: "${v.t1argument}"

[Turn 2 — you were Affirmative]
Previous speaker's argument: "${v.prev4}"
Your summary: "${v.t4summary}"
Your refutation: "${v.t4refutation}"
Your new argument: "${v.t4argument}"

Give feedback.`
    };
  },
  srHints(v) {
    const s = v.srSide;
    return {
      maxTokens: 500,
      system: `You create optional brainstorming hints for Japanese students in a Summary & Refute debate activity.
For the given motion and the student's current side, return:
1) "stakeholders": 4-7 short Japanese labels naming people, groups, organisations, communities, animals, environments, or other affected entities. Add a very short affected-interest note in parentheses. This list is for discovering possible impacts; do not turn it into full arguments.
2) "arguments": 3-5 very short Japanese argument phrases supporting ONLY the student's current side. Each must be a compact idea such as "家庭：電気代を節約", not a full speech and not a detailed explanation.
Use age-appropriate, safe ideas. Do not invent statistics, studies, laws, or factual claims. Return ONLY valid JSON:
{"stakeholders":["..."],"arguments":["..."]}`,
      user: `Motion: "${v.motion}"
Student's current side: ${sideLabel(s)} (${sideJa(s)})
Give optional brainstorming hints.`
    };
  }
};

/* 依頼された練習が用意されているものかを確かめ、指示文を組み立てます。 */
function buildDebateRequest(payload) {
  const task = typeof payload.task === "string" ? payload.task : "";
  const build = Object.prototype.hasOwnProperty.call(DEBATE_TASKS, task) ? DEBATE_TASKS[task] : null;
  if (!build) throw new Error("この練習は用意されていません。");
  const v = cleanVars(payload.vars);
  const built = build(v);
  const lv = levelOf(v.level);
  const system = built.system + `\n\nLearner level: ${lv.label} (CEFR ${lv.cefr}). Any English you generate must match this level: ${lv.note}.`;
  return { system, messages: [{ role: "user", content: built.user }], maxTokens: built.maxTokens };
}

async function handleClaude(req, res) {
  if (!requireGuest(req, res)) return;
  if (!checkRateLimit(req, res, "claude", RATE_LIMIT_AI)) return;
  const key = getApiKey();
  if (!keyLooksValid(key)) return sendJson(res, 500, { error: { message: "ANTHROPIC_API_KEY が設定されていません。" } });
  try {
    const payload = await readJson(req);
    let validated;
    // ブラウザから指示文そのものは受け取りません。用意された練習かどうかだけを見ます。
    try { validated = buildDebateRequest(payload); }
    catch (err) { return sendJson(res, 400, { error: { message: err.message } }); }
    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: validated.maxTokens,
        system: validated.system,
        messages: validated.messages
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, baseHeaders({ "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8" }));
    res.end(text);
  } catch (err) {
    sendJson(res, 500, { error: { message: "Claude中継でエラーが起きました：" + (err.message || err) } });
  }
}
async function handleTranscribe(req, res) {
  if (!requireGuest(req, res)) return;
  if (!checkRateLimit(req, res, "audio", RATE_LIMIT_AUDIO)) return;
  const key = getOpenAIKey();
  if (!openaiKeyLooksValid(key)) return sendJson(res, 500, { error: { message: "OPENAI_API_KEY が設定されていません。" } });
  try {
    const audio = await readBuffer(req);
    if (!audio.length) return sendJson(res, 400, { error: { message: "音声データが空です。" } });
    const contentType = String(req.headers["content-type"] || "audio/webm").toLowerCase();
    // 中身の形式と拡張子が食い違うと、OpenAIは「壊れたファイル」と判断します。
    // iPhone / Safari は mp4 で録音するため、送られてきた形式から拡張子を決め直します。
    const ext = (contentType.includes("mp4") || contentType.includes("m4a")) ? "mp4"
      : contentType.includes("ogg") ? "ogg"
      : (contentType.includes("mpeg") || contentType.includes("mp3")) ? "mp3"
      : contentType.includes("wav") ? "wav"
      : "webm";
    const form = new FormData();
    form.append("file", new Blob([audio], { type: contentType }), `audio.${ext}`);
    form.append("model", STT_MODEL);
    const language = String(req.headers["x-lang"] || "en").startsWith("ja") ? "ja" : "en";
    // gpt-transcribe は複数の言語候補、従来モデルは単一の言語指定を受け取ります。
    if (STT_MODEL === "gpt-transcribe") form.append("languages[]", language);
    else form.append("language", language);
    form.append("response_format", "json");
    const upstream = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, baseHeaders({ "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8" }));
    res.end(text);
  } catch (err) {
    sendJson(res, 500, { error: { message: "文字起こし中にエラーが起きました：" + (err.message || err) } });
  }
}
async function handleTts(req, res) {
  if (!requireGuest(req, res)) return;
  if (!checkRateLimit(req, res, "audio", RATE_LIMIT_AUDIO)) return;
  const key = getOpenAIKey();
  if (!openaiKeyLooksValid(key)) return sendJson(res, 500, { error: { message: "OPENAI_API_KEY が設定されていません。" } });
  try {
    const payload = await readJson(req);
    const text = String(payload.text || "").trim().slice(0, 4096);
    if (!text) return sendJson(res, 400, { error: { message: "読み上げるテキストがありません。" } });
    const speechRequest = {
      model: TTS_MODEL,
      voice: TTS_VOICE,
      input: text,
      response_format: TTS_RESPONSE_FORMAT
    };
    if (TTS_INSTRUCTIONS) speechRequest.instructions = TTS_INSTRUCTIONS.slice(0, 4096);
    const upstream = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(speechRequest),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    if (!upstream.ok) return sendJson(res, upstream.status, { error: { message: (await upstream.text()).slice(0, 300) } });
    const arr = await upstream.arrayBuffer();
    res.writeHead(200, baseHeaders({
      "Content-Type": upstream.headers.get("content-type") || (TTS_RESPONSE_FORMAT === "wav" ? "audio/wav" : "audio/mpeg"),
      "X-TTS-Model": TTS_MODEL,
      "X-TTS-Voice": TTS_VOICE
    }));
    res.end(Buffer.from(arr));
  } catch (err) {
    sendJson(res, 500, { error: { message: "音声生成中にエラーが起きました：" + (err.message || err) } });
  }
}

/* ===== ルーティング ===== */
async function requestHandler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return serveIndex(req, res);
  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      mode: "guest",
      passwordRequired: Boolean(APP_PASSWORD),
      claudeKey: keyLooksValid(getApiKey()),
      openaiKey: openaiKeyLooksValid(getOpenAIKey()),
      audio: {
        transcriptionModel: STT_MODEL,
        speechModel: TTS_MODEL,
        voice: TTS_VOICE,
        format: TTS_RESPONSE_FORMAT
      }
    });
  }
  if (req.method === "POST" && url.pathname === "/api/auth") {
    if (!requireGuest(req, res)) return;
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/claude")     return handleClaude(req, res);
  if (req.method === "POST" && url.pathname === "/api/transcribe") return handleTranscribe(req, res);
  if (req.method === "POST" && url.pathname === "/api/tts")        return handleTts(req, res);

  sendText(res, 404, "Not Found");
}

const server = http.createServer((req, res) => {
  requestHandler(req, res).catch(err => {
    try { sendJson(res, 500, { error: { message: "サーバー内部エラー：" + (err.message || err) } }); } catch (_) {}
  });
});

function logStartup() {
  const line = "==================================================";
  const onCloud = !!(process.env.RENDER || process.env.PORT);
  console.log("\n" + line);
  console.log("  ディベート練習アプリ（サンプル版 sample01・ゲスト専用）を起動しました");
  if (onCloud) console.log("  クラウドで待ち受け中（ポート " + PORT + "）");
  else console.log("  URL: http://localhost:" + PORT);
  console.log("  使用モデル： " + MODEL);
  if (!keyLooksValid(getApiKey())) {
    console.log("  ----------------------------------------------");
    console.log("  ⚠ Anthropic APIキーが未設定です（ANTHROPIC_API_KEY）。");
  }
  if (!openaiKeyLooksValid(getOpenAIKey())) {
    console.log("  ----------------------------------------------");
    console.log("  ⚠ 音声を使うには OpenAI APIキーが必要です（OPENAI_API_KEY）。");
  } else {
    console.log("  文字起こし： " + STT_MODEL + " ／ 読み上げ： " + TTS_MODEL);
    console.log("  音声： " + TTS_VOICE + " ／ 形式： " + TTS_RESPONSE_FORMAT);
  }
  console.log("  パスワードチェック：" + (APP_PASSWORD ? "有効" : "無効（APP_PASSWORD 未設定）"));
  console.log(line + "\n");
}

if (require.main === module) {
  validateProductionConfig();
  server.listen(PORT, HOST, logStartup);
}

module.exports = {
  server,
  validateProductionConfig
};
