import { useEffect, useState, useRef } from 'react';
import { PrivateCover } from '@/components/releases/PrivateCover';
import { resolvePrivateMedia } from '@/lib/privateMedia';
import { formatAudioTime, getTrackPreview } from '@/lib/releaseMedia';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import JSZip from 'jszip';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { getReleaseStatusLabel, ReleaseStatusBadge } from '@/components/releases/ReleaseStatusBadge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Slider } from '@/components/ui/slider';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { 
  Table, 
  TableBody, 
  TableCell, 
  TableHead, 
  TableHeader, 
  TableRow 
} from '@/components/ui/table';
import { 
  Disc3, 
  ArrowLeft, 
  Loader2, 
  Calendar, 
  Music, 
  User, 
  Tag, 
  Barcode,
  Pencil,
  Clock,
  Building2,
  Play,
  Pause,
  Volume2,
  VolumeX,
  SkipBack,
  SkipForward,
  Download,
  Copy,
  AlertCircle,
  Eye,
  FileText,
  Users,
  History,
  Sparkles
} from 'lucide-react';
import { format } from 'date-fns';
import { id as idLocale } from 'date-fns/locale';
import { toast } from 'sonner';

const sanitizeDownloadName = (name: string) =>
  name.replace(/[<>:\"/\\|?*\u0000-\u001F]/g, '').trim() || 'track';

const getFileExtension = (url: string, contentType: string, fallback = 'bin') => {
  try {
    const extension = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1];
    if (extension) return extension.toLowerCase();
  } catch {
  }

  const extensionsByContentType: Record<string, string> = {
    'audio/flac': 'flac',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
  };

  return extensionsByContentType[contentType.split(';')[0].toLowerCase()] || fallback;
};

interface LabelInfo {
  id: string;
  full_name: string;
  email: string;
}

interface ReleaseCreatorInfo {
  full_name: string;
  email: string;
  phone: string | null;
}

interface Release {
  id: string;
  upc: string;
  title: string;
  artist_name: string;
  artist_user_id: string | null;
  release_date: string | null;
  cover_url: string | null;
  genre: string | null;
  release_type: string;
  status: string;
  created_at: string;
  created_by: string | null;
  label_id: string;
  rejection_reason: string | null;
  distribution_service?: 'standard' | 'custom_label';
  custom_label_name?: string | null;
  custom_record_name?: string | null;
  updated_at?: string | null;
}

interface Track {
  id: string;
  isrc: string;
  title: string;
  artist_name: string;
  artist_user_id: string | null;
  composer: string | null;
  lyricist: string | null;
  genre: string | null;
  lyrics: string | null;
  created_at: string;
  audio_url: string | null;
  clip_url: string | null;
  preview_start_seconds: number | null;
  preview_end_seconds: number | null;
  contributors: unknown;
  explicit_lyrics: boolean | null;
  duration: number | null;
}

interface Contributor {
  name: string;
  type: string;
  role: string;
}

export default function ReleaseDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { isAdmin, isLabel, isWhitelabel, isArtist, isSuperadmin, user } = useAuth();
  const [release, setRelease] = useState<Release | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [labelInfo, setLabelInfo] = useState<LabelInfo | null>(null);
  const [releaseCreatorInfo, setReleaseCreatorInfo] = useState<ReleaseCreatorInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  
  // Audio player state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentTrackIndex, setCurrentTrackIndex] = useState<number | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [downloadingTrackId, setDownloadingTrackId] = useState<string | null>(null);
  const [copyingTrackId, setCopyingTrackId] = useState<string | null>(null);
  const [downloadingReleasePackage, setDownloadingReleasePackage] = useState(false);
  const [downloadingCover, setDownloadingCover] = useState(false);

  const canManageReleases = isAdmin || isLabel || isWhitelabel;
  
  // Determine edit capability based on status
  // - Admin: can always fully edit
  // - Label/Whitelabel: 
  //   - pending/draft/rejected status: can fully edit
  //   - active status: can only edit lyrics
  // - Artist: can edit their own pending/draft/rejected releases
  const isEditableResubmissionStatus = release?.status === 'pending' || release?.status === 'draft' || release?.status === 'rejected';
  const isOwnRelease = isArtist && release && (
    release.artist_user_id === user?.id || 
    (!release.artist_user_id && release.artist_name === user?.user_metadata?.full_name)
  );
  const isLocked = release?.status === 'pending_paid' || release?.status === 'active';
  const canFullyEdit = isAdmin || ((isLabel || isWhitelabel) && isEditableResubmissionStatus) || (isOwnRelease && isEditableResubmissionStatus);
  const canEditLyricsOnly = (isLabel || isWhitelabel) && release?.status === 'active';
  
  // Get tracks with audio
  const tracksWithAudio = tracks.filter(t => t.audio_url);
  const isCustomLabelRelease = release?.distribution_service === 'custom_label';

  useEffect(() => {
    if (id) {
      fetchReleaseData();
    }
  }, [id, isAdmin]);

  // Audio event handlers
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const handleTimeUpdate = () => setCurrentTime(audio.currentTime);
    const handleLoadedMetadata = () => setDuration(audio.duration);
    const handleEnded = () => {
      // Play next track if available
      if (currentTrackIndex !== null && currentTrackIndex < tracksWithAudio.length - 1) {
        playTrack(currentTrackIndex + 1);
      } else {
        setIsPlaying(false);
        setCurrentTrackIndex(null);
      }
    };

    audio.addEventListener('timeupdate', handleTimeUpdate);
    audio.addEventListener('loadedmetadata', handleLoadedMetadata);
    audio.addEventListener('ended', handleEnded);

    return () => {
      audio.removeEventListener('timeupdate', handleTimeUpdate);
      audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
      audio.removeEventListener('ended', handleEnded);
    };
  }, [currentTrackIndex, tracksWithAudio.length]);

  const fetchReleaseData = async () => {
    try {
      setLoading(true);
      
      // Fetch release
      const { data: releaseData, error: releaseError } = await supabase
        .from('releases')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (releaseError) throw releaseError;
      
      if (!releaseData) {
        setRelease(null);
        setLoading(false);
        return;
      }

      setRelease(releaseData);

      setReleaseCreatorInfo(null);
      if (isAdmin && releaseData.created_by) {
        const { data: creatorData, error: creatorError } = await supabase
          .from('profiles')
          .select('full_name, email, phone')
          .eq('id', releaseData.created_by)
          .maybeSingle();

        if (creatorError) throw creatorError;
        setReleaseCreatorInfo(creatorData);
      }

      // Fetch label info - use royalties table to get label name if artist can't see profiles
      // First try to fetch from profiles
      const { data: labelData, error: labelError } = await supabase
        .from('profiles')
        .select('id, full_name, email')
        .eq('id', releaseData.label_id)
        .maybeSingle();

      if (!labelError && labelData) {
        setLabelInfo(labelData);
      } else {
        // For artists who can't see label profiles due to RLS,
        // try to get label name from royalties table
        const { data: royaltyData } = await supabase
          .from('royalties')
          .select('label_name')
          .limit(1);
        
        if (royaltyData && royaltyData.length > 0) {
          // Use the label_name from royalties as a fallback
          setLabelInfo({
            id: releaseData.label_id,
            full_name: royaltyData[0].label_name,
            email: ''
          });
        } else {
          // Last resort: check if current user has parent_label_id
          const { data: currentUserProfile } = await supabase
            .from('profiles')
            .select('parent_label_id')
            .eq('id', releaseData.label_id)
            .maybeSingle();
          
          // If still no data, try to get parent label info
          if (currentUserProfile?.parent_label_id) {
            const { data: parentLabel } = await supabase
              .from('profiles')
              .select('id, full_name, email')
              .eq('id', currentUserProfile.parent_label_id)
              .maybeSingle();
            
            if (parentLabel) {
              setLabelInfo(parentLabel);
            }
          }
        }
      }

      // Fetch tracks
      const { data: tracksData, error: tracksError } = await supabase
        .from('tracks')
        .select('*')
        .eq('release_id', id)
        .order('created_at', { ascending: true });

      if (tracksError) throw tracksError;
      setTracks(tracksData || []);
    } catch (error) {
      console.error('Error fetching release:', error);
    } finally {
      setLoading(false);
    }
  };

  const playTrack = (index: number) => {
    const track = tracksWithAudio[index];
    if (!track?.audio_url || !audioRef.current) return;

    const audio = audioRef.current;
    resolvePrivateMedia(track.audio_url, 'track-audio').then(async url => {
      if (!audio) return;
      audio.src = url;
      try { await audio.play(); setIsPlaying(true); }
      catch (error) { console.error('Error playing track:', error); setIsPlaying(false); }
    }).catch(error => { console.error('Error resolving audio:', error); setIsPlaying(false); });
    setCurrentTrackIndex(index);
  };

  const togglePlayPause = () => {
    if (!audioRef.current) return;
    
    if (isPlaying) {
      audioRef.current.pause();
      setIsPlaying(false);
    } else {
      if (currentTrackIndex === null && tracksWithAudio.length > 0) {
        playTrack(0);
      } else {
        audioRef.current.play();
        setIsPlaying(true);
      }
    }
  };

  const playPrevious = () => {
    if (currentTrackIndex !== null && currentTrackIndex > 0) {
      playTrack(currentTrackIndex - 1);
    }
  };

  const playNext = () => {
    if (currentTrackIndex !== null && currentTrackIndex < tracksWithAudio.length - 1) {
      playTrack(currentTrackIndex + 1);
    }
  };

  const copyAudioLink = async (track: Track) => {
    if (!isAdmin || copyingTrackId) return;
    setCopyingTrackId(track.id);
    try {
      const link = supabase.functions.invoke<{ url: string; expires_in: number | null }>('admin-share-track-audio', {
        body: { track_id: track.id },
      }).then(async ({ data, error }) => {
        if (error) {
          const body = error.context instanceof Response ? await error.context.json().catch(() => null) : null;
          throw new Error(body?.error || 'Link audio tidak berhasil dibuat.');
        }
        if (!data?.url) throw new Error('Link audio tidak berhasil dibuat.');
        return data;
      });
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await Promise.all([link, navigator.clipboard.write([new ClipboardItem({
          'text/plain': link.then(({ url }) => new Blob([url], { type: 'text/plain' })),
        })])]);
      } else {
        await navigator.clipboard.writeText((await link).url);
      }
      const { expires_in } = await link;
      toast.success(expires_in ? 'Link audio disalin. Berlaku 15 menit.' : 'Link audio disalin.');
    } catch (error) {
      toast.error(error instanceof Error && error.name !== 'NotAllowedError'
        ? error.message : 'Gagal menyalin link audio. Periksa izin clipboard.');
    } finally {
      setCopyingTrackId(null);
    }
  };

  const downloadAudio = async (track: Track, url: string, suffix = '') => {
    try {
      setDownloadingTrackId(track.id);
      const response = await fetch(await resolvePrivateMedia(url, 'track-audio'));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const extension = getFileExtension(url, blob.type, 'mp3');
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `${sanitizeDownloadName(track.title)}${suffix}.${extension}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      console.error('Error downloading audio:', error);
      toast.error('Gagal mengunduh audio');
    } finally {
      setDownloadingTrackId(null);
    }
  };

  const downloadOriginalCover = async () => {
    if (!release?.cover_url) return;

    try {
      setDownloadingCover(true);
      const originalUrl = await resolvePrivateMedia(release.cover_url, 'release-covers');
      const response = await fetch(originalUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const blob = await response.blob();
      const extension = getFileExtension(release.cover_url, blob.type, 'jpg');
      const originalBasename = (() => {
        try {
          return decodeURIComponent(new URL(release.cover_url).pathname.split('/').pop() || '');
        } catch {
          return '';
        }
      })();
      const basename = originalBasename.replace(/\.[^.]+$/, '') || sanitizeDownloadName(release.title);
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `${sanitizeDownloadName(basename)}.${extension}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      console.error('Error downloading original cover:', error);
      toast.error('Gagal mengunduh cover asli');
    } finally {
      setDownloadingCover(false);
    }
  };

  const downloadReleasePackage = async () => {
    if (!release) return;

    try {
      setDownloadingReleasePackage(true);
      const zip = new JSZip();
      const safeReleaseTitle = sanitizeDownloadName((release.upc || 'NO-UPC') + ' - ' + release.title);
      const metadata = {
        release: {
          id: release.id,
          upc: release.upc,
          title: release.title,
          artist_name: release.artist_name,
          release_date: release.release_date,
          genre: release.genre,
          release_type: release.release_type,
          status: release.status,
          created_at: release.created_at,
          updated_at: release.updated_at,
          label: labelInfo,
        },
        tracks: tracks.map((track, index) => ({
          number: index + 1,
          id: track.id,
          isrc: track.isrc,
          title: track.title,
          artist_name: track.artist_name,
          composer: track.composer,
          lyricist: track.lyricist,
          genre: track.genre,
          duration: track.duration,
          preview_start_seconds: track.preview_start_seconds,
          preview_end_seconds: track.preview_end_seconds,
          explicit_lyrics: track.explicit_lyrics,
          lyrics: track.lyrics,
          contributors: getContributors(track.contributors),
        })),
        exported_at: new Date().toISOString(),
      };

      zip.file('metadata.json', JSON.stringify(metadata, null, 2));

      let failedCover = false;
      const failedTracks: string[] = [];

      if (release.cover_url) {
        try {
          const coverResponse = await fetch(await resolvePrivateMedia(release.cover_url, 'release-covers'));
          if (!coverResponse.ok) throw new Error(`HTTP ${coverResponse.status}`);
          const coverBlob = await coverResponse.blob();
          const coverExtension = getFileExtension(release.cover_url, coverBlob.type, 'jpg');
          zip.file(`cover.${coverExtension}`, coverBlob);
        } catch (error) {
          failedCover = true;
          console.error('Error adding cover to release package:', error);
        }
      }

      await Promise.all(tracks.map(async (track, index) => {
        if (!track.audio_url) return;

        try {
          const audioResponse = await fetch(await resolvePrivateMedia(track.audio_url, 'track-audio'));
          if (!audioResponse.ok) throw new Error(`HTTP ${audioResponse.status}`);
          const audioBlob = await audioResponse.blob();
          const audioExtension = getFileExtension(track.audio_url, audioBlob.type, 'mp3');
          const trackNumber = String(index + 1).padStart(2, '0');
          zip.file(`tracks/${trackNumber} - ${sanitizeDownloadName(track.title)}.${audioExtension}`, audioBlob);
        } catch (error) {
          failedTracks.push(track.title);
          console.error(`Error adding ${track.title} to release package:`, error);
        }
      }));

      if (failedCover || failedTracks.length > 0) {
        zip.file('download-warnings.json', JSON.stringify({
          failed_cover: failedCover,
          failed_tracks: failedTracks,
        }, null, 2));
      }

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const objectUrl = URL.createObjectURL(zipBlob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `${safeReleaseTitle}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);

      if (failedCover || failedTracks.length > 0) {
        const skippedParts = [
          failedCover ? 'cover' : null,
          failedTracks.length > 0 ? `${failedTracks.length} track` : null,
        ].filter(Boolean).join(' dan ');
        toast.warning(`ZIP berhasil dibuat tanpa ${skippedParts}`);
      } else {
        toast.success('Paket release berhasil diunduh');
      }
    } catch (error) {
      console.error('Error downloading release package:', error);
      toast.error('Gagal mengunduh paket release');
    } finally {
      setDownloadingReleasePackage(false);
    }
  };

  const handleSeek = (value: number[]) => {
    if (audioRef.current) {
      audioRef.current.currentTime = value[0];
      setCurrentTime(value[0]);
    }
  };

  const handleVolumeChange = (value: number[]) => {
    const newVolume = value[0];
    setVolume(newVolume);
    if (audioRef.current) {
      audioRef.current.volume = newVolume;
    }
    setIsMuted(newVolume === 0);
  };

  const toggleMute = () => {
    if (audioRef.current) {
      if (isMuted) {
        audioRef.current.volume = volume || 1;
        setIsMuted(false);
      } else {
        audioRef.current.volume = 0;
        setIsMuted(true);
      }
    }
  };

  const formatTime = (time: number) => {
    if (isNaN(time)) return '0:00';
    const minutes = Math.floor(time / 60);
    const seconds = Math.floor(time % 60);
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  };

  const currentPlayingTrack = currentTrackIndex !== null ? tracksWithAudio[currentTrackIndex] : null;

  const getStatusBadge = (status: string) => {
    const variants: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
      active: 'default',
      pending: 'secondary',
      pending_paid: 'default',
      processing: 'secondary',
      rejected: 'destructive',
      draft: 'outline',
      inactive: 'outline',
    };
    return variants[status] || 'secondary';
  };

  const formatDate = (date: string | null) => {
    if (!date) return '-';
    try {
      return format(new Date(date), 'dd MMMM yyyy', { locale: idLocale });
    } catch {
      return '-';
    }
  };

  const getContributors = (contributors: unknown): Contributor[] => {
    if (!Array.isArray(contributors)) return [];
    return contributors.filter((contributor): contributor is Contributor => {
      if (!contributor || typeof contributor !== 'object') return false;
      const item = contributor as Record<string, unknown>;
      return typeof item.name === 'string' && typeof item.type === 'string' && typeof item.role === 'string';
    });
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex justify-center items-center py-20">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </DashboardLayout>
    );
  }

  if (!release) {
    return (
      <DashboardLayout>
        <div className="text-center py-20">
          <Disc3 className="h-16 w-16 mx-auto mb-4 text-muted-foreground opacity-50" />
          <h2 className="text-xl font-semibold mb-2">Release Tidak Ditemukan</h2>
          <p className="text-muted-foreground mb-6">
            Release yang Anda cari tidak ada atau sudah dihapus.
          </p>
          <Button onClick={() => navigate('/dashboard/releases')}>
            <ArrowLeft className="h-4 w-4 mr-2" />
            Kembali ke Releases
          </Button>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="flex items-center gap-4">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate('/dashboard/releases')}
            >
              <ArrowLeft className="h-5 w-5" />
            </Button>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl md:text-3xl font-bold">{release.title}</h1>
                {isCustomLabelRelease && (
                  <Badge className="border-amber-400/50 bg-amber-500/15 text-amber-300">
                    <Sparkles className="mr-1 h-3.5 w-3.5" />
                    Custom Label
                  </Badge>
                )}
              </div>
              <p className="text-muted-foreground">oleh {release.artist_name}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {isSuperadmin && release.cover_url && (
              <Button variant="outline" onClick={downloadOriginalCover} disabled={downloadingCover}>
                {downloadingCover ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Download className="h-4 w-4 mr-2" />
                )}
                Unduh Cover Asli
              </Button>
            )}
            {isSuperadmin && (
              <Button variant="outline" onClick={downloadReleasePackage} disabled={downloadingReleasePackage}>
                {downloadingReleasePackage ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Download className="h-4 w-4 mr-2" />
                )}
                Download ZIP
              </Button>
            )}
            <Button variant="outline" onClick={() => setTimelineOpen(true)}>
              <History className="h-4 w-4 mr-2" />
              Timeline Progres
            </Button>
            {(canManageReleases || isArtist) && (canFullyEdit || canEditLyricsOnly) && (
              <Button className="gradient-primary" onClick={() => navigate(`/dashboard/releases/${release.id}/edit`)}>
                <Pencil className="h-4 w-4 mr-2" />
                {canEditLyricsOnly ? 'Edit Lyrics' : release.status === 'rejected' ? 'Edit & Upload Ulang' : 'Edit Release'}
              </Button>
            )}
          </div>
        </div>

        {/* Release Info */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Cover & Basic Info */}
          <Card className="bg-card/50 border-border/50 lg:col-span-1">
            <CardContent className="p-6">
              <div className="aspect-square rounded-lg bg-muted flex items-center justify-center overflow-hidden mb-6">
                {release.cover_url ? (
                  <PrivateCover
                    src={release.cover_url}
                    alt={release.title}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <Disc3 className="h-20 w-20 text-muted-foreground opacity-50" />
                )}
              </div>
              
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <ReleaseStatusBadge status={release.status} />
                  <Badge variant="outline" className="capitalize">
                    {release.release_type}
                  </Badge>
                </div>

                {/* Display rejection reason if status is rejected */}
                {release.status === 'rejected' && release.rejection_reason && (
                  <div className="mt-4 p-4 bg-destructive/10 border border-destructive/30 rounded-lg">
                    <div className="flex items-start gap-2">
                      <Badge variant="destructive" className="mt-0.5">Alasan Penolakan</Badge>
                    </div>
                    <p className="mt-2 text-sm text-muted-foreground">{release.rejection_reason}</p>
                  </div>
                )}

                <Separator />

                <div className="space-y-3">
                  <div className="flex items-center gap-3 text-sm">
                    <Barcode className="h-4 w-4 text-muted-foreground" />
                    <span className="text-muted-foreground">UPC:</span>
                    <span className="font-mono">{release.upc || '-'}</span>
                  </div>
                  
                  <div className="flex items-center gap-3 text-sm">
                    <User className="h-4 w-4 text-muted-foreground" />
                    <span className="text-muted-foreground">Artist:</span>
                    <span>{release.artist_name}</span>
                  </div>

                  <div className="flex items-center gap-3 text-sm">
                    <Building2 className="h-4 w-4 text-muted-foreground" />
                    <span className="text-muted-foreground">Label:</span>
                    <span className="font-medium text-primary">
                      {labelInfo?.full_name || 'Unknown Label'}
                    </span>
                  </div>
                  
                  {release.genre && (
                    <div className="flex items-center gap-3 text-sm">
                      <Tag className="h-4 w-4 text-muted-foreground" />
                      <span className="text-muted-foreground">Genre:</span>
                      <span>{release.genre}</span>
                    </div>
                  )}
                  
                  {isCustomLabelRelease && (
                    <div className="flex items-center gap-3 text-sm">
                      <Sparkles className="h-4 w-4 text-amber-300" />
                      <span className="text-muted-foreground">Custom Label:</span>
                      <span className="font-medium text-amber-300">
                        {release.custom_label_name || release.custom_record_name || '-'}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center gap-3 text-sm">
                    <Calendar className="h-4 w-4 text-muted-foreground" />
                    <span className="text-muted-foreground">Release Date:</span>
                    <span>{formatDate(release.release_date)}</span>
                  </div>
                  
                  <div className="flex items-center gap-3 text-sm">
                    <Clock className="h-4 w-4 text-muted-foreground" />
                    <span className="text-muted-foreground">Dibuat:</span>
                    <span>{formatDate(release.created_at)}</span>
                  </div>
                </div>

                <Button variant="outline" className="w-full" onClick={() => setDetailsOpen(true)}>
                  <Eye className="h-4 w-4 mr-2" />
                  View All Metadata
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Tracks */}
          <Card className="bg-card/50 border-border/50 lg:col-span-2">
            <CardHeader>
              <div className="flex items-center gap-2">
                <Music className="h-5 w-5 text-primary" />
                <CardTitle>Daftar Track</CardTitle>
              </div>
              <CardDescription>
                {tracks.length} track{tracks.length !== 1 ? 's' : ''} dalam release ini
              </CardDescription>
            </CardHeader>
            <CardContent>
              {tracks.length === 0 ? (
                <div className="text-center py-12 text-muted-foreground">
                  <Music className="h-12 w-12 mx-auto mb-4 opacity-50" />
                  <p>Belum ada track</p>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">#</TableHead>
                          <TableHead>Judul</TableHead>
                          <TableHead>ISRC</TableHead>
                          <TableHead>Artist</TableHead>
                          <TableHead>Composer</TableHead>
                          <TableHead>Genre</TableHead>
                          <TableHead className="w-16">Audio</TableHead>
                          {isAdmin && <TableHead className="w-16">Full Audio</TableHead>}
                          <TableHead>Preview</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {tracks.map((track, index) => {
                          const audioIndex = tracksWithAudio.findIndex(t => t.id === track.id);
                          const isCurrentTrack = currentTrackIndex !== null && tracksWithAudio[currentTrackIndex]?.id === track.id;
                          const preview = getTrackPreview(track.preview_start_seconds, track.preview_end_seconds);
                          
                          return (
                            <TableRow key={track.id} className={isCurrentTrack ? 'bg-primary/10' : ''}>
                              <TableCell className="text-muted-foreground">
                                {index + 1}
                              </TableCell>
                              <TableCell className="font-medium">
                                <div className="flex items-center gap-2">
                                  {track.title}
                                  {isCurrentTrack && isPlaying && (
                                    <Music className="h-3 w-3 text-primary animate-pulse" />
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="font-mono text-xs">{track.isrc || '-'}</TableCell>
                              <TableCell>{track.artist_name}</TableCell>
                              <TableCell>{track.composer || '-'}</TableCell>
                              <TableCell>{track.genre || '-'}</TableCell>
                              <TableCell>
                                {track.audio_url ? (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-8 w-8"
                                    onClick={() => {
                                      if (isCurrentTrack && isPlaying) {
                                        togglePlayPause();
                                      } else {
                                        playTrack(audioIndex);
                                      }
                                    }}
                                  >
                                    {isCurrentTrack && isPlaying ? (
                                      <Pause className="h-4 w-4" />
                                    ) : (
                                      <Play className="h-4 w-4" />
                                    )}
                                  </Button>
                                ) : (
                                  <span className="text-xs text-muted-foreground">-</span>
                                )}
                              </TableCell>
                              {isAdmin && (
                                <TableCell>
                                  {track.audio_url ? (
                                    <div className="flex items-center gap-1">
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-8 w-8"
                                        onClick={() => downloadAudio(track, track.audio_url!)}
                                        disabled={downloadingTrackId === track.id}
                                        aria-label="Unduh audio asli"
                                        title="Unduh audio asli"
                                      >
                                        {downloadingTrackId === track.id ? (
                                          <Loader2 className="h-4 w-4 animate-spin" />
                                        ) : (
                                          <Download className="h-4 w-4" />
                                        )}
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-8 w-8"
                                        onClick={() => copyAudioLink(track)}
                                        disabled={copyingTrackId !== null}
                                        aria-label="Salin link audio"
                                        title="Salin link audio"
                                      >
                                        {copyingTrackId === track.id ? (
                                          <Loader2 className="h-4 w-4 animate-spin" />
                                        ) : (
                                          <Copy className="h-4 w-4" />
                                        )}
                                      </Button>
                                    </div>
                                  ) : (
                                    <span className="text-xs text-muted-foreground">-</span>
                                  )}
                                </TableCell>
                              )}
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  {preview && (
                                    <span className="whitespace-nowrap text-sm tabular-nums">
                                      {formatAudioTime(preview.start)} – {formatAudioTime(preview.end)}
                                    </span>
                                  )}
                                  {isAdmin && track.clip_url && (
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="h-8 w-8"
                                      onClick={() => downloadAudio(track, track.clip_url!, ' (clip)')}
                                      disabled={downloadingTrackId === track.id}
                                      title="Unduh klip lama"
                                      aria-label="Unduh klip lama"
                                    >
                                      {downloadingTrackId === track.id ? (
                                        <Loader2 className="h-4 w-4 animate-spin" />
                                      ) : (
                                        <Download className="h-4 w-4 text-muted-foreground" />
                                      )}
                                    </Button>
                                  )}
                                  {!preview && !(isAdmin && track.clip_url) && (
                                    <span className="text-xs text-muted-foreground">-</span>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>

                  {/* Audio Player */}
                  {tracksWithAudio.length > 0 && (
                    <div className="mt-6 p-4 rounded-lg bg-muted/50 border">
                      <audio ref={audioRef} className="hidden" />
                      
                      <div className="flex flex-col gap-3">
                        {/* Track Info */}
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-3">
                            <div className="h-10 w-10 rounded bg-primary/20 flex items-center justify-center">
                              <Music className="h-5 w-5 text-primary" />
                            </div>
                            <div>
                              <p className="font-medium text-sm">
                                {currentPlayingTrack?.title || 'Tidak ada track yang dipilih'}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {currentPlayingTrack?.artist_name || 'Pilih track untuk memutar'}
                              </p>
                            </div>
                          </div>
                          
                          {/* Volume Control */}
                          <div className="flex items-center gap-2">
                            <Button variant="ghost" size="icon" className="h-8 w-8" onClick={toggleMute}>
                              {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                            </Button>
                            <Slider
                              value={[isMuted ? 0 : volume]}
                              max={1}
                              step={0.1}
                              onValueChange={handleVolumeChange}
                              className="w-20"
                            />
                          </div>
                        </div>

                        {/* Progress Bar */}
                        <div className="flex items-center gap-3">
                          <span className="text-xs text-muted-foreground w-10">
                            {formatTime(currentTime)}
                          </span>
                          <Slider
                            value={[currentTime]}
                            max={duration || 100}
                            step={1}
                            onValueChange={handleSeek}
                            className="flex-1"
                            disabled={!currentPlayingTrack}
                          />
                          <span className="text-xs text-muted-foreground w-10">
                            {formatTime(duration)}
                          </span>
                        </div>

                        {/* Controls */}
                        <div className="flex items-center justify-center gap-2">
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={playPrevious}
                            disabled={currentTrackIndex === null || currentTrackIndex === 0}
                          >
                            <SkipBack className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="default"
                            size="icon"
                            className="h-10 w-10"
                            onClick={togglePlayPause}
                            disabled={tracksWithAudio.length === 0}
                          >
                            {isPlaying ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={playNext}
                            disabled={currentTrackIndex === null || currentTrackIndex >= tracksWithAudio.length - 1}
                          >
                            <SkipForward className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Track Details (Lyrics, etc.) */}
        {tracks.some(t => t.lyrics) && (
          <Card className="bg-card/50 border-border/50">
            <CardHeader>
              <CardTitle>Lirik</CardTitle>
              <CardDescription>Lirik untuk setiap track</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {tracks.filter(t => t.lyrics).map((track, index) => (
                <div key={track.id} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-primary">
                      Track {tracks.findIndex(t => t.id === track.id) + 1}:
                    </span>
                    <span className="font-medium">{track.title}</span>
                  </div>
                  <div className="p-4 rounded-lg bg-muted/50 whitespace-pre-wrap text-sm">
                    {track.lyrics}
                  </div>
                  {index < tracks.filter(t => t.lyrics).length - 1 && <Separator />}
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        <Dialog open={timelineOpen} onOpenChange={setTimelineOpen}>
          <DialogContent className="max-w-xl">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2"><History className="h-5 w-5 text-primary" />Timeline Progres Rilisan</DialogTitle>
              <DialogDescription>Ringkasan perjalanan rilisan dan status revisinya.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 border-l-2 border-primary/30 pl-5">
              <div className="relative"><span className="absolute -left-[26px] top-1 h-3 w-3 rounded-full bg-primary" /><p className="font-medium">Rilisan dibuat</p><p className="text-sm text-muted-foreground">{formatDate(release.created_at)}</p></div>
              {release.rejection_reason && <div className="relative"><span className="absolute -left-[26px] top-1 h-3 w-3 rounded-full bg-destructive" /><p className="font-medium">Rilisan ditolak</p><p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{release.rejection_reason}</p><p className="mt-1 text-xs text-muted-foreground">Menunggu perbaikan dari artist/label</p></div>}
              {release.rejection_reason && release.status !== 'rejected' && <div className="relative"><span className="absolute -left-[26px] top-1 h-3 w-3 rounded-full bg-amber-500" /><p className="font-medium">Revisi dikirim ulang</p><p className="text-sm text-muted-foreground">Status kembali ke pending untuk review admin</p></div>}
              <div className="relative"><span className="absolute -left-[26px] top-1 h-3 w-3 rounded-full bg-primary" /><p className="font-medium">Status saat ini: <span>{getReleaseStatusLabel(release.status)}</span></p><p className="text-sm text-muted-foreground">Terakhir diperbarui: {formatDate(release.updated_at || release.created_at)}</p></div>
            </div>
          </DialogContent>
        </Dialog>

        <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
          <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2"><FileText className="h-5 w-5 text-primary" />Metadata Rilisan</DialogTitle>
              <DialogDescription>Data rilisan dan kredit track dari database.</DialogDescription>
            </DialogHeader>
            <div className="space-y-6">
              <section className="rounded-lg border bg-muted/20 p-4">
                <h3 className="mb-4 font-semibold">Informasi Rilisan</h3>
                <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
                  {[
                    ['Judul', release.title],
                    ['UPC', release.upc || '-'],
                    ['Artist', release.artist_name],
                    ['Label', labelInfo?.full_name || 'Unknown Label'],
                    ['Tipe Rilisan', release.release_type || '-'],
                    ['Genre', release.genre || '-'],
                    ['Status', getReleaseStatusLabel(release.status)],
                    ['Tanggal Rilis', formatDate(release.release_date)],
                    ['Dibuat', formatDate(release.created_at)],
                    ...(isCustomLabelRelease
                      ? [
                          ['Layanan Distribusi', 'Custom Label'],
                          ['Nama Label DSP', release.custom_label_name || '-'],
                          ['Nama Record / Pemegang Hak', release.custom_record_name || release.custom_label_name || '-'],
                        ]
                      : []),
                  ].map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-words font-medium">{value}</dd></div>)}
                  {isAdmin && <>
                    <div><dt className="text-muted-foreground">Dibuat Oleh</dt><dd className="mt-1 break-words font-medium">{releaseCreatorInfo?.full_name || '-'}</dd></div>
                    <div><dt className="text-muted-foreground">Email Pembuat</dt><dd className="mt-1 break-words font-medium">{releaseCreatorInfo?.email || '-'}</dd></div>
                    <div><dt className="text-muted-foreground">Nomor Telepon Pembuat</dt><dd className="mt-1 break-words font-medium">{releaseCreatorInfo?.phone || '-'}</dd></div>
                  </>}
                </dl>
              </section>
              <section className="space-y-4">
                <div className="flex items-center gap-2"><Users className="h-5 w-5 text-primary" /><h3 className="font-semibold">Kredit dan Metadata Track</h3></div>
                {tracks.length === 0 ? <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">Belum ada track.</div> : tracks.map((track, index) => {
                  const contributors = getContributors(track.contributors);
                  return <article key={track.id} className="space-y-4 rounded-lg border p-4">
                    <div><p className="text-xs font-medium text-primary">Track {index + 1}</p><h4 className="font-semibold">{track.title}</h4></div>
                    <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
                      {[["ISRC", track.isrc || "-"], ["Artist", track.artist_name || "-"], ["Composer", track.composer || "-"], ["Penulis Lirik", track.lyricist || "-"], ["Genre", track.genre || "-"], ["Durasi", track.duration ? formatTime(track.duration) : "-"], ["Lirik Eksplisit", track.explicit_lyrics ? "Ya" : "Tidak"]].map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-words font-medium">{value}</dd></div>)}
                    </dl>
                    {contributors.length > 0 && <div><p className="mb-2 text-sm font-medium">Contributor Tambahan</p><div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{contributors.map((contributor, contributorIndex) => <div key={track.id + '-' + contributorIndex} className="rounded-md bg-muted/50 px-3 py-2 text-sm"><p className="font-medium">{contributor.name}</p><p className="text-xs text-muted-foreground">{contributor.type} · {contributor.role}</p></div>)}</div></div>}
                    <div><p className="mb-2 text-sm font-medium">Lirik</p><div className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-sm text-muted-foreground">{track.lyrics || "Lirik belum diisi."}</div></div>
                  </article>;
                })}
              </section>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </DashboardLayout>
  );
}


