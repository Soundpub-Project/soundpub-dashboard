import { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import {
  initKeycloakSilent,
  initKeycloakAndLogin,
  getToken,
  getIdToken,
  keycloakLogout,
  isSsoCallback,
  getSsoCallbackParams,
  consumeStoredPkceState,
  setupTokenRefresh,
  markSsoActive,
  clearSsoActive,
} from '@/lib/keycloak';
import { clearSessionLimit, isSessionExpired } from '@/lib/sessionLimit';

interface SsoAuthContextType {
  ssoLoading: boolean;
  ssoAuthenticated: boolean;
  ssoError: string | null;
  ssoChecking: boolean;
  ssoLinkEmail: string | null;
  cancelSsoLink: () => void;
  triggerSsoLogin: () => void;
  triggerSsoLogout: () => void;
}

const SsoAuthContext = createContext<SsoAuthContextType | undefined>(undefined);
const SSO_PROMPT_NONE_TRIED_KEY = 'Soundpub_iccn_prompt_none_tried';
const SSO_EXCHANGE_KEY = 'Soundpub_iccn_exchange_key';
const SSO_LINK_CONFIRMATION_KEY = 'Soundpub_iccn_link_confirmation';

type IccnLinkConfirmation = { ticket: string; email: string; expiresAt: number };

function isLinkConfirmation(value: unknown): value is IccnLinkConfirmation {
  if (!value || typeof value !== 'object') return false;
  const confirmation = value as Partial<IccnLinkConfirmation>;
  return typeof confirmation.ticket === 'string' && typeof confirmation.email === 'string' &&
    typeof confirmation.expiresAt === 'number' && confirmation.expiresAt > Date.now();
}

function readPendingLink(): IccnLinkConfirmation | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(SSO_LINK_CONFIRMATION_KEY) || 'null');
    return isLinkConfirmation(stored) ? stored : null;
  } catch {
    return null;
  }
}

async function requestIccnExchange(body: Record<string, string | undefined | null>, sessionToken?: string) {
  const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/sso-login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (response.status === 409 && data.code === 'confirmation_required' && isLinkConfirmation(data.confirmation)) {
    return data;
  }
  if (!response.ok) {
    const detail = data.details ? ` (${JSON.stringify(data.details)})` : '';
    throw new Error(`${data.error || 'SSO login failed'}${detail}`);
  }
  return data;
}

export function SsoAuthProvider({ children }: { children: ReactNode }) {
  const [ssoLoading, setSsoLoading] = useState(false);
  const [ssoAuthenticated, setSsoAuthenticated] = useState(false);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [ssoChecking, setSsoChecking] = useState(false);
  const [pendingLink, setPendingLink] = useState(readPendingLink);
  const exchangedRef = useRef(false);
  const confirmingTicketRef = useRef<string | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { refreshProfile, session } = useAuth();
  const refreshProfileRef = useRef(refreshProfile);
  useEffect(() => { refreshProfileRef.current = refreshProfile; }, [refreshProfile]);

  const cancelSsoLink = useCallback(() => {
    sessionStorage.removeItem(SSO_LINK_CONFIRMATION_KEY);
    setPendingLink(null);
    setSsoError(null);
  }, []);

  useEffect(() => {
    if (!pendingLink) return;
    if (!session) {
      const expiry = window.setTimeout(() => {
        cancelSsoLink();
        setSsoError('Konfirmasi sudah kedaluwarsa. Mulai lagi dari Login dengan SSO ICCN.');
      }, pendingLink.expiresAt - Date.now());
      return () => window.clearTimeout(expiry);
    }
    if (isSessionExpired() || confirmingTicketRef.current === pendingLink.ticket) return;

    confirmingTicketRef.current = pendingLink.ticket;
    const confirm = async () => {
      setSsoLoading(true);
      setSsoError(null);
      try {
        if (session.user.email?.toLowerCase() !== pendingLink.email.toLowerCase()) {
          await supabase.auth.signOut({ scope: 'local' });
          confirmingTicketRef.current = null;
          setSsoError('Akun yang dipilih berbeda. Masuk dengan email yang sama dengan akun ICCN.');
          return;
        }
        const result = await requestIccnExchange({
          intent: 'confirm_link',
          link_ticket: pendingLink.ticket,
        }, session.access_token);
        if (result.linked !== true) throw new Error('Penautan ICCN belum terkonfirmasi.');
        await refreshProfileRef.current();
        toast.success('SSO ICCN berhasil ditautkan ke akun SoundPub Anda.');
        cancelSsoLink();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Penautan ICCN gagal.');
        cancelSsoLink();
      } finally {
        setSsoLoading(false);
      }
    };
    void confirm();
  }, [cancelSsoLink, pendingLink, session]);

  const exchangeToken = useCallback(async (payload: { keycloakToken?: string; keycloakIdToken?: string; code?: string; redirectUri?: string; codeVerifier?: string | null }) => {
    try {
      const data = await requestIccnExchange({
        intent: payload.code ? 'login' : undefined,
        keycloak_token: payload.keycloakToken,
        keycloak_id_token: payload.keycloakIdToken,
        code: payload.code,
        redirect_uri: payload.redirectUri,
        code_verifier: payload.codeVerifier,
      });
      if (isLinkConfirmation(data.confirmation)) {
        sessionStorage.setItem(SSO_LINK_CONFIRMATION_KEY, JSON.stringify(data.confirmation));
        setPendingLink(data.confirmation);
        return false;
      }

      const { error } = await supabase.auth.setSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
      });

      if (error) throw error;

      void (supabase as any).rpc('record_auth_audit', { p_action: 'auth.sso_login' });

      setSsoAuthenticated(true);
      exchangedRef.current = true;
      markSsoActive();
      // Clean up both query string AND hash fragment (Keycloak fragment mode)
      window.history.replaceState({}, '', window.location.pathname);
      console.log('SSO: Token exchange success — Supabase session established');
      return true;
    } catch (err) {
      console.error('SSO token exchange error:', err);
      setSsoError(err instanceof Error ? err.message : 'SSO login failed');
      return false;
    }
  }, []);

  // On mount: process callback if URL has code+state, otherwise run silent SSO check.
  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      const isCallback = isSsoCallback();
      if (!isCallback && isSessionExpired()) {
        setSsoLoading(false);
        setSsoChecking(false);
        return;
      }
      if (location.pathname === '/iccn/iframe') return;

      // Guard against React StrictMode double-invocation reusing the same code
      if (exchangedRef.current) return;
      // Don't run silent check if user already has a Supabase session.
      const { data: existingSession } = await supabase.auth.getSession();
      if (cancelled) return;

      if (!isCallback && (existingSession.session || readPendingLink())) {
        // Already logged in via Supabase — skip silent check to avoid duplicate exchange.
        return;
      }

      if (isCallback) {
        setSsoLoading(true);
        console.log('SSO: Callback detected (query or hash) — processing with Keycloak...');
      } else {
        setSsoChecking(true);
      }
      setSsoError(null);

      try {
        if (isCallback) {
          exchangedRef.current = true;
          const callback = getSsoCallbackParams();
          const storedPkce = consumeStoredPkceState(callback.state);

          if (storedPkce?.linkAccountId) {
            window.history.replaceState({}, '', window.location.pathname);
            const session = existingSession.session;
            if (session?.user.id !== storedPkce.linkAccountId || isSessionExpired()) {
              setSsoError('Sesi SoundPub berubah atau berakhir. Masuk kembali lalu ulangi penautan ICCN dari Pengaturan.');
              if (session) toast.error('Akun SoundPub berubah. Masuk ke akun semula untuk menautkan ICCN.');
              return;
            }
            try {
              if (callback.error || !callback.code) {
                throw new Error('Penautan ICCN dibatalkan atau gagal. Coba lagi dari Pengaturan.');
              }
              const result = await requestIccnExchange({
                intent: 'link',
                code: callback.code,
                redirect_uri: storedPkce.redirectUri,
                code_verifier: storedPkce.codeVerifier,
              }, session.access_token);
              if (result.linked !== true) throw new Error('Penautan ICCN belum terkonfirmasi.');
              await refreshProfileRef.current();
              toast.success('SSO ICCN berhasil dihubungkan.');
            } catch (error) {
              toast.error(error instanceof Error ? error.message : 'Penautan ICCN gagal.');
            }
            if (!cancelled) navigate('/dashboard/settings', { replace: true });
            return;
          }

          if (callback.error) {
            if (callback.error === 'login_required') {
              sessionStorage.setItem(SSO_PROMPT_NONE_TRIED_KEY, 'true');
              window.history.replaceState({}, '', window.location.pathname);
              return;
            }
            throw new Error(callback.errorDescription || callback.error);
          }

          if (!callback.code) throw new Error('SSO: Authorization code tidak ditemukan');

          const exchangeKey = `${callback.state || 'no-state'}:${callback.code}`;
          if (sessionStorage.getItem(SSO_EXCHANGE_KEY) === exchangeKey) {
            console.warn('SSO: Authorization code was already processed; clearing stale callback URL');
            window.history.replaceState({}, '', window.location.pathname);
            setSsoError('Sesi SSO sudah diproses. Silakan klik Login via SSO lagi.');
            return;
          }

          console.log('SSO: Callback params parsed, exchanging authorization code...', 'hasPkce:', !!storedPkce?.codeVerifier);
          if (!storedPkce?.codeVerifier) {
            console.warn('SSO: Missing PKCE verifier for callback state; not exchanging stale authorization code');
            window.history.replaceState({}, '', window.location.pathname);
            sessionStorage.removeItem(SSO_PROMPT_NONE_TRIED_KEY);
            setSsoError('Sesi SSO kedaluwarsa. Silakan klik Login via SSO lagi.');
            return;
          }

          sessionStorage.setItem(SSO_EXCHANGE_KEY, exchangeKey);
          window.history.replaceState({}, '', window.location.pathname);

          const ok = await exchangeToken({
            code: callback.code,
            redirectUri: storedPkce.redirectUri,
            codeVerifier: storedPkce.codeVerifier,
          });

          if (ok && !cancelled) {
            if (window.location.pathname === '/' || window.location.pathname === '/auth') {
              navigate('/dashboard', { replace: true });
            }
          }
          return;
        }

        const authenticated = (console.log('SSO: Running silent SSO check on mount...'), await initKeycloakSilent());

        if (cancelled) return;

        if (authenticated) {
          const token = getToken();
          console.log('SSO: Keycloak authenticated, token exists:', !!token);
          if (token) {
            const ok = await exchangeToken({ keycloakToken: token, keycloakIdToken: getIdToken() });
            if (ok) {
              // Set up periodic token refresh; sync Supabase when Keycloak refreshes.
              setupTokenRefresh(async (newToken) => {
                console.log('SSO: Re-exchanging refreshed Keycloak token...');
                await exchangeToken({ keycloakToken: newToken, keycloakIdToken: getIdToken() });
              });
              if (!cancelled) {
                // After a successful callback exchange, send the user into the app.
                const path = window.location.pathname;
                if (path === '/' || path === '/auth') {
                  navigate('/dashboard', { replace: true });
                }
              }
            }
          } else {
            if (isCallback) {
              console.error('SSO: Keycloak authenticated but no token available');
              setSsoError('SSO: Token tidak ditemukan setelah autentikasi');
              window.history.replaceState({}, '', window.location.pathname);
            }
          }
        } else if (isCallback) {
          console.warn('SSO: Keycloak callback returned not authenticated');
          setSsoError('SSO: Autentikasi gagal, silakan coba lagi');
          window.history.replaceState({}, '', window.location.pathname);
        } else {
          console.log('SSO: Silent check — no active ICCN session');
          // Clear stale flag — user is not actually logged in at ICCN.
          // IMPORTANT: do NOT auto-redirect to ICCN login here. User must
          // explicitly click "Login via SSO" to be sent to the SSO page.
          clearSsoActive();
        }
      } catch (err) {
        console.error('SSO mount handler error:', err);
        if (!cancelled) {
          if (isCallback) {
            setSsoError(err instanceof Error ? err.message : 'SSO login failed');
            window.history.replaceState({}, '', window.location.pathname);
          }
        }
      } finally {
        if (!cancelled) {
          setSsoLoading(false);
          setSsoChecking(false);
        }
      }
    };

    run();
    return () => { cancelled = true; };
  }, [exchangeToken, navigate, location.pathname]);

  const triggerSsoLogin = useCallback(async () => {
    clearSessionLimit();
    cancelSsoLink();
    setSsoLoading(true);
    setSsoError(null);
    try {
      console.log('SSO: User triggered SSO login...');
      await initKeycloakAndLogin();
      // If we get here without redirect, something went wrong
    } catch (err) {
      console.error('SSO: triggerSsoLogin error:', err);
      setSsoError('Gagal terhubung ke SSO ICCN. Silakan coba lagi.');
      setSsoLoading(false);
    }
  }, [cancelSsoLink]);

  const triggerSsoLogout = useCallback(async () => {
    cancelSsoLink();
    await supabase.auth.signOut();
    // Bersihkan semua cache data dari React Query sebelum mengalihkan user
    queryClient.clear();
    clearSsoActive();
    keycloakLogout();
  }, [cancelSsoLink, queryClient]);

  return (
    <SsoAuthContext.Provider
      value={{
        ssoLoading,
        ssoAuthenticated,
        ssoError,
        ssoChecking,
        ssoLinkEmail: pendingLink?.email ?? null,
        cancelSsoLink,
        triggerSsoLogin,
        triggerSsoLogout,
      }}
    >
      {children}
    </SsoAuthContext.Provider>
  );
}

const defaultSsoAuth: SsoAuthContextType = {
  ssoLoading: false,
  ssoAuthenticated: false,
  ssoError: null,
  ssoChecking: false,
  ssoLinkEmail: null,
  cancelSsoLink: () => {},
  triggerSsoLogin: () => { console.warn('SSO: triggerSsoLogin called outside SsoAuthProvider'); },
  triggerSsoLogout: () => { console.warn('SSO: triggerSsoLogout called outside SsoAuthProvider'); },
};

export function useSsoAuth() {
  const context = useContext(SsoAuthContext);
  return context ?? defaultSsoAuth;
}
