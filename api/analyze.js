/**
 * Vercel Serverless Function: /api/analyze
 * Proxy seguro para el análisis psicomusicológico que mantiene tu GEMINI_API_KEY
 * oculta en el servidor e incluye límite básico anti-abuso por IP.
 *
 * Variable de entorno requerida en Vercel:
 *   GEMINI_API_KEY = tu clave de Google AI Studio (AIza... o AQ....) o Vertex AI Express (AQ....)
 */

// Límite simple en memoria por instancia activa: máximo 6 análisis cada 10 minutos por IP
const RATE_LIMIT_MAX = 6;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const rateLimitStore = new Map();

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();

  // Limpieza liviana si el mapa crece demasiado
  if (rateLimitStore.size > 500) {
    for (const [k, timestamps] of rateLimitStore.entries()) {
      const active = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (active.length === 0) rateLimitStore.delete(k);
      else rateLimitStore.set(k, active);
    }
  }

  const prev = rateLimitStore.get(ip) || [];
  const recent = prev.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= RATE_LIMIT_MAX) {
    const oldest = recent[0];
    const waitSeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000);
    return { allowed: false, waitMinutes: Math.max(1, Math.ceil(waitSeconds / 60)) };
  }

  recent.push(now);
  rateLimitStore.set(ip, recent);
  return { allowed: true };
}

/**
 * Construye la lista ordenada de endpoints compatibles.
 * Como Google emite claves AQ. tanto para Google AI Studio como para Vertex AI Express,
 * probamos siempre primero el endpoint nativo de Gemini API y, si devuelve 401/403 con
 * una clave AQ., reintentamos automáticamente en Vertex AI Express.
 */
function buildCandidateUrls(rawKey) {
  const key = encodeURIComponent(String(rawKey || '').trim());
  const urls = [
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${key}`
  ];

  if (String(rawKey || '').trim().startsWith('AQ.')) {
    urls.push(
      `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${key}`
    );
  }

  return urls;
}

async function fetchUpstreamWithRetry(url, payload, maxRetries = 2) {
  let attempt = 0;
  let delay = 900;

  while (attempt <= maxRetries) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (response.ok) {
      return { ok: true, status: response.status, data: await response.json() };
    }

    if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
      attempt++;
      continue;
    }

    const errText = await response.text().catch(() => '');
    return { ok: false, status: response.status, errText };
  }
}

function extractSafeErrorReason(errText) {
  try {
    const parsed = JSON.parse(errText);
    const err = parsed?.error || {};
    const status = err.status || '';
    const detailReason = Array.isArray(err.details)
      ? err.details.find((d) => d && d.reason)?.reason
      : '';
    return detailReason || status || '';
  } catch (e) {
    return '';
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-SoundSoul-API', '1');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ backend: true, error: 'Método no permitido. Usá POST.' });
    return;
  }

  // 1. Verificar que exista la clave secreta en las variables de entorno de Vercel
  const apiKey = (process.env.GEMINI_API_KEY || '')
    .trim()
    .replace(/^["']|["']$/g, '');

  if (!apiKey) {
    res.status(500).json({
      backend: true,
      error: 'Falta configurar la variable de entorno GEMINI_API_KEY en el panel de Vercel.'
    });
    return;
  }

  // 2. Control anti-abuso por IP
  const ip = getClientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.allowed) {
    res.status(429).json({
      backend: true,
      error: `Alcanzaste el límite temporal de análisis. Esperá aproximadamente ${limit.waitMinutes} min y volvé a intentar.`
    });
    return;
  }

  // 3. Parsear y validar el cuerpo recibido
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      res.status(400).json({ backend: true, error: 'Formato JSON inválido.' });
      return;
    }
  }

  if (!body || !Array.isArray(body.contents) || body.contents.length === 0) {
    res.status(400).json({ backend: true, error: 'Falta contenido de playlist para analizar.' });
    return;
  }

  // Reenviar únicamente los campos válidos esperados por el modelo
  const sanitizedPayload = {
    contents: body.contents,
    systemInstruction: body.systemInstruction,
    generationConfig: body.generationConfig
  };

  try {
    const candidateUrls = buildCandidateUrls(apiKey);
    let lastResult = null;

    for (let i = 0; i < candidateUrls.length; i++) {
      const result = await fetchUpstreamWithRetry(candidateUrls[i], sanitizedPayload);
      lastResult = result;

      if (result.ok) {
        res.status(200).json(result.data);
        return;
      }

      // Si el primer endpoint devolvió 401/403 y hay un segundo endpoint candidato, probamos el siguiente
      const canFallback =
        (result.status === 401 || result.status === 403) && i < candidateUrls.length - 1;
      if (!canFallback) {
        break;
      }
    }

    if (lastResult?.status === 429) {
      res.status(429).json({
        backend: true,
        error: 'El servicio está recibiendo muchas consultas en este momento. Intentá nuevamente en unos segundos.'
      });
      return;
    }

    if (lastResult?.status === 401 || lastResult?.status === 403) {
      const reason = extractSafeErrorReason(lastResult.errText);
      res.status(500).json({
        backend: true,
        error: `La clave configurada en GEMINI_API_KEY fue rechazada (${lastResult.status}${reason ? ': ' + reason : ''}). Revisá que esté activa o generá una clave nueva en Google AI Studio.`
      });
      return;
    }

    res.status(502).json({
      backend: true,
      error: 'El motor de análisis devolvió un error temporal. Probá nuevamente en unos segundos.'
    });
  } catch (error) {
    res.status(500).json({
      backend: true,
      error: 'Ocurrió un error interno al procesar el estudio. Volvé a intentar.'
    });
  }
};
