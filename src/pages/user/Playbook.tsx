import React, { useEffect, useState, useMemo } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ExternalLink,
  Loader2,
  RefreshCw,
  RotateCw,
  LayoutGrid,
  List,
  ShieldAlert,
  FileText,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  getEmbedConfig,
  getDisplayHost,
  isSafeHttpUrl,
  type EmbedType,
} from '@/utils/embedUrl';

export interface PlaybookItem {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  is_active: number;
  sort_order: number;
  open_mode?: 'viewer' | 'external';
}

export function convertToEmbedUrl(rawUrl: string): string {
  return getEmbedConfig(rawUrl).embedUrl;
}

type ViewerPhase = 'checking' | 'iframe' | 'blocked';

const DIRECT_EMBED_TYPES: ReadonlySet<EmbedType> = new Set([
  'gdrive-folder',
  'gdrive-file',
  'google-docs',
  'youtube',
]);

function AppIcon({ src, title }: { src: string; title: string }) {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [src]);

  if (!src || hasError) {
    return (
      <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 shadow-md shadow-emerald-600/20 flex items-center justify-center border border-white/40 dark:border-white/10">
        <BookOpen className="h-7 w-7 sm:h-8 sm:w-8 text-white" />
      </div>
    );
  }

  return (
    <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl bg-white dark:bg-slate-800 shadow-md shadow-slate-900/10 dark:shadow-black/30 overflow-hidden flex items-center justify-center border border-slate-200/80 dark:border-slate-700/80">
      <img
        src={src}
        alt={title}
        className="h-full w-full object-cover"
        loading="lazy"
        onError={() => setHasError(true)}
      />
    </div>
  );
}

export default function UserPlaybook() {
  const [items, setItems] = useState<PlaybookItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');

  const [activeItem, setActiveItem] = useState<PlaybookItem | null>(null);
  const [viewerPhase, setViewerPhase] = useState<ViewerPhase>('checking');
  const [blockReason, setBlockReason] = useState('');
  const [iframeLoading, setIframeLoading] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const [folderView, setFolderView] = useState<'grid' | 'list'>('grid');
  const [usePdfFallback, setUsePdfFallback] = useState(false);
  const [forceIframe, setForceIframe] = useState(false);

  const activeConfig = useMemo(() => {
    if (!activeItem) return null;
    return getEmbedConfig(activeItem.url, {
      folderView,
      pdfViewer: usePdfFallback,
    });
  }, [activeItem, folderView, usePdfFallback]);

  const fetchPlaybooks = async () => {
    setIsLoading(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/playbooks', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error('Gagal memuat daftar Playbook');
      }
      const data = await res.json();
      setItems(Array.isArray(data) ? data : []);
    } catch (error) {
      console.error('Failed to load playbooks:', error);
      setErrorMsg('Gagal memuat daftar Playbook. Silakan coba lagi.');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchPlaybooks();
  }, []);

  useEffect(() => {
    if (!activeItem) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActiveItem(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeItem]);

  // Smart embeddability check when opening an item in the In-App Viewer
  useEffect(() => {
    if (!activeItem || !activeConfig) return;

    if (!activeConfig.embedUrl) {
      setViewerPhase('blocked');
      setBlockReason('Alamat tautan tidak valid.');
      setIframeLoading(false);
      return;
    }

    if (forceIframe || DIRECT_EMBED_TYPES.has(activeConfig.type) || (activeConfig.type === 'pdf' && usePdfFallback)) {
      setViewerPhase('iframe');
      setBlockReason('');
      setIframeLoading(true);
      return;
    }

    const controller = new AbortController();
    setViewerPhase('checking');
    setBlockReason('');
    setIframeLoading(false);

    const runCheck = async () => {
      try {
        const res = await fetch(
          `/api/playbooks/check-embed?url=${encodeURIComponent(activeConfig.embedUrl)}`,
          { signal: controller.signal, cache: 'no-store' }
        );
        if (!res.ok) {
          throw new Error('Embed check failed');
        }
        const data = await res.json();
        if (controller.signal.aborted) return;

        if (data?.embeddable) {
          setViewerPhase('iframe');
          setIframeLoading(true);
        } else {
          setViewerPhase('blocked');
          setBlockReason(typeof data?.reason === 'string' ? data.reason : '');
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        // If check endpoint fails on a PDF, fall back smoothly to Google Docs Viewer
        if (activeConfig.type === 'pdf' && activeConfig.fallbackEmbedUrl) {
          setUsePdfFallback(true);
          setViewerPhase('iframe');
          setIframeLoading(true);
          return;
        }
        setViewerPhase('blocked');
        setBlockReason('Tidak dapat memverifikasi izin tampilan situs.');
      }
    };

    runCheck();
    return () => controller.abort();
  }, [activeItem, activeConfig?.embedUrl, activeConfig?.type, forceIframe, usePdfFallback]);

  const handleOpenItem = (item: PlaybookItem) => {
    setFolderView('grid');
    setUsePdfFallback(false);
    setForceIframe(false);
    setBlockReason('');
    setViewerPhase('checking');
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
    setActiveItem(item);
  };

  const handleReloadIframe = () => {
    if (viewerPhase === 'blocked') {
      setForceIframe(true);
      setViewerPhase('iframe');
    }
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

  const handleToggleFolderView = () => {
    setFolderView((prev) => (prev === 'grid' ? 'list' : 'grid'));
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

  const handleTogglePdfViewer = () => {
    setUsePdfFallback((prev) => !prev);
    setForceIframe(false);
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

  const safeActiveHref = activeItem && isSafeHttpUrl(activeItem.url) ? activeItem.url : '#';

  return (
    <div className="min-h-full bg-slate-50 dark:bg-slate-950 px-4 pt-6 pb-8">
      <div className="max-w-3xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between pr-12">
          <div className="space-y-0.5">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50 flex items-center gap-2">
              <LayoutGrid className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
              Playbook
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Pusat aplikasi, panduan, dan dokumen kerja.
            </p>
          </div>
          <Button
            variant="outline"
            size="icon-sm"
            onClick={fetchPlaybooks}
            disabled={isLoading}
            title="Muat ulang daftar"
            className="rounded-full shrink-0"
          >
            <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        {/* Content */}
        {isLoading ? (
          <div className="flex flex-col items-center justify-center py-20 gap-3 text-slate-500 dark:text-slate-400">
            <Loader2 className="h-7 w-7 animate-spin text-emerald-600 dark:text-emerald-400" />
            <p className="text-sm">Memuat Playbook...</p>
          </div>
        ) : errorMsg ? (
          <div className="rounded-2xl border border-rose-200 dark:border-rose-500/30 bg-rose-50/70 dark:bg-rose-500/10 p-6 text-center space-y-3">
            <p className="text-sm text-rose-700 dark:text-rose-300">{errorMsg}</p>
            <Button variant="outline" size="sm" onClick={fetchPlaybooks}>
              <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
              Coba Lagi
            </Button>
          </div>
        ) : items.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-900/50 py-16 px-6 text-center">
            <div className="mx-auto mb-3 h-14 w-14 rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center">
              <BookOpen className="h-7 w-7 text-emerald-600 dark:text-emerald-400" />
            </div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Belum ada Playbook tersedia
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 max-w-xs mx-auto">
              Admin belum menambahkan tautan aktif saat ini. Silakan periksa kembali nanti.
            </p>
          </div>
        ) : (
          <div className="rounded-3xl bg-white/70 dark:bg-slate-900/60 border border-slate-200/70 dark:border-slate-800/80 p-5 sm:p-7 shadow-sm">
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-x-4 gap-y-6">
              {items.map((item) => {
                const isExternal = item.open_mode === 'external' && isSafeHttpUrl(item.url);
                const tileContent = (
                  <>
                    <div className="relative transition-shadow duration-150 rounded-2xl group-hover:shadow-lg group-hover:shadow-emerald-500/15">
                      <AppIcon src={item.logo_url} title={item.title} />
                      {isExternal && (
                        <span
                          className="absolute -bottom-1 -right-1 h-5 w-5 rounded-full bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center shadow ring-2 ring-white dark:ring-slate-900"
                          title="Dibuka langsung di browser"
                        >
                          <ExternalLink className="h-2.5 w-2.5" />
                        </span>
                      )}
                    </div>
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-200 text-center leading-tight line-clamp-2 max-w-[92px]">
                      {item.title}
                    </span>
                  </>
                );

                if (isExternal) {
                  return (
                    <a
                      key={item.id}
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group flex flex-col items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-2xl py-1 transition-transform duration-150 active:scale-95 hover:-translate-y-0.5"
                    >
                      {tileContent}
                    </a>
                  );
                }

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleOpenItem(item)}
                    className="group flex flex-col items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-2xl py-1 transition-transform duration-150 active:scale-95 hover:-translate-y-0.5"
                  >
                    {tileContent}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Full-screen In-App Viewer Modal */}
      {activeItem && activeConfig && (
        <div
          className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-slate-950 animate-in fade-in-0 duration-150"
          role="dialog"
          aria-modal="true"
          aria-label={activeItem.title}
        >
          {/* Compact Top Bar */}
          <header className="flex items-center justify-between gap-2 h-14 px-3 sm:px-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setActiveItem(null)}
                title="Kembali"
                className="shrink-0"
              >
                <ArrowLeft className="h-5 w-5" />
              </Button>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-50 truncate">
                  {activeItem.title}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {getDisplayHost(activeItem.url)}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {activeConfig.type === 'gdrive-folder' && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleToggleFolderView}
                  title={folderView === 'grid' ? 'Ubah ke tampilan Daftar' : 'Ubah ke tampilan Grid'}
                  className="h-8 px-2 text-xs gap-1 text-slate-600 dark:text-slate-300"
                >
                  {folderView === 'grid' ? (
                    <>
                      <List className="h-4 w-4" />
                      <span className="hidden sm:inline">List</span>
                    </>
                  ) : (
                    <>
                      <LayoutGrid className="h-4 w-4" />
                      <span className="hidden sm:inline">Grid</span>
                    </>
                  )}
                </Button>
              )}

              {activeConfig.type === 'pdf' && activeConfig.fallbackEmbedUrl && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleTogglePdfViewer}
                  title={usePdfFallback ? 'Tampilkan PDF langsung' : 'Gunakan Google Docs Viewer'}
                  className="h-8 px-2 text-xs gap-1 text-slate-600 dark:text-slate-300"
                >
                  <FileText className="h-4 w-4" />
                  <span className="hidden sm:inline">{usePdfFallback ? 'PDF Asli' : 'Docs Viewer'}</span>
                </Button>
              )}

              <Button
                variant="ghost"
                size="icon-sm"
                onClick={handleReloadIframe}
                title="Muat ulang halaman"
              >
                <RotateCw className={`h-4 w-4 ${viewerPhase === 'checking' || iframeLoading ? 'animate-spin' : ''}`} />
              </Button>

              <a
                href={safeActiveHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                title="Buka tautan di tab browser baru"
              >
                <span className="hidden sm:inline">Buka di Browser</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </header>

          {/* Body: Checking / Branded Launch Card / Iframe */}
          <div className="relative flex-1 bg-slate-100 dark:bg-slate-900 overflow-hidden">
            {viewerPhase === 'checking' && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-white dark:bg-slate-950 px-6 text-center">
                <Loader2 className="h-8 w-8 animate-spin text-emerald-600 dark:text-emerald-400" />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                    Menyiapkan tampilan...
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Memeriksa dukungan embed untuk {getDisplayHost(activeItem.url)}
                  </p>
                </div>
              </div>
            )}

            {viewerPhase === 'blocked' && (
              <div className="h-full w-full flex items-center justify-center p-5 bg-slate-50 dark:bg-slate-950">
                <div className="w-full max-w-sm rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg p-7 text-center space-y-5">
                  <div className="flex justify-center">
                    <AppIcon src={activeItem.logo_url} title={activeItem.title} />
                  </div>

                  <div className="space-y-1.5">
                    <h2 className="text-lg font-bold text-slate-900 dark:text-slate-50 leading-snug">
                      {activeItem.title}
                    </h2>
                    <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400 break-all">
                      {getDisplayHost(activeItem.url)}
                    </p>
                  </div>

                  <div className="rounded-2xl bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/20 p-3.5 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5 text-left">
                    <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <div className="space-y-1">
                      <p className="font-medium leading-relaxed">
                        Situs ini tidak mengizinkan tampilan di dalam bingkai aplikasi demi keamanan.
                      </p>
                      {blockReason && (
                        <p className="text-[11px] opacity-80 leading-relaxed">{blockReason}</p>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2.5 pt-1">
                    <a
                      href={safeActiveHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white font-semibold text-sm h-11 px-4 shadow-sm shadow-emerald-600/20 transition-all"
                    >
                      Buka Situs Sekarang
                      <ExternalLink className="h-4 w-4" />
                    </a>

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="w-full text-xs text-slate-500 dark:text-slate-400"
                      onClick={() => {
                        setForceIframe(true);
                        setViewerPhase('iframe');
                        setIframeLoading(true);
                        setIframeKey((k) => k + 1);
                      }}
                    >
                      Coba Tampilkan di Viewer
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {viewerPhase === 'iframe' && (
              <>
                {iframeLoading && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/85 dark:bg-slate-950/85 backdrop-blur-xs">
                    <Loader2 className="h-7 w-7 animate-spin text-emerald-600 dark:text-emerald-400" />
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Memuat konten...
                    </p>
                  </div>
                )}
                <iframe
                  key={`${activeItem.id}-${activeConfig.embedUrl}-${iframeKey}`}
                  src={activeConfig.embedUrl}
                  title={activeItem.title}
                  className="w-full h-full border-0 bg-white"
                  allow="autoplay; fullscreen; clipboard-read; clipboard-write; geolocation"
                  referrerPolicy="no-referrer-when-downgrade"
                  onLoad={() => setIframeLoading(false)}
                />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
