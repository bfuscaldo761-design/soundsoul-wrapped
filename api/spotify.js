/**
 * Vercel Serverless Function: /api/spotify
 * Lee metadatos (título y portada) y las canciones reales de una playlist pública
 * de Spotify desde el servidor, evitando bloqueos CORS del navegador.
 *
 * Uso: GET /api/spotify?id=<PLAYLIST_ID>
 */

function extractPlaylistId(raw) {
  const str = String(raw || '').trim();
  if (/^[a-zA-Z0-9]{10,40}$/.test(str)) return str;

  const urlMatch = str.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/([a-zA-Z0-9]+)/i);
  if (urlMatch) return urlMatch[1];

  const uriMatch = str.match(/spotify:playlist:([a-zA-Z0-9]+)/i);
  if (uriMatch) return uriMatch[1];

  return null;
}

function findTrackListInNextData(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 12) return null;
  if (Array.isArray(obj.trackList) && obj.trackList.length > 0) {
    return obj.trackList;
  }
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val && typeof val === 'object') {
      const found = findTrackListInNextData(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function deduplicateTracks(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const title = String(item.title || '').replace(/\u00a0/g, ' ').trim();
    const artist = String(item.artist || '').replace(/\u00a0/g, ' ').trim();
    if (!title) continue;
    const key = `${title.toLowerCase()}||${artist.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ title, artist });
    }
  }
  return out;
}

function parseTracksFromEmbedHtml(html) {
  if (!html) return [];
  const match = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match || !match[1]) return [];

  try {
    const data = JSON.parse(match[1]);
    const trackList =
      data?.props?.pageProps?.state?.data?.entity?.trackList ||
      findTrackListInNextData(data);

    if (!Array.isArray(trackList) || trackList.length === 0) return [];

    const tracks = trackList.map((item) => {
      const title = String(item.title || item.name || '').replace(/\u00a0/g, ' ').trim();
      let artist = '';
      if (typeof item.subtitle === 'string') {
        artist = item.subtitle.replace(/\u00a0/g, ' ').trim();
      } else if (Array.isArray(item.artists)) {
        artist = item.artists.map((a) => a.name || a).filter(Boolean).join(', ');
      }
      return { title, artist };
    });

    return deduplicateTracks(tracks);
  } catch (err) {
    return [];
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-SoundSoul-API', '1');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'GET') {
    res.status(405).json({ backend: true, error: 'Método no permitido. Usá GET.' });
    return;
  }

  const playlistId = extractPlaylistId(req.query?.id || req.query?.url);
  if (!playlistId) {
    res.status(400).json({ backend: true, error: 'ID o URL de playlist de Spotify inválida.' });
    return;
  }

  const cleanUrl = `https://open.spotify.com/playlist/${playlistId}`;
  const embedUrl = `https://open.spotify.com/embed/playlist/${playlistId}`;

  const browserHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
  };

  let title = 'Playlist de Spotify';
  let coverUrl = '';
  let provider = 'Spotify';
  let tracks = [];

  try {
    const [oembedResult, embedResult] = await Promise.allSettled([
      fetchWithTimeout(`https://open.spotify.com/oembed?url=${encodeURIComponent(cleanUrl)}`, {}, 6000),
      fetchWithTimeout(embedUrl, { headers: browserHeaders }, 7500)
    ]);

    if (oembedResult.status === 'fulfilled' && oembedResult.value.ok) {
      const meta = await oembedResult.value.json().catch(() => null);
      if (meta) {
        title = meta.title || title;
        coverUrl = meta.thumbnail_url || '';
        provider = meta.provider_name || provider;
      }
    }

    if (embedResult.status === 'fulfilled' && embedResult.value.ok) {
      const html = await embedResult.value.text();
      tracks = parseTracksFromEmbedHtml(html);

      // Respaldo de título si oEmbed no respondió
      if (title === 'Playlist de Spotify') {
        const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1]) {
          title = titleMatch[1].replace(/\s*[-|]\s*playlist.*$/i, '').trim() || title;
        }
      }
    }

    // Cachear respuestas con canciones durante 5 minutos en el borde de Vercel
    if (tracks.length > 0) {
      res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.status(200).json({
      backend: true,
      playlistId,
      title,
      coverUrl,
      provider,
      tracks,
      totalDetected: tracks.length
    });
  } catch (error) {
    res.status(502).json({
      backend: true,
      error: 'No se pudo consultar Spotify desde el servidor en este momento.'
    });
  }
};