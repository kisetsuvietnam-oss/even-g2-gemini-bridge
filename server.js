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
  const payload = { contents };
  if (systemText) payload.systemInstruction = { parts: [{ text: systemText }] };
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
