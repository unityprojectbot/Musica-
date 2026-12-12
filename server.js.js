import express from "express";
import cors from "cors";
import { spawn } from "child_process";
import ytSearch from "yt-search";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "music-hub-audio-backend" });
});

app.get("/api/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const isArtist = String(req.query.artist || "0") === "1";
    if (!q) return res.status(400).json({ error: "Parametro q mancante" });

    const searchTerm = isArtist ? `${q} official audio` : q;
    const result = await ytSearch(searchTerm);
    const videos = (result.videos || []).slice(0, 25);

    const tracks = videos
      .filter(v => v && v.videoId && v.title)
      .map(v => ({
        id: v.videoId,
        title: v.title,
        artist: (v.author && v.author.name) ? v.author.name : q,
        duration: Number(v.seconds) || 0,
        cover: v.thumbnail || ""
      }));

    res.json({ query: q, tracks });
  } catch (err) {
    res.status(500).json({ error: "Errore ricerca", details: err.message });
  }
});

app.get("/api/stream/:videoId", (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
    return res.status(400).send("ID video non valido");
  }

  const url = `https://www.youtube.com/watch?v=${videoId}`;
  res.setHeader("Content-Type", "audio/mp4");
  res.setHeader("Cache-Control", "no-cache");

  const proc = spawn("yt-dlp", [
    "-f", "bestaudio[ext=m4a]/bestaudio/best",
    "-o", "-",
    "--no-playlist",
    "--quiet",
    url
  ]);

  proc.stdout.pipe(res);

  proc.stderr.on("data", () => {});
  proc.on("error", () => {
    if (!res.headersSent) {
      res.status(500).send("yt-dlp non disponibile sul server");
    }
  });
  proc.on("close", () => {
    if (!res.writableEnded) {
      res.end();
    }
  });

  req.on("close", () => {
    proc.kill("SIGKILL");
  });
});

app.listen(PORT, () => {
  console.log(`Music Hub backend attivo sulla porta ${PORT}`);
});
