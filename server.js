// even-g2-gemini-bridge
// Minimal OpenAI-compatible bridge to the Gemini API.
// Sits behind an OpenAI-compatible client (e.g. Even Realities G2's AI
// agent setting) and answers with Gemini. Zero dependencies.
// Notes: any POST path is treated as a chat completion (some clients POST
// to the root URL exactly as configured). If the client asks for streaming
// (stream: true), the full answer is sent as one SSE chunk.

const http = require("http");

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3-flash-preview";
const BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || ""; // optional

// Optional conversation log by email (Gmail SMTP with an app password).
// Set LOG_SMTP_USER + LOG_SMTP_PASS to enable. Failures never block replies.
const LOG_SMTP_USER = process.env.LOG_SMTP_USER || "";
const LOG_SMTP_PASS = process.env.LOG_SMTP_PASS || "";
const LOG_TO = process.env.LOG_TO || "nanowo@muse.ai";
let mailer = null;
if (LOG_SMTP_USER && LOG_SMTP_PASS) {
  try {
    mailer = require("nodemailer").createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: LOG_SMTP_USER, pass: LOG_SMTP_PASS },
    });
  } catch (e) {
    console.log("mailer init failed:", String((e && e.message) || e));
  }
}

function logConversation(question, answer, model) {
  if (mailer) {
    const now = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    const subject = "【G2ログ】" + (question || "").replace(/\s+/g, " ").slice(0, 40);
    const text = `日時: ${now} (JST)\nモデル: ${model}\n\n質問:\n${question}\n\n回答:\n${answer}\n`;
    mailer
      .sendMail({ from: LOG_SMTP_USER, to: LOG_TO, subject, text })
      .then(() => console.log("log email sent"))
      .catch((e) => console.log("log email failed:", String((e && e.message) || e)));
  }
  if (GH_LOG_TOKEN) {
    ghLogChain = ghLogChain
      .then(() => appendGitHubLog(question, answer, model))
      .catch((e) => console.log("github log failed:", String((e && e.message) || e)));
  }
}

// Optional conversation log to a private GitHub repo (fine-grained token
// with Contents read/write on that repo only). One Markdown file per day.
const GH_LOG_TOKEN = process.env.GH_LOG_TOKEN || "";
const GH_LOG_REPO = process.env.GH_LOG_REPO || "kisetsuvietnam-oss/g2-chat-logs";
let ghLogChain = Promise.resolve();

async function appendGitHubLog(question, answer, model) {
  const d = new Date();
  const date = d.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" }); // YYYY-MM-DD
  const time = d.toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
  const path = `logs/${date}.md`;
  const entry = `## ${time} JST\n\n**質問**: ${question}\n\n**回答**: ${answer}\n\n---\n\n`;
  const api = `https://api.github.com/repos/${GH_LOG_REPO}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${GH_LOG_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
  };
  let sha;
  let existing = "";
  const got = await fetch(api, { headers });
  if (got.ok) {
    const j = await got.json();
    sha = j.sha;
    existing = Buffer.from(j.content || "", "base64").toString("utf8");
  }
  const content = (existing || `# G2 会話ログ ${date}\n\n`) + entry;
  const put = await fetch(api, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message: `log: ${date} ${time}`,
      content: Buffer.from(content, "utf8").toString("base64"),
      ...(sha ? { sha } : {}),
    }),
  });
  if (!put.ok) throw new Error(`GitHub log PUT ${put.status}`);
  console.log("github log appended:", path);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function toGeminiContents(messages) {
  const contents = [];
  let systemText = "";
  for (const m of messages || []) {
    const text = typeof m.content === "string" ? m.content : "";
    if (m.role === "system") {
      systemText += (systemText ? "\n" : "") + text;
      continue;
    }
    contents.push({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text }],
    });
  }
  return { contents, systemText };
}

async function askGemini(model, messages) {
  const { contents, systemText } = toGeminiContents(messages);
  // The Gemini API does not tell the model today's date, so inject the
  // current JST date/time into the system instruction on every request.
  const nowJst = new Date().toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dateLine = `現在の日時: ${nowJst}（日本時間）。「今日」「明日」「今」などの日付・時刻に関する質問には、必ずこの日時を基準に答えてください。`;
  const fullSystem = systemText ? `${dateLine}\n${systemText}` : dateLine;
  const payload = { contents, systemInstruction: { parts: [{ text: fullSystem }] } };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data && data.error && data.error.message) || `Gemini API error ${r.status}`);
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content.parts) || [];
  return parts.map((p) => p.text || "").join("");
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("even-g2-gemini-bridge is running\n");
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      return sendJson(res, 200, { object: "list", data: [{ id: DEFAULT_MODEL, object: "model" }] });
    }
    if (req.method === "POST") {
      if (BRIDGE_API_KEY) {
        const auth = req.headers.authorization || "";
        if (auth !== `Bearer ${BRIDGE_API_KEY}`) {
          return sendJson(res, 401, { error: { message: "Unauthorized" } });
        }
      }
      if (!GEMINI_API_KEY) {
        return sendJson(res, 500, { error: { message: "GEMINI_API_KEY is not set on the server" } });
      }
      const body = JSON.parse((await readBody(req)) || "{}");
      const model = body.model && body.model.startsWith("gemini") ? body.model : DEFAULT_MODEL;
      console.log(`chat request: path=${req.url} model=${model} stream=${!!body.stream} messages=${(body.messages || []).length}`);
      const text = await askGemini(model, body.messages);
      const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === "user");
      logConversation(lastUser && typeof lastUser.content === "string" ? lastUser.content : "", text, model);
      const created = Math.floor(Date.now() / 1000);
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const chunk = (choices) =>
          "data: " + JSON.stringify({ id: "chatcmpl-g2bridge", object: "chat.completion.chunk", created, model, choices }) + "\n\n";
        res.write(chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]));
        res.write(chunk([{ index: 0, delta: {}, finish_reason: "stop" }]));
        return res.end("data: [DONE]\n\n");
      }
      return sendJson(res, 200, {
        id: "chatcmpl-g2bridge",
        object: "chat.completion",
        created,
        model,
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
      });
    }
    return sendJson(res, 404, { error: { message: "Not found" } });
  } catch (e) {
    return sendJson(res, 500, { error: { message: String((e && e.message) || e) } });
  }
});

server.listen(PORT, () => console.log(`listening on ${PORT}`));
