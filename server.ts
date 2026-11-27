import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_SEARCH_KEYS,
  UpstreamFetchError,
  buildPostedSearchUrl,
  clearSessionCookies,
  fetchPostedTenders,
  fetchTenderDetail,
  hasConfiguredCookie,
  resolveSafeGoszakupkiUrl,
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
    res.json({ ok: true, hasCookie: hasConfiguredCookie() });
  });

  app.post('/api/session', (req, res) => {
    const body = req.body as { cookie?: unknown } | undefined;
    const rawCookie = typeof body?.cookie === 'string' ? body.cookie.trim() : '';
    if (!rawCookie) {
      res.status(400).json({ error: 'Передайте строку Cookie (например PHPSESSID=...)' });
      return;
    }
    setManualSessionCookie(rawCookie);
    res.json({ ok: true });
  });

  app.delete('/api/session', (_req, res) => {
    clearSessionCookies();
    res.json({ ok: true });
  });

  app.get('/api/tenders', async (req, res) => {
    const searchParams = extractSearchParams(req.query);
    const requestUrl = buildPostedSearchUrl(searchParams);

    try {
      const data = await fetchPostedTenders(searchParams);
      res.json(data);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Не удалось загрузить данные с goszakupki.by';
      const code = err instanceof UpstreamFetchError ? err.code : 'UNKNOWN_ERROR';
      const details = err instanceof UpstreamFetchError ? err.details : String(err);
      res.status(502).json({
        error: message,
        code,
        details,
        requestUrl,
      });
    }
  });

  app.get('/api/tender', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const safeUrl = resolveSafeGoszakupkiUrl(rawUrl);

    if (!safeUrl) {
      res.status(400).json({
        error: 'Некорректная ссылка: укажите адрес на goszakupki.by',
        code: 'INVALID_URL',
      });
      return;
    }

    try {
      const detail = await fetchTenderDetail(safeUrl);
      res.json(detail);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Не удалось загрузить карточку тендера';
      const code = err instanceof UpstreamFetchError ? err.code : 'UNKNOWN_ERROR';
      const details = err instanceof UpstreamFetchError ? err.details : String(err);
      res.status(502).json({
        error: message,
        code,
        details,
        url: safeUrl,
      });
    }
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
