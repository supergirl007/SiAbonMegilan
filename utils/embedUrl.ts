export type PlaybookEmbedType =
  | 'drive_folder'
  | 'drive_file'
  | 'google_docs'
  | 'pdf'
  | 'youtube'
  | 'website';

export interface EmbedConfig {
  embedUrl: string;
  type: PlaybookEmbedType;
  originalUrl: string;
  isLikelyBlocked: boolean;
  host: string;
  fallbackUrl?: string;
}

export interface EmbedConfigOptions {
  folderView?: 'grid' | 'list';
  usePdfFallback?: boolean;
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLikelyBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower.endsWith('.go.id') || lower.endsWith('.mil.id')) return true;
  if (
    lower === 'accounts.google.com' ||
    lower === 'github.com' ||
    lower === 'twitter.com' ||
    lower === 'x.com' ||
    lower === 'facebook.com' ||
    lower === 'www.facebook.com' ||
    lower === 'instagram.com' ||
    lower === 'www.instagram.com' ||
    lower === 'linkedin.com' ||
    lower === 'www.linkedin.com'
  ) {
    return true;
  }
  return false;
}

function extractYouTubeId(parsed: URL): string | null {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  if (host === 'youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0];
    return seg && /^[a-zA-Z0-9_-]{6,20}$/.test(seg) ? seg : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (parsed.pathname === '/watch') {
      const v = parsed.searchParams.get('v');
      return v && /^[a-zA-Z0-9_-]{6,20}$/.test(v) ? v : null;
    }
    const pathMatch = parsed.pathname.match(/^\/(?:embed|shorts|live)\/([a-zA-Z0-9_-]{6,20})/);
    if (pathMatch?.[1]) return pathMatch[1];
  }
  return null;
}

/**
 * Normalizes a Playbook URL and returns embedding configuration for the In-App Viewer.
 * Supports Google Drive folders/files, Google Docs/Sheets/Slides, PDFs, YouTube, and general websites.
 */
export function getEmbedConfig(
  rawUrl: string,
  options: EmbedConfigOptions = {}
): EmbedConfig | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;

  // Ensure a valid http/https URL (if user forgot scheme, default safely only when no scheme exists)
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (!isSafeHttpUrl(candidate)) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  const originalUrl = parsed.toString();
  const host = parsed.hostname.replace(/^www\./i, '');
  const folderView = options.folderView === 'list' ? 'list' : 'grid';

  // 1. Google Drive Folder & File
  if (/^drive\.google\.com$/i.test(parsed.hostname)) {
    const folderMatch = parsed.pathname.match(/\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]+)/);
    if (folderMatch?.[1]) {
      return {
        embedUrl: `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(
          folderMatch[1]
        )}#${folderView}`,
        type: 'drive_folder',
        originalUrl,
        isLikelyBlocked: false,
        host,
      };
    }

    const fileMatch = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (fileMatch?.[1]) {
      return {
        embedUrl: `https://drive.google.com/file/d/${encodeURIComponent(fileMatch[1])}/preview`,
        type: 'drive_file',
        originalUrl,
        isLikelyBlocked: false,
        host,
      };
    }

    const idParam = parsed.searchParams.get('id');
    if (
      idParam &&
      /^[a-zA-Z0-9_-]+$/.test(idParam) &&
      (parsed.pathname === '/open' || parsed.pathname === '/uc')
    ) {
      return {
        embedUrl: `https://drive.google.com/file/d/${encodeURIComponent(idParam)}/preview`,
        type: 'drive_file',
        originalUrl,
        isLikelyBlocked: false,
        host,
      };
    }
  }

  // 2. Google Docs / Sheets / Slides
  if (/^docs\.google\.com$/i.test(parsed.hostname)) {
    const docsMatch = parsed.pathname.match(
      /\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)/
    );
    if (docsMatch?.[1] && docsMatch?.[2]) {
      return {
        embedUrl: `https://docs.google.com/${docsMatch[1]}/d/${encodeURIComponent(
          docsMatch[2]
        )}/preview`,
        type: 'google_docs',
        originalUrl,
        isLikelyBlocked: false,
        host,
      };
    }
  }

  // 3. YouTube
  const youtubeId = extractYouTubeId(parsed);
  if (youtubeId) {
    return {
      embedUrl: `https://www.youtube.com/embed/${encodeURIComponent(youtubeId)}`,
      type: 'youtube',
      originalUrl,
      isLikelyBlocked: false,
      host,
    };
  }

  // Upgrade http:// to https:// for iframe embed to prevent mixed-content blocking
  const upgradedUrl = new URL(parsed.toString());
  if (upgradedUrl.protocol === 'http:') {
    upgradedUrl.protocol = 'https:';
  }
  const embedTargetUrl = upgradedUrl.toString();

  // 4. Direct PDF Files (*.pdf)
  if (/\.pdf$/i.test(parsed.pathname)) {
    const gviewUrl = `https://docs.google.com/gview?url=${encodeURIComponent(
      originalUrl
    )}&embedded=true`;
    return {
      embedUrl: options.usePdfFallback ? gviewUrl : embedTargetUrl,
      type: 'pdf',
      originalUrl,
      isLikelyBlocked: false,
      host,
      fallbackUrl: gviewUrl,
    };
  }

  // 5. General Websites & Government Portals (.go.id, .id, .com, etc.)
  return {
    embedUrl: embedTargetUrl,
    type: 'website',
    originalUrl,
    isLikelyBlocked: isLikelyBlockedHost(parsed.hostname),
    host,
  };
}
