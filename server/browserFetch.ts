import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface BrowserJsonPayload {
  url: string;
  data: unknown;
}

export interface BrowserSearchParams {
  text?: string;
  num?: string;
  customerText?: string;
  unp?: string;
  createdFrom?: string;
  createdTo?: string;
  requestEndFrom?: string;
  requestEndTo?: string;
}

export interface BrowserFetchOptions {
  waitForSpa?: boolean;
  captureJson?: boolean;
  searchParams?: BrowserSearchParams;
  targetCount?: number;
}

export interface BrowserFetchResult {
  html: string;
  extraHtmls?: string[];
  finalUrl: string;
  status: number;
  cookies: Array<{ name: string; value: string }>;
  userAgent: string;
  jsonPayloads: BrowserJsonPayload[];
  searchApplied?: boolean;
}

const DEFAULT_BROWSER_TIMEOUT_MS = 28000;
const PROFILE_DIR = path.join(os.tmpdir(), 'tenders-rb-cdp-profile');

function getCandidateBrowserPaths(): string[] {
  const envCandidates = [
    process.env.ICETRADE_BROWSER_PATH,
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      ...envCandidates,
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData
        ? [path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : []),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData
        ? [path.join(localAppData, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe')]
        : []),
    ];
  }

  if (process.platform === 'darwin') {
    return [
      ...envCandidates,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }

  return [
    ...envCandidates,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/yandex-browser',
  ];
}

export function findSystemBrowserPath(): string | null {
  for (const candidate of getCandidateBrowserPaths()) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible path
    }
  }
  return null;
}

export function isBrowserFetchAvailable(): boolean {
  if (process.env.ICETRADE_DISABLE_BROWSER === 'true') {
    return false;
  }
  return findSystemBrowserPath() !== null;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private eventListeners = new Set<(method: string, params: Record<string, unknown>) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener('message', (event) => {
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        const msg = JSON.parse(raw) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || 'CDP command failed'));
            } else {
              entry.resolve(msg.result || {});
            }
          }
        } else if (msg.method) {
          for (const listener of this.eventListeners) {
            listener(msg.method, msg.params || {});
          }
        }
      } catch {
        // Ignore malformed CDP message
      }
    });

    this.ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl: string): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP WebSocket connection timeout'));
      }, 6000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connection error'));
      });
    });
  }

  onEvent(fn: (method: string, params: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(fn);
    return () => {
      this.eventListeners.delete(fn);
    };
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('CDP WebSocket is not open'));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) {
        payload.sessionId = sessionId;
      }
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore close error
    }
  }
}

let activeBrowserQueue: Promise<unknown> = Promise.resolve();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithBrowser(
  targetUrl: string,
  options: BrowserFetchOptions = {},
): Promise<BrowserFetchResult | null> {
  const browserPath = findSystemBrowserPath();
  if (!browserPath || process.env.ICETRADE_DISABLE_BROWSER === 'true') {
    return null;
  }

  try {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
  } catch {
    // Ignore profile dir creation errors
  }

  const args = [
    '--headless=new',
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-dev-shm-usage',
    '--window-size=1366,768',
    '--remote-debugging-port=0',
    `--user-data-dir=${PROFILE_DIR}`,
  ];

  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    args.push('--no-sandbox');
  }
  args.push('about:blank');

  const child = spawn(browserPath, args, {
    shell: false,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let cdp: CdpClient | null = null;

  try {
    const wsEndpoint = await new Promise<string>((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error('Таймаут запуска локального браузера'));
      }, 9000);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Локальный браузер завершился с кодом ${code ?? 'unknown'}`));
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/i);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });

    cdp = await CdpClient.connect(wsEndpoint);

    const versionInfo = await cdp.send('Browser.getVersion');
    const rawProductUa = typeof versionInfo.userAgent === 'string' ? versionInfo.userAgent : '';
    const cleanUa = rawProductUa.replace(/HeadlessChrome/g, 'Chrome');

    const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const targetId = typeof created.targetId === 'string' ? created.targetId : '';
    if (!targetId) {
      throw new Error('Не удалось создать вкладку в локальном браузере');
    }

    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : '';
    if (!sessionId) {
      throw new Error('Не удалось подключиться к вкладке браузера');
    }

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    if (cleanUa) {
      await cdp.send(
        'Network.setUserAgentOverride',
        { userAgent: cleanUa, acceptLanguage: 'ru-RU,ru;q=0.9,be;q=0.8,en;q=0.7' },
        sessionId,
      );
    }

    await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source:
          "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });",
      },
      sessionId,
    );

    let documentStatus = 200;
    const jsonRequestUrls = new Map<string, string>();
    const inflightJsonIds = new Set<string>();
    const finishedJsonRequests: Array<{ requestId: string; url: string }> = [];
    let lastNetworkActivityAt = Date.now();

    const stopListening = cdp.onEvent((method, params) => {
      if (method === 'Network.responseReceived') {
        const type = params.type;
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        const response = params.response as
          | { status?: number; url?: string; mimeType?: string }
          | undefined;
        if (response?.url) {
          if (
            type === 'Document' &&
            typeof response.status === 'number' &&
            (response.url.startsWith('https://icetrade.by/') ||
              response.url.startsWith('https://goszakupki.by/') ||
              response.url.startsWith('https://gias.by/'))
          ) {
            documentStatus = response.status;
          }
          const lowerUrl = response.url.toLowerCase();
          const lowerMime = (response.mimeType || '').toLowerCase();
          const isStaticAsset =
            lowerUrl.includes('/assets/') ||
            lowerUrl.includes('/i18n/') ||
            /\.(js|mjs|css|map|png|jpg|jpeg|gif|svg|webp|woff2?|ttf|eot|ico)(?:[?#]|$)/i.test(
              lowerUrl,
            );
          const looksJson =
            lowerMime.includes('json') ||
            ((type === 'XHR' || type === 'Fetch') &&
              (lowerMime === '' || lowerMime.includes('text/plain')));
          if (
            options.captureJson &&
            requestId &&
            !isStaticAsset &&
            typeof response.status === 'number' &&
            response.status >= 200 &&
            response.status < 300 &&
            looksJson &&
            (response.url.startsWith('https://gias.by/') ||
              response.url.startsWith('https://www.gias.by/'))
          ) {
            jsonRequestUrls.set(requestId, response.url);
            inflightJsonIds.add(requestId);
            lastNetworkActivityAt = Date.now();
          }
        }
      } else if (method === 'Network.loadingFinished') {
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        inflightJsonIds.delete(requestId);
        const reqUrl = jsonRequestUrls.get(requestId);
        if (reqUrl && finishedJsonRequests.length < 60) {
          finishedJsonRequests.push({ requestId, url: reqUrl });
          lastNetworkActivityAt = Date.now();
        }
      } else if (method === 'Network.loadingFailed') {
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        inflightJsonIds.delete(requestId);
      }
    });

    try {
      await cdp.send('Page.navigate', { url: targetUrl }, sessionId);

      const started = Date.now();
      let firstReadyAt = 0;
      let clickedSearch = false;
      let triedExpandPageSize = false;
      let triedNextPage = false;
      let searchSubmitted = false;
      let searchSubmittedAt = 0;
      let searchJsonBaseline = 0;
      const extraHtmls: string[] = [];
      let lastTitle = '';
      let lastHtml = '';
      let lastHref = targetUrl;
      let lastUa = cleanUa;
      const detailMatch = targetUrl.match(/\/purchase\/current\/([0-9a-z-]{6,})/i);
      const isDetailRoute = Boolean(detailMatch);
      const targetUuidLower = detailMatch?.[1]?.toLowerCase() || '';
      const targetCount = options.targetCount ?? 20;
      const searchParams = options.searchParams;
      const hasSearchFilters = Boolean(
        searchParams &&
          Object.values(searchParams).some((v) => typeof v === 'string' && v.trim().length > 0),
      );

      while (Date.now() - started < DEFAULT_BROWSER_TIMEOUT_MS) {
        await delay(400);
        try {
          const evalRes = await cdp.send(
            'Runtime.evaluate',
            {
              expression:
                '(() => { const bodyText = document.body ? document.body.innerText : ""; const rows = Array.from(document.querySelectorAll("table tr, [role=row], .ant-table-row, .mat-row, .p-datatable-tbody tr")); const multiColRows = rows.filter(r => r.querySelectorAll("td, [role=cell], [role=gridcell], .mat-cell").length >= 3 && (r.textContent || "").trim().length > 10).length; const inputsCount = Array.from(document.querySelectorAll("input")).filter(i => i.offsetParent !== null && !/^(hidden|submit|button|checkbox|radio|file|password)$/i.test(i.type || "")).length; const detailMarker = /идентификационный номер закупки|наименование заказчика|состояние закупки|дата окончания приема|процедура закупки №/i.test(bodyText); return { title: document.title || "", ready: document.readyState, href: location.href, ua: navigator.userAgent, textLen: bodyText.trim().length, rowsCount: multiColRows, inputsCount, detailMarker, detailLinks: document.querySelectorAll("a[href*=\\"/purchase/current/\\"], a[href*=\\"/view/\\"]").length, html: document.documentElement ? document.documentElement.outerHTML : "" }; })()',
              returnByValue: true,
            },
            sessionId,
          );
          const resultObj = evalRes.result as { value?: Record<string, unknown> } | undefined;
          const val = resultObj?.value;
          if (val) {
            lastTitle = typeof val.title === 'string' ? val.title : '';
            lastHtml = typeof val.html === 'string' ? val.html : '';
            lastHref = typeof val.href === 'string' ? val.href : targetUrl;
            lastUa = typeof val.ua === 'string' ? val.ua : cleanUa;
            const ready = val.ready === 'complete';
            const isVerification = /^verification$/i.test(lastTitle.trim());
            const textLen = typeof val.textLen === 'number' ? val.textLen : 0;
            const rowsCount = typeof val.rowsCount === 'number' ? val.rowsCount : 0;
            const inputsCount = typeof val.inputsCount === 'number' ? val.inputsCount : 0;
            const detailMarker = val.detailMarker === true;
            const detailLinks = typeof val.detailLinks === 'number' ? val.detailLinks : 0;

            if (ready && !isVerification && lastHtml.length > 300) {
              if (!options.waitForSpa) {
                await delay(250);
                break;
              }
              if (firstReadyAt === 0) {
                firstReadyAt = Date.now();
              }
              const networkQuietMs = Date.now() - lastNetworkActivityAt;
              const spaAgeMs = Date.now() - firstReadyAt;
              const hasDetailJson = Boolean(
                targetUuidLower &&
                  finishedJsonRequests.some((r) => r.url.toLowerCase().includes(targetUuidLower)),
              );
              const hasRealData = isDetailRoute
                ? detailMarker || hasDetailJson || rowsCount >= 1 || textLen > 1800
                : rowsCount >= 2 || detailLinks > 0;

              // Fill and submit search form on SPA list page when search filters are provided
              if (
                !isDetailRoute &&
                hasSearchFilters &&
                !searchSubmitted &&
                inflightJsonIds.size === 0 &&
                ((inputsCount >= 1 && (hasRealData || spaAgeMs >= 1600)) || spaAgeMs >= 3200)
              ) {
                searchSubmitted = true;
                searchSubmittedAt = Date.now();
                searchJsonBaseline = finishedJsonRequests.length;
                const serializedParams = JSON.stringify(searchParams || {});
                const searchScript = `((params) => {
                  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
                  const isVisible = (el) => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
                  const setNativeVal = (el, val) => {
                    el.focus();
                    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                    if (desc && desc.set) { desc.set.call(el, val); } else { el.value = val; }
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ' }));
                    el.dispatchEvent(new Event('blur', { bubbles: true }));
                  };
                  const visibleInputs = () => Array.from(document.querySelectorAll('input, textarea')).filter(el => {
                    if (!isVisible(el)) return false;
                    const t = (el.getAttribute('type') || 'text').toLowerCase();
                    return !['hidden','submit','button','checkbox','radio','file','password'].includes(t);
                  });
                  if (visibleInputs().length <= 1) {
                    const toggleBtn = Array.from(document.querySelectorAll('button, a, [role="button"]')).find(el =>
                      isVisible(el) && /расширен|фильтр|показать поиск|параметр/i.test(clean(el.textContent))
                    );
                    if (toggleBtn) toggleBtn.click();
                  }
                  const inputs = visibleInputs();
                  const getMeta = (el) => {
                    const id = el.id || '';
                    const lbl = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : null;
                    const box = el.closest('.form-group, .ant-form-item, .mat-form-field, .field, .row, div');
                    const boxLbl = box ? box.querySelector('label, .label, .control-label, span') : null;
                    return [
                      el.getAttribute('placeholder'),
                      el.getAttribute('aria-label'),
                      el.getAttribute('name'),
                      el.getAttribute('formcontrolname'),
                      id,
                      lbl ? lbl.textContent : '',
                      boxLbl && boxLbl.textContent && boxLbl.textContent.length < 80 ? boxLbl.textContent : ''
                    ].map(clean).join(' ').toLowerCase();
                  };
                  const used = new Set();
                  let filledAny = false;
                  let primaryFilled = null;
                  const assignField = (val, rx, excludeRx) => {
                    if (!val || !val.trim()) return false;
                    const match = inputs.find(el => {
                      if (used.has(el)) return false;
                      const m = getMeta(el);
                      return rx.test(m) && (!excludeRx || !excludeRx.test(m));
                    });
                    if (match) {
                      used.add(match);
                      setNativeVal(match, val.trim());
                      filledAny = true;
                      if (!primaryFilled) primaryFilled = match;
                      return true;
                    }
                    return false;
                  };
                  assignField(params.num, /(номер.*закуп|регистр|\\bномер\\b|regnum|aucnum|\\bnum\\b|number|код закупки)/i, /(лот|страниц|телефон|унп)/i);
                  assignField(params.customerText, /(заказчик|организатор|customer|organizer|buyer|orgname)/i, null);
                  assignField(params.unp, /(унп|\\bunp\\b|инн)/i, null);
                  assignField(params.createdFrom, /(размещен.*с|дат.*с|publish.*from|created.*from)/i, null);
                  assignField(params.createdTo, /(размещен.*по|дат.*по|publish.*to|created.*to)/i, null);
                  let textMatched = assignField(params.text, /(предмет|наименован|ключев|текст|описан|закупк|subject|purchasename|objectname|keyword|search|title|name|поиск)/i, /(заказчик|унп|номер|дат)/i);
                  if (!textMatched && params.text && params.text.trim()) {
                    const fallback = inputs.find(el => !used.has(el) && !/(унп|дат|цен|стоимост|номер|телефон)/i.test(getMeta(el))) || inputs.find(el => !used.has(el));
                    if (fallback) {
                      used.add(fallback);
                      setNativeVal(fallback, params.text.trim());
                      filledAny = true;
                      primaryFilled = fallback;
                    }
                  }
                  if (!filledAny) return { submitted: false };
                  const submitBtn = Array.from(document.querySelectorAll('button, input[type="submit"], a.btn')).find(el =>
                    isVisible(el) && /^(найти|поиск|применить|искать|показать)$/i.test(clean(el.textContent || el.value))
                  ) || Array.from(document.querySelectorAll('button[type="submit"], input[type="submit"]')).find(isVisible);
                  if (submitBtn) {
                    submitBtn.click();
                    return { submitted: true, method: 'button' };
                  }
                  if (primaryFilled) {
                    primaryFilled.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13 }));
                    primaryFilled.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13 }));
                    const frm = primaryFilled.closest('form');
                    if (frm && typeof frm.requestSubmit === 'function') {
                      frm.requestSubmit();
                    }
                    return { submitted: true, method: 'enter' };
                  }
                  return { submitted: false };
                })(${serializedParams})`;

                const searchRes = await cdp
                  .send('Runtime.evaluate', { expression: searchScript, returnByValue: true }, sessionId)
                  .catch(() => null);
                const searchVal = (searchRes?.result as { value?: { submitted?: boolean } } | undefined)
                  ?.value;
                if (!searchVal?.submitted) {
                  searchSubmitted = false;
                } else {
                  lastNetworkActivityAt = Date.now();
                  continue;
                }
              }

              if (
                !isDetailRoute &&
                !hasSearchFilters &&
                !clickedSearch &&
                !hasRealData &&
                inflightJsonIds.size === 0 &&
                spaAgeMs >= 3200
              ) {
                clickedSearch = true;
                await cdp
                  .send(
                    'Runtime.evaluate',
                    {
                      expression:
                        '(() => { const btn = Array.from(document.querySelectorAll("button, input[type=submit]")).find(el => /^(найти|поиск)$/i.test((el.textContent || el.value || "").trim())); if (btn) { btn.click(); return true; } return false; })()',
                      returnByValue: true,
                    },
                    sessionId,
                  )
                  .catch(() => undefined);
                continue;
              }

              const postSearchQuiet = !searchSubmitted || Date.now() - searchSubmittedAt >= 1200;
              const minQuietMs = isDetailRoute ? 1200 : 1100;
              const minAgeMs = isDetailRoute ? 2000 : 1600;
              const readyToInspectList =
                inflightJsonIds.size === 0 &&
                postSearchQuiet &&
                hasRealData &&
                spaAgeMs >= minAgeMs &&
                networkQuietMs >= minQuietMs;

              // Try increasing page size to >= 20 or fetching page 2 if fewer than 20 rows rendered
              if (!isDetailRoute && readyToInspectList && rowsCount > 0 && rowsCount < targetCount) {
                if (!triedExpandPageSize) {
                  triedExpandPageSize = true;
                  const expandRes = await cdp
                    .send(
                      'Runtime.evaluate',
                      {
                        expression: `(() => {
                          const selects = Array.from(document.querySelectorAll('select')).filter(s => s.offsetParent !== null);
                          for (const sel of selects) {
                            const opts = Array.from(sel.options);
                            const opt20 = opts.find(o => /^(20|25|30|50)$/.test((o.value || o.textContent || '').trim()));
                            if (opt20 && sel.value !== opt20.value) {
                              sel.value = opt20.value;
                              sel.dispatchEvent(new Event('change', { bubbles: true }));
                              return true;
                            }
                          }
                          const sizeBtn = Array.from(document.querySelectorAll('.ant-pagination-options li, .pagination a, .pagination button, [class*="page-size"] button, [class*="page-size"] a')).find(el =>
                            el.offsetParent !== null && /^(20|25|50)(\\s*\\/.*)?$/.test((el.textContent || '').trim())
                          );
                          if (sizeBtn) {
                            sizeBtn.click();
                            return true;
                          }
                          return false;
                        })()`,
                        returnByValue: true,
                      },
                      sessionId,
                    )
                    .catch(() => null);
                  if ((expandRes?.result as { value?: { value?: unknown } | boolean } | undefined)?.value === true) {
                    lastNetworkActivityAt = Date.now();
                    continue;
                  }
                }

                if (!triedNextPage) {
                  triedNextPage = true;
                  const nextRes = await cdp
                    .send(
                      'Runtime.evaluate',
                      {
                        expression: `(() => {
                          const nextBtn = Array.from(document.querySelectorAll('.pagination li.next:not(.disabled) a, .pagination li:not(.disabled) a[aria-label*="Next"], .ant-pagination-next:not(.ant-pagination-disabled) button, .mat-paginator-navigation-next:not([disabled]), .p-paginator-next:not([disabled]), [class*="pagin"] a, [class*="pagin"] button, .pager a, .pager button')).find(el => {
                            if (el.offsetParent === null || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
                            const txt = (el.textContent || '').trim();
                            return txt === '2' || /^(следующая|далее|>|›)$/i.test(txt) || /next|след/i.test(el.getAttribute('aria-label') || '');
                          });
                          if (nextBtn) {
                            nextBtn.click();
                            return true;
                          }
                          return false;
                        })()`,
                        returnByValue: true,
                      },
                      sessionId,
                    )
                    .catch(() => null);
                  if ((nextRes?.result as { value?: unknown } | undefined)?.value === true) {
                    if (lastHtml.length > 300) {
                      extraHtmls.push(lastHtml);
                    }
                    lastNetworkActivityAt = Date.now();
                    continue;
                  }
                }
              }

              const hasPostSearchNetworkDone =
                searchSubmitted &&
                finishedJsonRequests.length > searchJsonBaseline &&
                inflightJsonIds.size === 0 &&
                postSearchQuiet &&
                networkQuietMs >= 1200;

              if (
                (readyToInspectList &&
                  (isDetailRoute || rowsCount >= targetCount || (triedExpandPageSize && triedNextPage))) ||
                (hasPostSearchNetworkDone && rowsCount === 0) ||
                (inflightJsonIds.size === 0 &&
                  hasRealData &&
                  postSearchQuiet &&
                  networkQuietMs >= 1600 &&
                  spaAgeMs >= 4500) ||
                spaAgeMs >= 16500
              ) {
                await delay(400);
                const snapRes = await cdp
                  .send(
                    'Runtime.evaluate',
                    {
                      expression:
                        'document.documentElement ? document.documentElement.outerHTML : ""',
                      returnByValue: true,
                    },
                    sessionId,
                  )
                  .catch(() => null);
                const snapVal = (snapRes?.result as { value?: unknown } | undefined)?.value;
                if (typeof snapVal === 'string' && snapVal.length > 300) {
                  lastHtml = snapVal;
                }
                break;
              }
            }
          }
        } catch {
          // Page might be mid-navigation during Verification redirect; retry next tick
        }
      }

      const postSearchJsonRequests =
        searchSubmitted && finishedJsonRequests.length > searchJsonBaseline
          ? finishedJsonRequests.slice(searchJsonBaseline)
          : finishedJsonRequests;
      const effectiveSearchApplied =
        searchSubmitted && finishedJsonRequests.length > searchJsonBaseline;

      const jsonPayloads: BrowserJsonPayload[] = [];
      if (options.captureJson && postSearchJsonRequests.length > 0) {
        for (const item of postSearchJsonRequests) {
          try {
            const bodyRes = await cdp.send(
              'Network.getResponseBody',
              { requestId: item.requestId },
              sessionId,
            );
            const rawBody = typeof bodyRes.body === 'string' ? bodyRes.body : '';
            const decoded = bodyRes.base64Encoded
              ? Buffer.from(rawBody, 'base64').toString('utf8')
              : rawBody;
            if (decoded && decoded.length < 2 * 1024 * 1024) {
              jsonPayloads.push({ url: item.url, data: JSON.parse(decoded) as unknown });
            }
          } catch {
            // Ignore unreadable or non-JSON response body
          }
        }
      }

      const cookieRes = await cdp.send('Network.getCookies', { urls: [lastHref] }, sessionId);
      const rawCookies = Array.isArray(cookieRes.cookies) ? cookieRes.cookies : [];
      const cookies = rawCookies
        .map((c) => {
          const item = c as { name?: unknown; value?: unknown };
          return typeof item.name === 'string' && typeof item.value === 'string'
            ? { name: item.name, value: item.value }
            : null;
        })
        .filter((c): c is { name: string; value: string } => c !== null);

      return {
        html: lastHtml,
        extraHtmls: extraHtmls.length > 0 ? extraHtmls : undefined,
        finalUrl: lastHref,
        status: documentStatus,
        cookies,
        userAgent: lastUa,
        jsonPayloads,
        searchApplied: effectiveSearchApplied,
      };
    } finally {
      stopListening();
      await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
    }
  } finally {
    cdp?.close();
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill errors
      }
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const exitTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore force kill errors
        }
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(exitTimer);
        resolve();
      });
    });
  }
}

export function fetchHtmlViaBrowser(
  targetUrl: string,
  options: BrowserFetchOptions = {},
): Promise<BrowserFetchResult | null> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return Promise.resolve(null);
  }

  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    (host !== 'icetrade.by' &&
      host !== 'www.icetrade.by' &&
      host !== 'goszakupki.by' &&
      host !== 'www.goszakupki.by' &&
      host !== 'gias.by' &&
      host !== 'www.gias.by')
  ) {
    return Promise.resolve(null);
  }

  const nextTask = activeBrowserQueue.then(
    () => runWithBrowser(parsed.toString(), options),
    () => runWithBrowser(parsed.toString(), options),
  );
  activeBrowserQueue = nextTask.catch(() => null);
  return nextTask;
}
