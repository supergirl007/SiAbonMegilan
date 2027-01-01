import React, { useEffect, useRef, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ExternalLink,
  Image as ImageIcon,
  LayoutGrid,
  Loader2,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';

interface PlaybookItem {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  open_mode?: 'viewer' | 'external';
  is_active: number;
  sort_order: number;
  sync_status?: number;
  created_at: string;
  updated_at: string;
}

interface FormState {
  title: string;
  url: string;
  logo_url: string;
  open_mode: 'viewer' | 'external';
  sort_order: string;
  is_active: boolean;
}

const EMPTY_FORM: FormState = {
  title: '',
  url: '',
  logo_url: '',
  open_mode: 'viewer',
  sort_order: '0',
  is_active: true,
};

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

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

function PlaybookThumb({ logoUrl, title }: { logoUrl: string; title: string }) {
  const [failed, setFailed] = useState(false);
  const safeSrc = getSafeImageSrc(logoUrl);

  useEffect(() => {
    setFailed(false);
  }, [logoUrl]);

  if (!safeSrc || failed) {
    return (
      <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 border border-emerald-200/70 dark:border-emerald-500/20">
        <LayoutGrid className="w-5 h-5" />
      </div>
    );
  }

  return (
    <img
      src={safeSrc}
      alt={title}
      onError={() => setFailed(true)}
      className="w-11 h-11 rounded-xl object-cover shrink-0 border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800"
    />
  );
}

async function resizeImageToDataUrl(file: File): Promise<string> {
  const maxDimension = 192;
  const maxSheetSafeLength = 45_000;

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('File bukan gambar yang valid.'));
      img.onload = () => {
        const scale = Math.min(1, maxDimension / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Browser tidak mendukung pemrosesan gambar.'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);

        const pngData = canvas.toDataURL('image/png');
        if (pngData.length <= maxSheetSafeLength) {
          resolve(pngData);
          return;
        }

        const jpegData = canvas.toDataURL('image/jpeg', 0.78);
        if (jpegData.length <= maxSheetSafeLength) {
          resolve(jpegData);
          return;
        }

        resolve(canvas.toDataURL('image/jpeg', 0.6));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export default function AdminPlaybooks() {
  const [items, setItems] = useState<PlaybookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<PlaybookItem | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);

  const [deleteTarget, setDeleteTarget] = useState<PlaybookItem | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const fetchItems = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/playbooks', { cache: 'no-store' });
      if (!res.ok) throw new Error('Gagal memuat data Playbook');
      const data = await res.json();
      setItems(Array.isArray(data) ? data : []);
    } catch {
      toast.error('Gagal memuat daftar Playbook.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchItems();
  }, []);

  const openCreateDialog = () => {
    setEditingItem(null);
    const nextOrder =
      items.length > 0 ? Math.max(...items.map((i) => i.sort_order || 0)) + 1 : 1;
    setForm({ ...EMPTY_FORM, sort_order: String(nextOrder) });
    setFormOpen(true);
  };

  const openEditDialog = (item: PlaybookItem) => {
    setEditingItem(item);
    setForm({
      title: item.title,
      url: item.url,
      logo_url: item.logo_url || '',
      open_mode: item.open_mode === 'external' ? 'external' : 'viewer',
      sort_order: String(item.sort_order ?? 0),
      is_active: item.is_active === 1,
    });
    setFormOpen(true);
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'].includes(file.type)) {
      toast.error('Pilih file gambar PNG, JPG, WEBP, atau GIF.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('Ukuran file maksimal 5 MB.');
      return;
    }

    setUploadingLogo(true);
    try {
      const dataUrl = await resizeImageToDataUrl(file);
      setForm((prev) => ({ ...prev, logo_url: dataUrl }));
      toast.success('Logo berhasil dimuat.');
    } catch (err: any) {
      toast.error(err?.message || 'Gagal memproses gambar logo.');
    } finally {
      setUploadingLogo(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = form.title.trim();
    const cleanUrl = form.url.trim();
    const cleanLogo = form.logo_url.trim();
    const parsedOrder = Number(form.sort_order);

    if (!cleanTitle) {
      toast.error('Judul link wajib diisi.');
      return;
    }
    if (!cleanUrl || !isSafeHttpUrl(cleanUrl)) {
      toast.error('Alamat link harus diawali http:// atau https://');
      return;
    }
    if (!Number.isFinite(parsedOrder)) {
      toast.error('Urutan tampil harus berupa angka.');
      return;
    }

    setSaving(true);
    try {
      const endpoint = editingItem
        ? `/api/admin/playbooks/${encodeURIComponent(editingItem.id)}`
        : '/api/admin/playbooks';
      const method = editingItem ? 'PUT' : 'POST';

      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: cleanTitle,
          url: cleanUrl,
          logo_url: cleanLogo,
          open_mode: form.open_mode,
          sort_order: Math.trunc(parsedOrder),
          is_active: form.is_active ? 1 : 0,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.message || 'Gagal menyimpan link Playbook.');
      }

      toast.success(editingItem ? 'Link Playbook diperbarui.' : 'Link Playbook ditambahkan.');
      setFormOpen(false);
      await fetchItems();
    } catch (err: any) {
      toast.error(err?.message || 'Terjadi kesalahan saat menyimpan.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (item: PlaybookItem) => {
    setTogglingId(item.id);
    try {
      const res = await fetch(`/api/admin/playbooks/${encodeURIComponent(item.id)}/toggle`, {
        method: 'PATCH',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.message || 'Gagal mengubah status.');
      }
      setItems((prev) =>
        prev.map((row) => (row.id === item.id && data?.data ? data.data : row))
      );
      toast.success(
        item.is_active === 1 ? `"${item.title}" dinonaktifkan.` : `"${item.title}" diaktifkan.`
      );
    } catch (err: any) {
      toast.error(err?.message || 'Gagal mengubah status Playbook.');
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
      if (!res.ok) {
        throw new Error(data?.message || 'Gagal menghapus link.');
      }
      setItems((prev) => prev.filter((row) => row.id !== deleteTarget.id));
      toast.success(`"${deleteTarget.title}" berhasil dihapus.`);
      setDeleteTarget(null);
    } catch (err: any) {
      toast.error(err?.message || 'Gagal menghapus link Playbook.');
    } finally {
      setDeletingId(null);
    }
  };

  const previewLogoSrc = getSafeImageSrc(form.logo_url);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Play Book</CardTitle>
            <CardDescription>
              Kelola pintasan website dan dokumen Google Drive yang tampil di halaman Playbook pengguna.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={fetchItems} disabled={loading}>
              <RefreshCw className={`h-4 w-4 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
              Muat Ulang
            </Button>
            <Button size="sm" onClick={openCreateDialog}>
              <Plus className="h-4 w-4 mr-1.5" />
              Tambah Link
            </Button>
          </div>
        </CardHeader>

        <CardContent>
          {loading ? (
            <div className="flex flex-col items-center justify-center py-12 text-slate-500 dark:text-slate-400">
              <Loader2 className="h-6 w-6 animate-spin mb-2 text-emerald-600" />
              <p className="text-sm">Memuat daftar Playbook...</p>
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mb-3">
                <LayoutGrid className="w-6 h-6" />
              </div>
              <p className="font-medium text-slate-900 dark:text-slate-100">Belum ada link Playbook</p>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 max-w-sm">
                Tambahkan link website, portal layanan, atau folder/file Google Drive agar mudah diakses pegawai.
              </p>
              <Button size="sm" className="mt-4" onClick={openCreateDialog}>
                <Plus className="h-4 w-4 mr-1.5" />
                Tambah Link Pertama
              </Button>
            </div>
          ) : (
            <>
              {/* Desktop Table */}
              <div className="hidden md:block overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-50 dark:bg-slate-900/60 text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-3 px-4 font-medium w-16">Urutan</th>
                      <th className="py-3 px-4 font-medium">Ikon &amp; Judul</th>
                      <th className="py-3 px-4 font-medium">Alamat Link</th>
                      <th className="py-3 px-4 font-medium w-28">Status</th>
                      <th className="py-3 px-4 font-medium text-right w-40">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {items.map((item) => {
                      const safeHref = isSafeHttpUrl(item.url) ? item.url : '#';
                      return (
                        <tr
                          key={item.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-900/40 transition-colors"
                        >
                          <td className="py-3 px-4 font-medium tabular-nums text-slate-600 dark:text-slate-300">
                            {item.sort_order}
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-3">
                              <PlaybookThumb logoUrl={item.logo_url} title={item.title} />
                              <div className="min-w-0">
                                <span className="font-medium text-slate-900 dark:text-slate-100 block truncate">
                                  {item.title}
                                </span>
                                {item.open_mode === 'external' && (
                                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                    Buka langsung di browser
                                  </span>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-4 max-w-xs">
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 hover:underline truncate max-w-full"
                              title={item.url}
                            >
                              <span className="truncate">{item.url}</span>
                              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                            </a>
                          </td>
                          <td className="py-3 px-4">
                            <Badge
                              variant={item.is_active === 1 ? 'default' : 'secondary'}
                              className={
                                item.is_active === 1
                                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400 hover:bg-emerald-100'
                                  : ''
                              }
                            >
                              {item.is_active === 1 ? 'Aktif' : 'Nonaktif'}
                            </Badge>
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title={item.is_active === 1 ? 'Nonaktifkan' : 'Aktifkan'}
                                disabled={togglingId === item.id}
                                onClick={() => handleToggle(item)}
                                className={
                                  item.is_active === 1
                                    ? 'text-emerald-600 hover:text-emerald-700'
                                    : 'text-slate-400 hover:text-slate-600'
                                }
                              >
                                <Power className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title="Edit"
                                onClick={() => openEditDialog(item)}
                              >
                                <Pencil className="h-4 w-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title="Hapus"
                                className="text-red-500 hover:text-red-600"
                                onClick={() => setDeleteTarget(item)}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Cards */}
              <div className="grid gap-3 md:hidden">
                {items.map((item) => {
                  const safeHref = isSafeHttpUrl(item.url) ? item.url : '#';
                  return (
                    <div
                      key={item.id}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 bg-white dark:bg-slate-900 space-y-3"
                    >
                      <div className="flex items-start gap-3">
                        <PlaybookThumb logoUrl={item.logo_url} title={item.title} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <p className="font-medium text-slate-900 dark:text-slate-100 truncate">
                              {item.title}
                            </p>
                            <Badge
                              variant={item.is_active === 1 ? 'default' : 'secondary'}
                              className={
                                item.is_active === 1
                                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400 shrink-0'
                                  : 'shrink-0'
                              }
                            >
                              {item.is_active === 1 ? 'Aktif' : 'Nonaktif'}
                            </Badge>
                          </div>
                          <a
                            href={safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-1 inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400 hover:underline max-w-full"
                          >
                            <span className="truncate">{item.url}</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                            Urutan: {item.sort_order}
                            {item.open_mode === 'external' ? ' • Buka di Browser' : ''}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center justify-end gap-1.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={togglingId === item.id}
                          onClick={() => handleToggle(item)}
                        >
                          <Power className="h-3.5 w-3.5 mr-1" />
                          {item.is_active === 1 ? 'Nonaktifkan' : 'Aktifkan'}
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => openEditDialog(item)}>
                          <Pencil className="h-3.5 w-3.5 mr-1" />
                          Edit
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-red-500 hover:text-red-600"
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
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editingItem ? 'Edit Link Playbook' : 'Tambah Link Playbook'}</DialogTitle>
            <DialogDescription>
              Mendukung tautan website biasa maupun file/folder Google Drive.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="pb-title">Judul Link</Label>
              <Input
                id="pb-title"
                placeholder="Contoh: Panduan Absensi"
                value={form.title}
                onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
                maxLength={120}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pb-url">Alamat Link</Label>
              <Input
                id="pb-url"
                type="url"
                placeholder="https://drive.google.com/..."
                value={form.url}
                onChange={(e) => setForm((prev) => ({ ...prev, url: e.target.value }))}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="pb-logo">Logo / Ikon (Opsional)</Label>
              <div className="flex items-start gap-3">
                <div className="w-14 h-14 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 flex items-center justify-center overflow-hidden shrink-0">
                  {previewLogoSrc ? (
                    <img
                      src={previewLogoSrc}
                      alt="Pratinjau logo"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ImageIcon className="w-6 h-6 text-slate-400" />
                  )}
                </div>

                <div className="flex-1 space-y-2">
                  <Input
                    id="pb-logo"
                    placeholder="https://... atau unggah gambar"
                    value={form.logo_url.startsWith('data:image/') ? '' : form.logo_url}
                    onChange={(e) => setForm((prev) => ({ ...prev, logo_url: e.target.value }))}
                  />
                  <div className="flex items-center gap-2 flex-wrap">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      className="hidden"
                      onChange={handleLogoUpload}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingLogo}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {uploadingLogo ? (
                        <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                      ) : (
                        <Upload className="h-3.5 w-3.5 mr-1.5" />
                      )}
                      Unggah Gambar
                    </Button>
                    {form.logo_url && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setForm((prev) => ({ ...prev, logo_url: '' }))}
                      >
                        <X className="h-3.5 w-3.5 mr-1" />
                        Hapus Logo
                      </Button>
                    )}
                  </div>
                </div>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Gambar yang diunggah otomatis diperkecil agar sinkron cepat ke Google Sheets.
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pb-open-mode">Mode Buka</Label>
              <select
                id="pb-open-mode"
                value={form.open_mode}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    open_mode: e.target.value === 'external' ? 'external' : 'viewer',
                  }))
                }
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="viewer">Tampilkan di Viewer (Dalam Aplikasi)</option>
                <option value="external">Buka Langsung di Browser</option>
              </select>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Pilih &ldquo;Buka Langsung di Browser&rdquo; untuk portal pemerintah yang memblokir tampilan bingkai.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4 items-end">
              <div className="space-y-1.5">
                <Label htmlFor="pb-order">Urutan Tampil</Label>
                <Input
                  id="pb-order"
                  type="number"
                  value={form.sort_order}
                  onChange={(e) => setForm((prev) => ({ ...prev, sort_order: e.target.value }))}
                />
              </div>

              <div className="flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-800 px-3 py-2 h-9">
                <Label htmlFor="pb-active" className="text-sm font-normal cursor-pointer">
                  Status Aktif
                </Label>
                <Switch
                  id="pb-active"
                  checked={form.is_active}
                  onCheckedChange={(checked) => setForm((prev) => ({ ...prev, is_active: checked }))}
                />
              </div>
            </div>

            <DialogFooter className="mt-4">
              <Button type="button" variant="outline" onClick={() => setFormOpen(false)}>
                Batal
              </Button>
              <Button type="submit" disabled={saving || uploadingLogo}>
                {saving && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
                {editingItem ? 'Simpan Perubahan' : 'Tambahkan'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Hapus Link Playbook?</DialogTitle>
            <DialogDescription>
              Link &ldquo;{deleteTarget?.title}&rdquo; akan dihapus dari aplikasi dan ikut terhapus di Google Sheets.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleteTarget(null)}
              disabled={!!deletingId}
            >
              Batal
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleConfirmDelete}
              disabled={!!deletingId}
            >
              {deletingId && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
              Hapus
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
