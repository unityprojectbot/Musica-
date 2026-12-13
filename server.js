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
  const duration = Number(entry.duration) || 0;

  let score = 0;

  if (title.includes('official') || title.includes('ufficiale')) score += 30;
  if (title.includes('live') && !queryLower.includes('live')) score -= 45;
  if (title.includes('remix') && !queryLower.includes('remix')) score -= 35;
  if (title.includes('cover') && !queryLower.includes('cover')) score -= 45;
  if (title.includes('karaoke') || title.includes('instrumental') || title.includes('sped up') || title.includes('slowed')) score -= 60;
  if (title.includes('snippet') || title.includes('preview') || title.includes('teaser')) score -= 80;

  if (duration >= 60 && duration <= 600) {
    score += 35;
  } else if (duration > 0 && duration < 45) {
    score -= 80;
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

  const cacheKey = `sc:${q.toLowerCase()}`;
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
      `scsearch15:${q}`
    ]);

    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

    const results = entries
      .filter((item) => item && (item.url || item.webpage_url) && item.title)
      .map((item) => {
        const trackUrl = String(item.webpage_url || item.url);
        const encodedId = Buffer.from(trackUrl, 'utf8').toString('base64url');
        const author = String(item.uploader || item.channel || 'Artista').trim();
        const thumb =
          item.thumbnail ||
          (Array.isArray(item.thumbnails) && item.thumbnails.length
            ? item.thumbnails[item.thumbnails.length - 1].url
            : '');

        return {
          id: encodedId,
          title: String(item.title).trim(),
          author,
          duration: Number(item.duration) || 0,
          thumbnail: thumb,
          score: scoreTrack(item, q.toLowerCase())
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

function decodeTrackTarget(id) {
  if (/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return `https://www.youtube.com/watch?v=${id}`;
  }
  try {
    const decoded = Buffer.from(id, 'base64url').toString('utf8');
    if (decoded.startsWith('https://')) {
      return decoded;
    }
  } catch {}
  return null;
}

async function resolveAudioUrl(id) {
  const cached = streamCache.get(id);
  if (cached && Date.now() - cached.ts < STREAM_TTL_MS) {
    return cached.data;
  }

  const targetUrl = decodeTrackTarget(id);
  if (!targetUrl) {
    throw new Error('ID traccia non valido');
  }

  const raw = await runYtDlp([
    '--dump-single-json',
    '--no-warnings',
    '--no-playlist',
    '-f',
    'bestaudio[protocol^=http]/bestaudio/best',
    targetUrl
  ]);

  const info = JSON.parse(raw);
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const httpAudio = formats
    .filter(
      (f) =>
        f &&
        f.url &&
        !String(f.protocol || '').includes('m3u8') &&
        String(f.protocol || '').startsWith('http') &&
        f.acodec !== 'none'
    )
    .sort((a, b) => (Number(b.abr) || 0) - (Number(a.abr) || 0));

  const chosen = httpAudio[0];
  const directUrl = chosen ? chosen.url : info.url;

  if (!directUrl) {
    throw new Error('Flusso audio diretto non disponibile per questa traccia');
  }

  const ext = (chosen && chosen.ext) || info.ext || 'mp3';
  const mimeType =
    ext === 'm4a' || ext === 'mp4'
      ? 'audio/mp4'
      : ext === 'webm'
      ? 'audio/webm'
      : ext === 'ogg' || ext === 'opus'
      ? 'audio/ogg'
      : 'audio/mpeg';

  const data = {
    url: directUrl,
    mimeType,
    title: info.title || '',
    duration: Number(info.duration) || 0
  };

  streamCache.set(id, { ts: Date.now(), data });
  return data;
}

app.get('/api/stream/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || id.length > 300) {
    return res.status(400).json({ ok: false, error: 'ID traccia non valido' });
  }

  try {
    const streamData = await resolveAudioUrl(id);
    return res.json({
      ok: true,
      id,
      streamUrl: `/api/proxy/${encodeURIComponent(id)}`,
      directUrl: streamData.url,
      mimeType: streamData.mimeType,
      duration: streamData.duration
    });
  } catch (err) {
    const msg = String(err.message || '');
    if (msg.includes('DRM protected')) {
      return res.status(422).json({
        ok: false,
        drm: true,
        error: 'Traccia protetta da DRM, prova un altro risultato dalla lista'
      });
    }
    return res.status(500).json({ ok: false, error: msg });
  }
});

app.get('/api/proxy/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || id.length > 300) {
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
