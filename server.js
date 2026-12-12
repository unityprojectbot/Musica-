const express = require("express");
const cors = require("cors");
const { spawn } = require("child_process");

const app = express();
const PORT = Number(process.env.PORT) || 10000;

app.use(
  cors({
    origin: "*",
    methods: ["GET", "HEAD", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Range"],
    exposedHeaders: ["Content-Length", "Content-Range", "Accept-Ranges"]
  })
);

function runYtDlpJson(args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const proc = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        proc.kill("SIGKILL");
        reject(new Error("yt-dlp timeout"));
      }
    }, timeoutMs);

    proc.stdout.on("data", chunk => {
      stdout += chunk.toString("utf8");
    });

    proc.stderr.on("data", chunk => {
      stderr += chunk.toString("utf8");
    });

    proc.on("error", err => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    proc.on("close", code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `yt-dlp exit code ${code}`));
      }
      resolve({ stdout, stderr });
    });
  });
}

function isValidVideoId(id) {
  return /^[A-Za-z0-9_-]{6,20}$/.test(String(id || "").trim());
}

app.get("/", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "music-hub-audio-backend",
    endpoints: ["/health", "/api/search?q=...", "/api/stream/:id"]
  });
});

app.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "music-hub-audio-backend",
    timestamp: new Date().toISOString()
  });
});

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) {
    return res.status(400).json({ ok: false, error: "Parametro q mancante" });
  }

  try {
    const searchQuery = `ytsearch5:${q}`;
    const { stdout } = await runYtDlpJson(
      [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--skip-download",
        searchQuery
      ],
      20000
    );

    const parsed = JSON.parse(stdout);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];

    const tracks = entries
      .filter(entry => entry && entry.id)
      .map(entry => ({
        id: String(entry.id),
        title: String(entry.title || q),
        artist: String(entry.uploader || entry.channel || ""),
        duration: Number(entry.duration) || 0
      }));

    return res.status(200).json({ ok: true, query: q, tracks });
  } catch (err) {
    console.error("[/api/search] errore:", err.message);
    return res.status(502).json({
      ok: false,
      error: "Errore ricerca backend",
      details: err.message,
      tracks: []
    });
  }
});

async function resolveDirectAudioUrl(videoId) {
  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const { stdout } = await runYtDlpJson(
    [
      "--no-warnings",
      "--skip-download",
      "-f",
      "bestaudio[ext=m4a]/bestaudio/best",
      "--get-url",
      watchUrl
    ],
    20000
  );

  const lines = stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => /^https?:\/\//i.test(s));

  if (!lines.length) {
    throw new Error("Nessun URL audio diretto trovato");
  }
  return lines[0];
}

app.get("/api/stream/:id", async (req, res) => {
  const videoId = String(req.params.id || "").trim();
  if (!isValidVideoId(videoId)) {
    return res.status(400).json({ ok: false, error: "ID video non valido" });
  }

  try {
    const audioUrl = await resolveDirectAudioUrl(videoId);
    // Redirect diretto 302 all'URL audio così il browser gestisce buffering e seek nativamente
    res.setHeader("Cache-Control", "no-store");
    return res.redirect(302, audioUrl);
  } catch (err) {
    console.error(`[/api/stream/${videoId}] errore:`, err.message);
    return res.status(502).json({
      ok: false,
      error: "Impossibile estrarre lo stream audio",
      details: err.message
    });
  }
});

app.use((_req, res) => {
  res.status(404).json({ ok: false, error: "Endpoint non trovato" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Music Hub backend attivo sulla porta ${PORT}`);
});
