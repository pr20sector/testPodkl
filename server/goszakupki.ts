import * as cheerio from 'cheerio';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import {
  type BrowserJsonPayload,
  type BrowserSearchParams,
  fetchHtmlViaBrowser,
  isBrowserFetchAvailable,
} from './browserFetch.ts';
import type {
  PlatformId,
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

const MAX_ITEMS = 20;
const FETCH_TIMEOUT_MS = 15000;

interface PlatformConfig {
  id: PlatformId;
  origin: string;
  searchBaseUrl: string;
  warmupUrl: string;
  hosts: ReadonlyArray<string>;
}

const PLATFORMS: Record<PlatformId, PlatformConfig> = {
  goszakupki: {
    id: 'goszakupki',
    origin: 'https://goszakupki.by',
    searchBaseUrl: 'https://goszakupki.by/tenders/posted',
    warmupUrl: 'https://goszakupki.by/',
    hosts: ['goszakupki.by', 'www.goszakupki.by'],
  },
  icetrade: {
    id: 'icetrade',
    origin: 'https://icetrade.by',
    searchBaseUrl: 'https://icetrade.by/search/auctions',
    warmupUrl: 'https://icetrade.by/search/auctions',
    hosts: ['icetrade.by', 'www.icetrade.by'],
  },
  gias: {
    id: 'gias',
    origin: 'https://gias.by',
    searchBaseUrl: 'https://gias.by/gias/#/purchase/current',
    warmupUrl: 'https://gias.by/gias/',
    hosts: ['gias.by', 'www.gias.by'],
  },
  ahstep: {
    id: 'ahstep',
    origin: 'https://www.ahstep.ru',
    searchBaseUrl: 'https://www.ahstep.ru/tender?status=1&page=1',
    warmupUrl: 'https://www.ahstep.ru/tender?status=1&page=1',
    hosts: ['www.ahstep.ru', 'ahstep.ru'],
  },
};

const ICETRADE_TYPES = [
  'Trade',
  'eTrade',
  'Request',
  'singleSource',
  'Auction',
  'Other',
  'contractingTrades',
  'socialOrder',
  'negotiations',
  'Limited',
  'twoStageFirst',
  'twoStageSecond',
  'Marketing',
  'MarketingForPrice',
] as const;

const ICETRADE_REGIONS = ['1', '2', '7', '3', '4', '6', '5'] as const;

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
  'okrb',
  'period',
];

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

try {
  const tlsApi = tls as typeof tls & TlsWithCaApi;
  if (typeof tlsApi.setDefaultCACertificates === 'function') {
    tlsApi.setDefaultCACertificates(buildTrustedCaList());
  }
} catch {
  // Fallback to per-request CA list in https.request
}

const cachedIntermediatePems: string[] = [];

function getBrowserHeaders(
  origin: string,
  hasCookies: boolean,
  customUserAgent?: string,
): Record<string, string> {
  const ua =
    customUserAgent ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const headers: Record<string, string> = {
    'User-Agent': ua,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9,be;q=0.8,en;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Upgrade-Insecure-Requests': '1',
    'Cache-Control': 'no-cache',
  };
  if (hasCookies) {
    headers.Referer = `${origin}/`;
  }
  return headers;
}

interface PlatformSessionState {
  cookies: Map<string, string>;
  warmedUp: boolean;
  csrfToken: string;
  userAgent: string;
}

const sessionStates: Record<PlatformId, PlatformSessionState> = {
  goszakupki: {
    cookies: new Map<string, string>(),
    warmedUp: false,
    csrfToken: '',
    userAgent: (process.env.GOSZAKUPKI_USER_AGENT || '').replace(/[\r\n]/g, '').trim(),
  },
  icetrade: {
    cookies: new Map<string, string>(),
    warmedUp: false,
    csrfToken: '',
    userAgent: (process.env.ICETRADE_USER_AGENT || '').replace(/[\r\n]/g, '').trim(),
  },
  gias: {
    cookies: new Map<string, string>(),
    warmedUp: false,
    csrfToken: '',
    userAgent: (process.env.GIAS_USER_AGENT || '').replace(/[\r\n]/g, '').trim(),
  },
  ahstep: {
    cookies: new Map<string, string>(),
    warmedUp: false,
    csrfToken: '',
    userAgent: (process.env.AHSTEP_USER_AGENT || '').replace(/[\r\n]/g, '').trim(),
  },
};

function parseCookieHeaderIntoJar(rawCookie: string, jar: Map<string, string>): void {
  const sanitized = rawCookie
    .replace(/[\r\n]/g, '')
    .trim()
    .replace(/^cookie:\s*/i, '');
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
  parseCookieHeaderIntoJar(process.env.GOSZAKUPKI_COOKIE, sessionStates.goszakupki.cookies);
  sessionStates.goszakupki.warmedUp = true;
}

if (process.env.ICETRADE_COOKIE) {
  parseCookieHeaderIntoJar(process.env.ICETRADE_COOKIE, sessionStates.icetrade.cookies);
  sessionStates.icetrade.warmedUp = true;
}

if (process.env.GIAS_COOKIE) {
  parseCookieHeaderIntoJar(process.env.GIAS_COOKIE, sessionStates.gias.cookies);
  sessionStates.gias.warmedUp = true;
}

if (process.env.AHSTEP_COOKIE) {
  parseCookieHeaderIntoJar(process.env.AHSTEP_COOKIE, sessionStates.ahstep.cookies);
  sessionStates.ahstep.warmedUp = true;
}

export function normalizePlatform(raw: unknown): PlatformId {
  if (raw === 'icetrade') {
    return 'icetrade';
  }
  if (raw === 'gias') {
    return 'gias';
  }
  if (raw === 'ahstep') {
    return 'ahstep';
  }
  return 'goszakupki';
}

export function setManualSessionCookie(
  rawCookie: string,
  platform: PlatformId = 'goszakupki',
  rawUserAgent?: string,
): void {
  const state = sessionStates[platform];
  state.cookies.clear();
  parseCookieHeaderIntoJar(rawCookie, state.cookies);
  if (rawUserAgent) {
    const cleanUa = rawUserAgent.replace(/[\r\n]/g, '').trim().slice(0, 400);
    if (cleanUa) {
      state.userAgent = cleanUa;
    }
  }
  state.warmedUp = true;
}

export function clearSessionCookies(platform?: PlatformId): void {
  const targets: PlatformId[] = platform ? [platform] : ['goszakupki', 'icetrade', 'gias', 'ahstep'];
  for (const p of targets) {
    const state = sessionStates[p];
    state.cookies.clear();
    state.csrfToken = '';
    const envUa =
      p === 'icetrade'
        ? process.env.ICETRADE_USER_AGENT
        : p === 'gias'
          ? process.env.GIAS_USER_AGENT
          : p === 'ahstep'
            ? process.env.AHSTEP_USER_AGENT
            : process.env.GOSZAKUPKI_USER_AGENT;
    state.userAgent = (envUa || '').replace(/[\r\n]/g, '').trim();
    const envCookie =
      p === 'icetrade'
        ? process.env.ICETRADE_COOKIE
        : p === 'gias'
          ? process.env.GIAS_COOKIE
          : p === 'ahstep'
            ? process.env.AHSTEP_COOKIE
            : process.env.GOSZAKUPKI_COOKIE;
    if (envCookie) {
      parseCookieHeaderIntoJar(envCookie, state.cookies);
      state.warmedUp = true;
    } else {
      state.warmedUp = false;
    }
  }
}

export function hasConfiguredCookie(platform: PlatformId = 'goszakupki'): boolean {
  return sessionStates[platform].cookies.size > 0;
}

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function resolveSafePlatformUrl(
  rawUrl: string,
  expectedPlatform?: PlatformId,
): { url: string; platform: PlatformId } | null {
  const trimmed = rawUrl.trim().replace(/\\/g, '/');
  if (!trimmed) {
    return null;
  }

  const fallbackOrigin = expectedPlatform
    ? expectedPlatform === 'gias'
      ? PLATFORMS.gias.warmupUrl
      : PLATFORMS[expectedPlatform].origin
    : PLATFORMS.goszakupki.origin;

  try {
    const parsed = new URL(trimmed, fallbackOrigin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.port && parsed.port !== '443' && parsed.port !== '80') {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    let matchedPlatform: PlatformId | null = null;
    if (PLATFORMS.goszakupki.hosts.includes(host)) {
      matchedPlatform = 'goszakupki';
    } else if (PLATFORMS.icetrade.hosts.includes(host)) {
      matchedPlatform = 'icetrade';
    } else if (PLATFORMS.gias.hosts.includes(host)) {
      matchedPlatform = 'gias';
    } else if (PLATFORMS.ahstep.hosts.includes(host)) {
      matchedPlatform = 'ahstep';
    }

    if (!matchedPlatform) {
      return null;
    }
    if (expectedPlatform && matchedPlatform !== expectedPlatform) {
      return null;
    }

    parsed.protocol = 'https:';
    parsed.hostname =
      matchedPlatform === 'icetrade'
        ? 'icetrade.by'
        : matchedPlatform === 'gias'
          ? 'gias.by'
          : matchedPlatform === 'ahstep'
            ? 'www.ahstep.ru'
            : 'goszakupki.by';
    return { url: parsed.toString(), platform: matchedPlatform };
  } catch {
    return null;
  }
}

export function resolveSafeGoszakupkiUrl(rawUrl: string): string | null {
  return resolveSafePlatformUrl(rawUrl, 'goszakupki')?.url ?? null;
}

export function buildSearchUrl(
  platform: PlatformId,
  params: TenderSearchParams,
  csrfToken?: string,
): string {
  if (platform === 'gias') {
    return PLATFORMS.gias.searchBaseUrl;
  }
  if (platform === 'ahstep') {
    return PLATFORMS.ahstep.searchBaseUrl;
  }
  if (platform === 'icetrade') {
    const url = new URL(PLATFORMS.icetrade.searchBaseUrl);
    const hasSearch = Boolean(
      params.text?.trim() ||
        params.num?.trim() ||
        params.customer_text?.trim() ||
        params.okrb?.trim() ||
        params.created_from?.trim() ||
        params.created_to?.trim() ||
        params.request_end_from?.trim() ||
        params.request_end_to?.trim(),
    );

    url.searchParams.set('search_text', (params.text || '').trim());
    url.searchParams.set('search', 'Найти');
    url.searchParams.set('zakup_type[1]', '1');
    url.searchParams.set('zakup_type[2]', '1');
    url.searchParams.set('auc_num', (params.num || '').trim());
    url.searchParams.set('okrb', (params.okrb || '').trim());
    url.searchParams.set('company_title', (params.customer_text || '').trim());
    url.searchParams.set('establishment', '0');
    if (hasSearch) {
      url.searchParams.set('industries', (params.industry || '').trim());
    }
    url.searchParams.set('period', (params.period || '').trim());
    url.searchParams.set('created_from', (params.created_from || '').trim());
    url.searchParams.set('created_to', (params.created_to || '').trim());
    url.searchParams.set('request_end_from', (params.request_end_from || '').trim());
    url.searchParams.set('request_end_to', (params.request_end_to || '').trim());

    for (const t of ICETRADE_TYPES) {
      url.searchParams.set(`t[${t}]`, '1');
    }
    for (const r of ICETRADE_REGIONS) {
      url.searchParams.set(`r[${r}]`, r);
    }

    url.searchParams.set('sort', 'num:desc');
    if (hasSearch) {
      url.searchParams.set('sbm', '1');
    }
    url.searchParams.set('onPage', '20');
    if (csrfToken) {
      url.searchParams.set('csrftoken', csrfToken);
    }
    return url.toString();
  }

  const hasAnyValue = ALLOWED_SEARCH_KEYS.some((key) => {
    const val = params[key];
    return typeof val === 'string' && val.trim().length > 0;
  });

  const url = new URL(PLATFORMS.goszakupki.searchBaseUrl);
  url.searchParams.set('per-page', String(MAX_ITEMS));

  if (!hasAnyValue) {
    return url.toString();
  }

  for (const key of ALLOWED_SEARCH_KEYS) {
    if (key === 'okrb' || key === 'period') {
      continue;
    }
    const rawVal = params[key];
    const value = typeof rawVal === 'string' ? rawVal.trim() : '';
    url.searchParams.set(`TendersSearch[${key}]`, value);
  }
  return url.toString();
}

export function buildPostedSearchUrl(params: TenderSearchParams): string {
  return buildSearchUrl('goszakupki', params);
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

function describeErrorCode(code: string, hostLabel: string): string | null {
  switch (code) {
    case 'ABORT_ERR':
    case 'TimeoutError':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'ETIMEDOUT':
      return `Таймаут подключения к ${hostLabel} (сервер не ответил вовремя — вероятно, доступ ограничен по IP, блокировка файрвола или сайт перегружен)`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Ошибка DNS: не удалось определить IP-адрес домена ${hostLabel} с этого сервера`;
    case 'ECONNREFUSED':
      return `Соединение отклонено сервером ${hostLabel} (порт 443 закрыт или сервис остановлен)`;
    case 'ECONNRESET':
    case 'EPIPE':
    case 'UND_ERR_SOCKET':
      return `Соединение разорвано удалённым сервером ${hostLabel} во время обмена данными`;
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return `Ошибка проверки SSL/TLS-сертификата ${hostLabel}: в ОС сервера отсутствует корневой сертификат издателя (например, НЦЭУ / ГосСУОК). Установите корневой сертификат в систему или задайте GOSZAKUPKI_CA_FILE / GOSZAKUPKI_ALLOW_SELF_SIGNED=true в .env`;
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
      return `Сеть или узел ${hostLabel} недоступны с данного сервера`;
    default:
      return null;
  }
}

function formatFetchError(err: unknown, platform: PlatformId): UpstreamFetchError {
  if (err instanceof UpstreamFetchError) {
    return err;
  }

  const hostLabel =
    platform === 'icetrade'
      ? 'icetrade.by'
      : platform === 'gias'
        ? 'gias.by'
        : platform === 'ahstep'
          ? 'ahstep.ru'
          : 'goszakupki.by';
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

  const primaryCode =
    codes.find((c) => describeErrorCode(c, hostLabel) !== null) || codes[0] || 'NETWORK_ERROR';
  const friendly =
    describeErrorCode(primaryCode, hostLabel) ||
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
    // Fallback to raw utf8
  }
  return raw.toString('utf8');
}

function httpsGetOnce(
  targetUrl: string,
  origin: string,
  caList: string[],
  rejectUnauthorized: boolean,
  cookieHeader: string,
  userAgent?: string,
): Promise<{
  status: number;
  statusMessage: string;
  location: string | undefined;
  setCookies: string[];
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const headers: Record<string, string> = getBrowserHeaders(
      origin,
      Boolean(cookieHeader),
      userAgent,
    );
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

interface HttpGetResponse {
  status: number;
  statusMessage: string;
  location: string | undefined;
  setCookies: string[];
  body: string;
}

function http2GetOnce(
  targetUrl: string,
  origin: string,
  caList: string[],
  rejectUnauthorized: boolean,
  cookieHeader: string,
  userAgent?: string,
): Promise<HttpGetResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const client = http2.connect(origin, {
      ca: caList,
      rejectUnauthorized,
    });

    let settled = false;
    const finishError = (err: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        client.close();
      } catch {
        // Ignore close error
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      const err = new Error(`HTTP/2 timeout after ${FETCH_TIMEOUT_MS}ms`) as Error & {
        code?: string;
      };
      err.code = 'ETIMEDOUT';
      finishError(err);
    }, FETCH_TIMEOUT_MS);

    client.on('error', (err) => {
      clearTimeout(timer);
      finishError(err);
    });

    const browserHeaders = getBrowserHeaders(origin, Boolean(cookieHeader), userAgent);
    const reqHeaders: http2.OutgoingHttpHeaders = {
      ':method': 'GET',
      ':path': `${parsed.pathname}${parsed.search}`,
      ':scheme': 'https',
      ':authority': parsed.hostname,
      ...browserHeaders,
    };
    if (cookieHeader) {
      reqHeaders.cookie = cookieHeader;
    }

    const req = client.request(reqHeaders);
    let status = 0;
    let location: string | undefined;
    let contentEncoding: string | undefined;
    const setCookies: string[] = [];
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('response', (headers) => {
      status = Number(headers[':status'] || 0);
      const loc = headers.location;
      location = Array.isArray(loc) ? loc[0] : loc;
      const enc = headers['content-encoding'];
      contentEncoding = Array.isArray(enc) ? enc[0] : enc;
      const sc = headers['set-cookie'];
      if (Array.isArray(sc)) {
        setCookies.push(...sc);
      } else if (typeof sc === 'string') {
        setCookies.push(sc);
      }
    });

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > 5 * 1024 * 1024) {
        clearTimeout(timer);
        req.close();
        finishError(new Error('Ответ сайта слишком большой (>5 МБ)'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        client.close();
      } catch {
        // Ignore close error
      }
      resolve({
        status,
        statusMessage: '',
        location,
        setCookies,
        body: decodeResponseBody(Buffer.concat(chunks), contentEncoding),
      });
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      finishError(err);
    });
    req.end();
  });
}

function curlGetOnce(
  targetUrl: string,
  origin: string,
  cookieHeader: string,
  userAgent?: string,
): Promise<HttpGetResponse | null> {
  return new Promise((resolve) => {
    const ua =
      userAgent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const args = [
      '-sS',
      '-i',
      '--http2',
      '--compressed',
      '--proto',
      '=https',
      '--max-redirs',
      '0',
      '--max-time',
      '15',
      '-A',
      ua,
      '-H',
      'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      '-H',
      'Accept-Language: ru-RU,ru;q=0.9,be;q=0.8,en;q=0.7',
    ];
    if (cookieHeader) {
      args.push('-H', `Referer: ${origin}/`);
      args.push('-H', `Cookie: ${cookieHeader}`);
    }
    args.push('--', targetUrl);

    execFile(
      'curl',
      args,
      { maxBuffer: 6 * 1024 * 1024, timeout: FETCH_TIMEOUT_MS },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        const splitIdx = stdout.indexOf('\r\n\r\n');
        const altSplitIdx = splitIdx === -1 ? stdout.indexOf('\n\n') : splitIdx;
        if (altSplitIdx === -1) {
          resolve(null);
          return;
        }
        const headerBlock = stdout.slice(0, altSplitIdx);
        const body = stdout.slice(altSplitIdx + (splitIdx === -1 ? 2 : 4));
        const headerLines = headerBlock.split(/\r?\n/);
        const statusLine = headerLines[0] || '';
        const statusMatch = statusLine.match(/^HTTP\/\S+\s+(\d+)(?:\s+(.*))?$/i);
        const status = statusMatch ? Number(statusMatch[1]) : 0;
        const statusMessage = statusMatch?.[2]?.trim() || '';
        let location: string | undefined;
        const setCookies: string[] = [];

        for (const line of headerLines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon <= 0) {
            continue;
          }
          const name = line.slice(0, colon).trim().toLowerCase();
          const val = line.slice(colon + 1).trim();
          if (name === 'location') {
            location = val;
          } else if (name === 'set-cookie') {
            setCookies.push(val);
          }
        }

        resolve({ status, statusMessage, location, setCookies, body });
      },
    );
  });
}

async function performGetWithTlsAndCookies(
  targetUrl: string,
  platform: PlatformId,
  allowSelfSigned: boolean,
  requestUserAgent?: string,
): Promise<{ html: string; finalUrl: string }> {
  const cfg = PLATFORMS[platform];
  const state = sessionStates[platform];
  const effectiveUa = state.userAgent || requestUserAgent;
  let currentUrl = targetUrl;

  for (let redirects = 0; redirects < 5; redirects += 1) {
    let caList = buildTrustedCaList(cachedIntermediatePems);
    const cookieHeader = Array.from(state.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');

    let res: HttpGetResponse;

    const executeRequest = async (trustCerts: string[], strictTls: boolean): Promise<HttpGetResponse> => {
      if (platform === 'icetrade' || platform === 'ahstep') {
        try {
          const h2Res = await http2GetOnce(
            currentUrl,
            cfg.origin,
            trustCerts,
            strictTls,
            cookieHeader,
            effectiveUa,
          );
          if (h2Res.status !== 403) {
            return h2Res;
          }
          const curlRes = await curlGetOnce(currentUrl, cfg.origin, cookieHeader, effectiveUa);
          if (curlRes && curlRes.status > 0 && curlRes.status !== 403) {
            return curlRes;
          }
          return h2Res;
        } catch (h2Err: unknown) {
          const h2Code = (h2Err as { code?: string })?.code;
          if (h2Code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
            throw h2Err;
          }
          const curlRes = await curlGetOnce(currentUrl, cfg.origin, cookieHeader, effectiveUa);
          if (curlRes && curlRes.status > 0) {
            return curlRes;
          }
        }
      }
      return httpsGetOnce(
        currentUrl,
        cfg.origin,
        trustCerts,
        strictTls,
        cookieHeader,
        effectiveUa,
      );
    };

    try {
      res = await executeRequest(caList, !allowSelfSigned);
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
          res = await executeRequest(caList, true);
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
        state.cookies.set(pair.slice(0, eqIdx), pair.slice(eqIdx + 1));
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
      const nextResolved = resolveSafePlatformUrl(
        new URL(res.location, currentUrl).toString(),
        platform,
      );
      if (!nextResolved) {
        throw new UpstreamFetchError(
          'Редирект на внешний домен заблокирован',
          'BLOCKED_REDIRECT',
          `Целевой адрес перенаправления: ${res.location}`,
        );
      }
      currentUrl = nextResolved.url;
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      if (res.status === 403) {
        clearSessionCookies(platform);
      }
      const cleanBody = cleanText(
        res.body.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '),
      );
      const excerpt = cleanBody.slice(0, 260);
      const host = cfg.origin.replace('https://', '');
      const extraHint =
        res.status === 403
          ? ' (WAF-защита заблокировала запрос: возможно, сработала защита от частых запросов, ограничение по IP или несовпадение Cookie с IP/User-Agent сервера)'
          : '';
      throw new UpstreamFetchError(
        `${host} ответил ошибкой HTTP ${res.status} ${res.statusMessage}${extraHint}`.trim(),
        `HTTP_${res.status}`,
        excerpt ? `HTTP ${res.status}: ${excerpt}` : `HTTP ${res.status} при запросе ${currentUrl}`,
      );
    }

    if (platform === 'icetrade') {
      const csrfMatch = res.body.match(/name=["']csrftoken["'][^>]*value=["']([^"']+)["']/i);
      if (csrfMatch?.[1]) {
        state.csrfToken = csrfMatch[1];
      }
    }

    return { html: res.body, finalUrl: currentUrl };
  }

  throw new UpstreamFetchError(
    `Слишком много перенаправлений от ${cfg.origin.replace('https://', '')}`,
    'TOO_MANY_REDIRECTS',
    `Превышен лимит редиректов для ${targetUrl}`,
  );
}

async function ensureSessionWarmup(
  platform: PlatformId,
  allowSelfSigned: boolean,
  requestUserAgent?: string,
): Promise<void> {
  if (platform === 'icetrade' || platform === 'ahstep') {
    return;
  }
  const state = sessionStates[platform];
  if (state.warmedUp) {
    return;
  }
  state.warmedUp = true;
  try {
    await performGetWithTlsAndCookies(
      PLATFORMS[platform].warmupUrl,
      platform,
      allowSelfSigned,
      requestUserAgent,
    );
  } catch {
    // Proceed to target URL even if warmup fails
  }
}

function isVerificationHtml(htmlStr: string): boolean {
  const m = htmlStr.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const t = m ? cleanText(m[1]) : '';
  return /^verification$/i.test(t) && !/\/view\/\d+/i.test(htmlStr);
}

export function assertHtmlIsValidTenderPage(htmlStr: string, platform: PlatformId): string | null {
  if (isVerificationHtml(htmlStr)) {
    return `Вставленная страница является экраном проверки "Verification" (${platform}). Дождитесь загрузки таблицы тендеров в браузере и затем сохраните/скопируйте HTML.`;
  }
  const titleMatch = htmlStr.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? cleanText(titleMatch[1]) : '';
  if (/^вход$/i.test(title) && !/\/view\/\d+/i.test(htmlStr)) {
    return 'Вставленная страница является страницей входа (/site/login). Авторизуйтесь в браузере и скопируйте HTML уже со списком тендеров.';
  }
  return null;
}

async function fetchHtml(
  targetUrl: string,
  platform: PlatformId,
  requestUserAgent?: string,
  searchParams?: BrowserSearchParams,
): Promise<{
  html: string;
  extraHtmls?: string[];
  finalUrl: string;
  jsonPayloads?: BrowserJsonPayload[];
  searchApplied?: boolean;
}> {
  const resolved = resolveSafePlatformUrl(targetUrl, platform);
  if (!resolved) {
    throw new UpstreamFetchError(
      'Недопустимый URL: разрешены только адреса goszakupki.by, icetrade.by, gias.by и ahstep.ru',
      'INVALID_URL',
      'Запрошенный адрес не относится к разрешённому домену',
    );
  }

  const allowSelfSigned = process.env.GOSZAKUPKI_ALLOW_SELF_SIGNED === 'true';

  try {
    // Primary transport for gias.by (hash-routed SPA) and icetrade.by (JS Verification bypass): local Chrome/Edge/Chromium
    if ((platform === 'icetrade' || platform === 'gias') && isBrowserFetchAvailable()) {
      const browserRes = await fetchHtmlViaBrowser(
        resolved.url,
        platform === 'gias'
          ? { waitForSpa: true, captureJson: true, searchParams, targetCount: MAX_ITEMS }
          : {},
      ).catch(() => null);
      if (browserRes) {
        if (browserRes.cookies.length > 0) {
          for (const c of browserRes.cookies) {
            sessionStates[platform].cookies.set(c.name, c.value);
          }
          if (browserRes.userAgent) {
            sessionStates[platform].userAgent = browserRes.userAgent;
          }
          sessionStates[platform].warmedUp = true;
        }
        if (browserRes.status === 403) {
          clearSessionCookies(platform);
          const cleanBody = cleanText(
            browserRes.html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '),
          );
          const hostName = platform === 'gias' ? 'gias.by' : 'icetrade.by';
          throw new UpstreamFetchError(
            `${hostName} ответил ошибкой HTTP 403 даже через локальный браузер (вероятно, блокировка по IP сервера или региональное ограничение)`,
            'HTTP_403',
            cleanBody ? `HTTP 403: ${cleanBody.slice(0, 240)}` : 'HTTP 403 Forbidden',
          );
        }
        if (!isVerificationHtml(browserRes.html) && browserRes.html.length > 300) {
          if (platform === 'icetrade') {
            const csrfMatch = browserRes.html.match(
              /name=["']csrftoken["'][^>]*value=["']([^"']+)["']/i,
            );
            if (csrfMatch?.[1]) {
              sessionStates.icetrade.csrfToken = csrfMatch[1];
            }
          }
          return {
            html: browserRes.html,
            extraHtmls: browserRes.extraHtmls,
            finalUrl: browserRes.finalUrl,
            jsonPayloads: browserRes.jsonPayloads,
            searchApplied: browserRes.searchApplied,
          };
        }
      }
    }

    await ensureSessionWarmup(platform, allowSelfSigned, requestUserAgent);

    let result = await performGetWithTlsAndCookies(
      platform === 'gias' ? PLATFORMS.gias.warmupUrl : resolved.url,
      platform,
      allowSelfSigned,
      requestUserAgent,
    );

    if (isVerificationHtml(result.html)) {
      const metaRefreshMatch = result.html.match(
        /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"';\s>]+)/i,
      );
      if (metaRefreshMatch?.[1]) {
        const nextResolved = resolveSafePlatformUrl(
          new URL(metaRefreshMatch[1], result.finalUrl).toString(),
          platform,
        );
        if (nextResolved) {
          result = await performGetWithTlsAndCookies(
            nextResolved.url,
            platform,
            allowSelfSigned,
            requestUserAgent,
          );
        }
      }
    }

    const finalPath = new URL(result.finalUrl).pathname;
    if (finalPath.startsWith('/site/login') || finalPath.startsWith('/login')) {
      const host =
        platform === 'icetrade'
          ? 'icetrade.by'
          : platform === 'gias'
            ? 'gias.by'
            : platform === 'ahstep'
              ? 'ahstep.ru'
              : 'goszakupki.by';
      const envName =
        platform === 'icetrade'
          ? 'ICETRADE_COOKIE'
          : platform === 'gias'
            ? 'GIAS_COOKIE'
            : platform === 'ahstep'
              ? 'AHSTEP_COOKIE'
              : 'GOSZAKUPKI_COOKIE';
      throw new UpstreamFetchError(
        `Портал ${host} требует авторизацию и перенаправил запрос на ${finalPath}`,
        'AUTH_REQUIRED',
        `Авторизуйтесь на ${host} в браузере, скопируйте Cookie сессии (например PHPSESSID) и вставьте ниже или задайте ${envName} в .env`,
      );
    }

    if (isVerificationHtml(result.html)) {
      const host =
        platform === 'icetrade'
          ? 'icetrade.by'
          : platform === 'gias'
            ? 'gias.by'
            : platform === 'ahstep'
              ? 'ahstep.ru'
              : 'goszakupki.by';
      const browserHint = isBrowserFetchAvailable()
        ? 'Локальный браузер на сервере не смог пройти проверку за отведённое время.'
        : 'На сервере не найден Chrome/Edge/Chromium для автоматического прохождения JS-проверки (можно задать ICETRADE_BROWSER_PATH в .env).';
      throw new UpstreamFetchError(
        `Портал ${host} требует прохождения браузерной проверки ("Verification").`,
        'BOT_VERIFICATION',
        `${browserHint} Вы можете открыть страницу в вашем браузере и загрузить её HTML ниже.`,
      );
    }

    if (platform === 'gias') {
      const hasStaticRows = /\/purchase\/current\/[0-9a-f-]{8,}/i.test(result.html);
      if (!hasStaticRows) {
        const browserHint = isBrowserFetchAvailable()
          ? 'Локальный браузер на сервере не дождался отрисовки данных gias.by.'
          : 'На сервере не найден Chrome/Edge/Chromium (укажите CHROME_PATH / ICETRADE_BROWSER_PATH в .env), поэтому SPA-интерфейс gias.by не может выполниться без браузера.';
        throw new UpstreamFetchError(
          'gias.by работает как клиентское SPA-приложение (#/purchase/current) и требует запуска в браузере.',
          'SPA_BROWSER_REQUIRED',
          `${browserHint} Откройте ссылку в своём браузере, сохраните страницу (Ctrl+S → «Веб-страница, полностью») и загрузите файл .html ниже.`,
        );
      }
    }

    return result;
  } catch (err: unknown) {
    throw formatFetchError(err, platform);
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
  const uuidMatch = url.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (uuidMatch) {
    return uuidMatch[1];
  }
  const ahstepMatch = url.match(/\/tenders\/tender(\d+)(?:[/?#]|$)/i);
  if (ahstepMatch) {
    return ahstepMatch[1];
  }
  const match = url.match(/\/(\d+)(?:[/?#]|$)/);
  return match ? match[1] : '';
}

function isTenderDetailHref(rawHref: string): boolean {
  if (!rawHref || rawHref === '#' || rawHref.startsWith('javascript:')) {
    return false;
  }
  return (
    /\/purchase\/current\/[0-9a-z-]{6,}/i.test(rawHref) ||
    /\/tenders\/tender\d+/i.test(rawHref) ||
    /\/(view|single-source|auction|request|marketing|contest|tender|negotiations|procedure)\b/i.test(
      rawHref,
    ) ||
    /\/tenders\/all\/view\/\d+/i.test(rawHref) ||
    /\/\d{5,}(?:[/?#]|$)/.test(rawHref)
  );
}

export function parsePostedTendersHtml(
  html: string,
  requestUrl: string,
  finalUrl: string = requestUrl,
  platform: PlatformId = 'goszakupki',
  maxItems: number = MAX_ITEMS,
): TendersResponse {
  const $ = cheerio.load(html);

  const summaryHint = cleanText(
    $('.grid-view .summary, .list-view .summary, .summary, .pager .info, .pagination-info')
      .first()
      .text(),
  );

  const candidateTables = $(
    '.grid-view table, table.auctions-list, table#auctions-list, table.items, table.list, table.table, #w0 table, table',
  ).toArray();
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
    let fallbackScore = 0;
    for (const table of candidateTables) {
      const $t = $(table);
      const dataRows = $t.find('tbody tr:not(.filters), tr:not(.filters)').toArray();
      const nonEmptyRows = dataRows.filter((r) => $(r).find('td').length >= 2);
      const maxCols = nonEmptyRows.reduce(
        (max, r) => Math.max(max, $(r).find('td').length),
        0,
      );
      const score = nonEmptyRows.length * maxCols;
      if (nonEmptyRows.length >= 2 && maxCols >= 2 && score > fallbackScore) {
        fallbackScore = score;
        targetTable = table;
      }
    }
    if (!targetTable) {
      targetTable = candidateTables.find(
        (t) => $(t).find('tbody tr:not(.filters) td, tr:not(.filters) td').length > 0,
      );
    }
  }

  const extractPriceFromColumns = (cols: TenderColumn[]): string =>
    findColumnByHeader(cols, [/стоимост/i, /цена/i, /сумм/i, /бюджет/i, /ориентир/i]) ||
    cols.find((c) => /\b(BYN|USD|EUR|RUB|RUR|руб\.?)\b/i.test(c.value))?.value ||
    cols.find((c) => /^\d[\d\s\u00a0]*[.,]\d{2}(?:\s|$)/i.test(c.value) && c.value.length < 32)
      ?.value ||
    '';

  const items: TenderSummary[] = [];

  if (platform === 'ahstep' || ($('.tender').length > 0 && $('.table-head').length > 0)) {
    $('.tender').each((_idx, card) => {
      if (items.length >= maxItems) {
        return;
      }
      const $cols = $(card).children('div');
      if ($cols.length < 3) {
        return;
      }
      const numText = cleanText($cols.eq(0).text());
      const $link = $cols.eq(1).find('a[href]').first();
      const rawHref = $link.attr('href') || '';
      const safeUrl =
        (rawHref ? resolveSafePlatformUrl(rawHref, platform)?.url : null) || requestUrl;
      const titleText =
        cleanText($link.text()) ||
        cleanText($cols.eq(1).text()) ||
        'Закупка АО Агрохолдинг «СТЕПЬ»';
      const deadlineText = cleanText($cols.eq(2).text());
      const winnerText = $cols.length >= 5 ? cleanText($cols.eq(3).text()) : '';
      const statusRaw =
        $cols.length >= 5
          ? cleanText($cols.eq(4).find('.tender-status').first().text() || $cols.eq(4).text())
          : cleanText($cols.eq($cols.length - 1).text());

      // Strictly keep only tenders with active status «Идёт приём предложений»
      if (platform === 'ahstep' && !/ид[её]т\s+при[её]м\s+предложений/i.test(statusRaw)) {
        return;
      }

      const procTypeMatch = titleText.match(
        /(открыт\S+\s+запрос\S+\s+предложени\S+|запрос\S+\s+предложени\S+|открыт\S+\s+аукцион\S+|аукцион\S+|конкурс\S+)/i,
      );
      const typeText = procTypeMatch ? procTypeMatch[1] : '';
      const customerText = 'АО Агрохолдинг «СТЕПЬ»';
      const id = extractIdFromUrl(safeUrl) || numText || String(items.length + 1);
      const columns: TenderColumn[] = [
        { label: '№ закупочной процедуры', value: numText || id, href: safeUrl },
        { label: 'Наименование закупки', value: titleText, href: safeUrl },
        { label: 'Организатор', value: customerText },
        ...(deadlineText ? [{ label: 'Срок окончания подачи заявок', value: deadlineText }] : []),
        ...(winnerText ? [{ label: 'Победитель', value: winnerText }] : []),
        { label: 'Текущий статус', value: statusRaw || 'Идёт приём предложений' },
      ];

      items.push({
        index: items.length + 1,
        id,
        number: numText || id,
        title: titleText,
        url: safeUrl,
        customer: customerText,
        type: typeText,
        status: statusRaw || 'Идёт приём предложений',
        price: '',
        deadline: deadlineText,
        columns,
      });
    });
  }

  if (items.length === 0 && targetTable) {
    const $table = $(targetTable);
    const headers: string[] = [];

    const headerRows = $table.find('thead tr:not(.filters)').toArray();
    const headerRow =
      headerRows.length > 0
        ? headerRows[0]
        : $table.find('tr.head, tr:has(th)').first().get(0);

    if (headerRow) {
      $(headerRow)
        .find('th, td')
        .each((idx, cell) => {
          const text = cleanText($(cell).text());
          headers.push(text || `Колонка ${idx + 1}`);
        });
    }

    const bodyRows = $table.find('tbody tr:not(.filters):not(.head)').toArray();
    const rows =
      bodyRows.length > 0
        ? bodyRows
        : $table
            .find('tr:not(.filters):not(.head)')
            .toArray()
            .filter(
              (r) =>
                r !== headerRow &&
                $(r).closest('thead').length === 0 &&
                $(r).find('td').length > 0,
            );

    for (const row of rows) {
      if (items.length >= maxItems) {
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
        const safeHref = rawHref
          ? resolveSafePlatformUrl(rawHref, platform)?.url || undefined
          : undefined;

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
        const resolved = rawHref ? resolveSafePlatformUrl(rawHref, platform)?.url || null : null;
        if (resolved) {
          primaryLinkUrl = resolved;
          primaryLinkText = cleanText($rowLink.text());
        }
      }

      const rowText = cleanText($(row).text());
      if (
        ($cells.length === 1 && !primaryLinkUrl) ||
        /ничего не найдено|записей не найдено|по вашему запросу ничего/i.test(rowText)
      ) {
        continue;
      }

      const dataKey = $(row).attr('data-key') || '';
      const number =
        findColumnByHeader(columns, [/номер/i, /№/i, /код/i, /реестр/i]) ||
        dataKey ||
        extractIdFromUrl(primaryLinkUrl) ||
        columns[0]?.value ||
        String(items.length + 1);

      const title =
        findColumnByHeader(columns, [/краткое описан/i, /наименован/i, /предмет/i, /описан/i, /закупк/i]) ||
        primaryLinkText ||
        columns[0]?.value ||
        columns[1]?.value ||
        'Без названия';

      const customer =
        findColumnByHeader(columns, [/заказчик/i, /организатор/i, /наименование организац/i]) ||
        (columns[1]?.value && columns[1].value !== title ? columns[1].value : '') ||
        '';

      const type = findColumnByHeader(columns, [/вид/i, /тип/i, /процедур/i]);
      const status = findColumnByHeader(columns, [/статус/i, /состоян/i]);
      const price = extractPriceFromColumns(columns);
      const deadline = findColumnByHeader(columns, [
        /окончан/i,
        /срок/i,
        /дата/i,
        /подач/i,
        /размещ/i,
      ]);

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

  // Fallback Strategy 2: ListView / card blocks with data-key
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
      const safeUrl = rawHref ? resolveSafePlatformUrl(rawHref, platform)?.url || null : null;
      if (!safeUrl) {
        continue;
      }

      const dataKey = $card.attr('data-key') || '';
      const linkText = cleanText($link.text());
      const fullText = cleanText($card.text());
      const id = extractIdFromUrl(safeUrl) || dataKey || String(items.length + 1);
      const priceMatch = fullText.match(/(\d[\d\s\u00a0]*[.,]\d{2}\s*(?:BYN|USD|EUR|RUB|руб\.?)?)/i);

      items.push({
        index: items.length + 1,
        id,
        number: dataKey || id,
        title: linkText || fullText.slice(0, 160),
        url: safeUrl,
        customer: '',
        type: '',
        status: '',
        price: priceMatch ? cleanText(priceMatch[1]) : '',
        deadline: '',
        columns: [
          { label: 'Номер', value: dataKey || id },
          { label: 'Закупка', value: linkText || fullText, href: safeUrl },
          ...(fullText && fullText !== linkText ? [{ label: 'Описание', value: fullText }] : []),
        ],
      });
    }
  }

  // Fallback Strategy 2b: ARIA / div-based grids used by SPA frameworks (gias.by)
  if (items.length === 0) {
    const gridContainer = $(
      '[role="table"], [role="grid"], .ant-table, .mat-table, .p-datatable',
    ).first();
    const gridHeaders = gridContainer
      .find('[role="columnheader"], .ant-table-thead th, .mat-header-cell, .p-datatable-thead th, thead th, thead td')
      .map((_i, cell) => cleanText($(cell).text()))
      .get()
      .filter(Boolean);

    const gridRows = $(
      '[role="table"] [role="row"], [role="grid"] [role="row"], .ant-table-row, .mat-row, .p-datatable-tbody > tr',
    ).toArray();
    for (const row of gridRows) {
      if (items.length >= MAX_ITEMS) {
        break;
      }
      const $row = $(row);
      const $cells = $row.find('[role="cell"], [role="gridcell"], td, .mat-cell');
      if ($cells.length < 2) {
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
        const safeHref = rawHref
          ? resolveSafePlatformUrl(rawHref, platform)?.url || undefined
          : undefined;
        if (safeHref && (!primaryLinkUrl || isTenderDetailHref(rawHref))) {
          primaryLinkUrl = safeHref;
          primaryLinkText = cleanText($link.text());
        }
        columns.push({ label: gridHeaders[idx] || `Колонка ${idx + 1}`, value, href: safeHref });
      });

      const id = extractIdFromUrl(primaryLinkUrl) || String(items.length + 1);
      const title =
        findColumnByHeader(columns, [/предмет/i, /наименован/i, /описан/i, /закупк/i]) ||
        primaryLinkText ||
        columns[1]?.value ||
        columns[0]?.value ||
        'Без названия';
      if (!title || /^(наименование|номер закупки|предмет)$/i.test(columns[0]?.value || '')) {
        continue;
      }

      const number =
        findColumnByHeader(columns, [/номер/i, /№/i, /код/i]) || columns[0]?.value || id;
      const customer =
        findColumnByHeader(columns, [/заказчик/i, /организатор/i, /организац/i]) ||
        (columns[2]?.value && columns[2].value !== title ? columns[2].value : '') ||
        '';
      const type = findColumnByHeader(columns, [/вид/i, /тип/i, /процедур/i]);
      const status = findColumnByHeader(columns, [/статус/i, /состоян/i]);
      const price = extractPriceFromColumns(columns);
      const deadline = findColumnByHeader(columns, [/окончан/i, /срок/i, /дата/i, /подач/i]);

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

  // Fallback Strategy 3: Direct tender detail links anywhere on page
  if (items.length === 0) {
    const seenUrls = new Set<string>();
    $('a[href]').each((_idx, el) => {
      if (items.length >= MAX_ITEMS) {
        return;
      }
      const rawHref = $(el).attr('href') || '';
      if (
        !/\/view\/\d+|\/single-source\/view\/|\/tenders\/all\/view\/|\/purchase\/current\/[0-9a-z-]{6,}/i.test(
          rawHref,
        )
      ) {
        return;
      }
      const safeUrl = resolveSafePlatformUrl(rawHref, platform)?.url || null;
      if (!safeUrl || seenUrls.has(safeUrl)) {
        return;
      }
      seenUrls.add(safeUrl);
      const $container = $(el).closest('tr, [role="row"], li, article, .panel, .card, div');
      const containerText = cleanText($container.text());
      const title = cleanText($(el).text()) || containerText.slice(0, 140) || safeUrl;
      const id = extractIdFromUrl(safeUrl) || String(items.length + 1);
      const priceMatch = containerText.match(
        /(\d[\d\s\u00a0]*[.,]\d{2}\s*(?:BYN|USD|EUR|RUB|руб\.?)?)/i,
      );

      items.push({
        index: items.length + 1,
        id,
        number: id,
        title,
        url: safeUrl,
        customer: '',
        type: '',
        status: '',
        price: priceMatch ? cleanText(priceMatch[1]) : '',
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
    platform,
    items,
    requestUrl,
    totalHint: summaryHint,
    fetchedAt: new Date().toISOString(),
    debugInfo,
  };
}

export function parseTenderDetailHtml(
  html: string,
  tenderUrl: string,
  platform: PlatformId = 'goszakupki',
): TenderDetail {
  const $ = cheerio.load(html);

  const title =
    cleanText($('h1').first().text()) ||
    cleanText($('.page-header h1, .content-header h1, .tender_title, title').first().text()) ||
    'Карточка закупки';

  const subtitle = cleanText($('h2').first().text()) || undefined;

  const fields: TenderDetailField[] = [];
  const seenLabels = new Set<string>();
  const addField = (rawLabel: string, rawValue: string) => {
    const label = cleanText(rawLabel).replace(/:$/, '').trim();
    const value = cleanText(rawValue);
    if (!label || !value || label === value || label.length > 160 || value.length > 1800) {
      return;
    }
    if (/^(лоты|документы|меню|навигация|поиск)$/i.test(label)) {
      return;
    }
    const key = label.toLowerCase();
    if (seenLabels.has(key)) {
      return;
    }
    seenLabels.add(key);
    fields.push({ label, value });
  };

  $('table.detail-view tr, .detail-view tr, table.af-table tr, table.tbl tr, .panel table tr, .card table tr, table.table tr, table tr').each(
    (_idx, row) => {
      const $row = $(row);
      const $ths = $row.find('th');
      const $tds = $row.find('td');

      if ($ths.length === 1 && $tds.length === 1) {
        addField($ths.first().text(), $tds.first().text());
      } else if ($ths.length === 0 && $tds.length === 2) {
        addField($tds.eq(0).text(), $tds.eq(1).text());
      }
    },
  );

  $('dl').each((_idx, dl) => {
    const $dts = $(dl).find('dt');
    $dts.each((i, dt) => {
      addField($(dt).text(), $(dl).find('dd').eq(i).text());
    });
  });

  if (platform === 'ahstep') {
    const $container = $('.main-container').first();
    const paras = $container
      .find('p, li')
      .map((_i, el) => cleanText($(el).text()))
      .get()
      .filter(Boolean);
    const dedupParas: string[] = [];
    for (const p of paras) {
      if (!dedupParas.includes(p)) {
        dedupParas.push(p);
      }
    }
    const procNumMatch = title.match(/№\s*([A-Za-zА-Яа-я0-9_-]+)/);
    if (procNumMatch?.[1]) {
      addField('№ закупочной процедуры', procNumMatch[1]);
    }
    let sectionIdx = 0;
    const sectionBuckets: Record<number, string[]> = {};
    const extraNotes: string[] = [];
    for (const line of dedupParas) {
      if (/^уведомление\s*о проведении/i.test(line)) {
        continue;
      }
      const numMatch = line.match(/^([1-5])\.\s*(.*)$/);
      if (numMatch) {
        sectionIdx = Number(numMatch[1]);
        sectionBuckets[sectionIdx] = [numMatch[2] || line];
      } else if (/^внимание!/i.test(line)) {
        extraNotes.push(line);
      } else if (sectionIdx > 0 && sectionIdx <= 5) {
        sectionBuckets[sectionIdx] = sectionBuckets[sectionIdx] || [];
        sectionBuckets[sectionIdx].push(line);
      }
    }
    const sectionLabels: Record<number, string> = {
      1: 'Предмет закупки и заказчик',
      2: 'Организатор и контакты',
      3: 'Порядок подачи предложений',
      4: 'Срок окончания приёма предложений',
      5: 'Правовые условия и примечания',
    };
    for (const k of [1, 2, 3, 4, 5]) {
      const bucket = sectionBuckets[k];
      if (bucket && bucket.length > 0) {
        addField(sectionLabels[k], bucket.join(' · '));
      }
    }
    if (extraNotes.length > 0) {
      addField('Важное примечание', extraNotes.join(' '));
    }
  }

  // SPA / div-card label-value pairs (used heavily by gias.by Angular views)
  if (platform !== 'ahstep') {
    $(
      'main div, main li, .content div, .card div, .panel div, .ant-descriptions-row, .row, .form-group, div, li',
    ).each((_idx, el) => {
    if (fields.length >= 60) {
      return;
    }
    const $el = $(el);
    if ($el.closest('nav, header, footer, script, style, table, select').length > 0) {
      return;
    }
    if ($el.find('table, input, textarea, select').length > 0) {
      return;
    }
    const $children = $el.children();
    if ($children.length !== 2) {
      return;
    }
    const $first = $children.eq(0);
    const $second = $children.eq(1);
    if (
      $first.children().length > 2 ||
      $second.find('table, .row, .form-group, .ant-descriptions-row, li').length > 0 ||
      $second.find('div').length >= 3
    ) {
      return;
    }
    const labelText = cleanText($first.text());
    const valueText = cleanText($second.text());
    if (
      !labelText ||
      !valueText ||
      labelText.length > 130 ||
      valueText.length > 1200 ||
      $el.text().length > 1400
    ) {
      return;
    }
    if ($first.is('h1, h2, h3, h4, h5')) {
      return;
    }
    // Skip navigation/tab strips where both children look like short buttons
    if ($first.is('a, button') && $second.is('a, button')) {
      return;
    }
    addField(labelText, valueText);
  });

  // Fallback for Bootstrap multi-pair .row / single-child label + text node patterns
  $('label, strong, [class*="label"], [class*="field-name"]').each((_idx, el) => {
    if (fields.length >= 60) {
      return;
    }
    const $lbl = $(el);
    if ($lbl.closest('nav, header, footer, script, style, table, select, form').length > 0) {
      return;
    }
    const labelText = cleanText($lbl.text());
    if (!labelText || labelText.length > 130) {
      return;
    }
    const $next = $lbl.next();
    if (
      $next.length === 1 &&
      !$next.is('label, strong, table, input, select, textarea, h1, h2, h3, h4, h5, [class*="label"]') &&
      $next.find('table, div div div').length === 0
    ) {
      const nextText = cleanText($next.text());
      if (nextText && nextText.length <= 1200) {
        addField(labelText, nextText);
        return;
      }
    }
      const $parent = $lbl.parent();
      if ($parent.length === 1 && $parent.children().length === 1 && $parent.find('table').length === 0) {
        const parentText = cleanText($parent.text());
        if (parentText.length > labelText.length && parentText.startsWith(labelText)) {
          const remainder = cleanText(parentText.slice(labelText.length));
          if (remainder && remainder.length <= 1200) {
            addField(labelText, remainder);
          }
        }
      }
    });
  }

  const documents: TenderDocument[] = [];
  const seenDocKeys = new Set<string>();
  const addDocument = (rawTitle: string, rawUrl: string) => {
    const docTitle = cleanText(rawTitle) || 'Документ';
    const safeUrl = resolveSafePlatformUrl(rawUrl, platform)?.url || tenderUrl;
    const dedupKey = `${docTitle.toLowerCase()}|${safeUrl}`;
    if (seenDocKeys.has(dedupKey)) {
      return;
    }
    seenDocKeys.add(dedupKey);
    documents.push({ title: docTitle, url: safeUrl });
  };

  let lotsHeaders: string[] = [];
  let lots: TenderLot[] = [];
  let lotsScore = 0;

  const inspectGridForLotsOrDocs = (
    headers: string[],
    rowsCells: string[][],
    rowLinks: Array<string | null>,
    sectionHint: string,
  ) => {
    const headerJoined = headers.join(' ');
    const isDocsTable =
      /файл|документ|вид документа|вложени/i.test(headerJoined) ||
      (/документ/i.test(sectionHint) && !/лот|стоимост|цена/i.test(headerJoined));

    if (isDocsTable) {
      let fileIdx = headers.findIndex((h) => /файл/i.test(h));
      if (fileIdx < 0) {
        fileIdx = headers.findIndex((h) => /наименован|назван|имя/i.test(h));
      }
      const dateIdx = headers.findIndex((h) => /дат/i.test(h));
      const typeIdx = headers.findIndex((h) => /вид|тип/i.test(h));
      const validCell = (v: string | undefined): string =>
        v && v !== '-' && v !== '—' ? v : '';
      for (let i = 0; i < rowsCells.length; i += 1) {
        const cols = rowsCells[i];
        const fileCell =
          validCell(fileIdx >= 0 ? cols[fileIdx] : '') ||
          cols.find((c) => /\.[a-z0-9]{2,5}$/i.test(c)) ||
          validCell(cols[cols.length - 1]);
        const typeCell = validCell(typeIdx >= 0 ? cols[typeIdx] : '');
        const dateCell = validCell(dateIdx >= 0 ? cols[dateIdx] : '');
        const namePart = [typeCell, fileCell || cols.filter((c) => Boolean(validCell(c))).join(' · ')]
          .filter(Boolean)
          .join(' — ');
        const fullDocTitle = dateCell ? `${namePart} (${dateCell})` : namePart;
        if (fullDocTitle) {
          addDocument(fullDocTitle, rowLinks[i] || tenderUrl);
        }
      }
      return;
    }

    if (headers.length >= 2 && rowsCells.length > 0) {
      const isStrongLotTable =
        /лот|предмет|количеств|стоимост|цена/i.test(headerJoined) || /лот/i.test(sectionHint);
      const score = (isStrongLotTable ? 100 : 10) + headers.length * 5 + rowsCells.length;
      if ((headers.length >= 3 || isStrongLotTable) && score > lotsScore) {
        lotsScore = score;
        lotsHeaders = headers;
        lots = rowsCells.slice(0, 40).map((cols) => ({ columns: cols }));
      }
    }
  };

  $('table').each((_idx, table) => {
    const $table = $(table);
    if ($table.hasClass('detail-view') || $table.hasClass('af-table')) {
      return;
    }

    const sectionHint = cleanText(
      $table.prevAll('h1, h2, h3, h4, h5, .title, .card-title').first().text(),
    );
    const firstTr = $table.find('tr').first();
    const firstTrHasHeaders = firstTr.find('th').length >= 2;

    let headers = $table
      .find('thead th, thead td, tr.head th, tr.head td')
      .map((_i, cell) => cleanText($(cell).text()))
      .get()
      .filter(Boolean);

    if (headers.length === 0 && firstTrHasHeaders) {
      headers = firstTr
        .find('th, td')
        .map((_i, cell) => cleanText($(cell).text()))
        .get()
        .filter(Boolean);
    }

    if (headers.length < 2) {
      return;
    }

    const tbodyRows = $table.find('tbody tr:not(.head)').toArray();
    const candidateRows =
      tbodyRows.length > 0
        ? tbodyRows
        : $table
            .find('tr:not(.head)')
            .toArray()
            .filter((r) => $(r).closest('thead').length === 0);
    const dataRows = candidateRows.filter((r) => {
      if (firstTrHasHeaders && r === firstTr.get(0)) {
        return false;
      }
      return $(r).find('td').length >= 2;
    });

    if (dataRows.length === 0) {
      return;
    }

    const rowsCells: string[][] = [];
    const rowLinks: Array<string | null> = [];
    for (const r of dataRows.slice(0, 40)) {
      const cols = $(r)
        .find('td')
        .map((_i, td) => cleanText($(td).text()))
        .get();
      if (cols.some(Boolean)) {
        rowsCells.push(cols);
        const href =
          $(r)
            .find('a[href]')
            .filter((_i, a) => Boolean($(a).attr('href') && !$(a).attr('href')?.startsWith('#')))
            .first()
            .attr('href') || null;
        rowLinks.push(href);
      }
    }

    inspectGridForLotsOrDocs(headers, rowsCells, rowLinks, sectionHint);
  });

  // Also support ARIA / div tables for lots & documents on Angular SPAs
  $('[role="table"], [role="grid"], .ant-table, .mat-table').each((_idx, el) => {
    const $grid = $(el);
    const sectionHint = cleanText(
      $grid.prevAll('h1, h2, h3, h4, h5, .title, .card-title').first().text(),
    );
    const headers = $grid
      .find('[role="columnheader"], .mat-header-cell, .ant-table-thead th')
      .map((_i, c) => cleanText($(c).text()))
      .get()
      .filter(Boolean);
    if (headers.length < 2) {
      return;
    }
    const rows = $grid
      .find('[role="row"], .mat-row, .ant-table-row')
      .toArray()
      .filter((r) => $(r).find('[role="cell"], [role="gridcell"], .mat-cell, td').length >= 2);
    if (rows.length === 0) {
      return;
    }
    const rowsCells = rows.slice(0, 40).map((r) =>
      $(r)
        .find('[role="cell"], [role="gridcell"], .mat-cell, td')
        .map((_i, c) => cleanText($(c).text()))
        .get(),
    );
    const rowLinks = rows
      .slice(0, 40)
      .map((r) => $(r).find('a[href]').first().attr('href') || null);
    inspectGridForLotsOrDocs(headers, rowsCells, rowLinks, sectionHint);
  });

  $('a[href]').each((_idx, anchor) => {
    const rawHref = ($(anchor).attr('href') || '').replace(/\\/g, '/');
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      !/storage\/tenders|download|file|upload|doc|pdf|docx|xlsx|zip|rar/i.test(rawHref)
    ) {
      return;
    }
    const safeUrl = resolveSafePlatformUrl(rawHref, platform)?.url || null;
    if (!safeUrl) {
      return;
    }
    addDocument(cleanText($(anchor).text()) || 'Документ', safeUrl);
  });

  // Catch document filename spans/buttons inside document lists without <a href>
  $('a, button, span, td, li').each((_idx, el) => {
    if (documents.length >= 40) {
      return;
    }
    const $el = $(el);
    if ($el.children().length > 0) {
      return;
    }
    const text = cleanText($el.text());
    if (
      text.length >= 5 &&
      text.length <= 180 &&
      /^[^\s/\\][^/\\]*\.(?:pdf|docx?|xlsx?|zip|rar|7z|rtf|txt|csv|ods|odt)$/i.test(text) &&
      !documents.some((d) => d.title.toLowerCase().includes(text.toLowerCase()))
    ) {
      const parentHref = $el.closest('a[href]').attr('href') || '';
      addDocument(text, parentHref || tenderUrl);
    }
  });

  return {
    platform,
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

function formatJsonScalar(val: unknown): string {
  if (typeof val === 'string' && val.trim()) {
    return cleanText(val);
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  return '';
}

function extractNestedValue(obj: Record<string, unknown>): string {
  const priorityKeys = [
    'fullName',
    'shortName',
    'orgName',
    'organizationName',
    'name',
    'title',
    'text',
    'label',
    'ru',
    'value',
    'amount',
    'sum',
    'summa',
    'price',
    'cost',
    'totalCost',
    'estimatedPrice',
    'orientCost',
    'code',
  ];
  for (const k of priorityKeys) {
    const scalar = formatJsonScalar(obj[k]);
    if (scalar) {
      const currency =
        formatJsonScalar(obj.currencyCode) ||
        formatJsonScalar(obj.currencyName) ||
        (obj.currency && typeof obj.currency === 'object'
          ? extractNestedValue(obj.currency as Record<string, unknown>)
          : formatJsonScalar(obj.currency));
      if (
        (k === 'value' ||
          k === 'amount' ||
          k === 'sum' ||
          k === 'summa' ||
          k === 'price' ||
          k === 'cost' ||
          k === 'totalCost' ||
          k === 'estimatedPrice' ||
          k === 'orientCost') &&
        currency &&
        !scalar.includes(currency)
      ) {
        return `${scalar} ${currency}`;
      }
      return scalar;
    }
  }
  return '';
}

function pickJsonString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    const scalar = formatJsonScalar(val);
    if (scalar) {
      return scalar;
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const nestedStr = extractNestedValue(val as Record<string, unknown>);
      if (nestedStr) {
        return nestedStr;
      }
    }
  }
  return '';
}

function pickJsonByKeyRegex(obj: Record<string, unknown>, regex: RegExp): string {
  for (const [k, val] of Object.entries(obj)) {
    if (!regex.test(k)) {
      continue;
    }
    const scalar = formatJsonScalar(val);
    if (scalar) {
      return scalar;
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const nestedStr = extractNestedValue(val as Record<string, unknown>);
      if (nestedStr) {
        return nestedStr;
      }
    }
  }
  return '';
}

function parseNumericMoney(raw: string): number | null {
  if (!raw) {
    return null;
  }
  const cleaned = raw
    .replace(/\b(BYN|USD|EUR|RUB|RUR|руб\.?)\b/gi, '')
    .replace(/[\s\u00a0]/g, '')
    .replace(',', '.')
    .trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return null;
  }
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function formatMoneyDisplay(raw: string, currencyHint: string = ''): string {
  const cleanedRaw = cleanText(raw);
  if (!cleanedRaw) {
    return '';
  }
  const currencyMatch = cleanedRaw.match(/\b(BYN|USD|EUR|RUB|RUR)\b/i);
  const effectiveCurrency = currencyMatch?.[1]?.toUpperCase() || currencyHint;
  const num = parseNumericMoney(cleanedRaw);
  if (num === null) {
    return effectiveCurrency && !cleanedRaw.includes(effectiveCurrency)
      ? `${cleanedRaw} ${effectiveCurrency}`
      : cleanedRaw;
  }
  const formatted = new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
  return effectiveCurrency ? `${formatted} ${effectiveCurrency}` : formatted;
}

function pickArrayProp(
  obj: Record<string, unknown>,
  keys: string[],
): Record<string, unknown>[] {
  for (const k of keys) {
    const val = obj[k];
    if (Array.isArray(val)) {
      const objs = val.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      );
      if (objs.length > 0) {
        return objs;
      }
    }
  }
  return [];
}

const PRICE_KEYS = [
  'estimatedPrice',
  'totalCost',
  'totalPrice',
  'totalSum',
  'contractPrice',
  'maxPrice',
  'orientCost',
  'orientPrice',
  'planSum',
  'planCost',
  'lotCost',
  'lotPrice',
  'costWithVat',
  'priceWithVat',
  'priceByn',
  'costByn',
  'priceValue',
  'costValue',
  'summa',
  'price',
  'cost',
  'amount',
  'sum',
  'budget',
];

function extractLotsCostSummary(
  row: Record<string, unknown>,
  rowCurrency: string,
): string {
  const lots = pickArrayProp(row, [
    'lots',
    'lotList',
    'purchaseLots',
    'lotsInfo',
    'items',
    'positions',
  ]);
  if (lots.length === 0) {
    return '';
  }

  let total = 0;
  let numericHits = 0;
  let fallbackPrice = '';
  let detectedCurrency = rowCurrency;

  for (const lot of lots) {
    const lotCurrency =
      pickJsonString(lot, ['currencyCode', 'currency', 'currencyName']) || detectedCurrency;
    if (lotCurrency && !detectedCurrency) {
      detectedCurrency = lotCurrency;
    }
    const lotPrice =
      pickJsonString(lot, PRICE_KEYS) ||
      pickJsonByKeyRegex(lot, /(price|cost|amount|budget|sum|orient)/i);
    if (lotPrice) {
      if (!fallbackPrice) {
        fallbackPrice = formatMoneyDisplay(lotPrice, lotCurrency);
      }
      const num = parseNumericMoney(lotPrice);
      if (num !== null) {
        total += num;
        numericHits += 1;
      }
    }
  }

  if (numericHits > 0) {
    return formatMoneyDisplay(String(total), detectedCurrency);
  }
  return fallbackPrice;
}

function collectCandidateArraysFromJson(
  node: unknown,
  depth: number = 0,
  out: Array<Record<string, unknown>[]> = [],
): Array<Record<string, unknown>[]> {
  if (!node || depth > 5) {
    return out;
  }
  if (Array.isArray(node)) {
    const objs = node.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    );
    if (objs.length > 0) {
      out.push(objs);
    }
    return out;
  }
  if (typeof node === 'object') {
    for (const val of Object.values(node as Record<string, unknown>)) {
      collectCandidateArraysFromJson(val, depth + 1, out);
    }
  }
  return out;
}

function extractGiasTendersFromJson(
  jsonPayloads: BrowserJsonPayload[],
  requestUrl: string,
): TenderSummary[] {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const dictionaryUrlPattern =
    /\/(nsi|dict|dictionaries|classifier|classifiers|industry|industries|okrb|region|regions|category|categories|menu|reference|references|sprav|statuses|types|currencies|branch|branches|tree)\b/i;
  const purchaseUrlPattern =
    /\/(purchase|purchases|tender|tenders|current|search|find|public|procedure|procedures|lot|lots)\b/i;

  const candidateGroups: Array<{ order: number; score: number; rows: TenderSummary[] }> = [];
  let bestScore = 0;

  for (let pIdx = 0; pIdx < jsonPayloads.length; pIdx += 1) {
    const payload = jsonPayloads[pIdx];
    const lowerUrl = payload.url.toLowerCase();
    if (dictionaryUrlPattern.test(lowerUrl)) {
      continue;
    }
    const urlBonus = purchaseUrlPattern.test(lowerUrl) ? 200 : 0;

    const arrays = collectCandidateArraysFromJson(payload.data);
    for (const arr of arrays) {
      const mapped: TenderSummary[] = [];
      let uuidHits = 0;
      let richFieldHits = 0;

      for (const rawRow of arr) {
        const nestedPurchase =
          rawRow.purchase && typeof rawRow.purchase === 'object' && !Array.isArray(rawRow.purchase)
            ? (rawRow.purchase as Record<string, unknown>)
            : null;
        const row = nestedPurchase ? { ...nestedPurchase, ...rawRow } : rawRow;

        const uuidCandidate =
          pickJsonString(row, [
            'purchaseUuid',
            'purchaseId',
            'procedureId',
            'guid',
            'uuid',
            'id',
          ]) || pickJsonByKeyRegex(row, /(purchase|procedure|tender).*?(id|uuid|guid)$/i);
        const hasUuid = uuidPattern.test(uuidCandidate);

        const lotsArr = pickArrayProp(row, [
          'lots',
          'lotList',
          'purchaseLots',
          'lotsInfo',
          'items',
        ]);
        const firstLot = lotsArr[0] || null;

        const title =
          pickJsonString(row, [
            'title',
            'purchaseName',
            'objectName',
            'objectPurchase',
            'purchaseObject',
            'subject',
            'subjectName',
            'name',
            'description',
            'shortName',
            'lotName',
          ]) ||
          pickJsonByKeyRegex(row, /(subject|purchaseName|object|lotName|title|caption)/i) ||
          (firstLot ? pickJsonString(firstLot, ['name', 'title', 'subject', 'lotName']) : '');

        const number =
          pickJsonString(row, [
            'regNumber',
            'regNum',
            'purchaseNumber',
            'publicNumber',
            'noticeNumber',
            'giasNumber',
            'aucNum',
            'purchaseCode',
            'sitePurchaseId',
            'number',
            'num',
          ]) || pickJsonByKeyRegex(row, /(reg|purchase|notice|auc|tender).*?(num|number|code)/i);

        const customer =
          pickJsonString(row, [
            'customerName',
            'customerTitle',
            'organizerName',
            'organizerTitle',
            'customerOrgName',
            'customerOrg',
            'organizationName',
            'customer',
            'organizer',
            'organization',
            'orgName',
            'customerShortName',
            'buyerName',
            'client',
          ]) || pickJsonByKeyRegex(row, /(customer|organizer|buyer|orgName|zakazchik)/i);

        const customerUnp =
          pickJsonString(row, ['customerUnp', 'organizerUnp', 'unp']) ||
          (row.customer && typeof row.customer === 'object'
            ? pickJsonString(row.customer as Record<string, unknown>, ['unp'])
            : '');

        const type =
          pickJsonString(row, [
            'procedureTypeName',
            'purchaseTypeName',
            'procedureType',
            'purchaseType',
            'typeName',
            'kindName',
            'type',
            'kind',
            'method',
          ]) || pickJsonByKeyRegex(row, /(procedureType|purchaseType|method)/i);

        const status =
          pickJsonString(row, [
            'purchaseStatusName',
            'statusName',
            'stateName',
            'purchaseState',
            'status',
            'state',
          ]) || pickJsonByKeyRegex(row, /(purchaseStatus|statusName|stateName)/i);

        const currency = pickJsonString(row, ['currencyCode', 'currency', 'currencyName']);
        const rowRawPrice =
          pickJsonString(row, PRICE_KEYS) ||
          pickJsonByKeyRegex(row, /(price|cost|amount|budget|sum|orient)/i);
        const lotsPrice = extractLotsCostSummary(row, currency);
        const formattedRowPrice = rowRawPrice ? formatMoneyDisplay(rowRawPrice, currency) : '';
        const price =
          (parseNumericMoney(formattedRowPrice) !== null ? formattedRowPrice : '') ||
          lotsPrice ||
          formattedRowPrice;

        const deadline =
          pickJsonString(row, [
            'requestEndDate',
            'submissionEndDate',
            'submissionDeadline',
            'offerEndDate',
            'proposalEndDate',
            'endDateTime',
            'dateEnd',
            'endDate',
            'deadline',
            'publishDate',
            'pubDate',
            'createdDate',
            'createDate',
          ]) || pickJsonByKeyRegex(row, /(endDate|deadline|dateEnd|submission|offerEnd|publishDate)/i);

        // Strictly reject classifier/category trees (which often have UUID + name/parentId only)
        const hasRealProcurementDetails = Boolean(customer || price || deadline || number);
        if (!hasRealProcurementDetails || (!title && !number)) {
          continue;
        }

        if (hasUuid) {
          uuidHits += 1;
        }
        richFieldHits += 1;

        const id = uuidCandidate || number || String(mapped.length + 1);
        const detailUrl = hasUuid
          ? `https://gias.by/gias/#/purchase/current/${uuidCandidate}`
          : requestUrl;

        const columns: TenderColumn[] = [];
        if (number) {
          columns.push({ label: 'Номер', value: number, href: detailUrl });
        }
        if (title) {
          columns.push({ label: 'Предмет закупки', value: title, href: detailUrl });
        }
        if (customer) {
          columns.push({ label: 'Заказчик', value: customer });
        }
        if (customerUnp) {
          columns.push({ label: 'УНП', value: customerUnp });
        }
        if (type) {
          columns.push({ label: 'Вид процедуры', value: type });
        }
        if (price) {
          columns.push({ label: 'Стоимость', value: price });
        }
        if (deadline) {
          columns.push({ label: 'Срок подачи', value: deadline });
        }
        if (status) {
          columns.push({ label: 'Статус', value: status });
        }

        mapped.push({
          index: mapped.length + 1,
          id,
          number: number || id,
          title: title || number || 'Закупка ГИАС',
          url: detailUrl,
          customer,
          type,
          status,
          price,
          deadline,
          columns,
        });
      }

      if (mapped.length === 0 || richFieldHits === 0) {
        continue;
      }

      const score = urlBonus + uuidHits * 50 + richFieldHits * 30 + Math.min(mapped.length, 50);
      candidateGroups.push({ order: pIdx, score, rows: mapped });
      if (score > bestScore) {
        bestScore = score;
      }
    }
  }

  if (candidateGroups.length === 0) {
    return [];
  }

  const threshold = bestScore * 0.45;
  const eligible = candidateGroups
    .filter((g) => g.score >= threshold)
    .sort((a, b) => b.rows.length - a.rows.length || a.order - b.order);

  const combined: TenderSummary[] = [];
  const seenKeys = new Set<string>();
  for (const group of eligible) {
    for (const row of group.rows) {
      const key = (row.id || row.number || row.title).toLowerCase();
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      combined.push({ ...row, index: combined.length + 1 });
      if (combined.length >= MAX_ITEMS) {
        return combined;
      }
    }
  }

  return combined;
}

function summarizeJsonPayloadsForDebug(jsonPayloads: BrowserJsonPayload[]): string {
  if (!jsonPayloads.length) {
    return '';
  }
  const parts: string[] = [];
  for (const p of jsonPayloads.slice(0, 8)) {
    let pathOnly = p.url;
    try {
      const u = new URL(p.url);
      pathOnly = `${u.pathname}${u.search}`;
    } catch {
      // Keep raw string
    }
    const arrays = collectCandidateArraysFromJson(p.data);
    const firstKeys =
      arrays[0]?.[0] ? Object.keys(arrays[0][0]).slice(0, 8).join(',') : 'no-array';
    const arrLen = arrays[0]?.length ?? 0;
    parts.push(`${pathOnly} [arr=${arrLen}; keys=${firstKeys}]`);
  }
  return `JSON XHR: ${parts.join(' | ')}`;
}

const GIAS_FIELD_LABELS: Record<string, string> = {
  regNumber: 'Регистрационный номер',
  regNum: 'Регистрационный номер',
  purchaseNumber: 'Номер закупки',
  publicNumber: 'Номер закупки',
  sitePurchaseId: 'Идентификационный номер закупки на сайте',
  etpUrl: 'Адрес сайта ЭТП',
  etpAddress: 'Адрес сайта ЭТП',
  siteUrl: 'Адрес сайта ЭТП',
  industryName: 'Отрасль',
  industry: 'Отрасль',
  branch: 'Отрасль',
  purchaseName: 'Наименование предмета закупки',
  objectName: 'Наименование предмета закупки',
  subject: 'Наименование предмета закупки',
  name: 'Наименование предмета закупки',
  title: 'Наименование предмета закупки',
  customerName: 'Наименование заказчика/организатора',
  customer: 'Заказчик',
  organizerName: 'Организатор',
  organizer: 'Организатор',
  customerAddress: 'Место нахождения заказчика/организатора',
  address: 'Место нахождения',
  customerUnp: 'УНП заказчика/организатора',
  organizerUnp: 'УНП организатора',
  unp: 'УНП',
  statusName: 'Состояние закупки',
  purchaseStatusName: 'Состояние закупки',
  stateName: 'Состояние закупки',
  status: 'Состояние закупки',
  procedureTypeName: 'Вид процедуры закупки',
  purchaseTypeName: 'Вид процедуры закупки',
  procedureType: 'Вид процедуры закупки',
  submissionEndDate: 'Дата окончания приема предложений',
  requestEndDate: 'Дата окончания приема предложений',
  offerEndDate: 'Дата окончания приема предложений',
  endDate: 'Дата окончания',
  publishDate: 'Дата и время размещения в ГИАС',
  createdDate: 'Дата размещения',
  requirements: 'Требования к участникам',
  organizerFee: 'Размер оплаты услуг организатора',
  conductedBy: 'Проводится',
  estimatedPrice: 'Ориентировочная стоимость',
  totalCost: 'Общая стоимость',
  totalPrice: 'Общая стоимость',
  price: 'Стоимость',
  cost: 'Стоимость',
  currency: 'Валюта',
  currencyCode: 'Валюта',
  contactPerson: 'Контактное лицо',
  contacts: 'Контакты',
  phone: 'Телефон',
  email: 'E-mail',
};

function unwrapGiasPayloadRoot(
  data: unknown,
  targetUuid: string,
): Record<string, unknown> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const root = data as Record<string, unknown>;
  const targetLower = targetUuid.toLowerCase();

  // Inspect root and common envelope wrappers (.data, .result, .payload, .purchase, .item)
  const envelopes: Record<string, unknown>[] = [root];
  for (const wrapperKey of ['data', 'result', 'payload', 'item', 'purchase', 'procedure']) {
    const inner = root[wrapperKey];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      envelopes.push(inner as Record<string, unknown>);
    }
  }

  for (const obj of envelopes) {
    if (targetLower) {
      for (const val of Object.values(obj)) {
        if (typeof val === 'string' && val.toLowerCase() === targetLower && Object.keys(obj).length >= 3) {
          return obj === root ? root : { ...root, ...obj };
        }
      }
    }
  }

  const deepMatch = findMatchingGiasObjectInJson(data, targetUuid);
  if (deepMatch) {
    return deepMatch === root ? root : { ...root, ...deepMatch };
  }

  // Fallback: if payload URL itself contained targetUuid and object has several keys
  if (Object.keys(root).length >= 3) {
    const candidateInner = envelopes[envelopes.length > 1 ? 1 : 0];
    return candidateInner === root ? root : { ...root, ...candidateInner };
  }
  return null;
}

function findMatchingGiasObjectInJson(
  node: unknown,
  targetUuid: string,
  depth: number = 0,
): Record<string, unknown> | null {
  if (!node || typeof node !== 'object' || depth > 5) {
    return null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findMatchingGiasObjectInJson(item, targetUuid, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }
  const obj = node as Record<string, unknown>;
  const targetLower = targetUuid.toLowerCase();
  if (targetLower && Object.keys(obj).length >= 3) {
    const directId = pickJsonString(obj, [
      'id',
      'guid',
      'uuid',
      'purchaseId',
      'purchaseUuid',
      'procedureId',
    ]);
    if (directId.toLowerCase() === targetLower) {
      return obj;
    }
    for (const val of Object.values(obj)) {
      if (typeof val === 'string' && val.toLowerCase() === targetLower) {
        return obj;
      }
    }
  }
  for (const val of Object.values(obj)) {
    const found = findMatchingGiasObjectInJson(val, targetUuid, depth + 1);
    if (found) {
      return found;
    }
  }
  return null;
}

function extractGiasDetailFromJson(
  jsonPayloads: BrowserJsonPayload[],
  tenderUrl: string,
): TenderDetail | null {
  const dictionaryUrlPattern =
    /\/(nsi|dict|dictionaries|classifier|classifiers|industry|industries|okrb|region|regions|category|categories|menu|reference|references|sprav|statuses|types|currencies|branch|branches|tree)\b/i;
  const targetUuid = extractIdFromUrl(tenderUrl);
  const targetLower = targetUuid.toLowerCase();

  let bestObj: Record<string, unknown> | null = null;
  let bestObjScore = 0;

  // Also collect extra payloads for lots/documents in case GIAS splits purchase vs lots vs docs requests
  const extraPayloads: Record<string, unknown>[] = [];

  for (const payload of jsonPayloads) {
    const lowerUrl = payload.url.toLowerCase();
    if (dictionaryUrlPattern.test(lowerUrl)) {
      continue;
    }
    const urlMatchesTarget = Boolean(targetLower && lowerUrl.includes(targetLower));
    const candidate = urlMatchesTarget
      ? unwrapGiasPayloadRoot(payload.data, targetUuid)
      : findMatchingGiasObjectInJson(payload.data, targetUuid);

    if (candidate) {
      const keysCount = Object.keys(candidate).length;
      const score = (urlMatchesTarget ? 100 : 20) + keysCount;
      if (score > bestObjScore) {
        bestObjScore = score;
        bestObj = candidate;
      }
    }

    if (urlMatchesTarget && payload.data && typeof payload.data === 'object') {
      if (Array.isArray(payload.data)) {
        const arrObjs = payload.data.filter(
          (x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x),
        );
        if (arrObjs.length > 0) {
          extraPayloads.push({ items: arrObjs });
        }
      } else {
        extraPayloads.push(payload.data as Record<string, unknown>);
      }
    }
  }

  if (!bestObj) {
    return null;
  }

  const matched = bestObj;
  const title =
    pickJsonString(matched, [
      'purchaseName',
      'objectName',
      'subject',
      'title',
      'name',
    ]) || 'Карточка закупки ГИАС';

  const fields: TenderDetailField[] = [];
  const seenLabels = new Set<string>();
  const pushField = (rawKey: string, val: string) => {
    const label = GIAS_FIELD_LABELS[rawKey] || rawKey;
    const cleanVal = cleanText(val);
    if (!label || !cleanVal || cleanVal.length > 1500) {
      return;
    }
    const norm = label.toLowerCase();
    if (seenLabels.has(norm) || /^(id|uuid|guid)$/i.test(rawKey)) {
      return;
    }
    seenLabels.add(norm);
    fields.push({ label, value: cleanVal });
  };

  for (const [k, v] of Object.entries(matched)) {
    if (fields.length >= 50 || v === null || v === undefined) {
      continue;
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      pushField(k, String(v));
    } else if (typeof v === 'object' && !Array.isArray(v)) {
      const nested = v as Record<string, unknown>;
      const nestedVal = extractNestedValue(nested);
      if (nestedVal) {
        pushField(k, nestedVal);
      }
      // Also surface useful nested scalar fields like unp/address/email/url
      for (const subKey of ['unp', 'address', 'email', 'phone', 'url', 'siteUrl']) {
        const subVal = formatJsonScalar(nested[subKey]);
        if (subVal && fields.length < 50) {
          pushField(`${k}.${subKey}`, subVal);
        }
      }
    }
  }

  // Extract Lots
  const rawLots = pickArrayProp(matched, ['lots', 'lotList', 'purchaseLots', 'lotsInfo']);
  if (rawLots.length === 0) {
    for (const extra of extraPayloads) {
      const foundLots = pickArrayProp(extra, ['lots', 'lotList', 'purchaseLots', 'lotsInfo', 'items']);
      if (foundLots.some((l) => pickJsonString(l, ['lotNumber', 'num', 'quantity', ...PRICE_KEYS]))) {
        rawLots.push(...foundLots);
        break;
      }
    }
  }

  const lotsHeaders: string[] =
    rawLots.length > 0 ? ['Номер лота', 'Предмет закупки', 'Количество', 'Стоимость', 'Статус'] : [];
  const lots: TenderLot[] = rawLots.slice(0, 40).map((lot, idx) => {
    const lotNum = pickJsonString(lot, ['lotNumber', 'number', 'num', 'order']) || String(idx + 1);
    const lotName =
      pickJsonString(lot, ['name', 'title', 'subject', 'purchaseName', 'lotName', 'description']) ||
      '—';
    const qtyVal = pickJsonString(lot, ['quantity', 'qty', 'count', 'amountUnit', 'volume']);
    const unitVal = pickJsonString(lot, ['unitName', 'unit', 'okeiName', 'measure', 'unitCode']);
    const qtyText = [qtyVal, unitVal].filter(Boolean).join(' ') || '—';
    const lotCurrency = pickJsonString(lot, ['currencyCode', 'currency', 'currencyName']);
    const lotRawPrice =
      pickJsonString(lot, PRICE_KEYS) ||
      pickJsonByKeyRegex(lot, /(price|cost|amount|budget|sum|orient)/i);
    const lotPrice = lotRawPrice ? formatMoneyDisplay(lotRawPrice, lotCurrency) : '—';
    const lotStatus =
      pickJsonString(lot, ['statusName', 'stateName', 'status', 'state']) || '—';
    return {
      columns: [lotNum, lotName, qtyText, lotPrice, lotStatus],
    };
  });

  if (lots.length > 0 && !fields.some((f) => /стоимост|цена/i.test(f.label))) {
    const lotCurrency = pickJsonString(matched, ['currencyCode', 'currency', 'currencyName']);
    const lotsCost = extractLotsCostSummary({ lots: rawLots }, lotCurrency);
    if (lotsCost) {
      pushField('Общая стоимость по лотам', lotsCost);
    }
  }

  // Extract Documents (from purchase root, extra payloads, and nested lot documents)
  const rawDocs: Record<string, unknown>[] = [
    ...pickArrayProp(matched, ['documents', 'files', 'attachments', 'docList', 'purchaseDocuments']),
  ];
  for (const extra of extraPayloads) {
    rawDocs.push(
      ...pickArrayProp(extra, ['documents', 'files', 'attachments', 'docList', 'purchaseDocuments']),
    );
  }
  for (const lot of rawLots) {
    rawDocs.push(...pickArrayProp(lot, ['documents', 'files', 'attachments']));
  }

  const documents: TenderDocument[] = [];
  const seenDocs = new Set<string>();
  for (const doc of rawDocs) {
    const fileName =
      pickJsonString(doc, [
        'fileName',
        'originalName',
        'name',
        'title',
        'docName',
        'filename',
      ]) || 'Документ';
    const docType = pickJsonString(doc, ['docTypeName', 'typeName', 'docType', 'type', 'kind']);
    const docDate = pickJsonString(doc, ['uploadDate', 'createDate', 'createdDate', 'date']);
    const rawHref = pickJsonString(doc, ['downloadUrl', 'url', 'href', 'link', 'fileUrl']);
    const safeUrl = (rawHref && resolveSafePlatformUrl(rawHref, 'gias')?.url) || tenderUrl;

    const labelParts = [docType && docType !== '-' ? docType : '', fileName].filter(Boolean).join(' — ');
    const fullTitle = docDate ? `${labelParts} (${docDate})` : labelParts;
    const dedup = `${fullTitle.toLowerCase()}|${safeUrl}`;
    if (!seenDocs.has(dedup)) {
      seenDocs.add(dedup);
      documents.push({ title: fullTitle, url: safeUrl });
    }
  }

  return {
    platform: 'gias',
    url: tenderUrl,
    title,
    fields,
    lotsHeaders,
    lots,
    documents,
    fetchedAt: new Date().toISOString(),
  };
}

function mergeGiasListItems(
  jsonItems: TenderSummary[],
  domItems: TenderSummary[],
): TenderSummary[] {
  if (jsonItems.length === 0) {
    return domItems;
  }
  if (domItems.length === 0) {
    return jsonItems;
  }

  const normalizeKey = (v: string): string => cleanText(v).toLowerCase();

  return jsonItems.map((item) => {
    const domMatch =
      domItems.find(
        (d) =>
          (item.id && d.id && item.id.toLowerCase() === d.id.toLowerCase()) ||
          (item.number && d.number && normalizeKey(item.number) === normalizeKey(d.number)) ||
          (item.title && d.title && normalizeKey(item.title) === normalizeKey(d.title)),
      ) || null;
    if (!domMatch) {
      return item;
    }

    const price = item.price || domMatch.price;
    const customer = item.customer || domMatch.customer;
    const type = item.type || domMatch.type;
    const status = item.status || domMatch.status;
    const deadline = item.deadline || domMatch.deadline;

    const mergedColumns = [...item.columns];
    const hasLabel = (rx: RegExp) => mergedColumns.some((c) => rx.test(c.label));
    if (price && !hasLabel(/стоимост|цена/i)) {
      mergedColumns.push({ label: 'Стоимость', value: price });
    }
    if (customer && !hasLabel(/заказчик|организатор/i)) {
      mergedColumns.push({ label: 'Заказчик', value: customer });
    }
    if (deadline && !hasLabel(/срок|дат|окончан/i)) {
      mergedColumns.push({ label: 'Срок подачи', value: deadline });
    }
    if (type && !hasLabel(/вид|тип|процедур/i)) {
      mergedColumns.push({ label: 'Вид процедуры', value: type });
    }

    return {
      ...item,
      price,
      customer,
      type,
      status,
      deadline,
      columns: mergedColumns,
    };
  });
}

function mergeTenderDetails(domDetail: TenderDetail, jsonDetail: TenderDetail | null): TenderDetail {
  if (!jsonDetail) {
    return domDetail;
  }
  const mergedFields: TenderDetailField[] = [...domDetail.fields];
  const seenLabels = new Set(domDetail.fields.map((f) => f.label.toLowerCase()));
  for (const field of jsonDetail.fields) {
    const key = field.label.toLowerCase();
    if (!seenLabels.has(key)) {
      seenLabels.add(key);
      mergedFields.push(field);
    }
  }

  const useJsonLots =
    domDetail.lots.length === 0 ||
    (jsonDetail.lots.length > domDetail.lots.length && domDetail.lots.length <= 1);
  const lotsHeaders = useJsonLots ? jsonDetail.lotsHeaders : domDetail.lotsHeaders;
  const lots = useJsonLots ? jsonDetail.lots : domDetail.lots;

  const docsMap = new Map<string, TenderDocument>();
  for (const doc of [...domDetail.documents, ...jsonDetail.documents]) {
    const key = doc.title.toLowerCase();
    const existing = docsMap.get(key);
    if (!existing || (existing.url === domDetail.url && doc.url !== domDetail.url)) {
      docsMap.set(key, doc);
    }
  }

  return {
    platform: domDetail.platform,
    url: domDetail.url,
    title:
      domDetail.title && domDetail.title !== 'Карточка закупки'
        ? domDetail.title
        : jsonDetail.title,
    subtitle: domDetail.subtitle || jsonDetail.subtitle,
    fields: mergedFields,
    lotsHeaders,
    lots,
    documents: Array.from(docsMap.values()),
    fetchedAt: new Date().toISOString(),
  };
}

function parseRuDateNumber(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  const m = raw.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) {
    return null;
  }
  const num = Number(`${m[3]}${m[2]}${m[1]}`);
  return Number.isFinite(num) ? num : null;
}

function filterTendersBySearchParams(
  items: TenderSummary[],
  params: TenderSearchParams,
): TenderSummary[] {
  const textTerms = (params.text || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const numQuery = (params.num || '').trim().toLowerCase();
  const customerQuery = (params.customer_text || '').trim().toLowerCase();
  const unpQuery = (params.unp || '').trim().toLowerCase();
  const endFromNum = parseRuDateNumber(params.request_end_from);
  const endToNum = parseRuDateNumber(params.request_end_to);

  if (
    textTerms.length === 0 &&
    !numQuery &&
    !customerQuery &&
    !unpQuery &&
    endFromNum === null &&
    endToNum === null
  ) {
    return items.slice(0, MAX_ITEMS).map((item, idx) => ({ ...item, index: idx + 1 }));
  }

  const matched = items.filter((item) => {
    const haystack = [
      item.number,
      item.title,
      item.customer,
      item.type,
      item.status,
      item.deadline,
      ...item.columns.map((c) => c.value),
    ]
      .join(' ')
      .toLowerCase();

    if (textTerms.length > 0 && !textTerms.every((t) => haystack.includes(t))) {
      return false;
    }
    if (numQuery && !item.number.toLowerCase().includes(numQuery) && !haystack.includes(numQuery)) {
      return false;
    }
    if (customerQuery && !haystack.includes(customerQuery)) {
      return false;
    }
    if (unpQuery && !haystack.includes(unpQuery)) {
      return false;
    }
    if (endFromNum !== null || endToNum !== null) {
      const itemEndNum = parseRuDateNumber(item.deadline);
      if (itemEndNum === null) {
        return false;
      }
      if (endFromNum !== null && itemEndNum < endFromNum) {
        return false;
      }
      if (endToNum !== null && itemEndNum > endToNum) {
        return false;
      }
    }
    return true;
  });

  return matched.slice(0, MAX_ITEMS).map((item, idx) => ({ ...item, index: idx + 1 }));
}

function dedupeTenderSummaries(
  groups: TenderSummary[][],
  limit: number = MAX_ITEMS,
): TenderSummary[] {
  const merged: TenderSummary[] = [];
  const seen = new Set<string>();
  for (const list of groups) {
    for (const item of list) {
      const key = `${item.url}|${item.id}|${item.number}`.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push({ ...item, index: merged.length + 1 });
      if (merged.length >= limit) {
        return merged;
      }
    }
  }
  return merged;
}

function extractNextPageUrl(
  html: string,
  currentUrl: string,
  platform: PlatformId,
): string | null {
  if (!html || platform === 'gias') {
    return null;
  }
  const $ = cheerio.load(html);
  const candidates = [
    $('ul.pagination li.next:not(.disabled) a[href]').first().attr('href'),
    $('.pagination a[rel="next"][href]').first().attr('href'),
    $('.pager a[rel="next"][href]').first().attr('href'),
    $('a.next[href]').first().attr('href'),
  ];

  let nextHref = candidates.find((h) => Boolean(h && h.trim() && h.trim() !== '#')) || '';

  if (!nextHref) {
    let currentPage = 1;
    try {
      const parsedCur = new URL(currentUrl);
      const p = Number(parsedCur.searchParams.get('page') || '1');
      if (Number.isFinite(p) && p >= 1) {
        currentPage = p;
      }
    } catch {
      // Keep default 1
    }
    const targetPageStr = String(currentPage + 1);
    const pageLink = $('ul.pagination a[href], .pagination a[href], a[href*="page="]')
      .filter((_i, el) => cleanText($(el).text()) === targetPageStr)
      .first()
      .attr('href');
    if (pageLink && pageLink.trim() && pageLink.trim() !== '#') {
      nextHref = pageLink;
    }
  }

  if (!nextHref) {
    return null;
  }
  try {
    const abs = new URL(nextHref, currentUrl).toString();
    return resolveSafePlatformUrl(abs, platform)?.url ?? null;
  } catch {
    return null;
  }
}

export async function fetchPostedTenders(
  params: TenderSearchParams,
  platform: PlatformId = 'goszakupki',
  requestUserAgent?: string,
): Promise<TendersResponse> {
  const csrf = platform === 'icetrade' ? sessionStates.icetrade.csrfToken : undefined;
  const requestUrl = buildSearchUrl(platform, params, csrf);
  const browserSearchParams: BrowserSearchParams | undefined =
    platform === 'gias'
      ? {
          text: params.text,
          num: params.num,
          customerText: params.customer_text,
          unp: params.unp,
          createdFrom: params.created_from,
          createdTo: params.created_to,
          requestEndFrom: params.request_end_from,
          requestEndTo: params.request_end_to,
        }
      : undefined;

  const { html, extraHtmls, finalUrl, jsonPayloads, searchApplied } = await fetchHtml(
    requestUrl,
    platform,
    requestUserAgent,
    browserSearchParams,
  );
  const parsed = parsePostedTendersHtml(
    html,
    requestUrl,
    finalUrl,
    platform,
    platform === 'ahstep' ? 500 : MAX_ITEMS,
  );

  if (platform === 'ahstep') {
    const hasLocalFilter = Boolean(
      params.text?.trim() ||
        params.num?.trim() ||
        params.customer_text?.trim() ||
        params.request_end_from?.trim() ||
        params.request_end_to?.trim(),
    );

    let allActive = parsed.items;
    let lastHtml = html;
    let lastUrl = finalUrl;
    const visitedPageUrls = new Set<string>([requestUrl, finalUrl]);
    let hasMorePages = Boolean(extractNextPageUrl(lastHtml, lastUrl, platform));

    const maxPagesToFetch = hasLocalFilter ? 5 : allActive.length < MAX_ITEMS ? 2 : 0;
    for (let pageStep = 0; pageStep < maxPagesToFetch; pageStep += 1) {
      const nextUrl = extractNextPageUrl(lastHtml, lastUrl, platform);
      if (!nextUrl || visitedPageUrls.has(nextUrl)) {
        hasMorePages = false;
        break;
      }
      visitedPageUrls.add(nextUrl);
      try {
        const nextRes = await fetchHtml(nextUrl, platform, requestUserAgent);
        const nextParsed = parsePostedTendersHtml(
          nextRes.html,
          nextUrl,
          nextRes.finalUrl,
          platform,
          500,
        );
        if (nextParsed.items.length === 0) {
          hasMorePages = false;
          break;
        }
        allActive = dedupeTenderSummaries([allActive, nextParsed.items], 500);
        lastHtml = nextRes.html;
        lastUrl = nextRes.finalUrl;
        hasMorePages = Boolean(extractNextPageUrl(lastHtml, lastUrl, platform));
        if (!hasLocalFilter && allActive.length >= MAX_ITEMS) {
          break;
        }
      } catch {
        break;
      }
    }

    const resultItems = filterTendersBySearchParams(allActive, params);
    const totalHint = hasLocalFilter
      ? `Найдено ${resultItems.length} из ${allActive.length} активных (статус «Идёт приём предложений»)`
      : `На странице: ${allActive.length} активных${hasMorePages ? ' · есть ещё страницы' : ''} · Статус: Идёт приём предложений`;

    return {
      ...parsed,
      items: resultItems,
      totalHint,
      debugInfo: resultItems.length > 0 ? undefined : parsed.debugInfo,
    };
  }

  if (platform === 'gias') {
    const extraDomGroups = (extraHtmls || []).map(
      (h) => parsePostedTendersHtml(h, requestUrl, finalUrl, platform).items,
    );
    const allDomItems = dedupeTenderSummaries([...extraDomGroups, parsed.items]);

    const jsonItems =
      jsonPayloads && jsonPayloads.length > 0
        ? extractGiasTendersFromJson(jsonPayloads, requestUrl)
        : [];
    const baseItems = mergeGiasListItems(jsonItems, allDomItems);

    const hasFilter = Boolean(
      params.text?.trim() || params.num?.trim() || params.customer_text?.trim() || params.unp?.trim(),
    );
    const resultItems = searchApplied
      ? baseItems.slice(0, MAX_ITEMS).map((item, idx) => ({ ...item, index: idx + 1 }))
      : filterTendersBySearchParams(baseItems, params);

    const totalHint =
      baseItems.length > 0 && hasFilter && !searchApplied
        ? `Найдено ${resultItems.length} из ${baseItems.length} загруженных записей`
        : parsed.totalHint || (baseItems.length > 0 ? `Всего на странице: ${baseItems.length}` : '');

    let nextDebug = resultItems.length > 0 ? undefined : parsed.debugInfo;
    if (nextDebug && jsonPayloads?.length) {
      const jsonSummary = summarizeJsonPayloadsForDebug(jsonPayloads);
      if (jsonSummary) {
        nextDebug = {
          ...nextDebug,
          textSnippet: `${jsonSummary}\n${nextDebug.textSnippet}`.slice(0, 800),
        };
      }
    }

    return {
      ...parsed,
      items: resultItems,
      totalHint,
      debugInfo: nextDebug,
    };
  }

  // Ensure up to 20 records for goszakupki/icetrade by following Yii2/table pagination if page 1 returned < 20
  let combinedItems = parsed.items;
  let lastHtml = html;
  let lastUrl = finalUrl;
  const visitedPageUrls = new Set<string>([requestUrl, finalUrl]);

  for (let pageStep = 0; pageStep < 2 && combinedItems.length > 0 && combinedItems.length < MAX_ITEMS; pageStep += 1) {
    const nextUrl = extractNextPageUrl(lastHtml, lastUrl, platform);
    if (!nextUrl || visitedPageUrls.has(nextUrl)) {
      break;
    }
    visitedPageUrls.add(nextUrl);
    try {
      const nextRes = await fetchHtml(nextUrl, platform, requestUserAgent);
      const nextParsed = parsePostedTendersHtml(nextRes.html, nextUrl, nextRes.finalUrl, platform);
      if (nextParsed.items.length === 0) {
        break;
      }
      combinedItems = dedupeTenderSummaries([combinedItems, nextParsed.items]);
      lastHtml = nextRes.html;
      lastUrl = nextRes.finalUrl;
    } catch {
      break;
    }
  }

  return {
    ...parsed,
    items: combinedItems.slice(0, MAX_ITEMS),
  };
}

export async function fetchTenderDetail(
  rawUrl: string,
  expectedPlatform?: PlatformId,
  requestUserAgent?: string,
): Promise<TenderDetail> {
  const resolved = resolveSafePlatformUrl(rawUrl, expectedPlatform);
  if (!resolved) {
    throw new UpstreamFetchError(
      'Разрешены только ссылки на домены goszakupki.by, icetrade.by, gias.by и ahstep.ru',
      'INVALID_URL',
      'Недопустимый URL карточки закупки',
    );
  }
  const { html, jsonPayloads } = await fetchHtml(resolved.url, resolved.platform, requestUserAgent);
  const domDetail = parseTenderDetailHtml(html, resolved.url, resolved.platform);
  if (resolved.platform === 'gias' && jsonPayloads?.length) {
    const jsonDetail = extractGiasDetailFromJson(jsonPayloads, resolved.url);
    return mergeTenderDetails(domDetail, jsonDetail);
  }
  return domDetail;
}
