'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { AuthUserDto, LoginRequestDto, RegisterRequestDto } from '@flowforge/contracts';
import { defaultApiClient, type FlowForgeApiClient } from './api-client';

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthContextValue {
  readonly apiClient: FlowForgeApiClient;
  readonly status: AuthStatus;
  readonly user: AuthUserDto | null;
  readonly signIn: (input: LoginRequestDto) => Promise<AuthUserDto>;
  readonly signUp: (input: RegisterRequestDto) => Promise<AuthUserDto>;
  readonly signOut: () => Promise<void>;
  readonly restoreSession: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  readonly children: ReactNode;
  readonly client?: FlowForgeApiClient;
}

/**
 * Manages authenticated actor identity in memory and restores sessions on refresh
 * exclusively via the HttpOnly refresh cookie flow.
 */
export function AuthProvider({ children, client = defaultApiClient }: AuthProviderProps) {
  const [status, setStatus] = useState<AuthStatus>(() =>
    client.getCurrentUser() ? 'authenticated' : 'loading',
  );
  const [user, setUser] = useState<AuthUserDto | null>(() => client.getCurrentUser());

  useEffect(() => {
    const unsubscribe = client.subscribeSessionChange((session) => {
      if (session) {
        setUser(session.user);
        setStatus('authenticated');
      } else {
        setUser(null);
        setStatus('unauthenticated');
      }
    });

    let active = true;
    void client.ensureRestoredSession().then((restored) => {
      if (!active) {
        return;
      }
      if (restored) {
        setUser(restored.user);
        setStatus('authenticated');
      } else {
        setUser(null);
        setStatus('unauthenticated');
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [client]);

  const signIn = useCallback(
    async (input: LoginRequestDto): Promise<AuthUserDto> => {
      const response = await client.login(input);
      setUser(response.user);
      setStatus('authenticated');
      return response.user;
    },
    [client],
  );

  const signUp = useCallback(
    async (input: RegisterRequestDto): Promise<AuthUserDto> => {
      const response = await client.register(input);
      setUser(response.user);
      setStatus('authenticated');
      return response.user;
    },
    [client],
  );

  const signOut = useCallback(async (): Promise<void> => {
    await client.logout();
    setUser(null);
    setStatus('unauthenticated');
  }, [client]);

  const restoreSession = useCallback(async (): Promise<boolean> => {
    const restored = await client.refreshSession();
    if (restored) {
      setUser(restored.user);
      setStatus('authenticated');
      return true;
    }
    setUser(null);
    setStatus('unauthenticated');
    return false;
  }, [client]);

  const value = useMemo<AuthContextValue>(
    () => ({
      apiClient: client,
      status,
      user,
      signIn,
      signUp,
      signOut,
      restoreSession,
    }),
    [client, status, user, signIn, signUp, signOut, restoreSession],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider.');
  }
  return ctx;
}
