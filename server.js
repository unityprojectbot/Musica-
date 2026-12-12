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

const searchCache = new Map();
const streamCache = new Map();

const SEARCH_TTL_MS = 10 * 60 * 1000;
const STREAM_TTL_MS = 15 * 60 * 1000;

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(map, key, value, ttlMs) {
  if (map.size > 300) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function runYtDlp(args, timeoutMs = 11000) {
  return new Promise((resolve, reject) => {
    const proc = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    proc.on("close", code => {
      if (settled) return;
      settled = true;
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

  const cacheKey = q.toLowerCase();
  const cachedTracks = getCached(searchCache, cacheKey);
  if (cachedTracks) {
    return res.status(200).json({ ok: true, query: q, tracks: cachedTracks, cached: true });
  }

  try {
    const { stdout } = await runYtDlp(
      [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--no-playlist",
        "--socket-timeout",
        "8",
        "--skip-download",
        `ytsearch4:${q}`
      ],
      11000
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

    setCached(searchCache, cacheKey, tracks, SEARCH_TTL_MS);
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
  const cachedUrl = getCached(streamCache, videoId);
  if (cachedUrl) return cachedUrl;

  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const { stdout } = await runYtDlp(
    [
      "--no-warnings",
      "--no-playlist",
      "--socket-timeout",
      "8",
      "--skip-download",
      "-f",
      "bestaudio[ext=m4a]/bestaudio/best",
      "--get-url",
      watchUrl
    ],
    11000
  );

  const lines = stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => /^https?:\/\//i.test(s));

  if (!lines.length) {
    throw new Error("Nessun URL audio diretto trovato");
  }

  const audioUrl = lines[0];
  setCached(streamCache, videoId, audioUrl, STREAM_TTL_MS);
  return audioUrl;
}

app.get("/api/stream/:id", async (req, res) => {
  const videoId = String(req.params.id || "").trim();
  if (!isValidVideoId(videoId)) {
    return res.status(400).json({ ok: false, error: "ID video non valido" });
  }

  try {
    const audioUrl = await resolveDirectAudioUrl(videoId);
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
