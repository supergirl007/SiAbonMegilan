import React, { useEffect, useState, useRef } from 'react';
import {
  Plus,
  Pencil,
  Trash2,
  ExternalLink,
  RefreshCw,
  BookOpen,
  Upload,
  X,
  Power,
  Loader2,
  Link as LinkIcon,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';

interface PlaybookItem {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  is_active: number;
  sort_order: number;
  open_mode?: 'viewer' | 'external';
  sync_status?: number;
  created_at?: string;
  updated_at?: string;
}

interface PlaybookFormState {
  title: string;
  url: string;
  logo_url: string;
  sort_order: string;
  is_active: boolean;
  open_mode: 'viewer' | 'external';
}

const EMPTY_FORM: PlaybookFormState = {
  title: '',
  url: '',
  logo_url: '',
  sort_order: '0',
  is_active: true,
  open_mode: 'viewer',
};

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function PlaybookThumbnail({ src, title }: { src: string; title: string }) {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [src]);

  if (!src || hasError) {
    return (
      <div className="h-10 w-10 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200/70 dark:border-emerald-500/30 flex items-center justify-center shrink-0">
        <BookOpen className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
      </div>
    );
  }

  return (
    <div className="h-10 w-10 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 overflow-hidden flex items-center justify-center shrink-0">
      <img
        src={src}
        alt={title}
        className="h-full w-full object-cover"
        onError={() => setHasError(true)}
      />
    </div>
  );
}

function compressLogoImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file gambar'));
    reader.onloadend = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('File bukan gambar yang valid'));
      img.onload = () => {
        const MAX_SIZE = 192;
        let { width, height } = img;
        if (width > height) {
          if (width > MAX_SIZE) {
            height = Math.round((height * MAX_SIZE) / width);
            width = MAX_SIZE;
          }
        } else if (height > MAX_SIZE) {
          width = Math.round((width * MAX_SIZE) / height);
          height = MAX_SIZE;
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Gagal memproses gambar'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);

        const pngData = canvas.toDataURL('image/png');
        if (pngData.length <= 45000) {
          resolve(pngData);
          return;
        }
        resolve(canvas.toDataURL('image/jpeg', 0.78));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

export default function AdminPlaybooks() {
  const [items, setItems] = useState<PlaybookItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<PlaybookItem | null>(null);
  const [form, setForm] = useState<PlaybookFormState>(EMPTY_FORM);
  const [deleteTarget, setDeleteTarget] = useState<PlaybookItem | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const fetchPlaybooks = async () => {
    setIsLoading(true);
    try {
      const res = await fetch('/api/admin/playbooks', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error('Gagal memuat data Play Book');
      }
      const data = await res.json();
      setItems(Array.isArray(data) ? data : []);
    } catch (error) {
      console.error('Failed to fetch playbooks:', error);
      toast.error('Gagal memuat daftar Play Book');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchPlaybooks();
  }, []);

  const openCreateModal = () => {
    setEditingItem(null);
    setForm({
      ...EMPTY_FORM,
      sort_order: String(items.length),
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
    setIsFormOpen(true);
  };

  const openEditModal = (item: PlaybookItem) => {
    setEditingItem(item);
    setForm({
      title: item.title || '',
      url: item.url || '',
      logo_url: item.logo_url || '',
      sort_order: String(item.sort_order ?? 0),
      is_active: Number(item.is_active) === 1,
      open_mode: item.open_mode === 'external' ? 'external' : 'viewer',
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
    setIsFormOpen(true);
  };

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast.error('Pilih file gambar (PNG, JPG, WebP)');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error('Ukuran file maksimal 2MB');
      return;
    }
    try {
      const dataUrl = await compressLogoImage(file);
      setForm((prev) => ({ ...prev, logo_url: dataUrl }));
      toast.success('Logo berhasil dimuat');
    } catch (err) {
      console.error('Failed to process logo:', err);
      toast.error('Gagal memproses file logo');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = form.title.trim();
    const url = form.url.trim();
    const logo_url = form.logo_url.trim();
    const sortOrderNum = Number.isFinite(Number(form.sort_order))
      ? Math.trunc(Number(form.sort_order))
      : 0;

    if (!title) {
      toast.error('Judul Link wajib diisi');
      return;
    }
    if (!isValidHttpUrl(url)) {
      toast.error('Alamat Link harus diawali http:// atau https://');
      return;
    }
    if (
      logo_url &&
      !isValidHttpUrl(logo_url) &&
      !logo_url.startsWith('/') &&
      !logo_url.startsWith('data:image/')
    ) {
      toast.error('URL logo tidak valid');
      return;
    }

    setIsSaving(true);
    try {
      const payload = {
        title,
        url,
        logo_url,
        sort_order: sortOrderNum,
        is_active: form.is_active ? 1 : 0,
        open_mode: form.open_mode,
      };
      const endpoint = editingItem
        ? `/api/admin/playbooks/${encodeURIComponent(editingItem.id)}`
        : '/api/admin/playbooks';
      const method = editingItem ? 'PUT' : 'POST';

      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || data.success === false) {
        toast.error(data.message || 'Gagal menyimpan Play Book');
        return;
      }

      toast.success(
        editingItem ? 'Link Play Book berhasil diperbarui' : 'Link Play Book berhasil ditambahkan'
      );
      setIsFormOpen(false);
      await fetchPlaybooks();
    } catch (error) {
      console.error('Error saving playbook:', error);
      toast.error('Terjadi kesalahan jaringan saat menyimpan');
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggle = async (item: PlaybookItem) => {
    setTogglingId(item.id);
    try {
      const res = await fetch(`/api/admin/playbooks/${encodeURIComponent(item.id)}/toggle`, {
        method: 'PATCH',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        toast.error(data.message || 'Gagal mengubah status');
        return;
      }
      const nextActive = data.data?.is_active ?? (Number(item.is_active) === 1 ? 0 : 1);
      setItems((prev) =>
        prev.map((row) => (row.id === item.id ? { ...row, is_active: nextActive } : row))
      );
      toast.success(nextActive === 1 ? 'Link diaktifkan' : 'Link dinonaktifkan');
    } catch (error) {
      console.error('Error toggling playbook:', error);
      toast.error('Terjadi kesalahan jaringan');
    } finally {
      setTogglingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeletingId(deleteTarget.id);
    try {
      const res = await fetch(`/api/admin/playbooks/${encodeURIComponent(deleteTarget.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        toast.error(data.message || 'Gagal menghapus link');
        return;
      }
      setItems((prev) => prev.filter((row) => row.id !== deleteTarget.id));
      toast.success('Link Play Book berhasil dihapus');
      setDeleteTarget(null);
    } catch (error) {
      console.error('Error deleting playbook:', error);
      toast.error('Terjadi kesalahan jaringan saat menghapus');
    } finally {
      setDeletingId(null);
    }
  };

  const activeCount = items.filter((i) => Number(i.is_active) === 1).length;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <BookOpen className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
              Play Book
            </CardTitle>
            <CardDescription>
              Kelola daftar tautan aplikasi &amp; dokumen Google Drive yang tampil di halaman Playbook pegawai ({activeCount} aktif dari {items.length} link).
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={fetchPlaybooks} disabled={isLoading}>
              <RefreshCw className={`h-4 w-4 mr-1.5 ${isLoading ? 'animate-spin' : ''}`} />
              Muat Ulang
            </Button>
            <Button size="sm" onClick={openCreateModal} className="bg-emerald-600 hover:bg-emerald-700 text-white">
              <Plus className="h-4 w-4 mr-1.5" />
              Tambah Link
            </Button>
          </div>
        </CardHeader>

        <CardContent>
          {isLoading ? (
            <div className="flex flex-col items-center justify-center py-12 text-slate-500 dark:text-slate-400 gap-2">
              <Loader2 className="h-6 w-6 animate-spin text-emerald-600" />
              <span className="text-sm">Memuat daftar Play Book...</span>
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center border border-dashed border-slate-200 dark:border-slate-700 rounded-xl bg-slate-50/50 dark:bg-slate-900/30">
              <div className="h-12 w-12 rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center mb-3">
                <LinkIcon className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
              </div>
              <h3 className="font-semibold text-slate-900 dark:text-slate-100">Belum ada link Play Book</h3>
              <p className="text-sm text-slate-500 dark:text-slate-400 max-w-sm mt-1 mb-4">
                Tambahkan tautan website internal, SOP, atau file Google Drive agar mudah diakses oleh pegawai.
              </p>
              <Button size="sm" onClick={openCreateModal} className="bg-emerald-600 hover:bg-emerald-700 text-white">
                <Plus className="h-4 w-4 mr-1.5" />
                Tambah Link Pertama
              </Button>
            </div>
          ) : (
            <>
              {/* Desktop Table */}
              <div className="hidden md:block rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-slate-50 dark:bg-slate-900/60">
                      <TableHead className="w-16 text-center">Urutan</TableHead>
                      <TableHead>Judul &amp; Ikon</TableHead>
                      <TableHead>Alamat Link</TableHead>
                      <TableHead className="w-28 text-center">Status</TableHead>
                      <TableHead className="w-40 text-right">Aksi</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {items.map((item) => {
                      const isActive = Number(item.is_active) === 1;
                      return (
                        <TableRow key={item.id}>
                          <TableCell className="text-center font-medium text-slate-600 dark:text-slate-300">
                            {item.sort_order ?? 0}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-3 min-w-0">
                              <PlaybookThumbnail src={item.logo_url} title={item.title} />
                              <div className="min-w-0 flex items-center gap-2">
                                <span className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-[200px]">
                                  {item.title}
                                </span>
                                {item.open_mode === 'external' && (
                                  <Badge
                                    variant="outline"
                                    className="text-[10px] px-1.5 py-0 h-4 shrink-0 text-slate-500 dark:text-slate-400"
                                  >
                                    Browser
                                  </Badge>
                                )}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 max-w-[300px]"
                              title={item.url}
                            >
                              <span className="truncate">{item.url}</span>
                              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                            </a>
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant={isActive ? 'default' : 'secondary'}
                              className={
                                isActive
                                  ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-500/20 dark:text-emerald-300'
                                  : 'bg-slate-100 text-slate-600 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-400'
                              }
                            >
                              {isActive ? 'Aktif' : 'Nonaktif'}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title={isActive ? 'Nonaktifkan' : 'Aktifkan'}
                                disabled={togglingId === item.id}
                                onClick={() => handleToggle(item)}
                                className={
                                  isActive
                                    ? 'text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/10'
                                    : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                                }
                              >
                                {togglingId === item.id ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Power className="h-4 w-4" />
                                )}
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title="Edit"
                                onClick={() => openEditModal(item)}
                              >
                                <Pencil className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title="Hapus"
                                className="text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                                onClick={() => setDeleteTarget(item)}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>

              {/* Mobile Card List */}
              <div className="md:hidden space-y-3">
                {items.map((item) => {
                  const isActive = Number(item.is_active) === 1;
                  return (
                    <div
                      key={item.id}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 bg-white dark:bg-slate-900 space-y-3"
                    >
                      <div className="flex items-start gap-3">
                        <PlaybookThumbnail src={item.logo_url} title={item.title} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-2">
                            <p className="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
                              {item.title}
                            </p>
                            <Badge
                              variant={isActive ? 'default' : 'secondary'}
                              className={
                                isActive
                                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 shrink-0'
                                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 shrink-0'
                              }
                            >
                              {isActive ? 'Aktif' : 'Nonaktif'}
                            </Badge>
                          </div>
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-1 inline-flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400 max-w-full"
                          >
                            <span className="truncate">{item.url}</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <p className="text-[11px] text-slate-400 mt-1">
                            Urutan: {item.sort_order ?? 0}
                            {item.open_mode === 'external' ? ' · Buka di Browser' : ''}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={togglingId === item.id}
                          onClick={() => handleToggle(item)}
                        >
                          {togglingId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                          ) : (
                            <Power className="h-3.5 w-3.5 mr-1" />
                          )}
                          {isActive ? 'Nonaktifkan' : 'Aktifkan'}
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => openEditModal(item)}>
                          <Pencil className="h-3.5 w-3.5 mr-1" />
                          Edit
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-rose-600 border-rose-200 hover:bg-rose-50 dark:text-rose-400 dark:border-rose-500/30 dark:hover:bg-rose-500/10"
                          onClick={() => setDeleteTarget(item)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Add / Edit Dialog */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingItem ? 'Edit Link Play Book' : 'Tambah Link Play Book'}</DialogTitle>
            <DialogDescription>
              Masukkan tautan website atau Google Drive. Link Google Drive otomatis dibuka dalam tampilan pratinjau di dalam aplikasi.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid gap-1.5">
              <Label htmlFor="pb-title">Judul Link</Label>
              <Input
                id="pb-title"
                placeholder="Contoh: SOP Layanan, E-Kinerja, Google Drive"
                value={form.title}
                onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
                required
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="pb-url">Alamat Link</Label>
              <Input
                id="pb-url"
                type="url"
                placeholder="https://drive.google.com/file/d/..."
                value={form.url}
                onChange={(e) => setForm((prev) => ({ ...prev, url: e.target.value }))}
                required
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Wajib diawali http:// atau https://
              </p>
            </div>

            <div className="grid gap-2">
              <Label htmlFor="pb-logo">Logo / Ikon (Opsional)</Label>
              <div className="flex items-start gap-3">
                <div className="relative h-14 w-14 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 flex items-center justify-center overflow-hidden shrink-0">
                  {form.logo_url ? (
                    <>
                      <img
                        src={form.logo_url}
                        alt="Preview logo"
                        className="h-full w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setForm((prev) => ({ ...prev, logo_url: '' }));
                          if (fileInputRef.current) fileInputRef.current.value = '';
                        }}
                        className="absolute top-0.5 right-0.5 h-5 w-5 rounded-full bg-slate-900/75 text-white flex items-center justify-center hover:bg-rose-600 transition-colors"
                        title="Hapus logo"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </>
                  ) : (
                    <BookOpen className="h-6 w-6 text-slate-400" />
                  )}
                </div>

                <div className="flex-1 space-y-2 min-w-0">
                  <Input
                    id="pb-logo"
                    placeholder="Tempel URL gambar (https://...) atau upload"
                    value={form.logo_url.startsWith('data:') ? '' : form.logo_url}
                    onChange={(e) => setForm((prev) => ({ ...prev, logo_url: e.target.value }))}
                  />
                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onChange={handleLogoFileChange}
                      className="hidden"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload className="h-3.5 w-3.5 mr-1.5" />
                      Upload Gambar
                    </Button>
                    {form.logo_url.startsWith('data:') && (
                      <span className="text-xs text-emerald-600 dark:text-emerald-400 truncate">
                        Gambar lokal terpasang
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="pb-open-mode">Mode Buka Link</Label>
              <select
                id="pb-open-mode"
                value={form.open_mode}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    open_mode: e.target.value === 'external' ? 'external' : 'viewer',
                  }))
                }
                className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring dark:bg-slate-900 dark:border-slate-700"
              >
                <option value="viewer">Tampilkan di Viewer</option>
                <option value="external">Buka Langsung di Browser</option>
              </select>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Gunakan &quot;Buka Langsung di Browser&quot; untuk portal pemerintah (.go.id) atau situs yang selalu memblokir iframe.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4 pt-1">
              <div className="grid gap-1.5">
                <Label htmlFor="pb-order">Urutan Tampil</Label>
                <Input
                  id="pb-order"
                  type="number"
                  value={form.sort_order}
                  onChange={(e) => setForm((prev) => ({ ...prev, sort_order: e.target.value }))}
                />
              </div>
              <div className="flex flex-col justify-center gap-2">
                <Label htmlFor="pb-active">Status Aktif</Label>
                <div className="flex items-center gap-2.5 h-9">
                  <Switch
                    id="pb-active"
                    checked={form.is_active}
                    onCheckedChange={(checked) =>
                      setForm((prev) => ({ ...prev, is_active: Boolean(checked) }))
                    }
                  />
                  <span className="text-sm text-slate-600 dark:text-slate-300">
                    {form.is_active ? 'Tampil ke user' : 'Disembunyikan'}
                  </span>
                </div>
              </div>
            </div>

            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsFormOpen(false)}
                disabled={isSaving}
              >
                Batal
              </Button>
              <Button
                type="submit"
                disabled={isSaving}
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
              >
                {isSaving ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                    Menyimpan...
                  </>
                ) : editingItem ? (
                  'Simpan Perubahan'
                ) : (
                  'Tambah Link'
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Hapus Link Play Book?</DialogTitle>
            <DialogDescription>
              Link <strong className="text-slate-900 dark:text-slate-100">{deleteTarget?.title}</strong> akan dihapus dari aplikasi dan disinkronkan ke Google Sheets.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteTarget(null)}
              disabled={Boolean(deletingId)}
            >
              Batal
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleConfirmDelete}
              disabled={Boolean(deletingId)}
            >
              {deletingId ? (
                <>
                  <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                  Menghapus...
                </>
              ) : (
                'Hapus'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
