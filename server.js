const express = require('express');
const cors = require('cors');
const fs = require('fs');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const COOKIES_PATH = '/etc/secrets/cookies.txt';

app.use(cors({ origin: '*' }));
app.use(express.json());

const searchCache = new Map();
const streamCache = new Map();
const SEARCH_TTL_MS = 10 * 60 * 1000;
const STREAM_TTL_MS = 20 * 60 * 1000;

function hasCookiesFile() {
  try {
    return fs.existsSync(COOKIES_PATH) && fs.statSync(COOKIES_PATH).size > 0;
  } catch {
    return false;
  }
}

function withCookieArgs(args) {
  if (hasCookiesFile()) {
    return ['--cookies', COOKIES_PATH, ...args];
  }
  return args;
}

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

function scoreTrack(entry, queryLower, source) {
  const title = (entry.title || '').toLowerCase();
  const channel = (entry.channel || entry.uploader || '').toLowerCase();
  const duration = Number(entry.duration) || 0;

  let score = source === 'yt' ? 15 : 0;

  if (channel.endsWith(' - topic')) score += 60;
  if (title.includes('official audio') || title.includes('audio ufficiale')) score += 45;
  if (title.includes('official video') || title.includes('video ufficiale')) score += 20;
  if (title.includes('lyrics') || title.includes('testo')) score += 10;

  if (title.includes('live') && !queryLower.includes('live')) score -= 45;
  if (title.includes('remix') && !queryLower.includes('remix')) score -= 35;
  if (title.includes('cover') && !queryLower.includes('cover')) score -= 45;
  if (title.includes('karaoke') || title.includes('instrumental') || title.includes('sped up') || title.includes('slowed')) score -= 60;
  if (title.includes('snippet') || title.includes('preview') || title.includes('teaser') || title.includes('reaction') || title.includes('intervista')) score -= 85;

  if (duration >= 60 && duration <= 600) {
    score += 30;
  } else if (duration > 0 && duration < 45) {
    score -= 80;
  } else if (duration > 900) {
    score -= 50;
  }

  return score;
}

async function searchSoundCloud(q) {
  try {
    const raw = await runYtDlp([
      '--dump-single-json',
      '--flat-playlist',
      '--no-warnings',
      '--skip-download',
      `scsearch12:${q}`
    ]);
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

    return entries
      .filter((item) => item && (item.url || item.webpage_url) && item.title)
      .map((item) => {
        const trackUrl = String(item.webpage_url || item.url);
        const encodedId = Buffer.from(trackUrl, 'utf8').toString('base64url');
        const thumb =
          item.thumbnail ||
          (Array.isArray(item.thumbnails) && item.thumbnails.length
            ? item.thumbnails[item.thumbnails.length - 1].url
            : '');

        return {
          id: encodedId,
          source: 'sc',
          title: String(item.title).trim(),
          author: String(item.uploader || item.channel || 'Artista').trim(),
          duration: Number(item.duration) || 0,
          thumbnail: thumb,
          score: scoreTrack(item, q.toLowerCase(), 'sc')
        };
      });
  } catch {
    return [];
  }
}

async function searchYouTube(q) {
  if (!hasCookiesFile()) return [];
  try {
    const raw = await runYtDlp(
      withCookieArgs([
        '--dump-single-json',
        '--flat-playlist',
        '--no-warnings',
        '--skip-download',
        `ytsearch10:${q}`
      ])
    );
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

    return entries
      .filter((item) => item && item.id && item.title)
      .map((item) => ({
        id: String(item.id),
        source: 'yt',
        title: String(item.title).trim(),
        author: String(item.channel || item.uploader || 'Artista')
          .replace(/\s*-\s*Topic$/i, '')
          .trim(),
        duration: Number(item.duration) || 0,
        thumbnail: `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
        score: scoreTrack(item, q.toLowerCase(), 'yt')
      }));
  } catch {
    return [];
  }
}

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'musica-backend',
    status: 'online',
    sources: hasCookiesFile() ? ['soundcloud', 'youtube'] : ['soundcloud']
  });
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    youtubeCookies: hasCookiesFile()
  });
});

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) {
    return res.status(400).json({ ok: false, error: 'Parametro q mancante' });
  }

  const cacheKey = `${hasCookiesFile() ? 'all' : 'sc'}:${q.toLowerCase()}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SEARCH_TTL_MS) {
    return res.json({ ok: true, cached: true, results: cached.results });
  }

  const [ytResults, scResults] = await Promise.all([
    searchYouTube(q),
    searchSoundCloud(q)
  ]);

  const combined = [...ytResults, ...scResults]
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map(({ score, ...track }) => track);

  if (!combined.length) {
    return res.status(404).json({ ok: false, error: 'Nessun brano trovato' });
  }

  searchCache.set(cacheKey, { ts: Date.now(), results: combined });
  return res.json({ ok: true, cached: false, results: combined });
});

function decodeTrackTarget(id) {
  if (/^[a-zA-Z0-9_-]{6,20}$/.test(id)) {
    return { url: `https://www.youtube.com/watch?v=${id}`, isYouTube: true };
  }
  try {
    const decoded = Buffer.from(id, 'base64url').toString('utf8');
    if (decoded.startsWith('https://')) {
      return { url: decoded, isYouTube: false };
    }
  } catch {}
  return null;
}

async function extractDirectStream(targetUrl, isYouTube) {
  const baseArgs = [
    '--dump-single-json',
    '--no-warnings',
    '--no-playlist',
    '-f',
    isYouTube
      ? 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best'
      : 'bestaudio[protocol^=http]/bestaudio/best',
    targetUrl
  ];

  const args = isYouTube ? withCookieArgs(baseArgs) : baseArgs;
  const raw = await runYtDlp(args);
  const info = JSON.parse(raw);

  const formats = Array.isArray(info.formats) ? info.formats : [];
  const validAudio = formats
    .filter(
      (f) =>
        f &&
        f.url &&
        !String(f.protocol || '').includes('m3u8') &&
        String(f.protocol || '').startsWith('http') &&
        f.acodec !== 'none'
    )
    .sort((a, b) => (Number(b.abr) || 0) - (Number(a.abr) || 0));

  const chosen = validAudio[0];
  const directUrl = chosen ? chosen.url : info.url;

  if (!directUrl) {
    throw new Error('Flusso audio diretto non trovato');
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

  return {
    url: directUrl,
    mimeType,
    title: info.title || '',
    duration: Number(info.duration) || 0
  };
}

async function resolveAudioUrl(id, fallbackTitle = '') {
  const cached = streamCache.get(id);
  if (cached && Date.now() - cached.ts < STREAM_TTL_MS) {
    return cached.data;
  }

  const target = decodeTrackTarget(id);
  if (!target) {
    throw new Error('ID traccia non valido');
  }

  try {
    const data = await extractDirectStream(target.url, target.isYouTube);
    streamCache.set(id, { ts: Date.now(), data });
    return data;
  } catch (primaryErr) {
    if (fallbackTitle) {
      const altCandidates = [
        ...(await searchYouTube(fallbackTitle)),
        ...(await searchSoundCloud(fallbackTitle))
      ].filter((item) => item.id !== id);

      for (const alt of altCandidates.slice(0, 4)) {
        try {
          const altTarget = decodeTrackTarget(alt.id);
          if (!altTarget) continue;
          const data = await extractDirectStream(altTarget.url, altTarget.isYouTube);
          streamCache.set(id, { ts: Date.now(), data });
          return data;
        } catch {
          continue;
        }
      }
    }
    throw primaryErr;
  }
}

app.get('/api/stream/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  const titleHint = String(req.query.title || '').trim();

  if (!id || id.length > 300) {
    return res.status(400).json({ ok: false, error: 'ID traccia non valido' });
  }

  try {
    const streamData = await resolveAudioUrl(id, titleHint);
    const querySuffix = titleHint ? `?title=${encodeURIComponent(titleHint)}` : '';
    return res.json({
      ok: true,
      id,
      streamUrl: `/api/proxy/${encodeURIComponent(id)}${querySuffix}`,
      directUrl: streamData.url,
      mimeType: streamData.mimeType,
      duration: streamData.duration
    });
  } catch (err) {
    const msg = String(err.message || '');
    const isDrm = msg.includes('DRM protected');
    return res.status(isDrm ? 422 : 500).json({
      ok: false,
      drm: isDrm,
      error: isDrm ? 'Traccia protetta da DRM, passo alla successiva' : msg
    });
  }
});

app.get('/api/proxy/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  const titleHint = String(req.query.title || '').trim();

  if (!id || id.length > 300) {
    return res.status(400).end();
  }

  try {
    const streamData = await resolveAudioUrl(id, titleHint);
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
