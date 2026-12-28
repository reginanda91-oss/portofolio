// Perantara chat AI untuk demo portofolio.
//
// Cara kerja:
// - Menerima riwayat percakapan dari halaman demo, lalu meneruskannya ke
//   layanan AI lewat alamat dan model yang dibaca dari Environment Variable.
// - Kunci, alamat, dan model TIDAK ditulis di dalam kode ini. Semuanya dibaca
//   dari Environment Variable Vercel:
//     AI_KEY_1, AI_BASE_URL, AI_MODEL, AI_KEY_2, AI_MODEL_2, AI_MODEL_3,
//     AI_KEY_4, AI_BASE_URL_2, AI_MODEL_4
// - Kalau permintaan dengan kunci/model pertama gagal (misalnya kuota
//   habis), dicoba berurutan dengan pasangan berikutnya: kunci kedua +
//   model keduanya, lalu kunci pertama + model ketiga, lalu kunci keempat
//   di penyedia kedua (AI_BASE_URL_2 + AI_MODEL_4). Tiap model punya
//   jatah kuota sendiri di penyedia yang sama, jadi memakai beberapa model
//   menambah total jatah harian. Urutan percobaan selalu mulai dari yang
//   pertama, jadi begitu kuota model awal terisi lagi, permintaan
//   berikutnya otomatis kembali memakai model awal — begitu seterusnya.
//   Pasangan yang kuncinya/modelnya/alamatnya tidak diisi dilewati.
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
  const model3 = (process.env.AI_MODEL_3 || "").trim();
  const baseUrl2 = (process.env.AI_BASE_URL_2 || "").trim();
  const model4 = (process.env.AI_MODEL_4 || "").trim();
  const key4 = (process.env.AI_KEY_4 || "").trim();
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

  // Coba pasangan (kunci, model, alamat) berurutan sampai ada yang berhasil.
  // Kunci 1 + model 1, lalu kunci 2 + model 2 (kalau ada), lalu kunci 1 +
  // model 3 (kalau ada), lalu kunci 4 + model 4 di penyedia kedua
  // (kalau ketiganya diisi). Hanya lanjut ke pasangan berikutnya kalau yang
  // sekarang ditolak atau layanannya gagal (401, 403, 429, 500, 502, 503).
  const attempts = [{ key: key1, model, baseUrl }];
  if (key2) attempts.push({ key: key2, model: model2, baseUrl });
  if (model3) attempts.push({ key: key1, model: model3, baseUrl });
  if (key4 && baseUrl2 && model4) attempts.push({ key: key4, model: model4, baseUrl: baseUrl2 });

  let upstream = null;
  for (const attempt of attempts) {
    if (controller.signal.aborted) return;
    try {
      const res = await callAi({ baseUrl: attempt.baseUrl, model: attempt.model, key: attempt.key, messages, signal: controller.signal });
      if (res.ok) {
        upstream = res;
        break;
      }
      if (![401, 403, 429, 500, 502, 503].includes(res.status)) break;
    } catch (e) {
      if (controller.signal.aborted) return;
      // Gagal tersambung; coba pasangan berikutnya.
    }
  }

  if (!upstream || !upstream.ok || !upstream.body) {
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
