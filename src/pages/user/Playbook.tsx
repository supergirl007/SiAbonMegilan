import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ExternalLink,
  FileText,
  Globe,
  LayoutGrid,
  List,
  Loader2,
  RefreshCw,
  RotateCw,
  ShieldAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getEmbedConfig, isSafeHttpUrl } from '@/utils/embedUrl';

interface PlaybookItem {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  open_mode?: 'viewer' | 'external';
  is_active: number;
  sort_order: number;
}

type EmbedCheckStatus = 'idle' | 'checking' | 'embeddable' | 'blocked';

function getSafeImageSrc(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (clean.startsWith('data:image/')) {
    return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(clean)
      ? clean
      : '';
  }
  if (clean.startsWith('/') && !clean.startsWith('//')) {
    return clean;
  }
  return isSafeHttpUrl(clean) ? clean : '';
}

function AppIcon({
  logoUrl,
  title,
  size = 'md',
}: {
  logoUrl: string;
  title: string;
  size?: 'md' | 'lg';
}) {
  const [failed, setFailed] = useState(false);
  const safeSrc = getSafeImageSrc(logoUrl);

  useEffect(() => {
    setFailed(false);
  }, [logoUrl]);

  const boxClass =
    size === 'lg'
      ? 'w-20 h-20 rounded-2xl'
      : 'w-16 h-16 sm:w-20 sm:h-20 rounded-2xl';
  const iconClass =
    size === 'lg' ? 'w-10 h-10' : 'w-8 h-8 sm:w-9 sm:h-9';

  if (!safeSrc || failed) {
    return (
      <div
        className={`${boxClass} bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-md flex items-center justify-center border border-white/40 dark:border-slate-700/60`}
      >
        <LayoutGrid className={iconClass} />
      </div>
    );
  }

  return (
    <div
      className={`${boxClass} bg-white dark:bg-slate-800 shadow-md overflow-hidden border border-slate-200/80 dark:border-slate-700 flex items-center justify-center`}
    >
      <img
        src={safeSrc}
        alt={title}
        onError={() => setFailed(true)}
        className="w-full h-full object-cover"
      />
    </div>
  );
}

export default function UserPlaybook() {
  const [items, setItems] = useState<PlaybookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [selected, setSelected] = useState<PlaybookItem | null>(null);
  const [folderView, setFolderView] = useState<'grid' | 'list'>('grid');
  const [usePdfFallback, setUsePdfFallback] = useState(false);
  const [embedStatus, setEmbedStatus] = useState<EmbedCheckStatus>('idle');
  const [blockedReason, setBlockedReason] = useState('');
  const [forceIframe, setForceIframe] = useState(false);
  const [iframeLoading, setIframeLoading] = useState(true);
  const [iframeKey, setIframeKey] = useState(0);

  const fetchPlaybooks = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/playbooks', { cache: 'no-store' });
      if (!res.ok) throw new Error('Gagal memuat daftar Playbook.');
      const data = await res.json();
      setItems(Array.isArray(data) ? data : []);
    } catch {
      setError('Tidak dapat memuat Playbook saat ini. Silakan coba lagi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPlaybooks();
  }, []);

  const embedConfig = useMemo(() => {
    if (!selected) return null;
    return getEmbedConfig(selected.url, { folderView, usePdfFallback });
  }, [selected, folderView, usePdfFallback]);

  useEffect(() => {
    if (!selected) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selected]);

  // Run fast backend embed-check for general websites; trusted embed types load immediately
  useEffect(() => {
    if (!selected || !embedConfig) {
      setEmbedStatus('idle');
      setBlockedReason('');
      return;
    }

    if (
      embedConfig.type === 'drive_folder' ||
      embedConfig.type === 'drive_file' ||
      embedConfig.type === 'google_docs' ||
      embedConfig.type === 'youtube' ||
      embedConfig.type === 'pdf'
    ) {
      setEmbedStatus('embeddable');
      setBlockedReason('');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    setEmbedStatus('checking');
    setBlockedReason('');

    fetch(
      `/api/playbooks/check-embed?url=${encodeURIComponent(embedConfig.embedUrl)}`,
      { signal: controller.signal, cache: 'no-store' }
    )
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (data && data.embeddable === false) {
          setEmbedStatus('blocked');
          setBlockedReason(typeof data.reason === 'string' ? data.reason : '');
        } else {
          setEmbedStatus('embeddable');
          setBlockedReason('');
        }
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        if (embedConfig.isLikelyBlocked) {
          setEmbedStatus('blocked');
          setBlockedReason('Situs tidak dapat diverifikasi.');
        } else {
          setEmbedStatus('embeddable');
          setBlockedReason('');
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selected?.id, embedConfig?.embedUrl, embedConfig?.type, embedConfig?.isLikelyBlocked]);

  const handleOpenItem = (item: PlaybookItem) => {
    const config = getEmbedConfig(item.url);
    if (!config) return;
    setFolderView('grid');
    // Default to Google Docs Viewer fallback on narrow mobile viewports for PDFs
    const isNarrowMobile =
      typeof window !== 'undefined' && window.innerWidth < 768;
    setUsePdfFallback(config.type === 'pdf' && isNarrowMobile);
    setForceIframe(false);
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
    setSelected(item);
  };

  const handleReloadViewer = () => {
    setForceIframe(true);
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

  const handleToggleFolderView = (view: 'grid' | 'list') => {
    if (folderView === view) return;
    setFolderView(view);
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

  const handleTogglePdfMode = () => {
    setUsePdfFallback((prev) => !prev);
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

  const showIframe =
    embedConfig && (embedStatus === 'embeddable' || forceIframe);
  const showLaunchCard =
    embedConfig && embedStatus === 'blocked' && !forceIframe;

  return (
    <div className="min-h-full max-w-4xl mx-auto px-4 pt-6 pb-8">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 mb-6 pr-12">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
            Playbook
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            Pusat tautan layanan, portal, dan dokumen penting
          </p>
        </div>
        <Button
          variant="outline"
          size="icon-sm"
          onClick={fetchPlaybooks}
          disabled={loading}
          title="Muat ulang"
          className="shrink-0"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {/* Content */}
      {loading ? (
        <div className="flex flex-col items-center justify-center py-20 text-slate-500 dark:text-slate-400">
          <Loader2 className="h-7 w-7 animate-spin text-emerald-600 mb-3" />
          <p className="text-sm">Memuat pintasan Playbook...</p>
        </div>
      ) : error ? (
        <div className="flex flex-col items-center justify-center py-16 text-center rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/20 px-4">
          <p className="text-sm text-red-700 dark:text-red-300 font-medium">{error}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={fetchPlaybooks}>
            Coba Lagi
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 px-4">
          <div className="w-14 h-14 rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mb-3">
            <LayoutGrid className="w-7 h-7" />
          </div>
          <p className="font-semibold text-slate-800 dark:text-slate-100">
            Belum ada pintasan aktif
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 max-w-xs">
            Tautan dan dokumen dari admin akan muncul di sini.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-x-4 gap-y-6">
          {items.map((item) => {
            const safeUrl = isSafeHttpUrl(item.url) ? item.url : '';
            const isExternal = item.open_mode === 'external' && Boolean(safeUrl);

            const inner = (
              <>
                <div className="relative group-hover:-translate-y-0.5 transition-transform">
                  <AppIcon logoUrl={item.logo_url} title={item.title} />
                  {isExternal && (
                    <span
                      className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-xs flex items-center justify-center text-slate-500 dark:text-slate-300"
                      title="Dibuka di browser"
                    >
                      <ExternalLink className="w-2.5 h-2.5" />
                    </span>
                  )}
                </div>
                <span className="mt-2 text-xs sm:text-[13px] font-medium text-slate-700 dark:text-slate-200 leading-snug line-clamp-2 max-w-[96px] group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                  {item.title}
                </span>
              </>
            );

            if (isExternal) {
              return (
                <a
                  key={item.id}
                  href={safeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="group flex flex-col items-center text-center focus:outline-none active:scale-95 transition-transform"
                >
                  {inner}
                </a>
              );
            }

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleOpenItem(item)}
                className="group flex flex-col items-center text-center focus:outline-none active:scale-95 transition-transform"
              >
                {inner}
              </button>
            );
          })}
        </div>
      )}

      {/* Full-screen In-App Viewer Modal */}
      {selected && embedConfig && (
        <div
          className="fixed inset-0 z-[60] bg-white dark:bg-slate-950 flex flex-col"
          role="dialog"
          aria-modal="true"
          aria-label={selected.title}
        >
          {/* Compact Top Bar */}
          <div className="flex items-center justify-between gap-2 px-2.5 sm:px-4 h-14 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setSelected(null)}
                title="Kembali / Tutup"
                className="shrink-0"
              >
                <ArrowLeft className="h-5 w-5" />
              </Button>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate leading-tight">
                  {selected.title}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate leading-tight">
                  {embedConfig.host}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {embedConfig.type === 'drive_folder' && (
                <div className="flex items-center rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 mr-1">
                  <button
                    type="button"
                    onClick={() => handleToggleFolderView('grid')}
                    title="Tampilan Grid"
                    className={`p-1 rounded-md transition-colors ${
                      folderView === 'grid'
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                    }`}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleFolderView('list')}
                    title="Tampilan Daftar"
                    className={`p-1 rounded-md transition-colors ${
                      folderView === 'list'
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                    }`}
                  >
                    <List className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {embedConfig.type === 'pdf' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleTogglePdfMode}
                  title={
                    usePdfFallback
                      ? 'Gunakan tampilan PDF bawaan'
                      : 'Gunakan Google Docs Viewer'
                  }
                  className="text-[11px] h-7 px-2 inline-flex items-center"
                >
                  <FileText className="h-3.5 w-3.5 sm:mr-1" />
                  <span className="hidden sm:inline">
                    {usePdfFallback ? 'PDF Asli' : 'Docs Viewer'}
                  </span>
                </Button>
              )}

              <Button
                variant="ghost"
                size="icon-sm"
                onClick={handleReloadViewer}
                title="Muat Ulang"
              >
                <RotateCw
                  className={`h-4 w-4 ${
                    embedStatus === 'checking' || (showIframe && iframeLoading)
                      ? 'animate-spin'
                      : ''
                  }`}
                />
              </Button>

              <a
                href={embedConfig.originalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                title="Buka di Browser"
              >
                <span className="hidden sm:inline">Buka di Browser</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>

          {/* Main Viewer Body */}
          <div className="relative flex-1 bg-slate-100 dark:bg-slate-900 overflow-hidden">
            {embedStatus === 'checking' && !forceIframe && (
              <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-white dark:bg-slate-950 px-6 text-center">
                <Loader2 className="h-8 w-8 animate-spin text-emerald-600 mb-3" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                  Memeriksa kompatibilitas situs...
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {embedConfig.host}
                </p>
              </div>
            )}

            {showLaunchCard && (
              <div className="w-full h-full flex items-center justify-center p-6 bg-slate-50 dark:bg-slate-950">
                <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg p-7 text-center flex flex-col items-center">
                  <AppIcon logoUrl={selected.logo_url} title={selected.title} size="lg" />

                  <h2 className="mt-4 text-lg font-bold text-slate-900 dark:text-slate-50 leading-snug">
                    {selected.title}
                  </h2>
                  <p className="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    <Globe className="w-3.5 h-3.5" />
                    <span>{embedConfig.host}</span>
                  </p>

                  <div className="mt-5 w-full rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/60 px-4 py-3 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5 text-left">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <div>
                      <p className="leading-relaxed">
                        Situs ini tidak mengizinkan tampilan di dalam bingkai aplikasi demi keamanan.
                      </p>
                      {blockedReason && (
                        <p className="mt-1 text-[11px] opacity-80">{blockedReason}</p>
                      )}
                    </div>
                  </div>

                  <a
                    href={embedConfig.originalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-6 w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white font-semibold text-sm px-5 py-3 shadow-sm transition-all"
                  >
                    <span>Buka Situs Sekarang</span>
                    <ExternalLink className="w-4 h-4" />
                  </a>

                  <button
                    type="button"
                    onClick={handleReloadViewer}
                    className="mt-3 text-xs text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 underline underline-offset-4 transition-colors"
                  >
                    Tetap coba muat di dalam aplikasi
                  </button>
                </div>
              </div>
            )}

            {showIframe && (
              <>
                {iframeLoading && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-white/85 dark:bg-slate-950/85 backdrop-blur-xs">
                    <Loader2 className="h-7 w-7 animate-spin text-emerald-600 mb-2" />
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Memuat halaman...
                    </p>
                  </div>
                )}
                <iframe
                  key={iframeKey}
                  src={embedConfig.embedUrl}
                  title={selected.title}
                  className="w-full h-full border-0 bg-white"
                  onLoad={() => setIframeLoading(false)}
                  referrerPolicy="no-referrer-when-downgrade"
                  allow="autoplay; fullscreen; clipboard-read; clipboard-write; geolocation"
                />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
