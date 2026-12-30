export type EmbedType =
  | 'gdrive-folder'
  | 'gdrive-file'
  | 'google-docs'
  | 'pdf'
  | 'youtube'
  | 'website';

export interface EmbedConfig {
  embedUrl: string;
  fallbackEmbedUrl?: string;
  type: EmbedType;
  originalUrl: string;
  isLikelyBlocked: boolean;
  folderId?: string;
}

export interface EmbedOptions {
  folderView?: 'grid' | 'list';
  pdfViewer?: boolean;
}

function upgradeToHttps(parsed: URL): string {
  if (parsed.protocol === 'http:') {
    const upgraded = new URL(parsed.toString());
    upgraded.protocol = 'https:';
    return upgraded.toString();
  }
  return parsed.toString();
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL((rawUrl || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getDisplayHost(rawUrl: string): string {
  try {
    return new URL((rawUrl || '').trim()).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl || '';
  }
}

/**
 * Normalizes any Playbook link (Google Drive folder/file, Docs/Sheets/Slides,
 * PDF, YouTube, general websites, and .go.id portals) into an iframe-ready
 * configuration while preserving the original URL.
 */
export function getEmbedConfig(rawUrl: string, options: EmbedOptions = {}): EmbedConfig {
  const originalUrl = (rawUrl || '').trim();
  const folderView = options.folderView === 'list' ? 'list' : 'grid';

  if (!originalUrl) {
    return {
      embedUrl: '',
      type: 'website',
      originalUrl: '',
      isLikelyBlocked: true,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(originalUrl);
  } catch {
    return {
      embedUrl: '',
      type: 'website',
      originalUrl,
      isLikelyBlocked: true,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      embedUrl: '',
      type: 'website',
      originalUrl,
      isLikelyBlocked: true,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;

  // 1. Google Drive Folder & File
  if (host === 'drive.google.com') {
    // Already an embedded folder view link
    if (path === '/embeddedfolderview') {
      const id = parsed.searchParams.get('id')?.trim();
      if (id) {
        return {
          embedUrl: `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}#${folderView}`,
          type: 'gdrive-folder',
          originalUrl,
          isLikelyBlocked: false,
          folderId: id,
        };
      }
    }

    // Folder share link: /drive/folders/<ID> or /drive/u/0/folders/<ID>
    const folderMatch = path.match(/\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]+)/);
    if (folderMatch?.[1]) {
      const folderId = folderMatch[1];
      return {
        embedUrl: `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#${folderView}`,
        type: 'gdrive-folder',
        originalUrl,
        isLikelyBlocked: false,
        folderId,
      };
    }

    // File share link: /file/d/<ID>/... or /file/u/0/d/<ID>/...
    const fileMatch = path.match(/\/file\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)/);
    if (fileMatch?.[1]) {
      return {
        embedUrl: `https://drive.google.com/file/d/${encodeURIComponent(fileMatch[1])}/preview`,
        type: 'gdrive-file',
        originalUrl,
        isLikelyBlocked: false,
      };
    }

    // open?id=<ID> or uc?export=...&id=<ID>
    if (path === '/open' || path === '/uc') {
      const id = parsed.searchParams.get('id')?.trim();
      if (id) {
        return {
          embedUrl: `https://drive.google.com/file/d/${encodeURIComponent(id)}/preview`,
          type: 'gdrive-file',
          originalUrl,
          isLikelyBlocked: false,
        };
      }
    }

    // Unrecognized Drive link (e.g. drive root /my-drive) cannot be iframed reliably
    return {
      embedUrl: upgradeToHttps(parsed),
      type: 'website',
      originalUrl,
      isLikelyBlocked: true,
    };
  }

  // 2. Google Docs / Sheets / Slides
  if (host === 'docs.google.com') {
    const docMatch = path.match(/^\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)/);
    if (docMatch?.[1] && docMatch?.[2]) {
      return {
        embedUrl: `https://docs.google.com/${docMatch[1]}/d/${encodeURIComponent(docMatch[2])}/preview`,
        type: 'google-docs',
        originalUrl,
        isLikelyBlocked: false,
      };
    }

    if (path === '/gview') {
      return {
        embedUrl: upgradeToHttps(parsed),
        type: 'pdf',
        originalUrl,
        isLikelyBlocked: false,
      };
    }
  }

  // 3. YouTube Links (watch?v=, youtu.be/, shorts/, live/, embed/)
  if (
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'youtu.be'
  ) {
    let videoId = '';
    if (host === 'youtu.be') {
      videoId = path.replace(/^\/+/, '').split('/')[0] || '';
    } else if (path === '/watch') {
      videoId = parsed.searchParams.get('v') || '';
    } else {
      const ytMatch = path.match(/^\/(?:embed|shorts|live|v)\/([a-zA-Z0-9_-]+)/);
      videoId = ytMatch?.[1] || '';
    }

    if (videoId && /^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      return {
        embedUrl: `https://www.youtube.com/embed/${encodeURIComponent(videoId)}`,
        type: 'youtube',
        originalUrl,
        isLikelyBlocked: false,
      };
    }
  }

  // 4. Direct PDF Files (*.pdf)
  const upgradedUrl = upgradeToHttps(parsed);
  if (path.toLowerCase().endsWith('.pdf')) {
    const gviewUrl = `https://docs.google.com/gview?url=${encodeURIComponent(upgradedUrl)}&embedded=true`;
    return {
      embedUrl: options.pdfViewer ? gviewUrl : upgradedUrl,
      fallbackEmbedUrl: gviewUrl,
      type: 'pdf',
      originalUrl,
      isLikelyBlocked: false,
    };
  }

  // 5. General Websites & Government Portals (.go.id, .id, .com, etc.)
  const isLikelyGovBlocked = host.endsWith('.go.id');
  return {
    embedUrl: upgradedUrl,
    type: 'website',
    originalUrl,
    isLikelyBlocked: isLikelyGovBlocked,
  };
}
