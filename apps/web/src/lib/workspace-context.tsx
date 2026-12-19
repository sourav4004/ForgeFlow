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
import type { CreateWorkspaceRequestDto, WorkspaceDto } from '@flowforge/contracts';
import { useAuth } from './auth-context';
import { extractErrorMessage } from './errors';

const SELECTED_WORKSPACE_STORAGE_KEY = 'flowforge.selectedWorkspaceId';

function readStoredWorkspaceId(): string | null {
  try {
    return typeof window !== 'undefined'
      ? window.localStorage.getItem(SELECTED_WORKSPACE_STORAGE_KEY)
      : null;
  } catch {
    return null;
  }
}

function writeStoredWorkspaceId(workspaceId: string | null): void {
  try {
    if (typeof window === 'undefined') {
      return;
    }
    if (workspaceId === null) {
      window.localStorage.removeItem(SELECTED_WORKSPACE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SELECTED_WORKSPACE_STORAGE_KEY, workspaceId);
    }
  } catch {
    // Ignore restricted storage environments cleanly
  }
}

export interface WorkspaceContextValue {
  readonly workspaces: readonly WorkspaceDto[];
  readonly selectedWorkspaceId: string | null;
  readonly activeWorkspace: WorkspaceDto | null;
  readonly canMutate: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly selectWorkspace: (workspaceId: string) => void;
  readonly refreshWorkspaces: () => Promise<void>;
  readonly createWorkspace: (input: CreateWorkspaceRequestDto) => Promise<WorkspaceDto>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { readonly children: ReactNode }) {
  const { apiClient, status } = useAuth();
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceDto[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(() =>
    readStoredWorkspaceId(),
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [refreshTick, setRefreshTick] = useState(0);

  const refreshWorkspaces = useCallback(async () => {
    setRefreshTick((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (status === 'loading') {
      return;
    }

    let active = true;

    if (status === 'unauthenticated') {
      void Promise.resolve().then(() => {
        if (!active) return;
        setWorkspaces([]);
        setSelectedWorkspaceId(null);
        writeStoredWorkspaceId(null);
        setError(null);
        setLoading(false);
      });
      return () => {
        active = false;
      };
    }

    void Promise.resolve()
      .then(() => {
        if (!active) return null;
        setLoading(true);
        setError(null);
        return apiClient.listWorkspaces({ limit: 100 });
      })
      .then((response) => {
        if (!active || !response) return;
        setWorkspaces(response.items);
        setSelectedWorkspaceId((current) => {
          const candidate = current ?? readStoredWorkspaceId();
          const validMatch = response.items.find((ws) => ws.id === candidate);
          const resolved = validMatch?.id ?? response.items[0]?.id ?? null;
          writeStoredWorkspaceId(resolved);
          return resolved;
        });
      })
      .catch((err) => {
        if (active) {
          setError(extractErrorMessage(err, 'Failed to load workspaces.'));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [apiClient, status, refreshTick]);

  const selectWorkspace = useCallback((workspaceId: string) => {
    setSelectedWorkspaceId(workspaceId);
    writeStoredWorkspaceId(workspaceId);
  }, []);

  const createWorkspace = useCallback(
    async (input: CreateWorkspaceRequestDto): Promise<WorkspaceDto> => {
      const created = await apiClient.createWorkspace(input);
      setWorkspaces((prev) => [...prev, created]);
      setSelectedWorkspaceId(created.id);
      writeStoredWorkspaceId(created.id);
      return created;
    },
    [apiClient],
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const canMutate = activeWorkspace?.role === 'OWNER' || activeWorkspace?.role === 'ADMIN';

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      workspaces,
      selectedWorkspaceId: activeWorkspace?.id ?? null,
      activeWorkspace,
      canMutate,
      loading,
      error,
      selectWorkspace,
      refreshWorkspaces,
      createWorkspace,
    }),
    [
      workspaces,
      activeWorkspace,
      canMutate,
      loading,
      error,
      selectWorkspace,
      refreshWorkspaces,
      createWorkspace,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspace must be used inside WorkspaceProvider.');
  }
  return ctx;
}
