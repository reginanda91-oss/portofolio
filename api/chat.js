// Perantara chat AI untuk demo portofolio.
//
// Cara kerja:
// - Menerima riwayat percakapan dari halaman demo, lalu meneruskannya ke
//   layanan AI lewat alamat dan model yang dibaca dari Environment Variable.
// - Kunci, alamat, dan model TIDAK ditulis di dalam kode ini. Semuanya dibaca
//   dari Environment Variable Vercel:
//     AI_KEY_1, AI_BASE_URL, AI_MODEL, AI_KEY_2, AI_MODEL_2
// - Kalau permintaan dengan kunci pertama gagal (misalnya kuota habis),
//   dicoba sekali lagi dengan kunci kedua dan model keduanya
//   (AI_KEY_2 + AI_MODEL_2). Kalau AI_MODEL_2 tidak diisi, kunci kedua
//   memakai model yang sama dengan kunci pertama.
// - Jawaban dialirkan kembali ke halaman demo kata demi kata (streaming).
// - Dibatasi 10 pesan per menit per pengunjung (per alamat IP).

const SYSTEM_PROMPT =
  "Kamu adalah asisten AI yang ramah dan membantu. " +
  "Jawablah pertanyaan dengan jelas dan sederhana dalam Bahasa Indonesia, " +
  "kecuali pengguna meminta bahasa lain. " +
  "Untuk tugas sekolah dan kuliah, berikan penjelasan yang mudah dipahami " +
  "dan contoh bila perlu.";

const MAX_MESSAGES_PER_MINUTE = 10;
const WINDOW_MS = 60 * 1000;
const MAX_HISTORY = 30;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 12000;
const MAX_TOKENS = 1024;

// Catatan batas per pengunjung disimpan di memori fungsi ini.
// Fungsi serverless bisa berjalan di beberapa salinan, jadi batas ini
// bersifat per salinan dan bukan batas yang mutlak.
const hitsByIp = new Map();

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function rateLimited(ip) {
  const now = Date.now();
  const list = hitsByIp.get(ip) || [];
  const recent = list.filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_MESSAGES_PER_MINUTE) {
    hitsByIp.set(ip, recent);
    return true;
  }
  recent.push(now);
  hitsByIp.set(ip, recent);
  return false;
}

function readJsonBody(req) {
  if (req.body && typeof req.body === "object") {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function validMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  if (messages.length > MAX_HISTORY) return false;
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object") return false;
    if (m.role !== "user" && m.role !== "assistant") return false;
    if (typeof m.content !== "string") return false;
    if (m.content.length === 0 || m.content.length > MAX_MESSAGE_CHARS) return false;
    total += m.content.length;
    if (total > MAX_TOTAL_CHARS) return false;
  }
  return true;
}

async function callAi({ baseUrl, model, key, messages, signal }) {
  const url = baseUrl.replace(/\/$/, "") + "/chat/completions";
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      temperature: 0.7,
      max_tokens: MAX_TOKENS,
    }),
    signal,
  });
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const baseUrl = (process.env.AI_BASE_URL || "").trim();
  const model = (process.env.AI_MODEL || "").trim();
  const key1 = (process.env.AI_KEY_1 || "").trim();
  const key2 = (process.env.AI_KEY_2 || "").trim();
  const model2 = (process.env.AI_MODEL_2 || "").trim() || model;
  if (!baseUrl || !model || !key1) {
    return res.status(503).json({ error: "not_configured" });
  }

  if (rateLimited(clientIp(req))) {
    return res.status(429).json({ error: "rate_limited" });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return res.status(400).json({ error: "bad_request" });
  }
  if (!validMessages(body && body.messages)) {
    return res.status(400).json({ error: "bad_request" });
  }

  const messages = [{ role: "system", content: SYSTEM_PROMPT }].concat(body.messages);

  const controller = new AbortController();
  req.on("close", () => controller.abort());

  let upstream;
  try {
    upstream = await callAi({ baseUrl, model, key: key1, messages, signal: controller.signal });
  } catch (e) {
    if (controller.signal.aborted) return;
    return res.status(502).json({ error: "upstream_error" });
  }

  // Kalau kunci pertama ditolak atau layanannya gagal, coba sekali lagi
  // dengan kunci kedua dan model keduanya.
  if (!upstream.ok && key2 && [401, 403, 429, 500, 502, 503].includes(upstream.status)) {
    try {
      const retry = await callAi({ baseUrl, model: model2, key: key2, messages, signal: controller.signal });
      if (retry.ok) upstream = retry;
    } catch (e) {
      if (controller.signal.aborted) return;
    }
  }

  if (!upstream.ok || !upstream.body) {
    return res.status(502).json({ error: "upstream_error" });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  try {
    for await (const chunk of upstream.body) {
      if (controller.signal.aborted) break;
      res.write(chunk);
    }
  } catch (e) {
    // Aliran terputus; akhiri jawaban di sisi klien.
  }
  res.end();
};
