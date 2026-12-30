import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  ExternalLink,
  Loader2,
  RefreshCw,
  RotateCw,
  LayoutGrid,
} from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface PlaybookItem {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  is_active: number;
  sort_order: number;
}

export function convertToEmbedUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;

    // Google Drive file share links: /file/d/<ID>/...
    if (host === 'drive.google.com') {
      const fileMatch = path.match(/\/file\/d\/([^/]+)/);
      if (fileMatch?.[1]) {
        return `https://drive.google.com/file/d/${fileMatch[1]}/preview`;
      }
      // Google Drive open?id=<ID> or uc?export=...&id=<ID>
      if (path === '/open' || path === '/uc') {
        const id = parsed.searchParams.get('id');
        if (id) {
          return `https://drive.google.com/file/d/${id}/preview`;
        }
      }
    }

    // Google Docs, Sheets, Slides share links
    if (host === 'docs.google.com') {
      const docMatch = path.match(/^\/(document|spreadsheets|presentation)\/d\/([^/]+)/);
      if (docMatch?.[1] && docMatch?.[2]) {
        return `https://docs.google.com/${docMatch[1]}/d/${docMatch[2]}/preview`;
      }
    }

    return trimmed;
  } catch {
    return trimmed;
  }
}

function getDisplayHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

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
  const [iframeLoading, setIframeLoading] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);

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

  const handleOpenItem = (item: PlaybookItem) => {
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
    setActiveItem(item);
  };

  const handleReloadIframe = () => {
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  };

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
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleOpenItem(item)}
                  className="group flex flex-col items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-2xl py-1 transition-transform duration-150 active:scale-95 hover:-translate-y-0.5"
                >
                  <div className="transition-shadow duration-150 rounded-2xl group-hover:shadow-lg group-hover:shadow-emerald-500/15">
                    <AppIcon src={item.logo_url} title={item.title} />
                  </div>
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-200 text-center leading-tight line-clamp-2 max-w-[92px]">
                    {item.title}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Full-screen In-App Viewer Modal */}
      {activeItem && (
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

            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={handleReloadIframe}
                title="Muat ulang halaman"
              >
                <RotateCw className={`h-4 w-4 ${iframeLoading ? 'animate-spin' : ''}`} />
              </Button>
              <a
                href={activeItem.url}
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

          {/* Iframe Container */}
          <div className="relative flex-1 bg-slate-100 dark:bg-slate-900 overflow-hidden">
            {iframeLoading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/85 dark:bg-slate-950/85 backdrop-blur-xs">
                <Loader2 className="h-7 w-7 animate-spin text-emerald-600 dark:text-emerald-400" />
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Memuat konten...
                </p>
              </div>
            )}
            <iframe
              key={`${activeItem.id}-${iframeKey}`}
              src={convertToEmbedUrl(activeItem.url)}
              title={activeItem.title}
              className="w-full h-full border-0 bg-white"
              allow="fullscreen; autoplay; clipboard-read; clipboard-write"
              referrerPolicy="no-referrer-when-downgrade"
              onLoad={() => setIframeLoading(false)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
