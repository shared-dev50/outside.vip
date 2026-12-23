import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { User } from '../types';
import {
  api,
  setActiveCsrfToken,
  setSessionExpiredHandler,
  clearSessionExpiredHandler,
  SessionExpiredHandler,
} from '../lib/api';
import { clearAuthenticatedQueries } from '../lib/queryCache';

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<void>;
  requestLoginOtp?: (email: string) => Promise<{
    message: string;
    cooldownSeconds: number;
    expiresInMinutes: number;
  }>;
  verifyLoginOtp?: (email: string, code: string) => Promise<User>;
  clearSessionState?: () => void;
  register: (data: {
    email: string;
    password: string;
    name: string;
    role?: string;
    organizerDisplayName?: string;
  }) => Promise<void>;
  verifyEmail: (code: string) => Promise<User>;
  resendVerification: () => Promise<{ message: string; cooldownSeconds: number }>;
  refreshUser: () => Promise<User | null>;
  logout: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const queryClient = useContext(QueryClientContext);
  const hasAuthenticatedUserRef = useRef<boolean>(false);

  const refreshUser = useCallback(async (): Promise<User | null> => {
    try {
      const { user: fetchedUser, csrfToken } = await api.auth.me();
      if (csrfToken) {
        setActiveCsrfToken(csrfToken);
      }
      hasAuthenticatedUserRef.current = true;
      setUser((prev) => {
        if (prev && prev.id !== fetchedUser.id) {
          clearAuthenticatedQueries(queryClient);
        }
        return fetchedUser;
      });
      return fetchedUser;
    } catch {
      const wasAuthenticated = hasAuthenticatedUserRef.current;
      hasAuthenticatedUserRef.current = false;
      setActiveCsrfToken(null);
      setUser(null);
      if (wasAuthenticated) {
        clearAuthenticatedQueries(queryClient);
      }
      return null;
    }
  }, [queryClient]);

  useEffect(() => {
    let isMounted = true;

    async function loadUserSession() {
      try {
        const { user: fetchedUser, csrfToken } = await api.auth.me();
        if (!isMounted) return;
        if (csrfToken) {
          setActiveCsrfToken(csrfToken);
        }
        hasAuthenticatedUserRef.current = true;
        setUser(fetchedUser);
      } catch {
        if (!isMounted) return;
        hasAuthenticatedUserRef.current = false;
        setActiveCsrfToken(null);
        setUser(null);
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    }

    loadUserSession();
    return () => {
      isMounted = false;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const data = await api.auth.login({ email, password });
    clearAuthenticatedQueries(queryClient);
    if (data.csrfToken) {
      setActiveCsrfToken(data.csrfToken);
    }
    hasAuthenticatedUserRef.current = true;
    setUser(data.user);
  }, [queryClient]);

  const requestLoginOtp = useCallback(async (email: string) => {
    const data = await api.auth.requestLoginOtp({ email });
    return {
      message: data.message,
      cooldownSeconds: data.cooldownSeconds,
      expiresInMinutes: data.expiresInMinutes,
    };
  }, []);

  const verifyLoginOtp = useCallback(async (email: string, code: string): Promise<User> => {
    const data = await api.auth.verifyLoginOtp({ email, code });
    clearAuthenticatedQueries(queryClient);
    if (data.csrfToken) {
      setActiveCsrfToken(data.csrfToken);
    }
    hasAuthenticatedUserRef.current = true;
    setUser(data.user);
    return data.user;
  }, [queryClient]);

  const clearSessionState = useCallback(() => {
    setActiveCsrfToken(null);
    if (!hasAuthenticatedUserRef.current) {
      return;
    }
    hasAuthenticatedUserRef.current = false;
    setUser(null);
    clearAuthenticatedQueries(queryClient);
  }, [queryClient]);

  useEffect(() => {
    const handler: SessionExpiredHandler = () => {
      clearSessionState();
    };
    setSessionExpiredHandler(handler);
    return () => {
      clearSessionExpiredHandler(handler);
    };
  }, [clearSessionState]);

  const register = useCallback(async (input: {
    email: string;
    password: string;
    name: string;
    role?: string;
    organizerDisplayName?: string;
  }) => {
    const data = await api.auth.register(input);
    clearAuthenticatedQueries(queryClient);
    if (data.csrfToken) {
      setActiveCsrfToken(data.csrfToken);
    }
    hasAuthenticatedUserRef.current = true;
    setUser(data.user);
  }, [queryClient]);

  const verifyEmail = useCallback(async (code: string): Promise<User> => {
    const data = await api.auth.verifyEmail({ code });
    if (data.csrfToken) {
      setActiveCsrfToken(data.csrfToken);
    }
    hasAuthenticatedUserRef.current = true;
    setUser(data.user);
    return data.user;
  }, []);

  const resendVerification = useCallback(async () => {
    const data = await api.auth.resendVerification();
    return {
      message: data.message,
      cooldownSeconds: data.cooldownSeconds,
    };
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.auth.logout();
    } catch {
      // Ensure client state clears even if network is offline
    } finally {
      hasAuthenticatedUserRef.current = false;
      setActiveCsrfToken(null);
      setUser(null);
      clearAuthenticatedQueries(queryClient);
    }
  }, [queryClient]);

  const contextValue = useMemo(
    () => ({
      user,
      isLoading,
      login,
      requestLoginOtp,
      verifyLoginOtp,
      clearSessionState,
      register,
      verifyEmail,
      resendVerification,
      refreshUser,
      logout,
    }),
    [
      user,
      isLoading,
      login,
      requestLoginOtp,
      verifyLoginOtp,
      clearSessionState,
      register,
      verifyEmail,
      resendVerification,
      refreshUser,
      logout,
    ]
  );

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

export function useOptionalAuth(): AuthContextType | undefined {
  return useContext(AuthContext);
}
