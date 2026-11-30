import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { isBrowserFetchAvailable } from './server/browserFetch.ts';
import {
  ALLOWED_SEARCH_KEYS,
  UpstreamFetchError,
  assertHtmlIsValidTenderPage,
  buildSearchUrl,
  clearSessionCookies,
  fetchPostedTenders,
  fetchTenderDetail,
  hasConfiguredCookie,
  normalizePlatform,
  parsePostedTendersHtml,
  parseTenderDetailHtml,
  resolveSafePlatformUrl,
  setManualSessionCookie,
} from './server/goszakupki.ts';
import type { TenderSearchParams } from './src/types/tender.ts';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

function extractSearchParams(query: express.Request['query']): TenderSearchParams {
  const params: TenderSearchParams = {};
  for (const key of ALLOWED_SEARCH_KEYS) {
    const val = query[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      params[key] = val.trim().slice(0, 200);
    }
  }
  return params;
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      browserAvailable: isBrowserFetchAvailable(),
      cookies: {
        goszakupki: hasConfiguredCookie('goszakupki'),
        icetrade: hasConfiguredCookie('icetrade'),
        gias: hasConfiguredCookie('gias'),
        ahstep: hasConfiguredCookie('ahstep'),
      },
    });
  });

  app.post('/api/session', (req, res) => {
    const body = req.body as { cookie?: unknown; platform?: unknown; userAgent?: unknown } | undefined;
    const platform = normalizePlatform(body?.platform);
    const rawCookie = typeof body?.cookie === 'string' ? body.cookie.trim() : '';
    const clientUa =
      typeof body?.userAgent === 'string' && body.userAgent.trim()
        ? body.userAgent.trim()
        : req.get('user-agent') || undefined;
    if (!rawCookie) {
      res.status(400).json({ error: 'Передайте строку Cookie (например PHPSESSID=...)' });
      return;
    }
    setManualSessionCookie(rawCookie, platform, clientUa);
    res.json({ ok: true, platform });
  });

  app.delete('/api/session', (req, res) => {
    const platform = req.query.platform ? normalizePlatform(req.query.platform) : undefined;
    clearSessionCookies(platform);
    res.json({ ok: true });
  });

  app.get('/api/tenders', async (req, res) => {
    const platform = normalizePlatform(req.query.platform);
    const searchParams = extractSearchParams(req.query);
    const requestUrl = buildSearchUrl(platform, searchParams);
    const clientUa = req.get('user-agent') || undefined;

    try {
      const data = await fetchPostedTenders(searchParams, platform, clientUa);
      res.json(data);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Не удалось загрузить данные с площадки';
      const code = err instanceof UpstreamFetchError ? err.code : 'UNKNOWN_ERROR';
      const details = err instanceof UpstreamFetchError ? err.details : String(err);
      res.status(502).json({
        platform,
        error: message,
        code,
        details,
        requestUrl,
      });
    }
  });

  app.get('/api/tender', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const requestedPlatform = req.query.platform ? normalizePlatform(req.query.platform) : undefined;
    const resolved = resolveSafePlatformUrl(rawUrl, requestedPlatform);
    const clientUa = req.get('user-agent') || undefined;

    if (!resolved) {
      res.status(400).json({
        error: 'Некорректная ссылка: укажите адрес на goszakupki.by, icetrade.by, gias.by или ahstep.ru',
        code: 'INVALID_URL',
      });
      return;
    }

    try {
      const detail = await fetchTenderDetail(resolved.url, resolved.platform, clientUa);
      res.json(detail);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Не удалось загрузить карточку тендера';
      const code = err instanceof UpstreamFetchError ? err.code : 'UNKNOWN_ERROR';
      const details = err instanceof UpstreamFetchError ? err.details : String(err);
      res.status(502).json({
        platform: resolved.platform,
        error: message,
        code,
        details,
        url: resolved.url,
      });
    }
  });

  const htmlJsonParser = express.json({ limit: '4mb' });

  app.post('/api/tenders/parse-html', htmlJsonParser, (req, res) => {
    const body = req.body as
      | { platform?: unknown; html?: unknown; requestUrl?: unknown }
      | undefined;
    const platform = normalizePlatform(body?.platform);
    const html = typeof body?.html === 'string' ? body.html : '';
    const rawUrl = typeof body?.requestUrl === 'string' ? body.requestUrl : '';
    const resolved = rawUrl
      ? resolveSafePlatformUrl(rawUrl, platform)
      : { url: buildSearchUrl(platform, {}), platform };

    if (!html.trim()) {
      res.status(400).json({ error: 'Передайте HTML-код страницы со списком тендеров' });
      return;
    }

    const validationError = assertHtmlIsValidTenderPage(html, platform);
    if (validationError) {
      res.status(400).json({ error: validationError, code: 'INVALID_IMPORTED_HTML' });
      return;
    }

    const safeUrl = resolved?.url || buildSearchUrl(platform, {});
    const parsed = parsePostedTendersHtml(html, safeUrl, safeUrl, platform);
    res.json(parsed);
  });

  app.post('/api/tender/parse-html', htmlJsonParser, (req, res) => {
    const body = req.body as { platform?: unknown; html?: unknown; url?: unknown } | undefined;
    const platform = normalizePlatform(body?.platform);
    const html = typeof body?.html === 'string' ? body.html : '';
    const rawUrl = typeof body?.url === 'string' ? body.url : '';
    const resolved = resolveSafePlatformUrl(rawUrl, platform);

    if (!resolved) {
      res.status(400).json({
        error: 'Некорректная ссылка карточки тендера',
        code: 'INVALID_URL',
      });
      return;
    }

    if (!html.trim()) {
      res.status(400).json({ error: 'Передайте HTML-код карточки тендера' });
      return;
    }

    const validationError = assertHtmlIsValidTenderPage(html, platform);
    if (validationError) {
      res.status(400).json({ error: validationError, code: 'INVALID_IMPORTED_HTML' });
      return;
    }

    const detail = parseTenderDetailHtml(html, resolved.url, resolved.platform);
    res.json(detail);
  });

  if (IS_PROD) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found. Run npm run build first.');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
