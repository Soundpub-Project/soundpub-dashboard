import { useState, useEffect, useRef, createContext, useContext, ReactNode } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { useQueryClient } from '@tanstack/react-query';
import { clearSessionLimit, getSessionExpiresAt, markSessionExpired } from '@/lib/sessionLimit';
import { toast } from 'sonner';

type AppRole = 'superadmin' | 'admin' | 'label' | 'artist' | 'user' | 'copyright' | 'whitelabel';

interface Profile {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  address: string | null;
  parent_label_id: string | null;
  status: string;
  balance: number;
  logo_url: string | null;
  logo_url_light: string | null;
  logo_url_dark: string | null;
  avatar_url: string | null;
  password_set: boolean | null;
  subscription_status: string | null;
  subscription_upgraded_at: string | null;
  sso_provider: string | null;
  sso_user_id: string | null;
  artist_profile_completed: boolean | null;
  email_verified: boolean | null;
  created_at: string;
  updated_at: string;
}

interface AuthContextType {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  role: AppRole | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string, fullName: string) => Promise<{ error: Error | null; user?: User }>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  isSuperadmin: boolean;
  isAdmin: boolean;
  isLabel: boolean;
  isArtist: boolean;
  isCopyright: boolean;
  isWhitelabel: boolean;
  isSsoUser: boolean;
  isArtistProfileCompleted: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [loading, setLoading] = useState(true);
  const queryClient = useQueryClient();
  const sessionExpiryTimer = useRef<number | null>(null);
  const expiringSession = useRef(false);

  const clearSessionExpiryTimer = () => {
    if (sessionExpiryTimer.current !== null) {
      window.clearTimeout(sessionExpiryTimer.current);
      sessionExpiryTimer.current = null;
    }
  };

  const clearAuthState = () => {
    queryClient.clear();
    setUser(null);
    setSession(null);
    setProfile(null);
    setRole(null);
  };

  useEffect(() => {
    // Set up auth state listener FIRST
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event, session) => {
        setSession(session);
        setUser(session?.user ?? null);
        
        // Defer profile and role fetching
        if (session?.user) {
          setTimeout(() => {
            fetchProfileAndRole(session.user.id);
          }, 0);
        } else {
          clearSessionExpiryTimer();
          if (!expiringSession.current) clearSessionLimit();
          expiringSession.current = false;
          setProfile(null);
          setRole(null);
          setLoading(false);
        }
      }
    );

    // THEN check for existing session
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      
      if (session?.user) {
        fetchProfileAndRole(session.user.id);
      } else {
        setLoading(false);
      }
    });

    return () => {
      clearSessionExpiryTimer();
      subscription.unsubscribe();
    };
  }, []);


  useEffect(() => {
    const expireSession = async () => {
      expiringSession.current = true;
      markSessionExpired();
      await supabase.auth.signOut();
      clearAuthState();
      toast.error('Sesi berakhir setelah 6 jam. Silakan login kembali.');
    };

    const enforceSessionLimit = () => {
      clearSessionExpiryTimer();
      if (!session) return;

      const remainingMs = getSessionExpiresAt(session) - Date.now();
      if (remainingMs <= 0) {
        void expireSession();
        return;
      }

      sessionExpiryTimer.current = window.setTimeout(() => {
        void expireSession();
      }, remainingMs);
    };

    enforceSessionLimit();
    window.addEventListener('focus', enforceSessionLimit);
    document.addEventListener('visibilitychange', enforceSessionLimit);

    return () => {
      clearSessionExpiryTimer();
      window.removeEventListener('focus', enforceSessionLimit);
      document.removeEventListener('visibilitychange', enforceSessionLimit);
    };
  }, [session]);

  const fetchProfileAndRole = async (userId: string) => {
    try {
      // Fetch profile
      const { data: profileData, error: profileError } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .limit(1);

      if (profileError) {
        console.error('Error fetching profile:', profileError);
      } else {
        setProfile(profileData?.[0] ?? null);
      }

      // Fetch role
      const { data: roleData, error: roleError } = await supabase
        .from('user_roles')
        .select('role')
        .eq('user_id', userId)
        .limit(10);

      if (roleError) {
        console.error('Error fetching role:', roleError);
      } else {
        const rolePriority: AppRole[] = ['superadmin', 'admin', 'whitelabel', 'label', 'artist', 'copyright', 'user'];
        const resolvedRole = rolePriority.find((candidate) => roleData?.some(({ role }) => role === candidate));
        setRole(resolvedRole ?? 'user');
      }
    } catch (error) {
      console.error('Error fetching user data:', error);
    } finally {
      setLoading(false);
    }
  };

  const signIn = async (email: string, password: string) => {
    clearSessionLimit();
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (!error) {
      void (supabase as any).rpc('record_auth_audit', { p_action: 'auth.login' });
    }
    return { error: error as Error | null };
  };

  const signUp = async (email: string, password: string, fullName: string) => {
    const redirectUrl = `${window.location.origin}/verify-email`;
    
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: redirectUrl,
        data: {
          full_name: fullName,
          source_app: 'soundpub',
        },
      },
    });


    return { error: error as Error | null, user: data.user || undefined };
  };

  const signOut = async () => {
    if (user) {
      await (supabase as any).rpc('record_auth_audit', { p_action: 'auth.logout' });
    }
    await supabase.auth.signOut();
    // Bersihkan semua cache data dari React Query agar tidak bocor ke user lain saat berganti akun
    queryClient.clear();
    setUser(null);
    setSession(null);
    setProfile(null);
    setRole(null);
  };

  const refreshProfile = async () => {
    if (user) {
      await fetchProfileAndRole(user.id);
    }
  };

  const isSuperadmin = role === 'superadmin';
  const isAdmin = role === 'superadmin' || role === 'admin';
  const isLabel = role === 'label';
  const isArtist = role === 'artist';
  const isCopyright = role === 'copyright';
  const isWhitelabel = role === 'whitelabel';
  const isSsoUser = profile?.sso_provider != null;
  const isArtistProfileCompleted = profile?.artist_profile_completed === true;

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        profile,
        role,
        loading,
        signIn,
        signUp,
        signOut,
        refreshProfile,
        isSuperadmin,
        isAdmin,
        isLabel,
        isArtist,
        isCopyright,
        isWhitelabel,
        isSsoUser,
        isArtistProfileCompleted,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
