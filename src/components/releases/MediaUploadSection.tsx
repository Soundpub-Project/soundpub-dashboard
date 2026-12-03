import { useState, useRef, useEffect, type DragEvent } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Clock, Loader2, Music, Upload, X } from 'lucide-react';
import { TrackPreviewDialog } from './TrackPreviewDialog';
import { buildTrackStoragePath } from '@/lib/storagePaths';
import * as tus from 'tus-js-client';
import { stablePrivateMediaRef } from '@/lib/privateMedia';
import { formatAudioTime, MAX_TRACK_AUDIO_BYTES, TRACK_PREVIEW_SECONDS, type LocalTrackAudio, type TrackPreview } from '@/lib/releaseMedia';

const AUDIO_BUCKET = 'track-audio';
const ACCEPTED_EXTENSIONS = '.wav,.flac,.aiff,.mp3';

interface MediaUploadSectionProps {
  trackIndex: number;
  releaseTitle?: string;
  releaseId?: string;
  trackTitle?: string;
  trackId?: string;
  audioUrl?: string;
  clipUrl?: string;
  duration?: number;
  preview?: TrackPreview;
  localAudioFiles: Map<string, LocalTrackAudio>;
  onAudioChange: (url: string | null) => void;
  onPreviewChange: (range: TrackPreview | null) => void;
  onDurationChange: (duration: number | null) => void;
  onUploadingChange?: (uploading: boolean) => void;
  disabled?: boolean;
}

function readAudioDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const audio = new Audio();
    const url = URL.createObjectURL(file);
    const timeout = window.setTimeout(() => finish(null), 5000);

    function finish(duration: number | null) {
      clearTimeout(timeout);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
      resolve(duration);
    }

    audio.preload = 'metadata';
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? Math.floor(audio.duration) : null);
    audio.onerror = () => finish(null);
    audio.src = url;
  });
}

export function MediaUploadSection({
  trackIndex, releaseTitle, releaseId, trackTitle, trackId,
  audioUrl, clipUrl, duration, preview, localAudioFiles,
  onAudioChange, onPreviewChange, onDurationChange, onUploadingChange, disabled = false,
}: MediaUploadSectionProps) {
  const [pendingAudio, setPendingAudio] = useState<LocalTrackAudio | null>(null);
  const [progress, setProgress] = useState(0);
  const [uploadStats, setUploadStats] = useState({ uploadedBytes: 0, totalBytes: 0, bytesPerSecond: 0 });
  const [dragOver, setDragOver] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const cancelUploadRef = useRef<() => void>();
  const disposedRef = useRef(false);
  const workingRef = useRef(false);
  const localAudio = audioUrl ? localAudioFiles.get(audioUrl) : pendingAudio;
  const previewDuration = pendingAudio ? pendingAudio.duration : duration;
  const canSelectPreview = !!(audioUrl || pendingAudio) && (previewDuration ?? 0) >= TRACK_PREVIEW_SECONDS;
  const blocked = disabled || !!pendingAudio;

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      cancelUploadRef.current?.();
    };
  }, []);

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  const formatTransferRate = (bytesPerSecond: number) => {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return 'Menghitung kecepatan...';
    return `${formatFileSize(bytesPerSecond)}/dtk`;
  };

  const formatRemainingTime = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return 'kurang dari 1 detik';
    if (seconds < 60) return `sekitar ${Math.ceil(seconds)} detik`;
    return `sekitar ${Math.ceil(seconds / 60)} menit`;
  };
  // Get proper MIME type for audio files
  const getAudioMimeType = (fileName: string): string => {
    const ext = fileName.split('.').pop()?.toLowerCase();
    const mimeTypes: Record<string, string> = {
      'wav': 'audio/wav',
      'flac': 'audio/flac',
      'aiff': 'audio/aiff',
      'mp3': 'audio/mpeg',
    };
    return mimeTypes[ext || ''] || 'audio/mpeg';
  };

  // Upload to Supabase Storage with TUS resumable uploads and real byte progress
  const uploadToSupabaseStorage = async (file: File): Promise<string> => {
    const fileExt = file.name.split('.').pop()?.toLowerCase();
    const bucket = AUDIO_BUCKET;
    const { data: sessionData } = await supabase.auth.getSession();
    if (disposedRef.current) throw new Error('Upload dibatalkan');
    const accessToken = sessionData?.session?.access_token;
    const userId = sessionData?.session?.user.id;

    if (!accessToken || !userId) {
      throw new Error('Anda harus login sebelum upload file');
    }

    const uploadSessionKey = [
      'soundpub-tus', userId, bucket, 'audio',
      trackId || releaseId || `track-${trackIndex}`,
      file.name, file.size, file.lastModified,
    ].join(':');
    const savedPath = sessionStorage.getItem(uploadSessionKey);
    const fileName = savedPath || buildTrackStoragePath({
      userId, releaseTitle, releaseId, trackIndex, trackTitle, trackId,
      extension: fileExt, type: 'audio', uploadId: crypto.randomUUID(),
    });

    if (!savedPath) sessionStorage.setItem(uploadSessionKey, fileName);

    const endpoint = `${import.meta.env.VITE_SUPABASE_URL.replace(/\/$/, '')}/storage/v1/upload/resumable`;
    let lastBytesSent = 0;
    let lastUpdatedAt = performance.now();

    await new Promise<void>((resolve, reject) => {
      const upload = new tus.Upload(file, {
        endpoint,
        chunkSize: 6 * 1024 * 1024,
        retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        fingerprint: async () => uploadSessionKey,
        headers: {
          authorization: `Bearer ${accessToken}`,
          apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
          'x-upsert': 'false',
        },
        metadata: {
          bucketName: bucket,
          objectName: fileName,
          contentType: getAudioMimeType(file.name),
          cacheControl: '3600',
        },
        onError: (error) => reject(new Error(error.message || 'Upload terputus. Coba pilih file yang sama untuk melanjutkan.')),
        onProgress: (bytesSent, bytesTotal) => {
          if (disposedRef.current) return;
          const now = performance.now();
          const elapsed = now - lastUpdatedAt;
          setProgress(bytesTotal > 0 ? Math.round((bytesSent / bytesTotal) * 100) : 0);
          if (elapsed >= 250 || bytesSent === bytesTotal) {
            const bytesPerSecond = elapsed > 0 ? ((bytesSent - lastBytesSent) / elapsed) * 1000 : 0;
            setUploadStats({ uploadedBytes: bytesSent, totalBytes: bytesTotal, bytesPerSecond });
            lastBytesSent = bytesSent;
            lastUpdatedAt = now;
          }
        },
        onSuccess: () => resolve(),
      });

      cancelUploadRef.current = () => {
        reject(new Error('Upload dibatalkan'));
        void upload.abort().catch(() => {});
      };
      upload.findPreviousUploads()
        .then((previousUploads) => {
          if (disposedRef.current) {
            reject(new Error('Upload dibatalkan'));
            return;
          }
          const previousUpload = previousUploads[previousUploads.length - 1];
          if (previousUpload) upload.resumeFromPreviousUpload(previousUpload);
          upload.start();
        })
        .catch(reject);
    });

    cancelUploadRef.current = undefined;
    sessionStorage.removeItem(uploadSessionKey);

    return stablePrivateMediaRef(fileName, bucket);
  };

  async function handleUpload(file: File) {
    if (disabled || workingRef.current) return;

    const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    if (!ACCEPTED_EXTENSIONS.split(',').includes(extension)) {
      toast.error('Format audio tidak didukung. Gunakan WAV, FLAC, AIFF, atau MP3.');
      return;
    }
    if (file.size > MAX_TRACK_AUDIO_BYTES) {
      toast.error('File terlalu besar. Maksimal 100 MB per audio.');
      return;
    }

    workingRef.current = true;
    onUploadingChange?.(true);
    setPendingAudio({ file, duration: null });
    setProgress(0);
    setUploadStats({ uploadedBytes: 0, totalBytes: file.size, bytesPerSecond: 0 });

    try {
      const metadata = readAudioDuration(file).then((detectedDuration) => {
        if (!disposedRef.current && detectedDuration !== null) {
          setPendingAudio({ file, duration: detectedDuration });
          onDurationChange(detectedDuration);
        }
        return detectedDuration;
      });
      const [uploadResult, metadataResult] = await Promise.allSettled([uploadToSupabaseStorage(file), metadata]);
      if (disposedRef.current) return;
      if (uploadResult.status === 'rejected') throw uploadResult.reason;
      localAudioFiles.set(uploadResult.value, {
        file,
        duration: metadataResult.status === 'fulfilled' ? metadataResult.value : null,
      });
      onAudioChange(uploadResult.value);
      toast.success('Audio utama berhasil diunggah');
    } catch (error) {
      if (!disposedRef.current) {
        setPreviewOpen(false);
        onPreviewChange(null);
        onDurationChange(duration ?? null);
        toast.error(error instanceof Error ? error.message : 'Gagal mengunggah audio utama');
      }
    } finally {
      workingRef.current = false;
      if (!disposedRef.current) {
        cancelUploadRef.current = undefined;
        onUploadingChange?.(false);
        setPendingAudio(null);
      }
    }
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const file = event.dataTransfer.files[0];
    if (file) void handleUpload(file);
  }

  return (
    <div className="space-y-4 rounded-lg border bg-background p-4">
      <h4 className="text-sm font-medium">File Audio</h4>
      <div className="space-y-2">
        <Label htmlFor={`track-duration-${trackIndex}`} className="flex items-center gap-2">
          <Clock className="h-4 w-4" />
          Durasi track (detik)
        </Label>
        <Input
          id={`track-duration-${trackIndex}`}
          type="number"
          min={0}
          step={1}
          placeholder="Contoh: 180 untuk 3 menit"
          value={duration ?? ''}
          onChange={(event) => {
            const seconds = Math.floor(event.target.valueAsNumber);
            const value = Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
            if (preview && (value === null || value < preview.end)) onPreviewChange(null);
            onDurationChange(value);
          }}
          disabled={blocked || localAudio?.duration != null}
          className="max-w-xs"
        />
        {!!duration && <p className="text-xs text-muted-foreground">{formatAudioTime(duration)}</p>}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <p className="flex items-center gap-2 text-sm font-medium"><Music className="h-4 w-4" /> Audio utama</p>
          {audioUrl ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/50 p-2">
              <span className="truncate text-sm text-muted-foreground">Audio utama terunggah</span>
              <Button
                aria-label="Hapus audio utama"
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-destructive"
                disabled={blocked}
                onClick={() => {
                  localAudioFiles.delete(audioUrl);
                  onPreviewChange(null);
                  onAudioChange(null);
                  onDurationChange(null);
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ) : pendingAudio ? (
            <div role="status" className="space-y-2 rounded-lg border bg-muted/50 p-3">
              <div className="flex items-center gap-2 text-sm">
                <Loader2 className="h-4 w-4 animate-spin" />
                Mengunggah… {progress}%
              </div>
              <Progress value={progress} className="h-2" />
              <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>{formatFileSize(uploadStats.uploadedBytes)} / {formatFileSize(uploadStats.totalBytes)}</span>
                <span>{formatTransferRate(uploadStats.bytesPerSecond)}</span>
                {uploadStats.bytesPerSecond > 0 && uploadStats.uploadedBytes < uploadStats.totalBytes && (
                  <span>Sisa {formatRemainingTime((uploadStats.totalBytes - uploadStats.uploadedBytes) / uploadStats.bytesPerSecond)}</span>
                )}
              </div>
            </div>
          ) : (
            <>
              <input
                ref={audioInputRef}
                type="file"
                accept={ACCEPTED_EXTENSIONS}
                aria-label="Pilih file audio utama"
                className="hidden"
                disabled={blocked}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void handleUpload(file);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                className={`flex w-full flex-col items-center gap-2 rounded-lg border-2 border-dashed p-4 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${dragOver ? 'border-primary bg-primary/10' : 'border-muted-foreground/25 hover:border-primary/50 hover:bg-muted/50'}`}
                disabled={blocked}
                onClick={() => audioInputRef.current?.click()}
                onDragOver={(event) => { event.preventDefault(); if (!blocked) setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
              >
                <Upload className="h-6 w-6 text-muted-foreground" />
                <span className="text-sm font-medium">{dragOver ? 'Lepaskan file di sini' : 'Tarik atau klik untuk unggah'}</span>
                <span className="text-xs text-muted-foreground">WAV, FLAC, AIFF, MP3 · Maks. 100 MB</span>
              </button>
            </>
          )}
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Preview audio · 60 detik</p>
          {preview && (
            <p className="text-sm font-medium tabular-nums">{formatAudioTime(preview.start)} – {formatAudioTime(preview.end)}</p>
          )}
          {canSelectPreview && (
            <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => setPreviewOpen(true)}>
              {preview ? 'Ubah rentang preview' : 'Pilih rentang preview'}
            </Button>
          )}
          {audioUrl && !canSelectPreview && (
            <p className="text-xs text-muted-foreground">
              {duration == null ? 'Isi durasi track untuk memilih preview.' : 'Rentang preview tersedia untuk audio berdurasi minimal 60 detik.'}
            </p>
          )}
          {!preview && clipUrl && (
            <audio controls preload="none" src={clipUrl} aria-label="Audio klip lama" className="h-10 w-full" />
          )}
        </div>
      </div>

      {previewOpen && canSelectPreview && previewDuration && (
        <TrackPreviewDialog
          audioUrl={audioUrl}
          localAudio={localAudio?.file}
          duration={previewDuration}
          initialStart={preview?.start ?? 0}
          onClose={() => setPreviewOpen(false)}
          onSave={(range) => {
            onPreviewChange(range);
            setPreviewOpen(false);
          }}
        />
      )}
    </div>
  );
}
