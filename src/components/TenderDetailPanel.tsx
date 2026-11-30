import { ExternalLink, FileText, FileUp, X } from 'lucide-react';
import { useState } from 'react';
import type { PlatformId, TenderDetail, TenderSummary } from '../types/tender';
import { HighlightText } from './HighlightText';

interface TenderDetailPanelProps {
  platform: PlatformId;
  tender: TenderSummary;
  detail: TenderDetail | null;
  loading: boolean;
  error: { message: string; code?: string; details?: string } | null;
  highlightQuery?: string;
  onClose: () => void;
  onRetry: () => void;
  onImportHtml?: (html: string) => Promise<void>;
}

function isSafeExternalUrl(url: string): boolean {
  return (
    url.startsWith('https://goszakupki.by/') ||
    url.startsWith('https://icetrade.by/') ||
    url.startsWith('https://gias.by/') ||
    url.startsWith('https://www.ahstep.ru/') ||
    url.startsWith('https://ahstep.ru/')
  );
}

export function TenderDetailPanel({
  platform,
  tender,
  detail,
  loading,
  error,
  highlightQuery,
  onClose,
  onRetry,
  onImportHtml,
}: TenderDetailPanelProps) {
  const [importing, setImporting] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const fallbackUrl =
    platform === 'icetrade'
      ? 'https://icetrade.by/search/auctions'
      : platform === 'gias'
        ? 'https://gias.by/gias/#/purchase/current'
        : platform === 'ahstep'
          ? 'https://www.ahstep.ru/tender?status=1&page=1'
          : 'https://goszakupki.by/tenders/posted';
  const safeTenderUrl = isSafeExternalUrl(tender.url) ? tender.url : fallbackUrl;
  const domainLabel =
    platform === 'icetrade'
      ? 'icetrade.by'
      : platform === 'gias'
        ? 'gias.by'
        : platform === 'ahstep'
          ? 'ahstep.ru'
          : 'goszakupki.by';

  return (
    <aside
      aria-label="Информация о тендере"
      className="bg-white border border-slate-200 rounded-lg flex flex-col max-h-[calc(100vh-140px)] sticky top-6"
    >
      <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-xs font-mono tabular-nums text-slate-500">
            № {tender.number || tender.id}
            {tender.type ? ` · ${tender.type}` : ''}
          </div>
          <h2 className="mt-1 text-base font-semibold text-slate-900 leading-snug">
            <HighlightText text={detail?.title || tender.title} query={highlightQuery} />
          </h2>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть карточку"
          className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
        <a
          href={safeTenderUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <span>Открыть на {domainLabel}</span>
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
        <span className="text-xs font-mono text-slate-500 truncate max-w-full" title={safeTenderUrl}>
          {safeTenderUrl}
        </span>
      </div>

      <div className="p-5 overflow-y-auto space-y-6 text-sm">
        <section>
          <h3 className="text-xs font-semibold text-slate-500 mb-2.5">Данные из списка</h3>
          <dl className="divide-y divide-slate-100 border border-slate-200 rounded-md">
            {tender.columns.map((col, idx) => (
              <div key={`${col.label}-${idx}`} className="grid grid-cols-3 gap-3 px-3.5 py-2">
                <dt className="text-xs text-slate-500">{col.label}</dt>
                <dd className="col-span-2 text-xs text-slate-900 break-words tabular-nums">
                  {col.value ? <HighlightText text={col.value} query={highlightQuery} /> : '—'}
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section>
          <div className="flex items-center justify-between mb-2.5">
            <h3 className="text-xs font-semibold text-slate-500">Подробная карточка закупки</h3>
            {error && !loading && (
              <button
                type="button"
                onClick={onRetry}
                className="text-xs font-medium text-slate-700 hover:text-slate-900 underline"
              >
                Повторить
              </button>
            )}
          </div>

          {loading && (
            <div className="space-y-2 border border-slate-200 rounded-md p-3.5">
              <div className="h-4 bg-slate-100 rounded w-3/4 animate-pulse" />
              <div className="h-4 bg-slate-100 rounded w-full animate-pulse" />
              <div className="h-4 bg-slate-100 rounded w-5/6 animate-pulse" />
              <div className="h-4 bg-slate-100 rounded w-2/3 animate-pulse" />
            </div>
          )}

          {!loading && error && (
            <div className="border border-amber-200 bg-amber-50 text-amber-900 rounded-md p-3.5 text-xs leading-relaxed space-y-2">
              <div>{error.message}</div>
              {(error.code || error.details) && (
                <div className="font-mono text-[11px] text-amber-800 break-words pt-1 border-t border-amber-200/70">
                  {error.code ? `[${error.code}] ` : ''}
                  {error.details || ''}
                </div>
              )}
              <div>Используйте прямую ссылку выше для просмотра на сайте.</div>
              {onImportHtml &&
                (error.code === 'HTTP_403' ||
                  error.code === 'BOT_VERIFICATION' ||
                  error.code === 'AUTH_REQUIRED' ||
                  error.code === 'SPA_BROWSER_REQUIRED') && (
                  <div className="pt-1.5 border-t border-amber-200/70 flex flex-wrap items-center gap-2">
                    <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-800 bg-white border border-amber-300 hover:bg-amber-100/40 rounded cursor-pointer transition-colors">
                      <FileUp className="w-3.5 h-3.5" />
                      <span>{importing ? 'Разбор...' : 'Загрузить .html карточки'}</span>
                      <input
                        type="file"
                        accept=".html,.htm,text/html"
                        disabled={importing}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) {
                            return;
                          }
                          setImporting(true);
                          setImportErr(null);
                          void file
                            .text()
                            .then((txt) => onImportHtml(txt))
                            .catch((err: unknown) => {
                              setImportErr(
                                err instanceof Error ? err.message : 'Ошибка разбора HTML',
                              );
                            })
                            .finally(() => setImporting(false));
                        }}
                        className="sr-only"
                      />
                    </label>
                    {importErr && <span className="text-red-700">{importErr}</span>}
                  </div>
                )}
            </div>
          )}

          {!loading && detail && detail.fields.length > 0 && (
            <dl className="divide-y divide-slate-100 border border-slate-200 rounded-md">
              {detail.fields.map((field, idx) => (
                <div key={`${field.label}-${idx}`} className="grid grid-cols-3 gap-3 px-3.5 py-2">
                  <dt className="text-xs text-slate-500">{field.label}</dt>
                  <dd className="col-span-2 text-xs text-slate-900 break-words tabular-nums">
                    <HighlightText text={field.value} query={highlightQuery} />
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {!loading && detail && detail.fields.length === 0 && !error && (
            <p className="text-xs text-slate-500 border border-slate-200 rounded-md p-3.5">
              Дополнительные табличные поля на странице карточки не обнаружены.
            </p>
          )}
        </section>

        {!loading && detail && detail.lots.length > 0 && (
          <section>
            <h3 className="text-xs font-semibold text-slate-500 mb-2.5">
              Лоты ({detail.lots.length})
            </h3>
            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    {detail.lotsHeaders.map((header, idx) => (
                      <th key={`${header}-${idx}`} className="px-3 py-2 font-medium text-slate-600">
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {detail.lots.map((lot, rIdx) => (
                    <tr key={rIdx}>
                      {lot.columns.map((cell, cIdx) => (
                        <td key={cIdx} className="px-3 py-2 text-slate-800 tabular-nums align-top">
                          {cell ? <HighlightText text={cell} query={highlightQuery} /> : '—'}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {!loading && detail && detail.documents.length > 0 && (
          <section>
            <h3 className="text-xs font-semibold text-slate-500 mb-2.5">
              Документы ({detail.documents.length})
            </h3>
            <ul className="divide-y divide-slate-100 border border-slate-200 rounded-md">
              {detail.documents.map((doc, idx) =>
                isSafeExternalUrl(doc.url) ? (
                  <li key={`${doc.url}-${idx}`}>
                    <a
                      href={doc.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs text-slate-800 hover:bg-slate-50 transition-colors"
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="truncate">{doc.title}</span>
                      </span>
                      <ExternalLink className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    </a>
                  </li>
                ) : null,
              )}
            </ul>
          </section>
        )}
      </div>
    </aside>
  );
}
