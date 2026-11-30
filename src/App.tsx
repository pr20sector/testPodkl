import { ExternalLink, FileUp, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { HighlightText } from './components/HighlightText';
import { TenderDetailPanel } from './components/TenderDetailPanel';
import type {
  PlatformId,
  TenderDetail,
  TenderSearchParams,
  TenderSummary,
  TendersDebugInfo,
  TendersResponse,
} from './types/tender';

const EMPTY_FILTERS: TenderSearchParams = {
  text: '',
  num: '',
  iceGiasNum: '',
  unp: '',
  customer_text: '',
  price_from: '',
  price_to: '',
  created_from: '',
  created_to: '',
  request_end_from: '',
  request_end_to: '',
  okrb: '',
};

const PLATFORM_META: Record<
  PlatformId,
  {
    label: string;
    domain: string;
    defaultUrl: string;
    presetWord: string;
    searchPlaceholder: string;
  }
> = {
  goszakupki: {
    label: 'Госзакупки',
    domain: 'goszakupki.by',
    defaultUrl: 'https://goszakupki.by/tenders/posted',
    presetWord: 'бумага',
    searchPlaceholder: 'Поиск по предмету закупки (TendersSearch[text]), например: бумага',
  },
  icetrade: {
    label: 'Icetrade',
    domain: 'icetrade.by',
    defaultUrl: 'https://icetrade.by/search/auctions',
    presetWord: 'МОЛОЧНОЕ',
    searchPlaceholder: 'Поиск по названию (search_text), например: МОЛОЧНОЕ',
  },
  gias: {
    label: 'ГИАС',
    domain: 'gias.by',
    defaultUrl: 'https://gias.by/gias/#/purchase/current',
    presetWord: 'бумага',
    searchPlaceholder: 'Поиск по предмету закупки на gias.by, например: бумага',
  },
  ahstep: {
    label: 'Коммерческие закупки',
    domain: 'ahstep.ru',
    defaultUrl: 'https://www.ahstep.ru/tender?status=1&page=1',
    presetWord: 'растениеводство',
    searchPlaceholder:
      'Локальный поиск по ключевым словам (статус «Идёт приём предложений»), например: семена',
  },
};

function buildApiQuery(platform: PlatformId, filters: TenderSearchParams): string {
  const params = new URLSearchParams();
  params.set('platform', platform);
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value === 'string' && value.trim()) {
      params.set(key, value.trim());
    }
  }
  return `/api/tenders?${params.toString()}`;
}

function isAllowedSourceUrl(url: string): boolean {
  return (
    url.startsWith('https://goszakupki.by/') ||
    url.startsWith('https://icetrade.by/') ||
    url.startsWith('https://gias.by/') ||
    url.startsWith('https://www.ahstep.ru/') ||
    url.startsWith('https://ahstep.ru/')
  );
}

export default function App() {
  const [platform, setPlatform] = useState<PlatformId>('goszakupki');
  const [filters, setFilters] = useState<TenderSearchParams>(EMPTY_FILTERS);
  const [appliedQuery, setAppliedQuery] = useState<string>('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [tenders, setTenders] = useState<TenderSummary[]>([]);
  const [requestUrl, setRequestUrl] = useState<string>(PLATFORM_META.goszakupki.defaultUrl);
  const [totalHint, setTotalHint] = useState<string>('');
  const [fetchedAt, setFetchedAt] = useState<string>('');
  const [debugInfo, setDebugInfo] = useState<TendersDebugInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<{ code?: string; details?: string } | null>(null);
  const [cookieInput, setCookieInput] = useState<string>('');
  const [savingCookie, setSavingCookie] = useState<boolean>(false);
  const [showHtmlPaste, setShowHtmlPaste] = useState<boolean>(false);
  const [htmlInput, setHtmlInput] = useState<string>('');
  const [importingHtml, setImportingHtml] = useState<boolean>(false);
  const [htmlImportError, setHtmlImportError] = useState<string | null>(null);

  const [selectedTender, setSelectedTender] = useState<TenderSummary | null>(null);
  const [detail, setDetail] = useState<TenderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<{
    message: string;
    code?: string;
    details?: string;
  } | null>(null);

  const loadTenders = useCallback(
    async (targetPlatform: PlatformId, activeFilters: TenderSearchParams) => {
      setLoading(true);
      setError(null);
      setErrorDetails(null);
      setDebugInfo(null);

      const activeWords = [activeFilters.text, activeFilters.customer_text, activeFilters.num]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ');
      setAppliedQuery(activeWords);

      try {
        const response = await fetch(buildApiQuery(targetPlatform, activeFilters));
        const payload = (await response.json()) as Partial<TendersResponse> & {
          error?: string;
          code?: string;
          details?: string;
          requestUrl?: string;
        };

        if (payload.requestUrl) {
          setRequestUrl(payload.requestUrl);
        }

        if (!response.ok) {
          setErrorDetails({ code: payload.code, details: payload.details });
          throw new Error(payload.error || `Ошибка сервера (${response.status})`);
        }

        setTenders((payload.items || []).slice(0, 20));
        setTotalHint(payload.totalHint || '');
        setFetchedAt(payload.fetchedAt || '');
        setDebugInfo(payload.debugInfo || null);
      } catch (err: unknown) {
        setTenders([]);
        setError(
          err instanceof Error
            ? err.message
            : `Не удалось получить список тендеров с ${PLATFORM_META[targetPlatform].domain}`,
        );
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const loadDetail = useCallback(
    async (tender: TenderSummary, activePlatform: PlatformId) => {
      setSelectedTender(tender);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(true);

      try {
        const response = await fetch(
          `/api/tender?platform=${encodeURIComponent(activePlatform)}&url=${encodeURIComponent(tender.url)}`,
        );
        const payload = (await response.json()) as TenderDetail & {
          error?: string;
          code?: string;
          details?: string;
        };

        if (!response.ok) {
          setDetailError({
            message: payload.error || `Ошибка (${response.status})`,
            code: payload.code,
            details: payload.details,
          });
          return;
        }

        setDetail(payload);

        if (!tender.price) {
          const priceColIdx = payload.lotsHeaders.findIndex((h) =>
            /стоимост|цена|сумм/i.test(h),
          );
          const lotPrice =
            priceColIdx >= 0
              ? payload.lots[0]?.columns[priceColIdx] || ''
              : payload.lots[0]?.columns.find((c) =>
                  /\b(BYN|USD|EUR|RUB|руб\.?)\b/i.test(c),
                ) || '';
          const fieldPrice =
            payload.fields.find((f) => /стоимост|цена/i.test(f.label))?.value || '';
          const discoveredPrice = (lotPrice && lotPrice !== '—' ? lotPrice : '') || fieldPrice;

          if (discoveredPrice) {
            const enrichedCols = tender.columns.some((c) => /стоимост|цена/i.test(c.label))
              ? tender.columns
              : [...tender.columns, { label: 'Стоимость', value: discoveredPrice }];
            setSelectedTender((prev) =>
              prev && prev.id === tender.id && prev.index === tender.index
                ? { ...prev, price: discoveredPrice, columns: enrichedCols }
                : prev,
            );
            setTenders((prev) =>
              prev.map((row) =>
                row.id === tender.id && row.index === tender.index && !row.price
                  ? { ...row, price: discoveredPrice, columns: enrichedCols }
                  : row,
              ),
            );
          }
        }
      } catch (err: unknown) {
        setDetailError({
          message: err instanceof Error ? err.message : 'Не удалось загрузить страницу карточки',
        });
      } finally {
        setDetailLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadTenders('goszakupki', EMPTY_FILTERS);
  }, [loadTenders]);

  const handlePlatformSwitch = (nextPlatform: PlatformId) => {
    if (nextPlatform === platform && !error) {
      return;
    }
    setPlatform(nextPlatform);
    setSelectedTender(null);
    setDetail(null);
    setDetailError(null);
    setRequestUrl(PLATFORM_META[nextPlatform].defaultUrl);
    void loadTenders(nextPlatform, filters);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSelectedTender(null);
    void loadTenders(platform, filters);
  };

  const applyTextPreset = (textValue: string) => {
    const next = { ...filters, text: textValue };
    setFilters(next);
    setSelectedTender(null);
    void loadTenders(platform, next);
  };

  const resetFilters = () => {
    setFilters(EMPTY_FILTERS);
    setSelectedTender(null);
    void loadTenders(platform, EMPTY_FILTERS);
  };

  const updateFilter = (key: keyof TenderSearchParams, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  const handleSaveCookie = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cookieInput.trim()) {
      return;
    }
    setSavingCookie(true);
    try {
      const response = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform,
          cookie: cookieInput,
          userAgent: navigator.userAgent,
        }),
      });
      if (response.ok) {
        setCookieInput('');
        await loadTenders(platform, filters);
      }
    } finally {
      setSavingCookie(false);
    }
  };

  const handleImportHtmlText = async (rawHtml: string) => {
    if (!rawHtml.trim()) {
      return;
    }
    setImportingHtml(true);
    setHtmlImportError(null);
    try {
      const response = await fetch('/api/tenders/parse-html', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform,
          html: rawHtml,
          requestUrl: safeRequestUrl,
        }),
      });
      const payload = (await response.json()) as Partial<TendersResponse> & { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || `Ошибка разбора HTML (${response.status})`);
      }
      setError(null);
      setErrorDetails(null);
      setHtmlInput('');
      setShowHtmlPaste(false);
      setTenders((payload.items || []).slice(0, 20));
      setTotalHint(payload.totalHint || '');
      setFetchedAt(payload.fetchedAt || '');
      setDebugInfo(payload.debugInfo || null);
    } catch (err: unknown) {
      setHtmlImportError(
        err instanceof Error ? err.message : 'Не удалось разобрать HTML-код страницы',
      );
    } finally {
      setImportingHtml(false);
    }
  };

  const handleHtmlFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) {
      return;
    }
    const text = await file.text();
    await handleImportHtmlText(text);
  };

  const activeMeta = PLATFORM_META[platform];
  const safeRequestUrl = isAllowedSourceUrl(requestUrl) ? requestUrl : activeMeta.defaultUrl;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-[1400px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
          <a
            href="/"
            className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Тендеры РБ
          </a>

          <nav className="hidden sm:flex items-center gap-6 text-sm text-slate-600">
            <button
              type="button"
              onClick={() => applyTextPreset('')}
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 ${
                filters.text === '' ? 'text-slate-900 font-medium' : ''
              }`}
            >
              Все закупки
            </button>
            <button
              type="button"
              onClick={() => applyTextPreset(activeMeta.presetWord)}
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 ${
                filters.text === activeMeta.presetWord ? 'text-slate-900 font-medium' : ''
              }`}
            >
              Фильтр: {activeMeta.presetWord}
            </button>
          </nav>

          <button
            type="button"
            onClick={() => void loadTenders(platform, filters)}
            disabled={loading}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Обновить</span>
          </button>
        </div>
      </header>

      <main className="max-w-[1400px] mx-auto px-4 sm:px-6 py-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="Выбор торговой площадки"
            className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg border border-slate-200"
          >
            <button
              type="button"
              role="tab"
              aria-selected={platform === 'goszakupki'}
              onClick={() => handlePlatformSwitch('goszakupki')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                platform === 'goszakupki'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              goszakupki.by
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={platform === 'icetrade'}
              onClick={() => handlePlatformSwitch('icetrade')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                platform === 'icetrade'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              icetrade.by
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={platform === 'gias'}
              onClick={() => handlePlatformSwitch('gias')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                platform === 'gias'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              gias.by
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={platform === 'ahstep'}
              onClick={() => handlePlatformSwitch('ahstep')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                platform === 'ahstep'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Коммерческие закупки
            </button>
          </div>

          <div className="flex sm:hidden items-center gap-2">
            <button
              type="button"
              onClick={() => applyTextPreset(activeMeta.presetWord)}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md whitespace-nowrap shrink-0"
            >
              Фильтр: {activeMeta.presetWord}
            </button>
          </div>
        </div>

        <section className="bg-white border border-slate-200 rounded-lg p-4">
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={filters.text || ''}
                  onChange={(e) => updateFilter('text', e.target.value)}
                  placeholder={activeMeta.searchPlaceholder}
                  className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 focus:border-slate-900"
                />
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>Фильтры</span>
                </button>

                <button
                  type="submit"
                  disabled={loading}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Найти
                </button>

                <button
                  type="button"
                  onClick={resetFilters}
                  className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Сброс
                </button>
              </div>
            </div>

            {showAdvanced && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-slate-200">
                <label className="block space-y-1">
                  <span className="text-xs text-slate-600">
                    {platform === 'icetrade' ? 'Номер процедуры (auc_num)' : 'Номер закупки (num)'}
                  </span>
                  <input
                    type="text"
                    value={filters.num || ''}
                    onChange={(e) => updateFilter('num', e.target.value)}
                    placeholder={
                      platform === 'icetrade'
                        ? 'auc000...'
                        : platform === 'ahstep'
                          ? '25492'
                          : '4928375'
                    }
                    className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-xs text-slate-600">
                    {platform === 'icetrade'
                      ? 'Заказчик / Организатор (company_title)'
                      : platform === 'ahstep'
                        ? 'Предприятие / Организатор (локальный фильтр)'
                        : 'Заказчик (customer_text)'}
                  </span>
                  <input
                    type="text"
                    value={filters.customer_text || ''}
                    onChange={(e) => updateFilter('customer_text', e.target.value)}
                    placeholder="Наименование организации"
                    className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                </label>

                {platform === 'goszakupki' ? (
                  <>
                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">УНП заказчика (unp)</span>
                      <input
                        type="text"
                        value={filters.unp || ''}
                        onChange={(e) => updateFilter('unp', e.target.value)}
                        placeholder="100..."
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-600">Цена от</span>
                        <input
                          type="text"
                          value={filters.price_from || ''}
                          onChange={(e) => updateFilter('price_from', e.target.value)}
                          placeholder="0"
                          className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs text-slate-600">Цена до</span>
                        <input
                          type="text"
                          value={filters.price_to || ''}
                          onChange={(e) => updateFilter('price_to', e.target.value)}
                          placeholder="10000"
                          className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                        />
                      </label>
                    </div>
                  </>
                ) : platform === 'icetrade' ? (
                  <>
                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Код ОКРБ (okrb)</span>
                      <input
                        type="text"
                        value={filters.okrb || ''}
                        onChange={(e) => updateFilter('okrb', e.target.value)}
                        placeholder="Например: 10.51"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Подача с (request_end_from)</span>
                      <input
                        type="text"
                        value={filters.request_end_from || ''}
                        onChange={(e) => updateFilter('request_end_from', e.target.value)}
                        placeholder="ДД.ММ.ГГГГ"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>
                  </>
                ) : platform === 'ahstep' ? (
                  <>
                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Окончание приёма с</span>
                      <input
                        type="text"
                        value={filters.request_end_from || ''}
                        onChange={(e) => updateFilter('request_end_from', e.target.value)}
                        placeholder="ДД.ММ.ГГГГ"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Окончание приёма по</span>
                      <input
                        type="text"
                        value={filters.request_end_to || ''}
                        onChange={(e) => updateFilter('request_end_to', e.target.value)}
                        placeholder="ДД.ММ.ГГГГ"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>
                  </>
                ) : (
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-600">УНП заказчика (локальный фильтр)</span>
                    <input
                      type="text"
                      value={filters.unp || ''}
                      onChange={(e) => updateFilter('unp', e.target.value)}
                      placeholder="100..."
                      className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                    />
                  </label>
                )}

                {platform !== 'ahstep' && (
                  <>
                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Размещено с (created_from)</span>
                      <input
                        type="text"
                        value={filters.created_from || ''}
                        onChange={(e) => updateFilter('created_from', e.target.value)}
                        placeholder="ДД.ММ.ГГГГ"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Размещено по (created_to)</span>
                      <input
                        type="text"
                        value={filters.created_to || ''}
                        onChange={(e) => updateFilter('created_to', e.target.value)}
                        placeholder="ДД.ММ.ГГГГ"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-xs text-slate-600">Подача по (request_end_to)</span>
                      <input
                        type="text"
                        value={filters.request_end_to || ''}
                        onChange={(e) => updateFilter('request_end_to', e.target.value)}
                        placeholder="ДД.ММ.ГГГГ"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 tabular-nums"
                      />
                    </label>
                  </>
                )}

                {platform === 'goszakupki' && (
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-600">Номер ИЦ / ГИАС</span>
                    <input
                      type="text"
                      value={filters.iceGiasNum || ''}
                      onChange={(e) => updateFilter('iceGiasNum', e.target.value)}
                      placeholder="Номер в ГИАС"
                      className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                    />
                  </label>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 pt-1">
              <div className="flex items-center gap-2 min-w-0 max-w-full">
                <span className="shrink-0">Источник:</span>
                <a
                  href={safeRequestUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-slate-700 hover:text-slate-900 underline truncate"
                  title={safeRequestUrl}
                >
                  <span className="truncate">{safeRequestUrl}</span>
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              </div>

              <div className="tabular-nums shrink-0 flex items-center gap-2">
                {appliedQuery && (
                  <span>
                    Подсветка:{' '}
                    <mark className="bg-amber-200 text-slate-950 rounded-xs px-1 font-medium">
                      {appliedQuery}
                    </mark>
                  </span>
                )}
                <span>
                  {tenders.length > 0 && `Показано: ${tenders.length} (макс. 20)`}
                  {totalHint ? ` · ${totalHint}` : ''}
                  {fetchedAt
                    ? ` · ${new Date(fetchedAt).toLocaleTimeString('ru-RU', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}`
                    : ''}
                </span>
              </div>
            </div>
          </form>
        </section>

        <div
          className={`grid gap-5 items-start ${
            selectedTender ? 'grid-cols-1 lg:grid-cols-12' : 'grid-cols-1'
          }`}
        >
          <section
            className={`bg-white border border-slate-200 rounded-lg overflow-hidden ${
              selectedTender ? 'lg:col-span-7' : ''
            }`}
          >
            {loading && (
              <div className="divide-y divide-slate-100">
                {Array.from({ length: 10 }).map((_, idx) => (
                  <div key={idx} className="px-4 py-3 flex items-center gap-4">
                    <div className="h-4 w-16 bg-slate-100 rounded animate-pulse shrink-0" />
                    <div className="h-4 flex-1 bg-slate-100 rounded animate-pulse" />
                    <div className="h-4 w-28 bg-slate-100 rounded animate-pulse shrink-0" />
                  </div>
                ))}
              </div>
            )}

            {!loading && error && (
              <div className="p-8 text-center space-y-3">
                <h2 className="text-sm font-semibold text-slate-900">
                  Не удалось загрузить данные с {activeMeta.domain}
                </h2>
                <p className="text-xs text-slate-700 max-w-2xl mx-auto leading-relaxed">
                  {error}
                </p>
                {(errorDetails?.code || errorDetails?.details) && (
                  <div className="max-w-2xl mx-auto text-left bg-slate-50 border border-slate-200 rounded-md p-3 text-xs font-mono text-slate-600 break-words">
                    {errorDetails.code && <div>Код: {errorDetails.code}</div>}
                    {errorDetails.details && <div className="mt-1">Причина: {errorDetails.details}</div>}
                  </div>
                )}
                {(errorDetails?.code === 'AUTH_REQUIRED' ||
                  errorDetails?.code === 'BOT_VERIFICATION' ||
                  errorDetails?.code === 'HTTP_403' ||
                  errorDetails?.code === 'SPA_BROWSER_REQUIRED') && (
                  <div className="max-w-2xl mx-auto text-left space-y-3">
                    <div className="bg-slate-50 border border-slate-200 rounded-md p-3.5 space-y-2.5">
                      <div className="text-xs font-semibold text-slate-800">
                        Способ 1: загрузить страницу через ваш браузер (работает при любых WAF/IP-блокировках и SPA)
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        {platform === 'gias'
                          ? 'Откройте gias.by в своём браузере, дождитесь таблицы закупок, затем сохраните страницу (Ctrl+S → «Веб-страница, полностью») или скопируйте DOM через F12 → Elements → Copy outerHTML на теге <html>.'
                          : 'Откройте страницу поиска в своём браузере, дождитесь таблицы с закупками и сохраните страницу (Ctrl+S → .html) или скопируйте исходный код (Ctrl+U → Ctrl+A → Ctrl+C).'}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={safeRequestUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap shrink-0"
                        >
                          <span>Открыть на {activeMeta.domain}</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>

                        <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-md cursor-pointer transition-colors whitespace-nowrap shrink-0">
                          <FileUp className="w-3.5 h-3.5" />
                          <span>{importingHtml ? 'Разбор...' : 'Выбрать файл .html'}</span>
                          <input
                            type="file"
                            accept=".html,.htm,text/html"
                            disabled={importingHtml}
                            onChange={(e) => void handleHtmlFileChange(e)}
                            className="sr-only"
                          />
                        </label>

                        <button
                          type="button"
                          onClick={() => setShowHtmlPaste((v) => !v)}
                          className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap shrink-0"
                        >
                          {showHtmlPaste ? 'Скрыть поле HTML' : 'Вставить HTML-код'}
                        </button>
                      </div>

                      {htmlImportError && (
                        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2.5 py-1.5">
                          {htmlImportError}
                        </div>
                      )}

                      {showHtmlPaste && (
                        <div className="space-y-2 pt-1">
                          <textarea
                            rows={5}
                            value={htmlInput}
                            onChange={(e) => setHtmlInput(e.target.value)}
                            placeholder="Вставьте сюда скопированный HTML-код страницы (Ctrl+U → Ctrl+A → Ctrl+C)"
                            className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                          />
                          <button
                            type="button"
                            disabled={importingHtml || !htmlInput.trim()}
                            onClick={() => void handleImportHtmlText(htmlInput)}
                            className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors"
                          >
                            {importingHtml ? 'Разбор...' : 'Разобрать HTML'}
                          </button>
                        </div>
                      )}
                    </div>

                    <form
                      onSubmit={(e) => void handleSaveCookie(e)}
                      className="bg-slate-50 border border-slate-200 rounded-md p-3.5 space-y-2"
                    >
                      <label className="block text-xs font-medium text-slate-700">
                        Способ 2: Cookie сессии {activeMeta.domain} (работает, если браузер и сервер выходят с одного IP)
                      </label>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="password"
                          value={cookieInput}
                          onChange={(e) => setCookieInput(e.target.value)}
                          placeholder="Вставьте Cookie из DevTools браузера"
                          className="flex-1 px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900 font-mono"
                        />
                        <button
                          type="submit"
                          disabled={savingCookie || !cookieInput.trim()}
                          className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
                        >
                          Применить Cookie
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void fetch(`/api/session?platform=${platform}`, { method: 'DELETE' }).then(() =>
                              loadTenders(platform, filters),
                            );
                          }}
                          className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap shrink-0"
                        >
                          Сбросить Cookie
                        </button>
                      </div>
                    </form>
                  </div>
                )}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => void loadTenders(platform, filters)}
                    className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors"
                  >
                    Повторить запрос
                  </button>
                </div>
              </div>
            )}

            {!loading && !error && tenders.length === 0 && (
              <div className="p-8 text-center space-y-3">
                <h2 className="text-sm font-semibold text-slate-900">Тендеры не найдены</h2>
                <p className="text-xs text-slate-500">
                  По текущим параметрам поиска сайт {activeMeta.domain} не вернул записей.
                </p>
                {debugInfo && (
                  <div className="max-w-2xl mx-auto text-left bg-slate-50 border border-slate-200 rounded-md p-3.5 text-xs font-mono text-slate-600 space-y-1 break-words">
                    <div>URL ответа: {debugInfo.finalUrl}</div>
                    <div>Заголовок страницы: {debugInfo.pageTitle || '—'}</div>
                    {debugInfo.heading && <div>H1: {debugInfo.heading}</div>}
                    <div className="tabular-nums">
                      Таблиц: {debugInfo.tablesCount} · Строк tr: {debugInfo.rowsCount} · data-key:{' '}
                      {debugInfo.dataKeyCount} · Ссылок /view/: {debugInfo.viewLinksCount}
                    </div>
                    {debugInfo.sampleLinks.length > 0 && (
                      <div>Примеры ссылок: {debugInfo.sampleLinks.join(', ')}</div>
                    )}
                    {debugInfo.textSnippet && (
                      <div className="pt-1 border-t border-slate-200 font-sans text-slate-700">
                        Фрагмент текста: {debugInfo.textSnippet}
                      </div>
                    )}
                  </div>
                )}
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                  >
                    Сбросить фильтры
                  </button>
                </div>
              </div>
            )}

            {!loading && !error && tenders.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-600">
                      <th className="py-2.5 px-3.5 w-10 tabular-nums">#</th>
                      <th className="py-2.5 px-3.5 whitespace-nowrap">Номер</th>
                      <th className="py-2.5 px-3.5">Предмет закупки и заказчик</th>
                      <th className="py-2.5 px-3.5 text-right whitespace-nowrap">Стоимость</th>
                      <th className="py-2.5 px-3.5 whitespace-nowrap">Срок / Статус</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 text-sm">
                    {tenders.map((item) => {
                      const isSelected =
                        selectedTender?.id === item.id && selectedTender?.index === item.index;
                      return (
                        <tr
                          key={`${item.index}-${item.id}`}
                          onClick={() => void loadDetail(item, platform)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              void loadDetail(item, platform);
                            }
                          }}
                          tabIndex={0}
                          className={`cursor-pointer transition-colors focus:outline-none focus-visible:bg-slate-100 ${
                            isSelected ? 'bg-slate-100' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className="py-3 px-3.5 text-xs font-mono tabular-nums text-slate-400 align-top">
                            {item.index}
                          </td>
                          <td className="py-3 px-3.5 text-xs font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                            <HighlightText text={item.number} query={appliedQuery} />
                          </td>
                          <td className="py-3 px-3.5 align-top">
                            <div className="text-sm font-medium text-slate-900 leading-snug">
                              <HighlightText text={item.title} query={appliedQuery} />
                            </div>
                            {(item.customer || item.type) && (
                              <div className="mt-1 text-xs text-slate-500 leading-snug">
                                <HighlightText text={item.customer} query={appliedQuery} />
                                {item.customer && item.type ? ' · ' : ''}
                                <HighlightText text={item.type} query={appliedQuery} />
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3.5 text-xs font-mono tabular-nums text-slate-900 text-right align-top whitespace-nowrap">
                            {item.price || '—'}
                          </td>
                          <td className="py-3 px-3.5 text-xs text-slate-600 align-top whitespace-nowrap tabular-nums">
                            <div>{item.deadline || '—'}</div>
                            {item.status && (
                              <div className="text-slate-500 mt-0.5">{item.status}</div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {selectedTender && (
            <div className="lg:col-span-5">
              <TenderDetailPanel
                platform={platform}
                tender={selectedTender}
                detail={detail}
                loading={detailLoading}
                error={detailError}
                highlightQuery={appliedQuery}
                onClose={() => setSelectedTender(null)}
                onRetry={() => void loadDetail(selectedTender, platform)}
                onImportHtml={async (rawHtml) => {
                  const response = await fetch('/api/tender/parse-html', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      platform,
                      html: rawHtml,
                      url: selectedTender.url,
                    }),
                  });
                  const payload = (await response.json()) as TenderDetail & { error?: string };
                  if (!response.ok) {
                    throw new Error(payload.error || `Ошибка разбора HTML (${response.status})`);
                  }
                  setDetailError(null);
                  setDetail(payload);
                }}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
