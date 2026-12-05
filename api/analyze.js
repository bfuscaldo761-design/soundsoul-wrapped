/**
 * Vercel Serverless Function: /api/analyze
 * Proxy seguro para el análisis psicomusicológico que mantiene tu GEMINI_API_KEY
 * oculta en el servidor, usa el encabezado oficial x-goog-api-key y aplica un
 * límite básico anti-abuso por IP.
 *
 * Variable de entorno requerida en Vercel:
 *   GEMINI_API_KEY = tu clave de Google AI Studio (formato AQ.... o AIza...)
 */

// Límite simple en memoria por instancia activa: máximo 6 análisis cada 10 minutos por IP
const RATE_LIMIT_MAX = 6;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const rateLimitStore = new Map();

// Modelos gratuitos vigentes en Google AI Studio (en orden de prioridad y velocidad)
const MODEL_CANDIDATES = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash'
];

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
 * Limpia generationConfig eliminando parámetros de muestreo deprecados
 * (temperature, topP, topK) en los modelos Gemini 3.5+ / 3.8+, preservando
 * la salida JSON estructurada.
 */
function sanitizeGenerationConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object') return undefined;
  const clean = {};
  if (rawConfig.responseMimeType) clean.responseMimeType = rawConfig.responseMimeType;
  if (rawConfig.responseSchema) clean.responseSchema = rawConfig.responseSchema;
  clean.maxOutputTokens = typeof rawConfig.maxOutputTokens === 'number' ? rawConfig.maxOutputTokens : 8192;
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * Realiza la solicitud al endpoint nativo de Google AI Studio usando el
 * encabezado oficial x-goog-api-key con timeout corto para evitar el límite
 * de 10s de Vercel Hobby.
 */
async function callGeminiModel(model, apiKey, payload, timeoutMs = 6500) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (response.ok) {
      return { ok: true, status: response.status, data: await response.json() };
    }

    const errText = await response.text().catch(() => '');
    return { ok: false, status: response.status, errText };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, status: 504, errText: '{"error":{"message":"Tiempo de espera agotado en el modelo"}}' };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extrae el motivo real devuelto por Google AI Studio de forma segura
 * (sin exponer nunca la clave).
 */
function extractSafeGoogleError(errText, apiKey) {
  try {
    const parsed = JSON.parse(errText);
    const err = parsed?.error || {};
    const status = err.status || '';
    const detailReason = Array.isArray(err.details)
      ? err.details.find((d) => d && d.reason)?.reason
      : '';
    let message = String(err.message || '').trim();
    if (apiKey && message.includes(apiKey)) {
      message = message.replaceAll(apiKey, '[REDACTED]');
    }
    if (message.length > 180) {
      message = `${message.slice(0, 177)}...`;
    }
    return {
      code: detailReason || status || '',
      message
    };
  } catch (e) {
    return { code: '', message: '' };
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

  // Reenviar únicamente los campos válidos esperados por los modelos actuales
  const sanitizedPayload = {
    contents: body.contents,
    systemInstruction: body.systemInstruction
  };

  const cleanGenConfig = sanitizeGenerationConfig(body.generationConfig);
  if (cleanGenConfig) {
    sanitizedPayload.generationConfig = cleanGenConfig;
  }

  try {
    let lastResult = null;

    for (let i = 0; i < MODEL_CANDIDATES.length; i++) {
      const model = MODEL_CANDIDATES[i];
      const result = await callGeminiModel(model, apiKey, sanitizedPayload);
      lastResult = result;

      if (result.ok) {
        res.status(200).json(result.data);
        return;
      }

      // Si el modelo actual no está disponible, tardó demasiado o está saturado, probar el siguiente modelo gratuito
      const shouldTryNextModel =
        (result.status === 404 || result.status === 429 || result.status === 504 || result.status >= 500) &&
        i < MODEL_CANDIDATES.length - 1;

      if (!shouldTryNextModel) {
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

    const detail = extractSafeGoogleError(lastResult?.errText || '', apiKey);

    if (lastResult?.status === 401 || lastResult?.status === 403) {
      res.status(500).json({
        backend: true,
        error: `Google rechazó la clave (${lastResult.status}${detail.code ? ': ' + detail.code : ''})${detail.message ? ' — ' + detail.message : ''}`
      });
      return;
    }

    res.status(502).json({
      backend: true,
      error: `Error del motor (${lastResult?.status || '502'}${detail.code ? ': ' + detail.code : ''})${detail.message ? ' — ' + detail.message : ''}`
    });
  } catch (error) {
    res.status(500).json({
      backend: true,
      error: 'Ocurrió un error interno al procesar el estudio. Volvé a intentar.'
    });
  }
};
