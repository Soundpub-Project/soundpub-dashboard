import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface PendingFactor {
  id: string;
  qrCode: string;
}

export function AdminMfaSettings() {
  const [factorId, setFactorId] = useState<string>();
  const [pending, setPending] = useState<PendingFactor>();
  const [verifiedSession, setVerifiedSession] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    setBusy(true);
    setError('');
    try {
      const [factors, assurance] = await Promise.all([
        supabase.auth.mfa.listFactors(),
        supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
      ]);
      if (factors.error || assurance.error) throw factors.error || assurance.error;
      setFactorId(factors.data.totp.find(factor => factor.status === 'verified')?.id);
      setVerifiedSession(assurance.data.currentLevel === 'aal2');
      setLoaded(true);
    } catch {
      setError('Status autentikasi dua faktor belum bisa dimuat.');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const enroll = async () => {
    setBusy(true);
    setError('');
    try {
      const { data, error: enrollmentError } = await supabase.auth.mfa.enroll({ factorType: 'totp', issuer: 'SoundPub' });
      if (enrollmentError) throw enrollmentError;
      setPending({ id: data.id, qrCode: data.totp.qr_code });
    } catch {
      setError('Authenticator belum bisa ditambahkan. Coba lagi.');
    } finally {
      setBusy(false);
    }
  };

  const verify = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const selected = pending?.id ?? factorId;
    if (!selected || busy || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError('');
    try {
      const { error: verificationError } = await supabase.auth.mfa.challengeAndVerify({ factorId: selected, code });
      if (verificationError) throw verificationError;
      setFactorId(selected);
      setPending(undefined);
      setVerifiedSession(true);
      setCode('');
    } catch {
      setError('Kode gagal diverifikasi. Coba kode terbaru dari authenticator.');
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!pending || busy) return;
    setBusy(true);
    setError('');
    try {
      const { error: cancellationError } = await supabase.auth.mfa.unenroll({ factorId: pending.id });
      if (cancellationError) throw cancellationError;
      setPending(undefined);
      setCode('');
    } catch {
      setError('Pendaftaran authenticator belum bisa dibatalkan.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="bg-card/50 border-border/50">
      <CardHeader>
        <CardTitle>Autentikasi Dua Faktor</CardTitle>
        <CardDescription>Gunakan kode authenticator untuk mengamankan pengelolaan akun dan role.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!loaded && <Button variant="outline" disabled={busy} onClick={() => void load()}>{busy ? 'Memuat…' : 'Muat ulang'}</Button>}
        {loaded && !factorId && !pending && <Button disabled={busy} onClick={() => void enroll()}>Tambahkan Authenticator</Button>}
        {loaded && factorId && verifiedSession && <p className="text-sm">MFA aktif. Sesi ini sudah terverifikasi.</p>}
        {pending && <img className="h-44 w-44 rounded bg-white" src={pending.qrCode} alt="Kode QR untuk dipindai melalui aplikasi authenticator" />}
        {(pending || (factorId && !verifiedSession)) && (
          <form className="space-y-3" onSubmit={verify}>
            <Label htmlFor="admin-mfa-code">Kode 6 digit dari authenticator</Label>
            <Input id="admin-mfa-code" className="max-w-44" value={code} autoComplete="one-time-code" inputMode="numeric" maxLength={6} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy || code.length !== 6}>Verifikasi</Button>
              {pending && <Button type="button" variant="outline" disabled={busy} onClick={() => void cancel()}>Batal</Button>}
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
