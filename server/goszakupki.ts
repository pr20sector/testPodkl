import * as cheerio from 'cheerio';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import type {
  TenderColumn,
  TenderDetail,
  TenderDetailField,
  TenderDocument,
  TenderLot,
  TenderSearchParams,
  TenderSummary,
  TendersDebugInfo,
  TendersResponse,
} from '../src/types/tender.ts';

const GOSZAKUPKI_ORIGIN = 'https://goszakupki.by';
const POSTED_URL = `${GOSZAKUPKI_ORIGIN}/tenders/posted`;
const MAX_ITEMS = 20;
const FETCH_TIMEOUT_MS = 15000;

interface TlsWithCaApi {
  getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[];
  setDefaultCACertificates?: (certs: string[]) => void;
}

function buildTrustedCaList(extraPems: string[] = []): string[] {
  const tlsApi = tls as typeof tls & TlsWithCaApi;
  const certs = new Set<string>();

  if (typeof tlsApi.getCACertificates === 'function') {
    for (const c of tlsApi.getCACertificates('default')) {
      certs.add(c);
    }
    try {
      for (const c of tlsApi.getCACertificates('system')) {
        certs.add(c);
      }
    } catch {
      // System CA store may be unavailable on some platforms
    }
    try {
      for (const c of tlsApi.getCACertificates('extra')) {
        certs.add(c);
      }
    } catch {
      // Ignore if extra CA is unset
    }
  } else {
    for (const c of tls.rootCertificates) {
      certs.add(c);
    }
  }

  const candidateCaFiles = [
    process.env.GOSZAKUPKI_CA_FILE,
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/cert.pem',
  ];

  for (const filePath of candidateCaFiles) {
    if (filePath && fs.existsSync(filePath)) {
      try {
        const content = fs.readFileSync(filePath, 'utf8');
        if (content.includes('BEGIN CERTIFICATE')) {
          certs.add(content);
        }
      } catch {
        // Ignore unreadable CA bundle path
      }
    }
  }

  for (const pem of extraPems) {
    if (pem.includes('BEGIN CERTIFICATE')) {
      certs.add(pem);
    }
  }

  return Array.from(certs);
}

// Enable OS/system CA store globally for Node.js (equivalent to --use-system-ca)
try {
  const tlsApi = tls as typeof tls & TlsWithCaApi;
  if (typeof tlsApi.setDefaultCACertificates === 'function') {
    tlsApi.setDefaultCACertificates(buildTrustedCaList());
  }
} catch {
  // Fallback to per-request CA list in https.request
}

const cachedIntermediatePems: string[] = [];

export const ALLOWED_SEARCH_KEYS: ReadonlyArray<keyof TenderSearchParams> = [
  'num',
  'iceGiasNum',
  'text',
  'unp',
  'customer_text',
  'unpParticipant',
  'participant_text',
  'price_from',
  'price_to',
  'created_from',
  'created_to',
  'request_end_from',
  'request_end_to',
  'auction_date_from',
  'auction_date_to',
  'industry',
  'type',
  'status',
  'region',
  'appeal',
  'funds',
];

const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'ru-RU,ru;q=0.9,be;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
  Referer: 'https://goszakupki.by/',
  'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
  'Cache-Control': 'no-cache',
};

const sessionCookieJar = new Map<string, string>();
let warmedUp = false;

function parseCookieHeaderIntoJar(rawCookie: string, jar: Map<string, string>): void {
  const sanitized = rawCookie.replace(/[\r\n]/g, '').trim();
  if (!sanitized) {
    return;
  }
  for (const part of sanitized.split(';')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const name = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (name && !/[\x00-\x1f\x7f]/.test(name) && !/[\x00-\x1f\x7f]/.test(value)) {
        jar.set(name, value);
      }
    }
  }
}

if (process.env.GOSZAKUPKI_COOKIE) {
  parseCookieHeaderIntoJar(process.env.GOSZAKUPKI_COOKIE, sessionCookieJar);
  warmedUp = true;
}

export function setManualSessionCookie(rawCookie: string): void {
  sessionCookieJar.clear();
  parseCookieHeaderIntoJar(rawCookie, sessionCookieJar);
  warmedUp = true;
}

export function clearSessionCookies(): void {
  sessionCookieJar.clear();
  if (process.env.GOSZAKUPKI_COOKIE) {
    parseCookieHeaderIntoJar(process.env.GOSZAKUPKI_COOKIE, sessionCookieJar);
    warmedUp = true;
  } else {
    warmedUp = false;
  }
}

export function hasConfiguredCookie(): boolean {
  return sessionCookieJar.size > 0;
}

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function resolveSafeGoszakupkiUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed, GOSZAKUPKI_ORIGIN);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.hostname !== 'goszakupki.by' && parsed.hostname !== 'www.goszakupki.by') {
      return null;
    }
    if (parsed.port && parsed.port !== '443' && parsed.port !== '80') {
      return null;
    }
    parsed.protocol = 'https:';
    parsed.hostname = 'goszakupki.by';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildPostedSearchUrl(params: TenderSearchParams): string {
  const hasAnyValue = ALLOWED_SEARCH_KEYS.some((key) => {
    const val = params[key];
    return typeof val === 'string' && val.trim().length > 0;
  });

  if (!hasAnyValue) {
    return POSTED_URL;
  }

  const url = new URL(POSTED_URL);
  for (const key of ALLOWED_SEARCH_KEYS) {
    const rawVal = params[key];
    const value = typeof rawVal === 'string' ? rawVal.trim() : '';
    url.searchParams.set(`TendersSearch[${key}]`, value);
  }
  return url.toString();
}

export class UpstreamFetchError extends Error {
  readonly code: string;
  readonly details: string;

  constructor(message: string, code: string, details: string) {
    super(message);
    this.name = 'UpstreamFetchError';
    this.code = code;
    this.details = details;
  }
}

interface CauseNode {
  name?: string;
  message?: string;
  code?: string;
  errno?: number | string;
  syscall?: string;
  address?: string;
  port?: number;
  hostname?: string;
  cause?: unknown;
  errors?: unknown[];
}

function describeErrorCode(code: string): string | null {
  switch (code) {
    case 'ABORT_ERR':
    case 'TimeoutError':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'ETIMEDOUT':
      return 'Таймаут подключения к goszakupki.by (сервер не ответил вовремя — вероятно, доступ ограничен по IP, блокировка файрвола или сайт перегружен)';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'Ошибка DNS: не удалось определить IP-адрес домена goszakupki.by с этого сервера';
    case 'ECONNREFUSED':
      return 'Соединение отклонено сервером goszakupki.by (порт 443 закрыт или сервис остановлен)';
    case 'ECONNRESET':
    case 'EPIPE':
    case 'UND_ERR_SOCKET':
      return 'Соединение разорвано удалённым сервером goszakupki.by во время обмена данными';
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'Ошибка проверки SSL/TLS-сертификата goszakupki.by: в ОС сервера отсутствует корневой сертификат издателя (например, НЦЭУ / ГосСУОК). Установите корневой сертификат в систему или задайте GOSZAKUPKI_CA_FILE / GOSZAKUPKI_ALLOW_SELF_SIGNED=true в .env';
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
      return 'Сеть или узел goszakupki.by недоступны с данного сервера';
    default:
      return null;
  }
}

function formatFetchError(err: unknown): UpstreamFetchError {
  if (err instanceof UpstreamFetchError) {
    return err;
  }

  const chain: string[] = [];
  const codes: string[] = [];
  const seen = new Set<unknown>();

  const collect = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || seen.has(node) || depth > 6) {
      return;
    }
    seen.add(node);

    const obj = node as CauseNode;
    const parts: string[] = [];
    if (obj.name) {
      parts.push(obj.name);
    }
    if (obj.code) {
      codes.push(String(obj.code));
      parts.push(`[${obj.code}]`);
    }
    if (obj.message) {
      parts.push(obj.message);
    }
    if (obj.syscall) {
      parts.push(`syscall=${obj.syscall}`);
    }
    if (obj.address) {
      parts.push(`address=${obj.address}${obj.port ? `:${obj.port}` : ''}`);
    }
    if (obj.hostname) {
      parts.push(`host=${obj.hostname}`);
    }
    if (parts.length > 0) {
      chain.push(parts.join(' '));
    }

    if (Array.isArray(obj.errors)) {
      for (const inner of obj.errors.slice(0, 3)) {
        collect(inner, depth + 1);
      }
    }
    if (obj.cause) {
      collect(obj.cause, depth + 1);
    }
  };

  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      codes.push('ABORT_ERR');
    }
    collect(err, 0);
  } else {
    chain.push(String(err));
  }

  const primaryCode = codes.find((c) => describeErrorCode(c) !== null) || codes[0] || 'NETWORK_ERROR';
  const friendly =
    describeErrorCode(primaryCode) ||
    (err instanceof Error ? `Сетевая ошибка: ${err.message}` : 'Неизвестная сетевая ошибка');
  const details = chain.join(' → ') || String(err);

  return new UpstreamFetchError(friendly, primaryCode, details);
}

function derToPem(der: Buffer): string {
  const text = der.toString('utf8');
  if (text.includes('BEGIN CERTIFICATE')) {
    return text;
  }
  const base64 = der.toString('base64');
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

function isPublicHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function downloadCertBuffer(certUrl: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const mod = certUrl.startsWith('https://') ? https : http;
    const req = mod.get(certUrl, { timeout: 5000 }, (res) => {
      if ((res.statusCode || 0) >= 400) {
        reject(new Error(`HTTP ${res.statusCode}`));
        res.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > 100_000) {
          req.destroy(new Error('Certificate response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('Certificate download timeout')));
    req.on('error', reject);
  });
}

async function resolveAiaIntermediateCerts(hostname: string): Promise<string[]> {
  const pems: string[] = [];
  const rawCert = await new Promise<Buffer | null>((resolve) => {
    const socket = tls.connect(
      {
        host: hostname,
        port: 443,
        servername: hostname,
        rejectUnauthorized: false,
      },
      () => {
        try {
          const peer = socket.getPeerCertificate(false);
          resolve(peer?.raw || null);
        } catch {
          resolve(null);
        } finally {
          socket.destroy();
        }
      },
    );
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve(null);
    });
    socket.on('error', () => resolve(null));
  });

  if (!rawCert) {
    return pems;
  }

  try {
    const x509 = new crypto.X509Certificate(rawCert);
    const infoAccess = x509.infoAccess || '';
    const matches = infoAccess.match(/CA Issuers - URI:(https?:\/\/[^\s\r\n]+)/gi) || [];
    for (const entry of matches.slice(0, 2)) {
      const url = entry.replace(/^CA Issuers - URI:/i, '').trim();
      if (!isPublicHttpUrl(url)) {
        continue;
      }
      const buf = await downloadCertBuffer(url);
      if (buf.length > 0) {
        pems.push(derToPem(buf));
      }
    }
  } catch {
    // Ignore AIA parse/fetch failures; original TLS error will be reported
  }
  return pems;
}

function decodeResponseBody(raw: Buffer, contentEncoding: string | undefined): string {
  const enc = (contentEncoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) {
      return zlib.gunzipSync(raw).toString('utf8');
    }
    if (enc.includes('br')) {
      return zlib.brotliDecompressSync(raw).toString('utf8');
    }
    if (enc.includes('deflate')) {
      return zlib.inflateSync(raw).toString('utf8');
    }
  } catch {
    // Fallback to raw utf8 if server mislabeled encoding
  }
  return raw.toString('utf8');
}

function httpsGetOnce(
  targetUrl: string,
  caList: string[],
  rejectUnauthorized: boolean,
  cookieHeader: string,
): Promise<{
  status: number;
  statusMessage: string;
  location: string | undefined;
  setCookies: string[];
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const headers: Record<string, string> = { ...BROWSER_HEADERS };
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    const req = https.request(
      {
        protocol: 'https:',
        hostname: parsed.hostname,
        port: 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        ca: caList,
        rejectUnauthorized,
        timeout: FETCH_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > 5 * 1024 * 1024) {
            req.destroy(new Error('Ответ сайта слишком большой (>5 МБ)'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const rawLocation = res.headers.location;
          const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
          const rawSetCookie = res.headers['set-cookie'];
          const setCookies = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : rawSetCookie
              ? [rawSetCookie]
              : [];
          const body = decodeResponseBody(
            Buffer.concat(chunks),
            res.headers['content-encoding'],
          );
          resolve({
            status: res.statusCode || 0,
            statusMessage: res.statusMessage || '',
            location,
            setCookies,
            body,
          });
        });
      },
    );

    req.on('timeout', () => {
      const err = new Error(`Connect/Read timeout after ${FETCH_TIMEOUT_MS}ms`) as Error & {
        code?: string;
      };
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    req.end();
  });
}

async function performGetWithTlsAndCookies(
  targetUrl: string,
  allowSelfSigned: boolean,
): Promise<{ html: string; finalUrl: string }> {
  let currentUrl = targetUrl;

  for (let redirects = 0; redirects < 5; redirects += 1) {
    let caList = buildTrustedCaList(cachedIntermediatePems);
    const cookieHeader = Array.from(sessionCookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');

    let res: {
      status: number;
      statusMessage: string;
      location: string | undefined;
      setCookies: string[];
      body: string;
    };

    try {
      res = await httpsGetOnce(currentUrl, caList, !allowSelfSigned, cookieHeader);
    } catch (firstErr: unknown) {
      const errCode = (firstErr as { code?: string })?.code;
      if (
        !allowSelfSigned &&
        errCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' &&
        cachedIntermediatePems.length === 0
      ) {
        const aiaPems = await resolveAiaIntermediateCerts(new URL(currentUrl).hostname);
        if (aiaPems.length > 0) {
          cachedIntermediatePems.push(...aiaPems);
          caList = buildTrustedCaList(cachedIntermediatePems);
          res = await httpsGetOnce(currentUrl, caList, true, cookieHeader);
        } else {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }

    for (const sc of res.setCookies) {
      const pair = sc.split(';')[0]?.trim();
      const eqIdx = pair?.indexOf('=') ?? -1;
      if (pair && eqIdx > 0) {
        sessionCookieJar.set(pair.slice(0, eqIdx), pair.slice(eqIdx + 1));
      }
    }

    if (res.status >= 300 && res.status < 400) {
      if (!res.location) {
        throw new UpstreamFetchError(
          `Сервер перенаправил запрос (HTTP ${res.status}) без заголовка Location`,
          `HTTP_${res.status}`,
          `URL: ${currentUrl}`,
        );
      }
      const nextUrl = resolveSafeGoszakupkiUrl(new URL(res.location, currentUrl).toString());
      if (!nextUrl) {
        throw new UpstreamFetchError(
          'Редирект на внешний домен заблокирован',
          'BLOCKED_REDIRECT',
          `Целевой адрес перенаправления: ${res.location}`,
        );
      }
      currentUrl = nextUrl;
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      const excerpt = cleanText(res.body.replace(/<[^>]+>/g, ' ')).slice(0, 220);
      throw new UpstreamFetchError(
        `goszakupki.by ответил ошибкой HTTP ${res.status} ${res.statusMessage}`.trim(),
        `HTTP_${res.status}`,
        excerpt ? `HTTP ${res.status}: ${excerpt}` : `HTTP ${res.status} при запросе ${currentUrl}`,
      );
    }

    return { html: res.body, finalUrl: currentUrl };
  }

  throw new UpstreamFetchError(
    'Слишком много перенаправлений от goszakupki.by',
    'TOO_MANY_REDIRECTS',
    `Превышен лимит редиректов для ${targetUrl}`,
  );
}

async function fetchHtml(targetUrl: string): Promise<{ html: string; finalUrl: string }> {
  const safeUrl = resolveSafeGoszakupkiUrl(targetUrl);
  if (!safeUrl) {
    throw new UpstreamFetchError(
      'Недопустимый URL: разрешены только адреса goszakupki.by',
      'INVALID_URL',
      'Запрошенный адрес не относится к домену goszakupki.by',
    );
  }

  const allowSelfSigned = process.env.GOSZAKUPKI_ALLOW_SELF_SIGNED === 'true';

  try {
    if (!warmedUp && sessionCookieJar.size === 0) {
      warmedUp = true;
      try {
        await performGetWithTlsAndCookies(GOSZAKUPKI_ORIGIN, allowSelfSigned);
      } catch {
        // Proceed to target URL even if homepage warmup fails
      }
    }

    const result = await performGetWithTlsAndCookies(safeUrl, allowSelfSigned);
    const finalPath = new URL(result.finalUrl).pathname;
    if (finalPath.startsWith('/site/login')) {
      throw new UpstreamFetchError(
        'Портал goszakupki.by требует авторизацию и перенаправил запрос на /site/login',
        'AUTH_REQUIRED',
        'Авторизуйтесь на goszakupki.by в браузере, скопируйте Cookie сессии (например PHPSESSID) и вставьте ниже или задайте GOSZAKUPKI_COOKIE в .env',
      );
    }

    return result;
  } catch (err: unknown) {
    throw formatFetchError(err);
  }
}

function findColumnByHeader(columns: TenderColumn[], patterns: RegExp[]): string {
  for (const pattern of patterns) {
    const matched = columns.find((col) => pattern.test(col.label));
    if (matched && matched.value) {
      return matched.value;
    }
  }
  return '';
}

function extractIdFromUrl(url: string): string {
  const match = url.match(/\/(\d+)(?:[/?#]|$)/);
  return match ? match[1] : '';
}

function isTenderDetailHref(rawHref: string): boolean {
  if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) {
    return false;
  }
  return (
    /\/(view|single-source|auction|request|marketing|contest|tender|negotiations|procedure)\b/i.test(
      rawHref,
    ) || /\/\d{5,}(?:[/?#]|$)/.test(rawHref)
  );
}

export function parsePostedTendersHtml(
  html: string,
  requestUrl: string,
  finalUrl: string = requestUrl,
): TendersResponse {
  const $ = cheerio.load(html);

  const summaryHint = cleanText($('.grid-view .summary, .list-view .summary, .summary').first().text());

  const candidateTables = $('.grid-view table, table.items, table.table, #w0 table, table').toArray();
  let targetTable: (typeof candidateTables)[number] | undefined;
  let bestScore = -1;

  for (const table of candidateTables) {
    const $t = $(table);
    const viewLinks = $t
      .find('a[href]')
      .filter((_i, el) => isTenderDetailHref($(el).attr('href') || '')).length;
    const dataKeyRows = $t.find('tr[data-key]').length;
    const rowCount = $t.find('tbody tr:not(.filters), tr:not(.filters)').length;
    const score = viewLinks * 10 + dataKeyRows * 5 + (rowCount > 1 ? 1 : 0);

    if (score > bestScore && (viewLinks > 0 || dataKeyRows > 0)) {
      bestScore = score;
      targetTable = table;
    }
  }

  if (!targetTable && candidateTables.length > 0) {
    targetTable = candidateTables.find(
      (t) => $(t).find('tbody tr:not(.filters) td, tr:not(.filters) td').length > 0,
    );
  }

  const items: TenderSummary[] = [];

  if (targetTable) {
    const $table = $(targetTable);
    const headers: string[] = [];

    const headerRows = $table.find('thead tr:not(.filters)').toArray();
    const headerRow = headerRows.length > 0 ? headerRows[0] : $table.find('tr:not(.filters)').first().get(0);
    if (headerRow) {
      $(headerRow)
        .find('th, td')
        .each((idx, cell) => {
          const text = cleanText($(cell).text());
          headers.push(text || `Колонка ${idx + 1}`);
        });
    }

    const bodyRows = $table.find('tbody tr:not(.filters)').toArray();
    const rows =
      bodyRows.length > 0
        ? bodyRows
        : $table
            .find('tr:not(.filters)')
            .toArray()
            .filter((r) => $(r).find('td').length > 0);

    for (const row of rows) {
      if (items.length >= MAX_ITEMS) {
        break;
      }

      const $cells = $(row).find('td');
      if ($cells.length === 0) {
        continue;
      }

      const columns: TenderColumn[] = [];
      let primaryLinkUrl = '';
      let primaryLinkText = '';

      $cells.each((idx, cell) => {
        const $cell = $(cell);
        const value = cleanText($cell.text());
        const $link = $cell.find('a[href]').first();
        const rawHref = $link.attr('href') || '';
        const safeHref = rawHref ? resolveSafeGoszakupkiUrl(rawHref) || undefined : undefined;

        if (safeHref && (!primaryLinkUrl || isTenderDetailHref(rawHref))) {
          primaryLinkUrl = safeHref;
          primaryLinkText = cleanText($link.text());
        }

        columns.push({
          label: headers[idx] || `Поле ${idx + 1}`,
          value,
          href: safeHref,
        });
      });

      if (!primaryLinkUrl) {
        const $rowLink = $(row)
          .find('a[href]')
          .filter((_i, el) => isTenderDetailHref($(el).attr('href') || ''))
          .first();
        const rawHref = $rowLink.attr('href') || '';
        const resolved = rawHref ? resolveSafeGoszakupkiUrl(rawHref) : null;
        if (resolved) {
          primaryLinkUrl = resolved;
          primaryLinkText = cleanText($rowLink.text());
        }
      }

      const rowText = cleanText($(row).text());
      if (
        ($cells.length === 1 && !primaryLinkUrl) ||
        /ничего не найдено|записей не найдено/i.test(rowText)
      ) {
        continue;
      }

      const dataKey = $(row).attr('data-key') || '';
      const number =
        findColumnByHeader(columns, [/номер/i, /№/i, /код/i, /реестр/i]) ||
        dataKey ||
        columns[0]?.value ||
        extractIdFromUrl(primaryLinkUrl) ||
        String(items.length + 1);

      const title =
        findColumnByHeader(columns, [/наименован/i, /предмет/i, /описан/i, /закупк/i]) ||
        primaryLinkText ||
        columns[1]?.value ||
        columns[0]?.value ||
        'Без названия';

      const customer =
        findColumnByHeader(columns, [/заказчик/i, /организатор/i]) ||
        columns[2]?.value ||
        '';

      const type = findColumnByHeader(columns, [/вид/i, /тип/i, /процедур/i]);
      const status = findColumnByHeader(columns, [/статус/i, /состоян/i]);
      const price = findColumnByHeader(columns, [/стоимост/i, /цена/i, /сумм/i, /бюджет/i]);
      const deadline = findColumnByHeader(columns, [/срок/i, /дата/i, /окончан/i, /подач/i]);

      const id = extractIdFromUrl(primaryLinkUrl) || dataKey || `${items.length + 1}-${number}`;

      items.push({
        index: items.length + 1,
        id,
        number,
        title,
        url: primaryLinkUrl || requestUrl,
        customer,
        type,
        status,
        price,
        deadline,
        columns,
      });
    }
  }

  // Fallback Strategy 2: Yii2 ListView / card blocks with data-key or tender detail links
  if (items.length === 0) {
    const cards = $('.list-view [data-key], .grid-view [data-key], [data-key]').toArray();
    for (const card of cards) {
      if (items.length >= MAX_ITEMS) {
        break;
      }
      const $card = $(card);
      const $link = $card
        .find('a[href]')
        .filter((_i, el) => isTenderDetailHref($(el).attr('href') || ''))
        .first();
      const rawHref = $link.attr('href') || '';
      const safeUrl = rawHref ? resolveSafeGoszakupkiUrl(rawHref) : null;
      if (!safeUrl) {
        continue;
      }

      const dataKey = $card.attr('data-key') || '';
      const linkText = cleanText($link.text());
      const fullText = cleanText($card.text());
      const id = extractIdFromUrl(safeUrl) || dataKey || String(items.length + 1);

      items.push({
        index: items.length + 1,
        id,
        number: dataKey || id,
        title: linkText || fullText.slice(0, 160),
        url: safeUrl,
        customer: '',
        type: '',
        status: '',
        price: '',
        deadline: '',
        columns: [
          { label: 'Номер', value: dataKey || id },
          { label: 'Закупка', value: linkText || fullText, href: safeUrl },
          ...(fullText && fullText !== linkText ? [{ label: 'Описание', value: fullText }] : []),
        ],
      });
    }
  }

  // Fallback Strategy 3: Direct tender detail links anywhere on page
  if (items.length === 0) {
    const seenUrls = new Set<string>();
    $('a[href]').each((_idx, el) => {
      if (items.length >= MAX_ITEMS) {
        return;
      }
      const rawHref = $(el).attr('href') || '';
      if (!/\/view\/\d+|\/single-source\/view\//i.test(rawHref)) {
        return;
      }
      const safeUrl = resolveSafeGoszakupkiUrl(rawHref);
      if (!safeUrl || seenUrls.has(safeUrl)) {
        return;
      }
      seenUrls.add(safeUrl);
      const $container = $(el).closest('tr, li, article, .panel, .card, div');
      const containerText = cleanText($container.text());
      const title = cleanText($(el).text()) || containerText.slice(0, 140) || safeUrl;
      const id = extractIdFromUrl(safeUrl) || String(items.length + 1);

      items.push({
        index: items.length + 1,
        id,
        number: id,
        title,
        url: safeUrl,
        customer: '',
        type: '',
        status: '',
        price: '',
        deadline: '',
        columns: [
          { label: 'ID', value: id },
          { label: 'Наименование', value: title, href: safeUrl },
          ...(containerText && containerText !== title
            ? [{ label: 'Контекст', value: containerText.slice(0, 300) }]
            : []),
        ],
      });
    });
  }

  let debugInfo: TendersDebugInfo | undefined;
  if (items.length === 0) {
    const $clone = cheerio.load(html);
    $clone('script, style, noscript').remove();
    const sampleLinks: string[] = [];
    $clone('a[href]').each((_i, el) => {
      if (sampleLinks.length >= 8) {
        return;
      }
      const href = ($clone(el).attr('href') || '').trim();
      if (href && !href.startsWith('#') && !sampleLinks.includes(href)) {
        sampleLinks.push(href.slice(0, 120));
      }
    });

    debugInfo = {
      pageTitle: cleanText($('title').first().text()),
      heading: cleanText($('h1').first().text()),
      finalUrl,
      tablesCount: $('table').length,
      rowsCount: $('tr').length,
      dataKeyCount: $('[data-key]').length,
      viewLinksCount: $('a[href*="/view/"]').length,
      sampleLinks,
      textSnippet: cleanText($clone('body').text()).slice(0, 400),
    };
  }

  return {
    items,
    requestUrl,
    totalHint: summaryHint,
    fetchedAt: new Date().toISOString(),
    debugInfo,
  };
}

export function parseTenderDetailHtml(html: string, tenderUrl: string): TenderDetail {
  const $ = cheerio.load(html);

  const title =
    cleanText($('h1').first().text()) ||
    cleanText($('.page-header h1, .content-header h1, title').first().text()) ||
    'Карточка закупки';

  const subtitle = cleanText($('h2').first().text()) || undefined;

  const fields: TenderDetailField[] = [];
  const seenLabels = new Set<string>();

  // Parse Yii DetailView or standard key-value tables
  $('table.detail-view tr, .detail-view tr, .panel table tr, .card table tr, table.table tr').each(
    (_idx, row) => {
      const $row = $(row);
      const $ths = $row.find('th');
      const $tds = $row.find('td');

      if ($ths.length === 1 && $tds.length === 1) {
        const label = cleanText($ths.first().text());
        const value = cleanText($tds.first().text());
        if (label && value && !seenLabels.has(label)) {
          seenLabels.add(label);
          fields.push({ label, value });
        }
      } else if ($ths.length === 0 && $tds.length === 2) {
        const label = cleanText($tds.eq(0).text());
        const value = cleanText($tds.eq(1).text());
        if (label && value && label.length < 120 && !seenLabels.has(label)) {
          seenLabels.add(label);
          fields.push({ label, value });
        }
      }
    },
  );

  // Also check definition lists (<dl><dt>/<dd>)
  $('dl').each((_idx, dl) => {
    const $dts = $(dl).find('dt');
    $dts.each((i, dt) => {
      const label = cleanText($(dt).text());
      const value = cleanText($(dl).find('dd').eq(i).text());
      if (label && value && !seenLabels.has(label)) {
        seenLabels.add(label);
        fields.push({ label, value });
      }
    });
  });

  // Parse lots table if present (multi-column tables that are not key-value detail views)
  let lotsHeaders: string[] = [];
  const lots: TenderLot[] = [];

  $('table').each((_idx, table) => {
    if (lots.length > 0) {
      return;
    }
    const $table = $(table);
    if ($table.hasClass('detail-view')) {
      return;
    }
    const ths = $table
      .find('thead th')
      .map((_i, th) => cleanText($(th).text()))
      .get()
      .filter(Boolean);

    if (ths.length >= 3) {
      const rows = $table.find('tbody tr').toArray();
      if (rows.length > 0) {
        lotsHeaders = ths;
        for (const r of rows.slice(0, 30)) {
          const cols = $(r)
            .find('td')
            .map((_i, td) => cleanText($(td).text()))
            .get();
          if (cols.some(Boolean)) {
            lots.push({ columns: cols });
          }
        }
      }
    }
  });

  // Parse attached documents/files
  const documents: TenderDocument[] = [];
  const seenDocUrls = new Set<string>();

  $('a[href]').each((_idx, anchor) => {
    const rawHref = $(anchor).attr('href') || '';
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      !/download|file|upload|doc|pdf|docx|xlsx|zip|rar/i.test(rawHref)
    ) {
      return;
    }
    const safeUrl = resolveSafeGoszakupkiUrl(rawHref);
    if (!safeUrl || seenDocUrls.has(safeUrl)) {
      return;
    }
    seenDocUrls.add(safeUrl);
    const docTitle = cleanText($(anchor).text()) || 'Документ';
    documents.push({ title: docTitle, url: safeUrl });
  });

  return {
    url: tenderUrl,
    title,
    subtitle,
    fields,
    lotsHeaders,
    lots,
    documents,
    fetchedAt: new Date().toISOString(),
  };
}

export async function fetchPostedTenders(params: TenderSearchParams): Promise<TendersResponse> {
  const requestUrl = buildPostedSearchUrl(params);
  const { html, finalUrl } = await fetchHtml(requestUrl);
  return parsePostedTendersHtml(html, requestUrl, finalUrl);
}

export async function fetchTenderDetail(rawUrl: string): Promise<TenderDetail> {
  const safeUrl = resolveSafeGoszakupkiUrl(rawUrl);
  if (!safeUrl) {
    throw new Error('Разрешены только ссылки на домен goszakupki.by');
  }
  const { html } = await fetchHtml(safeUrl);
  return parseTenderDetailHtml(html, safeUrl);
}
