import config from '../netlify/functions/config.js';
import ocr, { config as ocrConfig } from '../netlify/functions/ocr.js';
import summaryCompose, { config as summaryComposeConfig } from '../netlify/functions/summary-compose.js';
import summaryConfig from '../netlify/functions/summary-config.js';
import summaryEvidence, { config as summaryEvidenceConfig } from '../netlify/functions/summary-evidence.js';
import summaryExplain, { config as summaryExplainConfig } from '../netlify/functions/summary-explain.js';
import summaryOcr, { config as summaryOcrConfig } from '../netlify/functions/summary-ocr.js';
import translatePlainText, { config as translatePlainTextConfig } from '../netlify/functions/translate-plain-text.js';
import translateText, { config as translateTextConfig } from '../netlify/functions/translate-text.js';
import { json } from '../netlify/functions/_shared/http.js';
import { checkRateLimit, type RateLimit } from '../netlify/functions/_shared/rate-limit.js';

type Route = {
  method: 'GET' | 'POST';
  handle: (request: Request) => Promise<Response>;
  // Same limits that netlify.toml deployments get from each function's config.
  limit?: RateLimit;
};

const routes = new Map<string, Route>([
  ['/api/config', { method: 'GET', handle: config }],
  ['/api/ocr', { method: 'POST', handle: ocr, limit: ocrConfig.rateLimit }],
  ['/api/summary-compose', { method: 'POST', handle: summaryCompose, limit: summaryComposeConfig.rateLimit }],
  ['/api/summary-config', { method: 'GET', handle: summaryConfig }],
  ['/api/summary-evidence', { method: 'POST', handle: summaryEvidence, limit: summaryEvidenceConfig.rateLimit }],
  ['/api/summary-explain', { method: 'POST', handle: summaryExplain, limit: summaryExplainConfig.rateLimit }],
  ['/api/summary-ocr', { method: 'POST', handle: summaryOcr, limit: summaryOcrConfig.rateLimit }],
  ['/api/translate-plain-text', { method: 'POST', handle: translatePlainText, limit: translatePlainTextConfig.rateLimit }],
  ['/api/translate-text', { method: 'POST', handle: translateText, limit: translateTextConfig.rateLimit }],
]);

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    const route = routes.get(url.pathname);
    if (!route) return json({ error: 'Rota não encontrada.' }, 404);
    if (request.method !== route.method) {
      const response = json({ error: 'Método não permitido.' }, 405);
      response.headers.set('Allow', route.method);
      return response;
    }

    if (route.limit) {
      const result = await checkRateLimit(url.pathname, request, route.limit);
      if (!result.allowed) {
        const response = json({ error: 'Muitas solicitações em pouco tempo. Aguarde um pouco antes de continuar.',
          retryable: true, retryAfterMs: result.retryAfterSeconds * 1_000 }, 429);
        response.headers.set('Retry-After', String(result.retryAfterSeconds));
        return response;
      }
    }

    // The Vercel proxy can pass an HTTP URL for a public HTTPS request.
    // Keep the public host and preserve the stream and cancellation signal.
    if (url.protocol === 'http:' && request.headers.get('x-forwarded-proto') === 'https') {
      url.protocol = 'https:';
      request = new Request(url, request);
    }
    return route.handle(request);
  },
};
