import { useEffect, useState, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Badge } from '@/components/ui/badge';
import { 
  Table, 
  TableBody, 
  TableCell, 
  TableHead, 
  TableHeader, 
  TableRow 
} from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';
import { 
  Upload, 
  FileSpreadsheet, 
  CheckCircle2, 
  XCircle, 
  Loader2,
  AlertCircle,
  Download,
  TrendingUp,
  Users,
  DollarSign,
  Trash2
} from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

interface RoyaltyRow {
  period: string;
  isrc: string;
  upc: string;
  title?: string;
  artist?: string;
  label_name?: string; // Now optional - will be auto-filled from UPC match
  platform: string;
  country: string;
  sales_type?: string;
  sales_unit: number;
  net_revenue: number;
}

interface ValidationError {
  row: number;
  field: string;
  message: string;
  severity: 'error' | 'warning';
}

interface SourceCsvRow {
  row: number;
  values: string[];
}

interface BalanceUpdate {
  label: string;
  amount: number;
  success: boolean;
}

interface UploadSummary {
  total?: number;
  inserted?: number;
  errors?: number;
  balanceUpdates?: BalanceUpdate[];
}

interface RevenueSplitPreview {
  label: string;
  totalRevenue: number;
  labelShare: number;
  artistShare: number;
  adminShare: number;
  labelPercentage: number;
  artistPercentage: number;
  adminPercentage: number;
}

interface UploadHistory {
  id: string;
  original_filename: string;
  total_records: number;
  inserted_records: number;
  status: string;
  created_at: string;
  summary?: UploadSummary | null;
}

interface ISRCMatchResult {
  isrc: string;
  upc: string;
  existsInTracks: boolean;
  existsInReleases: boolean;
  trackTitle?: string;
  trackArtist?: string;
  releaseTitle?: string;
  labelName?: string;
  labelId?: string;
  artistUserId?: string;
  labelMismatch?: boolean;
  labelValid: boolean;
  rowNumber: number;
}

const normalizeISRC = (value: string) => value.replace(/-/g, '').toUpperCase();
const labelNameKey = (value: string) => {
  const name = value.trim().replace(/\s+/g, ' ').toLowerCase();
  return ['soundpub', 'soundpub music', 'soundpub music ecosystem'].includes(name) ? 'soundpub music' : name;
};

// ISRC is the primary key for matching (per-song royalties)
const REQUIRED_COLUMNS = [
  'period',
  'isrc',
  'platform',
  'country',
  'sales_unit',
  'net_revenue',
];

// Optional columns that can be auto-filled from database
const OPTIONAL_COLUMNS = ['upc', 'artist', 'label_name', 'title', 'sales_type'];
const CANONICAL_COLUMNS = ['period', 'isrc', 'upc', 'title', 'artist', 'label_name', 'platform', 'country', 'sales_type', 'sales_unit', 'net_revenue'] as const;
type CanonicalValues = Record<typeof CANONICAL_COLUMNS[number], string>;
interface BatchSummary { id: string; original_filename: string; status: 'pending' | 'ready' | 'completed'; revision: number; row_count: number; error_count: number; created_at: string; updated_at: string }
interface BatchDetail extends BatchSummary { errors: { line: number; message: string; values: Record<string, string> }[] }
const BATCH_STATUS_LABELS = { pending: 'Pending Perbaikan', ready: 'Siap Diproses', completed: 'Selesai' } as const;
const spreadsheetSafeValue = (value: string) =>
  /^\s*[=+@]/.test(value) || (/^\s*-/.test(value) && !/^-\d+(?:[.,]\d+)*$/.test(value)) ? `'${value}` : value;
const csvCell = (value: string) => `"${spreadsheetSafeValue(value).replace(/"/g, '""')}"`;
const canonical = (headers: string[], values: string[]): CanonicalValues => Object.fromEntries(CANONICAL_COLUMNS.map(name => [name, values[headers.findIndex(header => header.trim().toLowerCase() === name)] ?? ''])) as CanonicalValues;

export default function UploadRoyalty() {
  const navigate = useNavigate();
  const { user, isAdmin, loading: authLoading } = useAuth();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  const [isDragging, setIsDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [parsedData, setParsedData] = useState<RoyaltyRow[]>([]);
  const [parseErrors, setParseErrors] = useState<ValidationError[]>([]);
  const [sourceCsvHeaders, setSourceCsvHeaders] = useState<string[]>([]);
  const [sourceCsvRows, setSourceCsvRows] = useState<SourceCsvRow[]>([]);
  const [revenueSplitPreview, setRevenueSplitPreview] = useState<RevenueSplitPreview[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadStage, setUploadStage] = useState<string>('');
  const [uploadHistory, setUploadHistory] = useState<UploadHistory[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [lastUploadResult, setLastUploadResult] = useState<{
    insertedCount: number;
    totalErrors: number;
    balanceUpdates: BalanceUpdate[];
    managedArtistsCreated?: number;
    managedArtistsReused?: number;
    replacedUploads?: number;
    replacedRows?: number;
  } | null>(null);
  const [isrcMatchResults, setIsrcMatchResults] = useState<ISRCMatchResult[]>([]);
  const [isCheckingISRC, setIsCheckingISRC] = useState(false);
  const [catalogCheckError, setCatalogCheckError] = useState<string | null>(null);
  const [errorDialogMode, setErrorDialogMode] = useState<'all' | 'label' | null>(null);
  const [errorSearch, setErrorSearch] = useState('');
  const checkRequestRef = useRef(0);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [replaceMode, setReplaceMode] = useState<'filename_period' | 'period'>('filename_period');
  const [batches, setBatches] = useState<BatchSummary[]>([]);
  const [activeBatch, setActiveBatch] = useState<BatchDetail | null>(null);
  const [batchError, setBatchError] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchToDelete, setBatchToDelete] = useState<BatchSummary | null>(null);
  const [correctionFile, setCorrectionFile] = useState<File | null>(null);
  const createIdRef = useRef<string | null>(null);
  const filenameRef = useRef<string | null>(null);

  useEffect(() => {
    if (!authLoading && !isAdmin) {
      navigate('/dashboard');
    }
  }, [isAdmin, authLoading, navigate]);

  useEffect(() => {
    if (isAdmin) {
      fetchUploadHistory();
      void refreshBatches();
    }
  }, [isAdmin]);

  const fetchUploadHistory = async () => {
    try {
      const { data, error } = await supabase
        .from('royalty_uploads')
        .select('id, original_filename, total_records, inserted_records, status, created_at, summary')
        .order('created_at', { ascending: false })
        .limit(10);

      if (error) throw error;
      setUploadHistory((data || []) as unknown as UploadHistory[]);
    } catch (error) {
      console.error('Error fetching upload history:', error);
    } finally {
      setLoadingHistory(false);
    }
  };

  const invokeBatch = async (body: Record<string, unknown>) => {
    const { data, error } = await supabase.functions.invoke('process-royalty-upload', { body });
    if (error) {
      const response = 'context' in error ? error.context : undefined;
      const details = response instanceof Response ? await response.clone().json().catch(() => null) : null;
      throw new Error(details?.error || error.message || 'Permintaan batch gagal');
    }
    if (!data?.success) throw new Error(data?.error || 'Permintaan batch gagal');
    return data;
  };
  const refreshBatches = async () => {
    try { const data = await invokeBatch({ action: 'list' }); setBatches(data.batches || []); }
    catch (error) { setBatchError(error instanceof Error ? error.message : 'Gagal memuat batch'); }
  };
  const openBatch = async (id: string) => {
    setBatchBusy(true); setCorrectionFile(null);
    try { const data = await invokeBatch({ action: 'get', batchId: id }); setActiveBatch(data.batch); }
    catch (error) { setBatchError(error instanceof Error ? error.message : 'Gagal membuka batch'); }
    finally { setBatchBusy(false); }
  };
  const rememberResponse = async (data: any) => {
    if (data.batch) setActiveBatch(data.batch.errors ? data.batch : null);
    if (data.result) {
      const result = data.result;
      setLastUploadResult({ insertedCount: result.insertedCount ?? 0, totalErrors: result.totalErrors ?? 0, balanceUpdates: result.balanceUpdates || [], managedArtistsCreated: result.managedArtistsCreated, managedArtistsReused: result.managedArtistsReused, replacedUploads: result.replacedUploads, replacedRows: result.replacedRows });
      void fetchUploadHistory();
    }
    await refreshBatches();
    if (data.batch?.id) await openBatch(data.batch.id);
    setBatchError(data.processingError || '');
    toast({ title: data.processingError ? 'Batch perlu tindakan' : data.batch?.status === 'completed' ? 'Batch selesai' : data.batch?.status === 'ready' ? 'Batch siap finalisasi' : 'Batch menunggu koreksi', description: data.processingError || `${data.batch?.error_count ?? 0} baris error`, variant: data.processingError ? 'destructive' : undefined });
  };
  const finalizeBatch = async () => {
    if (!activeBatch || activeBatch.status !== 'ready') return;
    setBatchBusy(true); setBatchError('');
    try { await rememberResponse(await invokeBatch({ action: 'finalize', batchId: activeBatch.id, revision: activeBatch.revision })); }
    catch (error) { const message = error instanceof Error ? error.message : 'Finalisasi gagal'; await openBatch(activeBatch.id); setBatchError(message); toast({ title: 'Finalisasi gagal', description: message, variant: 'destructive' }); }
    finally { setBatchBusy(false); }
  };

  const deletePendingBatch = async () => {
    if (!batchToDelete || batchBusy) return;
    const { id, revision } = batchToDelete;
    setBatchBusy(true);
    setBatchError('');
    try {
      await invokeBatch({ action: 'cancel', batchId: id, revision });
      setBatches(previous => previous.filter(batch => batch.id !== id));
      if (activeBatch?.id === id) {
        setActiveBatch(null);
        setCorrectionFile(null);
      }
      toast({ title: 'Batch royalti dihapus' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Gagal menghapus batch';
      toast({ title: 'Gagal menghapus batch', description: message, variant: 'destructive' });
    } finally {
      await refreshBatches();
      setBatchToDelete(null);
      setBatchBusy(false);
    }
  };

  const parseCSV = (text: string, allowRowControls = false): { data: RoyaltyRow[]; errors: ValidationError[]; rowNumbers: number[]; headers: string[]; sourceRows: SourceCsvRow[] } => {
    const errors: ValidationError[] = [];
    const data: RoyaltyRow[] = [];
    const rowNumbers: number[] = [];
    const records: { values: string[]; line: number }[] = [];
    const result = () => ({
      data, errors, rowNumbers,
      headers: records[0]?.values ?? [],
      sourceRows: records.slice(1).map(record => ({ row: record.line, values: record.values })),
    });
    const csv = text.replace(/^\uFEFF/, '').replace(/^sep=,\r?\n/i, '').replace(/\r\n?/g, '\n');
    let values: string[] = [];
    let field = '';
    let inQuotes = false;
    let quoteClosed = false;
    let line = 1;
    let recordLine = 1;

    for (let index = 0; index < csv.length; index++) {
      const character = csv[index];
      if (character === '"') {
        if (inQuotes && csv[index + 1] === '"') {
          field += '"';
          index++;
        } else if (inQuotes) {
          inQuotes = false;
          quoteClosed = true;
        } else if (!field && !quoteClosed) {
          inQuotes = true;
        } else {
          errors.push({ row: line, field: 'csv', message: 'Tanda kutip CSV tidak valid', severity: 'error' });
          return result();
        }
      } else if (!inQuotes && (character === ',' || character === '\n')) {
        values.push(field);
        field = '';
        quoteClosed = false;
        if (character === '\n') {
          if (values.some(value => value !== '')) records.push({ values, line: recordLine });
          values = [];
          line++;
          recordLine = line;
        }
      } else {
        if (quoteClosed) {
          errors.push({ row: line, field: 'csv', message: 'Karakter setelah tanda kutip CSV tidak valid', severity: 'error' });
          return result();
        }
        field += character;
        if (character === '\n') line++;
      }
    }
    if (inQuotes) {
      errors.push({ row: recordLine, field: 'csv', message: 'Tanda kutip CSV tidak ditutup', severity: 'error' });
      return result();
    }
    values.push(field);
    if (values.some(value => value !== '')) records.push({ values, line: recordLine });

    if (records.length < 2) {
      errors.push({ row: 0, field: 'file', message: 'File CSV kosong atau tidak memiliki data', severity: 'error' });
        return result();
    }

    const headers = records[0].values.map(header => header.trim().toLowerCase());
    const duplicates = headers.filter((header, index) => headers.indexOf(header) !== index);
    if (duplicates.length) errors.push({ row: 1, field: 'header', message: `Kolom ganda: ${[...new Set(duplicates)].join(', ')}`, severity: 'error' });
    const missingColumns = REQUIRED_COLUMNS.filter(column => !headers.includes(column));
    if (missingColumns.length > 0) {
      errors.push({ row: 1, field: 'header', message: 'Kolom yang diperlukan tidak ditemukan: ' + missingColumns.join(', '), severity: 'error' });
        return result();
    }
    const getIndex = (name: string) => headers.indexOf(name);

    for (let i = 1; i < records.length; i++) {
      const { values: rawValues, line: rowNumber } = records[i];
      const values = rawValues.map(value => value.trim());
      if (values.length !== headers.length) {
        errors.push({ row: rowNumber, field: 'csv', message: 'Jumlah kolom tidak sesuai header', severity: 'error' });
        continue;
      }
      if (!allowRowControls && values.some(value => /[\u0000-\u001f\u007f]/.test(value))) {
        errors.push({ row: rowNumber, field: 'format', message: 'Nilai mengandung baris baru atau karakter kontrol yang tidak diterima server', severity: 'error' });
        continue;
      }
      try {
        const period = values[getIndex('period')] || '';
        const isrcRaw = values[getIndex('isrc')] || '';
        const upc = values[getIndex('upc')] || '';
        const artist = values[getIndex('artist')] || '';
        const label_name = values[getIndex('label_name')] || '';
        const platform = values[getIndex('platform')] || '';
        const country = values[getIndex('country')] || '';
        const salesUnitRaw = values[getIndex('sales_unit')] || '';
        const netRevenueRaw = values[getIndex('net_revenue')] || '';
        
        // Validate period format (YYYY-MM or similar)
        if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(period)) {
          errors.push({ row: rowNumber, field: 'period', message: 'Period harus berformat YYYY-MM', severity: 'error' });
          continue;
        }
        
        // Normalize ISRC - remove dashes for consistent matching
        // This allows both formats: FR-X76-25-98330 and FRX762598330
        const isrc = isrcRaw.replace(/-/g, '').toUpperCase();
        
        // Validate ISRC format (should be 12 characters after normalization)
        if (!isrc) {
          errors.push({ row: rowNumber, field: 'isrc', message: 'ISRC tidak boleh kosong', severity: 'error' });
          continue;
        }
        if (!/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) {
          errors.push({ row: rowNumber, field: 'isrc', message: `ISRC "${isrcRaw}" tidak valid`, severity: 'error' });
          continue;
        }
        
        // UPC is now OPTIONAL - will be auto-filled from database
        // Only validate format if provided
        if (upc && !/^\d{12,13}$/.test(upc)) {
          errors.push({ row: rowNumber, field: 'upc', message: `UPC "${upc}" harus 12-13 digit angka`, severity: 'error' });
          continue;
        }
        
        // Artist and label_name are optional (will be auto-filled from ISRC match)
        // No warnings needed - system will auto-fill from database
        
        // Validate platform
        if (!platform) {
          errors.push({ row: rowNumber, field: 'platform', message: 'Platform tidak boleh kosong', severity: 'error' });
          continue;
        }
        
        // Validate country
        if (!/^[A-Za-z]{2}$/.test(country)) {
          errors.push({ row: rowNumber, field: 'country', message: 'Country harus kode dua huruf', severity: 'error' });
          continue;
        }
        
        // Validate numeric fields
        const salesUnit = /^-?(?:\d+|\d{1,3}(?:\.\d{3})+)$/.test(salesUnitRaw)
          ? Number(salesUnitRaw.replaceAll('.', '')) : NaN;
        if (!Number.isSafeInteger(salesUnit) || salesUnit > 2147483647) {
          errors.push({ row: rowNumber, field: 'sales_unit', message: `Sales unit "${salesUnitRaw}" bukan angka valid`, severity: 'error' });
          continue;
        }
        if (salesUnit < 0) {
          errors.push({ row: rowNumber, field: 'sales_unit', message: 'Sales unit tidak boleh negatif', severity: 'error' });
          continue;
        }
        
        const normalizedRevenue = /^-?\d{1,3}(?:\.\d{3})+,\d+$/.test(netRevenueRaw)
          ? netRevenueRaw.replaceAll('.', '').replace(',', '.')
          : /^-?\d{1,3}(?:,\d{3})+\.\d+$/.test(netRevenueRaw)
            ? netRevenueRaw.replaceAll(',', '')
            : /^-?\d+,\d+$/.test(netRevenueRaw)
              ? netRevenueRaw.replace(',', '.') : netRevenueRaw;
        const netRevenue = /^-?\d+(?:\.\d+)?$/.test(normalizedRevenue) ? Number(normalizedRevenue) : NaN;
        if (!Number.isFinite(netRevenue) || Math.abs(netRevenue) > Number.MAX_SAFE_INTEGER / 100 || Math.abs(netRevenue * 100 - Math.round(netRevenue * 100)) > 1e-8) {
          errors.push({ row: rowNumber, field: 'net_revenue', message: `Net revenue "${netRevenueRaw}" bukan angka valid`, severity: 'error' });
          continue;
        }
        if (netRevenue < 0) {
          errors.push({ row: rowNumber, field: 'net_revenue', message: 'Net revenue negatif terdeteksi', severity: 'warning' });
        }

        const row: RoyaltyRow = {
          period,
          isrc,
          upc,
          title: headers.includes('title') ? values[getIndex('title')] : undefined,
          artist: artist || undefined, // Optional now
          label_name: label_name || undefined, // Optional now
          platform,
          country,
          sales_type: headers.includes('sales_type') ? values[getIndex('sales_type')] : undefined,
          sales_unit: salesUnit,
          net_revenue: netRevenue,
        };

        data.push(row);
        rowNumbers.push(rowNumber);
      } catch (err) {
        errors.push({ row: rowNumber, field: 'parsing', message: 'Format data tidak valid', severity: 'error' });
      }
    }

    return result();
  };

  const downloadErrorCSV = () => {
    if (!sourceCsvHeaders.length || !sourceCsvRows.length) return;

    const errorsByRow = new Map<number, ValidationError[]>();
    parseErrors.filter(error => error.severity === 'error').forEach(error => {
      const errors = errorsByRow.get(error.row) ?? [];
      errors.push(error);
      errorsByRow.set(error.row, errors);
    });

    const descriptionColumns = new Set(sourceCsvHeaders.flatMap((header, index) =>
      header.trim().toLowerCase() === 'deskripsi error' ? [index] : []));
    const importColumnOrder = [
      'period', 'isrc', 'upc', 'title', 'artist', 'label_name',
      'platform', 'country', 'sales_type', 'sales_unit', 'net_revenue',
    ];
    const sourceColumns = sourceCsvHeaders
      .map((header, index) => ({ header, index }))
      .filter(({ index }) => !descriptionColumns.has(index));
    const orderedColumns = [
      ...importColumnOrder.flatMap(name => sourceColumns.filter(column => column.header.trim().toLowerCase() === name)),
      ...sourceColumns.filter(column => !importColumnOrder.includes(column.header.trim().toLowerCase())),
    ];
    const headers = orderedColumns.map(column => column.header);
    const failedRows = sourceCsvRows.filter(row => errorsByRow.has(row.row));
    const rowsToExport = failedRows;
    const fileErrors = [...(errorsByRow.get(0) ?? []), ...(errorsByRow.get(1) ?? [])];
    const escapeCell = (value: string) => {
      const safeValue = /^\s*[=+@]/.test(value) || (/^\s*-/.test(value) && !/^-[\d.,]+$/.test(value))
        ? `'${value}` : value;
      return `"${safeValue.replace(/"/g, '""')}"`;
    };
    const lines = [
      ['Deskripsi Error', ...headers].map(escapeCell).join(','),
      ...rowsToExport.map(row => {
        const descriptions = (errorsByRow.get(row.row) ?? (failedRows.length ? [] : fileErrors)).map(error =>
          `${error.row < 2 ? 'File' : `Baris ${row.row}`} - ${error.field}: ${error.message}`);
        const description = descriptions.length ? descriptions.join(' | ') : 'Periksa header atau struktur file.';
        return [description, ...orderedColumns.map(({ index }) => row.values[index] ?? '')].map(escapeCell).join(',');
      }),
    ];

    const blob = new Blob([`\uFEFFsep=,\r\n${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `royalty-errors-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const downloadBatchErrors = () => {
    if (!activeBatch?.errors.length) return;
    const headers = ['Deskripsi Error', 'ID Batch', 'Versi Batch', 'ID Baris', ...CANONICAL_COLUMNS];
    const lines = [headers, ...activeBatch.errors.map(error => [error.message, activeBatch.id, String(activeBatch.revision), String(error.line), ...CANONICAL_COLUMNS.map(name => error.values[name] ?? '')])];
    const blob = new Blob([`\uFEFFsep=,\r\n${lines.map(row => row.map(csvCell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = url; link.download = `royalty-errors-${activeBatch.id}-v${activeBatch.revision}.csv`; link.click(); URL.revokeObjectURL(url);
  };

  const repairBatch = async () => {
    if (!activeBatch || !correctionFile || batchBusy) return;
    setBatchBusy(true); setBatchError('');
    try {
      // Re-fetch before checking revision and currently erroneous IDs.
      const latest: BatchDetail = (await invokeBatch({ action: 'get', batchId: activeBatch.id })).batch;
      if (latest.revision !== activeBatch.revision || latest.status !== 'pending') throw new Error('Versi batch berubah. Unduh CSV error terbaru.');
      const parsed = parseCSV(await correctionFile.text(), true);
      if (parsed.errors.some(error => error.field === 'csv' || error.field === 'header' || error.field === 'file')) throw new Error('Struktur CSV koreksi tidak valid. Periksa header, jumlah kolom, dan tanda kutip.');
      const headers = parsed.headers.map(header => header.trim().toLowerCase());
      const required = ['id batch', 'versi batch', 'id baris', ...CANONICAL_COLUMNS];
      if (required.some(name => headers.filter(header => header === name).length !== 1)) throw new Error('Kolom identitas atau data kanonis hilang/ganda.');
      if (parsed.sourceRows.length === 0) throw new Error('CSV koreksi tidak berisi baris.');
      const allowed = new Map(latest.errors.map(error => [error.line, error]));
      const seen = new Set<number>();
      const rows = parsed.sourceRows.map(row => {
        const value = (name: string) => row.values[headers.indexOf(name)];
        const lineText = value('id baris');
        const line = Number(lineText);
        if (value('id batch') !== latest.id || value('versi batch') !== String(latest.revision)) throw new Error(`Baris CSV ${row.row}: ID atau versi batch tidak cocok.`);
        if (!/^\d+$/.test(lineText) || !Number.isSafeInteger(line) || !allowed.has(line) || seen.has(line)) throw new Error(`Baris CSV ${row.row}: ID Baris hilang, ganda, atau bukan baris error saat ini.`);
        seen.add(line);
        const values = canonical(headers, row.values);
        const original = allowed.get(line)!.values;
        for (const name of CANONICAL_COLUMNS) {
          const originalValue = original[name] ?? '';
          if (values[name] === spreadsheetSafeValue(originalValue)) values[name] = originalValue;
        }
        return { line, values };
      });
      await rememberResponse(await invokeBatch({ action: 'repair', batchId: latest.id, revision: latest.revision, rows }));
      setCorrectionFile(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Koreksi gagal';
      try { const fresh = await invokeBatch({ action: 'get', batchId: activeBatch.id }); setActiveBatch(fresh.batch); }
      catch { /* Preserve primary repair error. */ }
      setBatchError(message);
      toast({ title: 'Koreksi gagal', description: message, variant: 'destructive' });
    } finally { setBatchBusy(false); }
  };

  const calculateRevenueSplitPreview = (data: RoyaltyRow[]): RevenueSplitPreview[] => {
    const roundCurrency = (amount: number) => Math.sign(amount) * Math.round((Math.abs(amount) + Number.EPSILON) * 100) / 100;
    const totals = data.reduce((total, row) => {
      const artistShare = roundCurrency(row.net_revenue * 0.70);
      const adminShare = roundCurrency(row.net_revenue * 0.09);
      return {
        totalRevenue: total.totalRevenue + row.net_revenue,
        artistShare: total.artistShare + artistShare,
        labelShare: total.labelShare + row.net_revenue - artistShare - adminShare,
        adminShare: total.adminShare + adminShare,
      };
    }, { totalRevenue: 0, artistShare: 0, labelShare: 0, adminShare: 0 });

    return [{ label: 'Seluruh data', ...totals, labelPercentage: 21, artistPercentage: 70, adminPercentage: 9 }];
  };

  // Check which UPCs/ISRCs from CSV exist in the database
  const checkISRCsInDatabase = async (data: RoyaltyRow[], rowNumbers: number[]) => {
    if (!data.length) return;
    const requestId = ++checkRequestRef.current;
    setIsCheckingISRC(true);
    setCatalogCheckError(null);
    try {
      const variants = [...new Set(data.flatMap(row => {
        const dashed = row.isrc.slice(0, 2) + '-' + row.isrc.slice(2, 5) + '-' + row.isrc.slice(5, 7) + '-' + row.isrc.slice(7);
        return [row.isrc, dashed, row.isrc.toLowerCase(), dashed.toLowerCase()];
      }))];
      const tracks: { id: string; isrc: string; title: string | null; artist_name: string | null; release_id: string | null; artist_user_id: string | null }[] = [];
      for (let index = 0; index < variants.length; index += 80) {
        for (let offset = 0; ; offset += 500) {
          const { data: page, error } = await supabase.from('tracks')
            .select('id,isrc,title,artist_name,release_id,artist_user_id')
            .in('isrc', variants.slice(index, index + 80)).order('id').range(offset, offset + 499);
          if (error) throw error;
          tracks.push(...(page || []));
          if (!page || page.length < 500) break;
        }
      }
      const releaseIds = [...new Set(tracks.flatMap(track => track.release_id ? [track.release_id] : []))];
      const releases: { id: string; label_id: string | null; upc: string | null; title: string }[] = [];
      for (let index = 0; index < releaseIds.length; index += 80) {
        for (let offset = 0; ; offset += 500) {
          const { data: page, error } = await supabase.from('releases')
            .select('id,label_id,upc,title').in('id', releaseIds.slice(index, index + 80)).order('id').range(offset, offset + 499);
          if (error) throw error;
          releases.push(...(page || []));
          if (!page || page.length < 500) break;
        }
      }
      const roles: { user_id: string; role: string }[] = [];
      for (let offset = 0; ; offset += 500) {
        const { data: page, error } = await supabase.from('user_roles')
          .select('user_id,role').in('role', ['label', 'whitelabel']).order('user_id').order('role').range(offset, offset + 499);
        if (error) throw error;
        roles.push(...(page || []));
        if (!page || page.length < 500) break;
      }
      const labelIds = [...new Set(roles.map(item => item.user_id))];
      const labels: { id: string; full_name: string | null }[] = [];
      for (let index = 0; index < labelIds.length; index += 80) {
        const { data: page, error } = await supabase.from('profiles')
          .select('id,full_name').in('id', labelIds.slice(index, index + 80));
        if (error) throw error;
        labels.push(...(page || []));
      }
      const releaseById = new Map(releases.map(item => [item.id, item]));
      const labelById = new Map(labels.map(item => [item.id, item]));
      const labelsByName = new Map<string, typeof labels>();
      labels.forEach(label => {
        if (!label.full_name) return;
        const key = labelNameKey(label.full_name);
        labelsByName.set(key, [...(labelsByName.get(key) || []), label]);
      });
      const tracksByISRC = new Map<string, typeof tracks>();
      tracks.forEach(track => {
        const key = normalizeISRC(track.isrc || '');
        tracksByISRC.set(key, [...(tracksByISRC.get(key) || []), track]);
      });
      const errors: ValidationError[] = [];
      const results: ISRCMatchResult[] = data.map((row, index) => {
        const rowNumber = rowNumbers[index] ?? index + 2;
        const matches = tracksByISRC.get(normalizeISRC(row.isrc)) || [];
        const linked = matches.map(track => ({ track, release: track.release_id ? releaseById.get(track.release_id) : undefined }));
        const unresolved = linked.some(item => !item.release?.label_id || !labelById.has(item.release.label_id));
        let labelId: string | undefined;
        let message: string | undefined;
        if (row.label_name) {
          const named = labelsByName.get(labelNameKey(row.label_name)) || [];
          if (named.length !== 1) message = 'Label pada CSV tidak ditemukan atau ambigu di database';
          else labelId = named[0].id;
        } else {
          const ids = [...new Set(linked.flatMap(item => item.release?.label_id ? [item.release.label_id] : []))];
          if (ids.length !== 1) message = 'Label tidak dapat ditentukan dari ISRC; isi kolom label_name sesuai katalog';
          else labelId = ids[0];
        }
        if (unresolved) message = 'Track ISRC belum terhubung ke release atau label di katalog';
        const mismatch = !!(!message && matches.length && labelId && !linked.some(item => item.release?.label_id === labelId));
        if (mismatch) {
          const names = [...new Set(linked.flatMap(item => {
            const name = item.release?.label_id ? labelById.get(item.release.label_id)?.full_name : null;
            return name ? [name] : [];
          }))];
          message = 'ISRC terdaftar pada label ' + (names.join(', ') || 'lain') + ', bukan label yang dipilih pada baris ini';
        }
        if (message) errors.push({ row: rowNumber, field: 'label', message: 'ISRC ' + row.isrc + ': ' + message, severity: 'error' });
        const first = matches[0];
        const release = first?.release_id ? releaseById.get(first.release_id) : undefined;
        return {
          isrc: row.isrc, upc: row.upc, existsInTracks: matches.length > 0, existsInReleases: !!release,
          trackTitle: first?.title || undefined, trackArtist: first?.artist_name || undefined,
          releaseTitle: release?.title, labelName: labelId ? labelById.get(labelId)?.full_name || undefined : undefined,
          labelId, artistUserId: first?.artist_user_id || undefined, labelMismatch: mismatch, labelValid: !message && matches.length > 0, rowNumber,
        };
      });
      if (requestId !== checkRequestRef.current) return;
      setParseErrors(previous => [...previous.filter(error => error.field !== 'label'), ...errors]);
      setIsrcMatchResults(results);
    } catch (error) {
      console.error('Error checking royalty catalog labels:', error);
      if (requestId === checkRequestRef.current) {
        setCatalogCheckError('Katalog ISRC dan label gagal diperiksa. Periksa koneksi/izin database lalu pilih ulang file; impor diblokir.');
        setIsrcMatchResults([]);
      }
    } finally {
      if (requestId === checkRequestRef.current) setIsCheckingISRC(false);
    }
  };

  const handleFileSelect = (file: File) => {
    if (!file.name.toLowerCase().endsWith('.csv')) {
      toast({
        title: 'Format File Salah',
        description: 'Hanya file CSV yang diizinkan',
        variant: 'destructive',
      });
      return;
    }

    if (file.size > 10 * 1024 * 1024) {
      toast({
        title: 'File Terlalu Besar',
        description: 'Ukuran file maksimal 10MB',
        variant: 'destructive',
      });
      return;
    }

    setSelectedFile(file);
    createIdRef.current = null;
    filenameRef.current = null;
    setParsedData([]);
    setParseErrors([]);
    setSourceCsvHeaders([]);
    setSourceCsvRows([]);
    setRevenueSplitPreview([]);
    setLastUploadResult(null);
    setIsrcMatchResults([]);
    setCatalogCheckError(null);
    setIsCheckingISRC(false);
    const selectionId = ++checkRequestRef.current;

    const reader = new FileReader();
    reader.onload = async (e) => {
      const text = e.target?.result as string;
      if (selectionId !== checkRequestRef.current) return;
      const { data, errors, rowNumbers, headers, sourceRows } = parseCSV(text);
      setParsedData(data);
      setParseErrors(errors);
      setSourceCsvHeaders(headers);
      setSourceCsvRows(sourceRows);
      
      // Calculate revenue split preview
      if (data.length > 0) {
        setRevenueSplitPreview(calculateRevenueSplitPreview(data));
        // Check ISRCs in database
        await checkISRCsInDatabase(data, rowNumbers);
      }

      const errorCount = errors.filter(e => e.severity === 'error').length;
      const warningCount = errors.filter(e => e.severity === 'warning').length;
      
      if (selectionId !== checkRequestRef.current && selectionId + 1 !== checkRequestRef.current) return;
      if (data.length > 0) {
        toast({
          title: 'File Berhasil Diparsing',
          description: `${data.length} baris valid${warningCount > 0 ? `, ${warningCount} peringatan` : ''}`,
        });
      } else if (errorCount > 0) {
        toast({
          title: 'Parsing Gagal',
          description: `Ditemukan ${errorCount} error yang harus diperbaiki`,
          variant: 'destructive',
        });
      }
    };
    reader.readAsText(file);
  };

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    
    const file = e.dataTransfer.files[0];
    if (file) {
      handleFileSelect(file);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleUpload = async () => {
    if (!selectedFile || !user || !canStage || isUploading) return;

    setIsUploading(true);
    setUploadProgress(0);
    setUploadStage('Memvalidasi data...');
    setLastUploadResult(null);

    try {
      setUploadProgress(10);
      setUploadStage('Mengirim data ke server...');
      const batchId = createIdRef.current ?? crypto.randomUUID();
      createIdRef.current = batchId;
      filenameRef.current ??= `royalty_${Date.now()}.csv`;
      const data = await invokeBatch({ action: 'create', batchId, filename: filenameRef.current,
        originalFilename: selectedFile.name, replaceExisting, replaceMode,
        rows: sourceCsvRows.map(row => ({ line: row.row, values: canonical(sourceCsvHeaders, row.values) })) });
      setUploadProgress(80);
      await rememberResponse(data);
      setUploadProgress(100);
      setUploadStage('Selesai!');
      createIdRef.current = null;
      filenameRef.current = null;

      // Reset state
      setSelectedFile(null);
      setParsedData([]);
      setParseErrors([]);
      setSourceCsvHeaders([]);
      setSourceCsvRows([]);
      setRevenueSplitPreview([]);
      setReplaceExisting(false);
      setReplaceMode('filename_period');
      fetchUploadHistory();

    } catch (error: any) {
      setBatchError(`${error.message || 'Permintaan gagal'}. Coba ulang dengan ID batch yang sama; periksa riwayat sebelum mengubah file.`);
      toast({
        title: 'Upload Gagal',
        description: error.message || 'Terjadi kesalahan saat mengimport data',
        variant: 'destructive',
      });
    } finally {
      setIsUploading(false);
      setUploadProgress(0);
      setUploadStage('');
    }
  };

  const handleDeleteUpload = async (uploadId: string, filename: string) => {
    try {
      toast({ title: 'Menghapus...', description: `Menghapus upload ${filename} dan rollback saldo...` });

      const { data, error } = await supabase.functions.invoke('delete-royalty-upload', {
        body: { upload_id: uploadId },
      });

      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error || 'Unknown error');

      toast({
        title: 'Upload Dihapus',
        description: `${data.deletedRecords} record dihapus dan saldo telah di-rollback.`,
      });

      fetchUploadHistory();
    } catch (error: any) {
      console.error('Delete upload error:', error);
      toast({
        title: 'Gagal Menghapus',
        description: error.message || 'Terjadi kesalahan saat menghapus upload',
        variant: 'destructive',
      });
    }
  };

  const downloadSampleCSV = () => {
    const sampleData = `period,isrc,upc,title,artist,label_name,platform,country,sales_type,sales_unit,net_revenue
2024-01,IDABC1234567,123456789012,My Song,John Doe,Indie Records,Spotify,ID,streaming,1000,100000
2024-01,IDXYZ7654321,123456789013,Another Song,Jane Smith,Soundpub Music,Apple Music,US,streaming,500,200000
2024-02,IDABC1234567,123456789012,My Song,John Doe,Indie Records,YouTube Music,ID,streaming,2500,250000`;
    
    const blob = new Blob([sampleData], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sample-royalties.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const getStatusBadge = (status: string) => {
    const styles: Record<string, string> = {
      success: 'bg-green-500/20 text-green-400 border-green-500/30',
      pending: 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30',
      processing: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
      partial: 'bg-orange-500/20 text-orange-400 border-orange-500/30',
      failed: 'bg-red-500/20 text-red-400 border-red-500/30',
    };
    return styles[status] || '';
  };

  // Calculate preview stats
  const previewStats = parsedData.length > 0 ? {
    totalRevenue: parsedData.reduce((sum, row) => sum + row.net_revenue, 0),
    totalStreams: parsedData.reduce((sum, row) => sum + row.sales_unit, 0),
    uniqueLabels: [...new Set(parsedData.map(r => r.label_name))].length,
    uniqueArtists: [...new Set(parsedData.map(r => r.artist))].length,
  } : null;

  const matchByRow = new Map(isrcMatchResults.map(result => [result.rowNumber, result]));
  const canDownloadErrorCSV = sourceCsvHeaders.length > 0 && sourceCsvRows.length > 0 &&
    !parseErrors.some(error => error.field === 'csv' && /tanda kutip|karakter setelah/i.test(error.message));
  const structuralErrors = parseErrors.some(error => error.field === 'csv' || error.field === 'header' || error.field === 'file');
  const lossyRows = sourceCsvRows.some(row => row.values.length !== sourceCsvHeaders.length);
  const isCorrectionCsv = sourceCsvHeaders.some(header => header.trim().toLowerCase() === 'id batch');
  const canStage = sourceCsvHeaders.length > 0 && sourceCsvRows.length > 0 && !structuralErrors && !lossyRows && !isCorrectionCsv;
  const dialogErrors = (errorDialogMode === 'label' ? parseErrors.filter(error => error.field === 'label' && matchByRow.get(error.row)?.labelMismatch) : parseErrors.filter(error => error.severity === 'error'))
    .filter(error => `${error.row} ${error.field} ${error.message}`.toLowerCase().includes(errorSearch.trim().toLowerCase()));

  if (!isAdmin) {
    return null;
  }

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl md:text-3xl font-bold">Upload Royalty</h1>
            <p className="text-muted-foreground">Import data royalty dari file CSV dengan validasi otomatis</p>
          </div>
          <Button variant="outline" onClick={downloadSampleCSV}>
            <Download className="h-4 w-4 mr-2" />
            Download Sample CSV
          </Button>
        </div>

        {/* Upload Result Summary */}
        {lastUploadResult && (
          <Card className="bg-green-500/10 border-green-500/30">
            <CardHeader className="pb-2">
              <CardTitle className="text-green-400 flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5" />
                Upload Berhasil
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-green-500/20">
                    <TrendingUp className="h-5 w-5 text-green-400" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Data Diimport</p>
                    <p className="text-lg font-semibold">{lastUploadResult.insertedCount.toLocaleString('id-ID')}</p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-yellow-500/20">
                    <AlertCircle className="h-5 w-5 text-yellow-400" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Error/Dilewati</p>
                    <p className="text-lg font-semibold">{lastUploadResult.totalErrors}</p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-blue-500/20">
                    <DollarSign className="h-5 w-5 text-blue-400" />
                  </div>
                  <div>
                    <p className="text-sm text-muted-foreground">Saldo Diupdate</p>
                    <p className="text-lg font-semibold">
                      {lastUploadResult.balanceUpdates.filter(b => b.success).length} label
                    </p>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-4 text-sm">
                <div className="rounded-lg border border-green-500/30 bg-green-500/5 p-3">
                  <p className="text-muted-foreground">Managed Artist Dibuat</p>
                  <p className="text-lg font-semibold">{lastUploadResult.managedArtistsCreated || 0}</p>
                </div>
                <div className="rounded-lg border border-blue-500/30 bg-blue-500/5 p-3">
                  <p className="text-muted-foreground">Data Lama Direplace</p>
                  <p className="text-lg font-semibold">{lastUploadResult.replacedRows || 0} baris</p>
                </div>
              </div>

              {/* Balance Updates Detail */}
              {lastUploadResult.balanceUpdates.length > 0 && (
                <div className="mt-4 pt-4 border-t border-green-500/30">
                  <p className="text-sm font-medium mb-2">Detail Update Saldo:</p>
                  <div className="space-y-1">
                    {lastUploadResult.balanceUpdates.map((update, i) => (
                      <div key={i} className="flex items-center justify-between text-sm">
                        <span className={update.success ? 'text-green-400' : 'text-yellow-400'}>
                          {update.success ? '✓' : '⚠'} {update.label}
                        </span>
                        <span className="font-mono">
                          +Rp {update.amount.toLocaleString('id-ID')}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Upload Area */}
        <Card className="bg-card/50 border-border/50">
          <CardHeader>
            <CardTitle>Upload File CSV</CardTitle>
            <CardDescription>
              Drag & drop file CSV atau klik untuk memilih file. Data akan divalidasi di server sebelum disimpan.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div
              className={`relative border-2 border-dashed rounded-lg p-8 text-center transition-colors cursor-pointer ${
                isDragging
                  ? 'border-primary bg-primary/10'
                  : 'border-border hover:border-primary/50 hover:bg-muted/30'
              }`}
              onDrop={handleDrop}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onClick={() => fileInputRef.current?.click()}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFileSelect(file);
                }}
              />
              
              <FileSpreadsheet className="h-12 w-12 mx-auto mb-4 text-muted-foreground" />
              
              {selectedFile ? (
                <div>
                  <p className="font-medium text-lg">{selectedFile.name}</p>
                  <p className="text-sm text-muted-foreground mt-1">
                    {(selectedFile.size / 1024).toFixed(1)} KB
                  </p>
                </div>
              ) : (
                <div>
                  <p className="font-medium">Drag & drop file CSV di sini</p>
                  <p className="text-sm text-muted-foreground mt-1">
                    atau klik untuk memilih file (maks. 10MB)
                  </p>
                </div>
              )}
            </div>

            {/* Parse Results */}
            {(parsedData.length > 0 || parseErrors.length > 0) && (
              <div className="mt-6 space-y-4">
                {/* Summary Stats */}
                {previewStats && (
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <div className="p-4 rounded-lg bg-muted/30 border border-border/50">
                      <div className="flex items-center gap-2 text-muted-foreground mb-1">
                        <TrendingUp className="h-4 w-4" />
                        <span className="text-xs">Total Revenue</span>
                      </div>
                      <p className="font-semibold text-green-400">
                        Rp {previewStats.totalRevenue.toLocaleString('id-ID')}
                      </p>
                    </div>
                    <div className="p-4 rounded-lg bg-muted/30 border border-border/50">
                      <div className="flex items-center gap-2 text-muted-foreground mb-1">
                        <FileSpreadsheet className="h-4 w-4" />
                        <span className="text-xs">Total Streams</span>
                      </div>
                      <p className="font-semibold">
                        {previewStats.totalStreams.toLocaleString('id-ID')}
                      </p>
                    </div>
                    <div className="p-4 rounded-lg bg-muted/30 border border-border/50">
                      <div className="flex items-center gap-2 text-muted-foreground mb-1">
                        <Users className="h-4 w-4" />
                        <span className="text-xs">Labels</span>
                      </div>
                      <p className="font-semibold">{previewStats.uniqueLabels}</p>
                    </div>
                    <div className="p-4 rounded-lg bg-muted/30 border border-border/50">
                      <div className="flex items-center gap-2 text-muted-foreground mb-1">
                        <Users className="h-4 w-4" />
                        <span className="text-xs">Artists</span>
                      </div>
                      <p className="font-semibold">{previewStats.uniqueArtists}</p>
                    </div>
                  </div>
                )}

                {/* Data count and validation summary */}
                <div className="flex flex-wrap items-center gap-4">
                  {parsedData.length > 0 && (
                    <div className="flex items-center gap-2 text-green-400">
                      <CheckCircle2 className="h-5 w-5" />
                      <span>{parsedData.length} baris data valid</span>
                    </div>
                  )}
                  {parseErrors.filter(e => e.severity === 'error').length > 0 && (
                    <div className="flex items-center gap-2 text-red-400">
                      <XCircle className="h-5 w-5" />
                      <span>{parseErrors.filter(e => e.severity === 'error').length} error</span>
                    </div>
                  )}
                  {parseErrors.filter(e => e.severity === 'warning').length > 0 && (
                    <div className="flex items-center gap-2 text-yellow-400">
                      <AlertCircle className="h-5 w-5" />
                      <span>{parseErrors.filter(e => e.severity === 'warning').length} peringatan</span>
                    </div>
                  )}
                </div>

                {/* Validation Errors */}
                {parseErrors.length > 0 && (
                  <div className="space-y-3">
                    {/* Critical Errors */}
                    {parseErrors.filter(e => e.severity === 'error').length > 0 && (
                      <div className="p-4 rounded-lg bg-red-500/10 border border-red-500/30">
                        <p className="font-medium text-red-400 mb-2 flex items-center gap-2">
                          <XCircle className="h-4 w-4" />
                          Error ({parseErrors.filter(e => e.severity === 'error').length}):
                        </p>
                        <Button type="button" variant="outline" size="sm" className="mb-2" aria-label="Lihat semua error validasi" onClick={() => { setErrorSearch(''); setErrorDialogMode('all'); }}>
                          Read more · {parseErrors.filter(e => e.severity === 'error').length}
                        </Button>
                        <Button type="button" variant="outline" size="sm" className="mb-2 ml-2" onClick={downloadErrorCSV} disabled={!canDownloadErrorCSV || isCheckingISRC}>
                          <Download className="mr-2 h-4 w-4" />
                          Unduh Error CSV
                        </Button>
                        {canDownloadErrorCSV ? (
                          <p className="mb-2 text-xs text-muted-foreground">Hanya baris error yang diunduh; baris valid tidak ikut saat file ini diunggah ulang. Kolom deskripsi diabaikan saat impor.</p>
                        ) : (
                          <p className="mb-2 text-xs text-muted-foreground">File CSV rusak atau belum memiliki baris yang bisa dibaca. Perbaiki file asli terlebih dahulu.</p>
                        )}
                        <ul className="text-sm text-red-300 space-y-1">
                          {parseErrors.filter(e => e.severity === 'error').slice(0, 5).map((error, index) => (
                            <li key={index} className="flex items-start gap-2">
                              <span className="text-red-400 font-mono text-xs bg-red-500/20 px-1.5 py-0.5 rounded">
                                Baris {error.row}
                              </span>
                              <span>
                                <strong className="text-red-400">{error.field}:</strong> {error.message}
                              </span>
                            </li>
                          ))}
                          {parseErrors.filter(e => e.severity === 'error').length > 5 && (
                            <li className="text-red-400/70">
                              ...dan {parseErrors.filter(e => e.severity === 'error').length - 5} error lainnya
                            </li>
                          )}
                        </ul>
                      </div>
                    )}
                    
                    {/* Warnings */}
                    {parseErrors.filter(e => e.severity === 'warning').length > 0 && (
                      <div className="p-4 rounded-lg bg-yellow-500/10 border border-yellow-500/30">
                        <p className="font-medium text-yellow-400 mb-2 flex items-center gap-2">
                          <AlertCircle className="h-4 w-4" />
                          Peringatan ({parseErrors.filter(e => e.severity === 'warning').length}):
                        </p>
                        <ul className="text-sm text-yellow-300 space-y-1">
                          {parseErrors.filter(e => e.severity === 'warning').slice(0, 3).map((error, index) => (
                            <li key={index} className="flex items-start gap-2">
                              <span className="text-yellow-400 font-mono text-xs bg-yellow-500/20 px-1.5 py-0.5 rounded">
                                Baris {error.row}
                              </span>
                              <span>
                                <strong className="text-yellow-400">{error.field}:</strong> {error.message}
                              </span>
                            </li>
                          ))}
                          {parseErrors.filter(e => e.severity === 'warning').length > 3 && (
                            <li className="text-yellow-400/70">
                              ...dan {parseErrors.filter(e => e.severity === 'warning').length - 3} peringatan lainnya
                            </li>
                          )}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {/* ISRC Matching Results */}
                {(isrcMatchResults.length > 0 || isCheckingISRC) && (
                  <div className="p-4 rounded-lg bg-muted/30 border border-border/50">
                    <p className="font-medium mb-3 flex items-center gap-2">
                      <FileSpreadsheet className="h-4 w-4" />
                      Perbandingan ISRC dengan Database Tracks
                    </p>
                    
                    {isCheckingISRC ? (
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Memeriksa ISRC di database...</span>
                      </div>
                    ) : (
                      <>
                        {/* Summary */}
                        <div className="grid grid-cols-2 gap-4 mb-4">
                          <div className="p-3 rounded-lg bg-green-500/10 border border-green-500/30">
                            <div className="flex items-center gap-2 mb-1">
                              <CheckCircle2 className="h-4 w-4 text-green-400" />
                              <span className="text-sm font-medium text-green-400">ISRC dan label cocok</span>
                            </div>
                            <p className="text-2xl font-bold text-green-400">
                              {isrcMatchResults.filter(r => r.labelValid).length}
                            </p>
                            <p className="text-xs text-muted-foreground">baris dengan ISRC valid dan label tersinkron</p>
                          </div>
                          <div className="p-3 rounded-lg bg-orange-500/10 border border-orange-500/30">
                            <div className="flex items-center gap-2 mb-1">
                              <AlertCircle className="h-4 w-4 text-orange-400" />
                              <span className="text-sm font-medium text-orange-400">ISRC Tidak Ditemukan</span>
                            </div>
                            <p className="text-2xl font-bold text-orange-400">
                              {isrcMatchResults.filter(r => !r.existsInTracks).length}
                            </p>
                            <p className="text-xs text-muted-foreground">tidak ada di database tracks</p>
                          </div>
                        </div>

                        {isrcMatchResults.some(result => result.labelMismatch) && (
                          <div role="alert" className="mb-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="font-medium text-destructive">ISRC terdaftar pada label lain; impor diblokir:</p>
                              <Button type="button" variant="outline" size="sm" aria-label="Lihat semua ketidakcocokan ISRC dan label" onClick={() => { setErrorSearch(''); setErrorDialogMode('label'); }}>
                                Read more · {isrcMatchResults.filter(result => result.labelMismatch).length}
                              </Button>
                            </div>
                            <p className="mt-2 text-muted-foreground">Buka detail untuk melihat seluruh baris, ISRC, label katalog, dan alasan validasi.</p>
                            <ul className="space-y-1">
                              {isrcMatchResults.filter(result => result.labelMismatch).slice(0, 5).map(result => (
                                <li key={result.rowNumber}>
                                  Baris {result.rowNumber}: <code>{result.isrc}</code> — label pada CSV tidak cocok dengan label release di katalog.
                                </li>
                              ))}
                            </ul>
                            {isrcMatchResults.filter(result => result.labelMismatch).length > 5 && (
                              <p>Dan {isrcMatchResults.filter(result => result.labelMismatch).length - 5} baris lainnya.</p>
                            )}
                          </div>
                        )}

                        {/* Details - Matched ISRCs */}
                        {isrcMatchResults.filter(r => r.labelValid).length > 0 && (
                          <div className="mb-3">
                            <p className="text-sm font-medium text-green-400 mb-2">
                              ✓ ISRC dan label yang cocok dengan database:
                            </p>
                            <div className="max-h-32 overflow-y-auto space-y-1">
                              {isrcMatchResults.filter(r => r.labelValid).slice(0, 10).map((result, idx) => (
                                <div key={idx} className="flex items-center gap-2 text-sm bg-green-500/5 p-2 rounded">
                                  <code className="font-mono text-xs bg-green-500/20 px-1.5 py-0.5 rounded text-green-400">
                                    {result.isrc}
                                  </code>
                                  <span className="text-muted-foreground">→</span>
                                  <span className="truncate">
                                    {result.trackTitle} - {result.trackArtist}
                                  </span>
                                </div>
                              ))}
                              {isrcMatchResults.filter(r => r.labelValid).length > 10 && (
                                <p className="text-xs text-muted-foreground pl-2">
                                  ...dan {isrcMatchResults.filter(r => r.labelValid).length - 10} ISRC lainnya
                                </p>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Details - Unmatched ISRCs */}
                        {isrcMatchResults.filter(r => !r.existsInTracks).length > 0 && (
                          <div>
                            <p className="text-sm font-medium text-orange-400 mb-2">
                              ⚠ ISRC yang tidak ditemukan di database:
                            </p>
                            <div className="max-h-32 overflow-y-auto">
                              <div className="flex flex-wrap gap-1">
                                {isrcMatchResults.filter(r => !r.existsInTracks).slice(0, 20).map((result, idx) => (
                                  <code key={idx} className="font-mono text-xs bg-orange-500/20 px-1.5 py-0.5 rounded text-orange-400">
                                    {result.isrc}
                                  </code>
                                ))}
                                {isrcMatchResults.filter(r => !r.existsInTracks).length > 20 && (
                                  <span className="text-xs text-muted-foreground">
                                    +{isrcMatchResults.filter(r => !r.existsInTracks).length - 20} lainnya
                                  </span>
                                )}
                              </div>
                            </div>
                            <p className="text-xs text-muted-foreground mt-2">
                              ISRC ini tidak ditemukan di katalog; pastikan label dan artis di CSV terisi agar server dapat memvalidasi baris.
                            </p>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Revenue Split Preview */}
                {revenueSplitPreview.length > 0 && (
                  <div className="p-4 rounded-lg bg-primary/5 border border-primary/20">
                    <p className="font-medium mb-3 flex items-center gap-2">
                      <DollarSign className="h-4 w-4 text-primary" />
                      Preview Pembagian Revenue
                    </p>
                    <div className="space-y-3">
                      {revenueSplitPreview.map((split, index) => (
                        <div key={index} className="p-3 rounded-lg bg-muted/30 border border-border/50">
                          <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-2">
                              <span className="font-medium">{split.label}</span>
                            </div>
                            <span className="font-mono text-sm text-muted-foreground">
                              Total: Rp {split.totalRevenue.toLocaleString('id-ID')}
                            </span>
                          </div>
                          <div className="grid grid-cols-3 gap-2 text-sm">
                            <div className="p-2 rounded bg-red-500/10 border border-red-500/20">
                              <p className="text-xs text-muted-foreground">Admin ({split.adminPercentage}%)</p>
                              <p className="font-mono text-red-400">Rp {split.adminShare.toLocaleString('id-ID')}</p>
                            </div>
                            <div className="p-2 rounded bg-blue-500/10 border border-blue-500/20">
                              <p className="text-xs text-muted-foreground">Label ({split.labelPercentage}%)</p>
                              <p className="font-mono text-blue-400">Rp {split.labelShare.toLocaleString('id-ID')}</p>
                            </div>
                            <div className="p-2 rounded bg-green-500/10 border border-green-500/20">
                              <p className="text-xs text-muted-foreground">Artist ({split.artistPercentage}%)</p>
                              <p className="font-mono text-green-400">Rp {split.artistShare.toLocaleString('id-ID')}</p>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                    <p className="text-xs text-muted-foreground mt-3">
                      * Estimasi global 70% Artist, 21% Label, 9% Admin, dibulatkan per baris. Penerima Artist dan Label ditentukan server saat validasi; CSV bukan bukti kepemilikan.
                    </p>
                  </div>
                )}

                {/* Preview */}
                {parsedData.length > 0 && (
                  <div>
                    <p className="font-medium mb-2">Preview Data (5 baris pertama):</p>
                    <div className="overflow-x-auto rounded-lg border border-border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Period</TableHead>
                            <TableHead>ISRC</TableHead>
                            <TableHead>Artist</TableHead>
                            <TableHead>Label</TableHead>
                            <TableHead>Platform</TableHead>
                            <TableHead className="text-right">Streams</TableHead>
                            <TableHead className="text-right">Revenue</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {parsedData.slice(0, 5).map((row, index) => (
                            <TableRow key={index}>
                              <TableCell className="font-mono text-xs">{row.period}</TableCell>
                              <TableCell className="font-mono text-xs">{row.isrc}</TableCell>
                              <TableCell>{row.artist}</TableCell>
                              <TableCell>{row.label_name}</TableCell>
                              <TableCell>{row.platform}</TableCell>
                              <TableCell className="text-right">
                                {row.sales_unit.toLocaleString('id-ID')}
                              </TableCell>
                              <TableCell className="text-right text-green-400">
                                Rp {row.net_revenue.toLocaleString('id-ID')}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                    {parsedData.length > 5 && (
                      <p className="text-xs text-muted-foreground mt-2">
                        ...dan {parsedData.length - 5} baris lainnya
                      </p>
                    )}
                  </div>
                )}

                <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 space-y-2">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 rounded border-border"
                      checked={replaceExisting}
                      onChange={(event) => setReplaceExisting(event.target.checked)}
                    />
                    <span>
                      <span className="block font-medium">Replace upload lama dengan nama file yang sama</span>
                      <span className="block text-sm text-muted-foreground">
                        Aktifkan jika ini adalah upload ulang/koreksi. Default hanya mengganti data dengan nama file dan periode yang sama.
                      </span>
                    </span>
                  </label>
                  {replaceExisting && (
                    <div className="ml-7 mt-3 space-y-2 text-sm">
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="replaceMode"
                          className="mt-1"
                          checked={replaceMode === 'filename_period'}
                          onChange={() => setReplaceMode('filename_period')}
                        />
                        <span>
                          <span className="block font-medium">Default: original filename + period</span>
                          <span className="block text-muted-foreground">Hanya mengganti upload lama dengan nama file sama dan periode yang ada di file baru.</span>
                        </span>
                      </label>
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="replaceMode"
                          className="mt-1"
                          checked={replaceMode === 'period'}
                          onChange={() => setReplaceMode('period')}
                        />
                        <span>
                          <span className="block font-medium text-amber-700 dark:text-amber-300">Manual: replace semua data pada period ini</span>
                          <span className="block text-muted-foreground">Gunakan untuk revisi file berbeda nama. Semua royalty lama pada periode di file ini akan diganti.</span>
                        </span>
                      </label>
                    </div>
                  )}
                </div>

                {/* Upload Progress */}
                {isUploading && (
                  <div className="p-4 rounded-lg bg-primary/10 border border-primary/30">
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin text-primary" />
                        <span className="font-medium">{uploadStage}</span>
                      </div>
                      <span className="text-sm text-muted-foreground">{uploadProgress}%</span>
                    </div>
                    <Progress value={uploadProgress} className="h-2" />
                  </div>
                )}

                {/* Upload Button */}
                {catalogCheckError && (
                  <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">{catalogCheckError}</div>
                )}
                {canStage && parseErrors.some(error => error.severity === 'error') && (
                  <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
                    Batch tetap dapat disimpan untuk koreksi. Semua {sourceCsvRows.length} baris sumber akan dikirim; error tidak hilangkan preview.
                  </div>
                )}
                {lossyRows && <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">Staging diblokir: jumlah kolom baris tidak sesuai header dan pemetaan sumber akan kehilangan data.</div>}
                {isCorrectionCsv && <div role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-4 text-sm">CSV ini milik batch lama. Buka batch terkait di bawah, lalu gunakan Upload CSV Koreksi; jangan buat batch baru.</div>}
                {canStage && !isUploading && (
                  <div className="flex items-center gap-4">
                    <Button
                      className="gradient-primary"
                      onClick={handleUpload}
                      disabled={isUploading || isCheckingISRC || !!catalogCheckError}
                    >
                      <Upload className="h-4 w-4 mr-2" />
                      Simpan / Import {sourceCsvRows.length} Baris
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => {
                        checkRequestRef.current += 1;
                        setSelectedFile(null);
                        setParsedData([]);
                        setParseErrors([]);
                        setSourceCsvHeaders([]);
                        setSourceCsvRows([]);
                        setRevenueSplitPreview([]);
                        createIdRef.current = null;
                        filenameRef.current = null;
                        setIsrcMatchResults([]);
                        setCatalogCheckError(null);
                        setIsCheckingISRC(false);
                      }}
                    >
                      <XCircle className="h-4 w-4 mr-2" />
                      Batal
                    </Button>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="bg-card/50 border-border/50">
          <CardHeader><CardTitle>Batch Royalti</CardTitle><CardDescription>Buka batch untuk mengunggah koreksi atau mencoba ulang impor.</CardDescription></CardHeader>
          <CardContent className="space-y-4">
            <Button variant="outline" onClick={() => void refreshBatches()} disabled={batchBusy}>Muat ulang batch</Button>
            {batchError && <div role="alert" className="rounded border border-destructive/40 p-3 text-sm text-destructive">{batchError}</div>}
            {!batches.length && <p className="text-sm text-muted-foreground">Belum ada batch.</p>}
            <div className="max-h-72 space-y-2 overflow-y-auto">
              {batches.map(batch => <div key={batch.id} className="flex flex-wrap items-center justify-between gap-3 rounded border p-3 text-sm">
                <div className="min-w-0"><p className="font-medium break-all">{batch.original_filename}</p><p className="text-muted-foreground">{new Date(batch.updated_at).toLocaleString('id-ID')} · {batch.row_count} baris · {batch.error_count} error · versi {batch.revision}</p></div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{BATCH_STATUS_LABELS[batch.status]}</Badge>
                  <Button variant="outline" size="sm" disabled={batchBusy} onClick={() => void openBatch(batch.id)}>Buka</Button>
                  {(batch.status === 'pending' || batch.status === 'ready') && (
                    <AlertDialog open={batchToDelete?.id === batch.id} onOpenChange={open => {
                      if (!batchBusy) setBatchToDelete(open ? batch : null);
                    }}>
                      <AlertDialogTrigger asChild>
                        <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" disabled={batchBusy}>
                          <Trash2 className="mr-2 h-4 w-4" aria-hidden="true" /> Hapus Batch
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Hapus batch royalti?</AlertDialogTitle>
                          <AlertDialogDescription className="break-words">
                            Data sementara untuk <strong>{batch.original_filename}</strong> akan dihapus. Saldo dan royalti yang sudah diimpor tetap utuh.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel disabled={batchBusy}>Batal</AlertDialogCancel>
                          <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            disabled={batchBusy}
                            onClick={event => { event.preventDefault(); void deletePendingBatch(); }}
                          >
                            {batchBusy ? 'Menghapus…' : 'Ya, Hapus Batch'}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </div>)}
            </div>
            {activeBatch && <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/5 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2"><div><p className="font-semibold break-all">{activeBatch.original_filename}</p><p className="text-xs text-muted-foreground">ID {activeBatch.id} · versi {activeBatch.revision} · {BATCH_STATUS_LABELS[activeBatch.status]} · {activeBatch.error_count} error</p></div><Button variant="ghost" size="sm" onClick={() => { setActiveBatch(null); setCorrectionFile(null); }}>Tutup</Button></div>
              {activeBatch.errors?.length > 0 && <><div className="max-h-48 space-y-1 overflow-y-auto text-sm">{activeBatch.errors.map(error => <p key={error.line} className="rounded bg-destructive/5 p-2">Baris {error.line}: {error.message}</p>)}</div><Button variant="outline" onClick={downloadBatchErrors}><Download className="mr-2 h-4 w-4" />Download Error CSV</Button></>}
              {activeBatch.status === 'pending' && <div className="flex flex-wrap items-end gap-2"><label className="space-y-1 text-sm"><span className="block">Upload CSV Koreksi (boleh sebagian baris error)</span><Input type="file" accept=".csv" onChange={event => setCorrectionFile(event.target.files?.[0] ?? null)} /></label><Button disabled={!correctionFile || batchBusy} onClick={() => void repairBatch()}>{batchBusy ? 'Memproses...' : 'Kirim Koreksi'}</Button></div>}
              {activeBatch.status === 'ready' && <Button disabled={batchBusy} onClick={() => void finalizeBatch()}>{batchBusy ? 'Memproses...' : 'Coba Finalisasi'}</Button>}
              {activeBatch.status === 'completed' && <p className="text-sm text-muted-foreground">{activeBatch.row_count} baris telah diproses.</p>}
            </div>}
          </CardContent>
        </Card>

        {/* Upload History */}
        <Card className="bg-card/50 border-border/50">
          <CardHeader>
            <CardTitle>Riwayat Upload</CardTitle>
            <CardDescription>10 upload terakhir</CardDescription>
          </CardHeader>
          <CardContent>
            {loadingHistory ? (
              <div className="flex justify-center py-8">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
              </div>
            ) : uploadHistory.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                <Upload className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>Belum ada riwayat upload</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Tanggal</TableHead>
                      <TableHead>File</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                      <TableHead className="text-right">Berhasil</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Aksi</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {uploadHistory.map((upload) => (
                      <TableRow key={upload.id}>
                        <TableCell>
                          {new Date(upload.created_at).toLocaleDateString('id-ID', {
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </TableCell>
                        <TableCell className="font-medium">{upload.original_filename}</TableCell>
                        <TableCell className="text-right">
                          {upload.total_records.toLocaleString('id-ID')}
                        </TableCell>
                        <TableCell className="text-right">
                          {(upload.inserted_records || upload.total_records).toLocaleString('id-ID')}
                        </TableCell>
                        <TableCell>
                          <Badge className={`capitalize ${getStatusBadge(upload.status)}`}>
                            {upload.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive hover:text-destructive">
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Hapus Upload Royalti?</AlertDialogTitle>
                                <AlertDialogDescription asChild>
                                  <div className="space-y-2 text-sm text-muted-foreground">
                                    <div>Anda akan menghapus upload <strong>{upload.original_filename}</strong> ({(upload.inserted_records || upload.total_records).toLocaleString('id-ID')} record).</div>
                                    <div className="text-destructive font-medium">⚠️ Saldo akan dihitung ulang dari data royalti yang tersisa.</div>
                                    <div>Tindakan ini tidak dapat dibatalkan.</div>
                                  </div>
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>Batal</AlertDialogCancel>
                                <AlertDialogAction
                                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                  onClick={() => handleDeleteUpload(upload.id, upload.original_filename)}
                                >
                                  Hapus & Rollback Saldo
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      <Dialog open={errorDialogMode !== null} onOpenChange={open => { if (!open) { setErrorDialogMode(null); setErrorSearch(''); } }}>
        <DialogContent className="flex max-h-[85vh] w-[calc(100vw-2rem)] max-w-4xl flex-col gap-0 overflow-hidden p-0">
          <DialogHeader className="border-b px-6 py-5 pr-12 text-left">
            <DialogTitle>{errorDialogMode === 'label' ? 'Detail ketidakcocokan ISRC dan label' : 'Detail error validasi upload'}</DialogTitle>
            <DialogDescription>
              {dialogErrors.length} error ditampilkan dari {errorDialogMode === 'label' ? parseErrors.filter(error => error.field === 'label' && matchByRow.get(error.row)?.labelMismatch).length : parseErrors.filter(error => error.severity === 'error').length}. Impor tetap diblokir sampai semua error diperbaiki.
            </DialogDescription>
          </DialogHeader>
          <div className="border-b px-6 py-4">
            <Input aria-label="Cari detail error" placeholder="Cari nomor baris, ISRC, kolom, atau pesan..." value={errorSearch} onChange={event => setErrorSearch(event.target.value)} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
            {dialogErrors.length ? (
              <div className="space-y-2">
                {dialogErrors.map((error, index) => {
                  const mismatch = error.field === 'label' ? matchByRow.get(error.row) : undefined;
                  return (
                    <div key={error.row + '-' + error.field + '-' + index} className="rounded-md border border-destructive/20 bg-destructive/5 p-3 text-sm">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <Badge variant="destructive">Baris {error.row}</Badge>
                        <Badge variant="outline">{error.field}</Badge>
                        {mismatch && <code className="rounded bg-muted px-2 py-0.5 font-mono text-xs">ISRC {mismatch.isrc}</code>}
                      </div>
                      <p className="break-words text-foreground">{error.message}</p>
                      {mismatch?.labelName && <p className="mt-1 text-muted-foreground">Label pada CSV: {mismatch.labelName}</p>}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="py-10 text-center text-sm text-muted-foreground">Tidak ada error yang cocok dengan pencarian.</p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
