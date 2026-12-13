const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT) || 10000;

app.use(cors({ origin: '*' }));
app.use(express.json());

const searchCache = new Map();
const streamCache = new Map();
const SEARCH_TTL_MS = 10 * 60 * 1000;
const STREAM_TTL_MS = 20 * 60 * 1000;

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://piped-api.lunar.icu',
  'https://pipedapi.r4fo.com'
];

const INVIDIOUS_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yt.artemislena.eu',
  'https://invidious.privacyredirect.com'
];

function runYtDlp(args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' }
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error('Timeout esecuzione yt-dlp'));
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(stderr.trim() || `yt-dlp uscito con codice ${code}`));
        }
      }
    });
  });
}

function scoreTrack(entry, queryLower) {
  const title = (entry.title || '').toLowerCase();
  const channel = (entry.channel || entry.uploader || '').toLowerCase();
  const duration = Number(entry.duration) || 0;

  let score = 0;

  if (channel.endsWith(' - topic')) score += 60;
  if (title.includes('official audio') || title.includes('audio ufficiale')) score += 45;
  if (title.includes('official video') || title.includes('video ufficiale')) score += 20;
  if (title.includes('lyrics') || title.includes('testo')) score += 10;

  if (title.includes('live') && !queryLower.includes('live')) score -= 45;
  if (title.includes('remix') && !queryLower.includes('remix')) score -= 40;
  if (title.includes('cover') && !queryLower.includes('cover')) score -= 45;
  if (title.includes('karaoke') || title.includes('instrumental') || title.includes('sped up') || title.includes('slowed')) score -= 60;
  if (title.includes('reaction') || title.includes('interview') || title.includes('intervista') || title.includes('teaser') || title.includes('trailer')) score -= 80;

  if (duration >= 60 && duration <= 600) {
    score += 25;
  } else if (duration > 0 && duration < 45) {
    score -= 70;
  } else if (duration > 900) {
    score -= 50;
  }

  return score;
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'musica-backend', status: 'online' });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) {
    return res.status(400).json({ ok: false, error: 'Parametro q mancante' });
  }

  const cacheKey = q.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SEARCH_TTL_MS) {
    return res.json({ ok: true, cached: true, results: cached.results });
  }

  try {
    const raw = await runYtDlp([
      '--dump-single-json',
      '--flat-playlist',
      '--no-warnings',
      '--skip-download',
      `ytsearch12:${q}`
    ]);

    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

    const results = entries
      .filter((item) => item && item.id && item.title)
      .map((item) => {
        const cleanAuthor = String(item.channel || item.uploader || 'Artista')
          .replace(/\s*-\s*Topic$/i, '')
          .trim();

        return {
          id: String(item.id),
          title: String(item.title).trim(),
          author: cleanAuthor,
          duration: Number(item.duration) || 0,
          thumbnail: `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
          score: scoreTrack(item, cacheKey)
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(({ score, ...track }) => track);

    searchCache.set(cacheKey, { ts: Date.now(), results });
    return res.json({ ok: true, cached: false, results });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

async function resolveFromPiped(videoId) {
  for (const baseUrl of PIPED_INSTANCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(`${baseUrl}/streams/${encodeURIComponent(videoId)}`, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      clearTimeout(timer);

      if (!res.ok) continue;
      const json = await res.json();
      const audioStreams = Array.isArray(json.audioStreams) ? json.audioStreams : [];
      if (!audioStreams.length) continue;

      const sorted = [...audioStreams].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      const best = sorted.find((s) => s.url) || sorted[0];
      if (best && best.url) {
        return {
          url: best.url,
          mimeType: best.mimeType || 'audio/mp4',
          title: json.title || '',
          duration: Number(json.duration) || 0
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function resolveFromInvidious(videoId) {
  for (const baseUrl of INVIDIOUS_INSTANCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(`${baseUrl}/api/v1/videos/${encodeURIComponent(videoId)}`, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      clearTimeout(timer);

      if (!res.ok) continue;
      const json = await res.json();
      const adaptive = Array.isArray(json.adaptiveFormats) ? json.adaptiveFormats : [];
      const audioOnly = adaptive.filter((f) =>
        String(f.type || '').startsWith('audio/') && f.url
      );
      if (!audioOnly.length) continue;

      const sorted = [...audioOnly].sort(
        (a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)
      );
      const best = sorted[0];
      const mimeType = String(best.type || 'audio/mp4').split(';')[0].trim();

      return {
        url: best.url,
        mimeType,
        title: json.title || '',
        duration: Number(json.lengthSeconds) || 0
      };
    } catch {
      continue;
    }
  }
  return null;
}

async function resolveAudioUrl(videoId) {
  const cached = streamCache.get(videoId);
  if (cached && Date.now() - cached.ts < STREAM_TTL_MS) {
    return cached.data;
  }

  const pipedData = await resolveFromPiped(videoId);
  if (pipedData) {
    streamCache.set(videoId, { ts: Date.now(), data: pipedData });
    return pipedData;
  }

  const invidiousData = await resolveFromInvidious(videoId);
  if (invidiousData) {
    streamCache.set(videoId, { ts: Date.now(), data: invidiousData });
    return invidiousData;
  }

  const clientAttempts = [
    'youtube:player_client=web_safari',
    'youtube:player_client=mweb',
    'youtube:player_client=ios'
  ];

  let lastError = null;

  for (const extractorArg of clientAttempts) {
    try {
      const raw = await runYtDlp([
        '--dump-single-json',
        '--no-warnings',
        '--no-playlist',
        '--extractor-args',
        extractorArg,
        '-f',
        'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best',
        `https://www.youtube.com/watch?v=${videoId}`
      ]);

      const info = JSON.parse(raw);
      const directUrl = info.url;
      if (!directUrl) {
        throw new Error('URL flusso audio non trovato');
      }

      const data = {
        url: directUrl,
        mimeType: info.ext === 'webm' ? 'audio/webm' : 'audio/mp4',
        title: info.title || '',
        duration: Number(info.duration) || 0
      };

      streamCache.set(videoId, { ts: Date.now(), data });
      return data;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error('Impossibile estrarre il flusso audio da nessuna fonte');
}

app.get('/api/stream/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
    return res.status(400).json({ ok: false, error: 'ID traccia non valido' });
  }

  try {
    const streamData = await resolveAudioUrl(id);
    return res.json({
      ok: true,
      id,
      streamUrl: `/api/proxy/${id}`,
      directUrl: streamData.url,
      mimeType: streamData.mimeType,
      duration: streamData.duration
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/proxy/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
    return res.status(400).end();
  }

  try {
    const streamData = await resolveAudioUrl(id);
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    };

    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    const upstream = await fetch(streamData.url, { headers });

    if (!upstream.ok && upstream.status !== 206) {
      streamCache.delete(id);
      return res.status(upstream.status).end();
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || streamData.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');

    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body) {
      return res.end();
    }

    const reader = upstream.body.getReader();
    req.on('close', () => {
      reader.cancel().catch(() => {});
    });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }

    res.end();
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: err.message });
    } else {
      res.end();
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server avviato sulla porta ${PORT}`);
});
