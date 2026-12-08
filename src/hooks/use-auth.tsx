// src/hooks/use-auth.tsx
'use client';

import { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { supabase } from '@/lib/supabase-client';
import type { User, Session } from '@supabase/supabase-js';
import { loggers } from '@/lib/logger';
import { useRouter } from 'next/navigation';
import { useToast } from './use-toast';

export type UserRole = "admin" | "equipe_saude" | "assistente" | "paciente" | "pendente";

export interface UserProfile {
  id: string;
  email: string | null;
  display_name: string | null;
  photo_url: string | null;
  role: UserRole;
  phone?: string;
  privacy_consent_at?: string | null;
  whatsapp_consent_at?: string | null;
  ai_consent_at?: string | null;
  consent_version?: string | null;
  consent_source?: string | null;
}

export interface SignUpMetadata {
  displayName?: string;
  role: UserRole;
  phone?: string;
  privacyConsentAccepted?: boolean;
  whatsappConsentAccepted?: boolean;
  aiConsentAccepted?: boolean;
  consentVersion?: string;
  consentSource?: string;
}

export interface AuthContextType {
  user: User | null;
  profile: UserProfile | null;
  session: Session | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, metadata: SignUpMetadata) => Promise<void>;
  signOut: () => Promise<void>;
  signInWithGoogle: (metadata?: Partial<SignUpMetadata>) => Promise<void>;
  triggerPatientsUpdate: () => void;
  patientsUpdateCount: number;
}

const AuthContext = createContext<AuthContextType>({} as AuthContextType);

const patientInviteLifetime = 48 * 60 * 60 * 1000;

function patientInviteKey(email: string) {
  return `pendingPatientInvite:${email.trim().toLowerCase()}`;
}

async function consumePendingPatientInvite(email: string) {
  try {
    const key = patientInviteKey(email);
    const saved = localStorage.getItem(key);
    if (!saved) return;

    const { token, expiresAt } = JSON.parse(saved) as { token?: string; expiresAt?: number };
    if (!token || !expiresAt || expiresAt <= Date.now()) {
      localStorage.removeItem(key);
      return;
    }

    const response = await fetch('/api/onboarding/consume-invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if ((response.ok || response.status === 400) && localStorage.getItem(key) === saved) {
      localStorage.removeItem(key);
      if (sessionStorage.getItem('pendingInvite') === token) sessionStorage.removeItem('pendingInvite');
    }
    if (!response.ok) {
      loggers.auth.warn('Patient invite could not be accepted', { status: response.status });
    }
  } catch {
    loggers.auth.warn('Patient invite redemption interrupted');
  }
}

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSession] = useState<Session | null>();
  const [loadedProfile, setLoadedProfile] = useState<{ userId: string; profile: UserProfile | null } | null>(null);
  const user = session?.user ?? null;
  const userId = user?.id;
  const userEmail = user?.email;
  const accessToken = session?.access_token;
  const profile = userId === loadedProfile?.userId ? loadedProfile?.profile ?? null : null;
  const loading = session === undefined || (!!userId && userId !== loadedProfile?.userId);
  const [patientsUpdateCount, setPatientsUpdateCount] = useState(0);
  const { toast } = useToast();
  const router = useRouter();

  const triggerPatientsUpdate = () => {
    setPatientsUpdateCount(count => count + 1);
  };

  const persistPendingConsent = async (userId: string) => {
    if (typeof window === 'undefined') return;

    const raw = localStorage.getItem('pendingPatientConsent');
    if (!raw) return;

    try {
      const consent = JSON.parse(raw) as {
        privacy_consent_at?: string | null;
        whatsapp_consent_at?: string | null;
        ai_consent_at?: string | null;
        consent_version?: string | null;
        consent_source?: string | null;
      };

      const { error } = await supabase
        .from('profiles')
        .update(consent)
        .eq('id', userId);

      if (error) {
        loggers.auth.warn('Pending consent update failed', { error: error.message });
        return;
      }

      localStorage.removeItem('pendingPatientConsent');
    } catch {
      loggers.auth.warn('Pending consent parse failed');
      localStorage.removeItem('pendingPatientConsent');
    }
  };

  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      if (!nextSession) setLoadedProfile(null);
    });

    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!userId) return;

    let active = true;

    // As chamadas ao Supabase ficam fora do callback de autenticação.
    async function loadProfile(id: string) {
      let nextProfile: UserProfile | null = null;
      try {
        await persistPendingConsent(id);
        const { data, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', id)
          .single();

        if (error) {
          loggers.auth.error('Error fetching profile', error, { userId: id });
        } else if (data) {
          if (data.role === 'paciente' && userEmail) await consumePendingPatientInvite(userEmail);
          nextProfile = {
            id: data.id,
            email: data.email,
            display_name: data.display_name,
            photo_url: data.photo_url,
            role: data.role as UserRole,
            phone: data.phone,
            privacy_consent_at: data.privacy_consent_at,
            whatsapp_consent_at: data.whatsapp_consent_at,
            ai_consent_at: data.ai_consent_at,
            consent_version: data.consent_version,
            consent_source: data.consent_source,
          };
        }
      } catch (error) {
        loggers.auth.error('Unexpected error in fetchProfile', error, { userId: id });
      }
      if (active) setLoadedProfile({ userId: id, profile: nextProfile });
    }

    void loadProfile(userId);
    return () => { active = false; };
  }, [userId, userEmail, accessToken]);

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      throw error;
    }

    toast({
      title: "Login bem-sucedido!",
      description: "Entrando..."
    });

    // O useEffect no AuthProvider detectará a mudança da sessão 
    // e buscará o perfil automaticamente, disparando os redirecionamentos.
  };

  const signUp = async (
    email: string,
    password: string,
    metadata: SignUpMetadata
  ) => {
    const pendingInvite = metadata.role === 'paciente' ? sessionStorage.getItem('pendingInvite') : null;
    const inviteKey = patientInviteKey(email);
    const pendingInviteRecord = pendingInvite
      ? JSON.stringify({ token: pendingInvite, expiresAt: Date.now() + patientInviteLifetime })
      : null;
    if (pendingInviteRecord) localStorage.setItem(inviteKey, pendingInviteRecord);

    const consentAt = (
      metadata.privacyConsentAccepted &&
      metadata.whatsappConsentAccepted &&
      metadata.aiConsentAccepted
    ) ? new Date().toISOString() : null;

    // 1. Criar usuário no Supabase Auth (O Trigger do banco criará o perfil automaticamente)
    const { data: authData, error: authError } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: `${window.location.origin}/dashboard`,
        data: {
          displayName: metadata.displayName || '',
          role: metadata.role,
          phone: metadata.phone || '',
          privacy_consent_at: metadata.privacyConsentAccepted ? consentAt : null,
          whatsapp_consent_at: metadata.whatsappConsentAccepted ? consentAt : null,
          ai_consent_at: metadata.aiConsentAccepted ? consentAt : null,
          consent_version: metadata.consentVersion || null,
          consent_source: metadata.consentSource || null,
        }
      }
    });

    if (authError || !authData.user) {
      if (pendingInviteRecord && localStorage.getItem(inviteKey) === pendingInviteRecord) {
        localStorage.removeItem(inviteKey);
      }
      throw authError ?? new Error('Failed to create user');
    }
    if (pendingInvite && sessionStorage.getItem('pendingInvite') === pendingInvite) {
      sessionStorage.removeItem('pendingInvite');
    }

    if (consentAt && authData.session) {
      const { error: consentError } = await supabase
        .from('profiles')
        .update({
          privacy_consent_at: metadata.privacyConsentAccepted ? consentAt : null,
          whatsapp_consent_at: metadata.whatsappConsentAccepted ? consentAt : null,
          ai_consent_at: metadata.aiConsentAccepted ? consentAt : null,
          consent_version: metadata.consentVersion || null,
          consent_source: metadata.consentSource || null,
        })
        .eq('id', authData.user.id);

      if (consentError) {
        loggers.auth.warn('Consent profile update failed', {
          error: consentError.message,
        });
      }
    }

    // Perfil é criado automaticamente pelo Trigger no banco de dados.
    // O registro de paciente será criado no primeiro acesso ao portal.

    // Verificar se a sessão foi criada (email confirmation desabilitada)
    if (!authData.session) {
      toast({
        title: "Confirme seu email",
        description: "Enviamos um email de confirmação. Por favor, verifique sua caixa de entrada.",
      });
      return;
    }

    toast({
      title: "Cadastro realizado!",
      description: "Bem-vindo ao Cuidar.me!",
    });

    // Redirecionar para o dashboard que é o nosso roteador inteligente de roles
    setTimeout(() => {
      router.replace('/dashboard');
    }, 800);
  };

  const signOut = async () => {
    const { error } = await supabase.auth.signOut();
    if (error) {
      loggers.auth.error('Sign out error', error, { userId: user?.id });
      toast({
        variant: 'destructive',
        title: 'Erro ao Sair',
        description: 'Não foi possível encerrar sua sessão.'
      });
    } else {
      window.location.replace('/paciente');
    }
  };

  const signInWithGoogle = async (metadata?: Partial<SignUpMetadata>) => {
    if (
      typeof window !== 'undefined' &&
      metadata?.privacyConsentAccepted &&
      metadata?.whatsappConsentAccepted &&
      metadata?.aiConsentAccepted
    ) {
      const consentAt = new Date().toISOString();
      localStorage.setItem('pendingPatientConsent', JSON.stringify({
        privacy_consent_at: consentAt,
        whatsapp_consent_at: consentAt,
        ai_consent_at: consentAt,
        consent_version: metadata.consentVersion || null,
        consent_source: metadata.consentSource || 'patient_google_signup_form',
      }));
    }

    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: `${window.location.origin}/dashboard`
      }
    });

    if (error) {
      loggers.auth.error('Google sign in error', error);
      toast({
        variant: 'destructive',
        title: 'Erro ao entrar com Google',
        description: error.message
      });
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        session: session ?? null,
        loading,
        signIn,
        signUp,
        signOut,
        signInWithGoogle,
        triggerPatientsUpdate,
        patientsUpdateCount,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
