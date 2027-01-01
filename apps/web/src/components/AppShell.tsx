'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../lib/auth-context';
import { useWorkspace } from '../lib/workspace-context';
import { LoadingState, StatusBadge } from './ui';

const NAV_ITEMS = [
  { href: '/app/research', label: 'Research assistant', matchExact: true },
  { href: '/app', label: 'Overview', matchExact: true },
  { href: '/app/workflows', label: 'Workflows', matchExact: false },
  { href: '/app/documents', label: 'Documents', matchExact: false },
  { href: '/app/executions', label: 'Executions', matchExact: false },
  { href: '/app/workspaces', label: 'Workspaces', matchExact: false },
] as const;

export function AppShell({ children }: { readonly children: ReactNode }) {
  const pathname = usePathname() ?? '/app';
  const router = useRouter();
  const { status, user, signOut } = useAuth();
  const {
    workspaces,
    selectedWorkspaceId,
    activeWorkspace,
    selectWorkspace,
    loading: workspacesLoading,
  } = useWorkspace();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (status === 'unauthenticated') {
      const target = pathname.startsWith('/app')
        ? `/login?next=${encodeURIComponent(pathname)}`
        : '/login';
      router.replace(target);
    }
  }, [status, pathname, router]);

  if (status === 'loading') {
    return (
      <main className="ff-auth-page">
        <div style={{ width: '100%', maxWidth: '420px' }}>
          <LoadingState message="Restoring authenticated session..." />
        </div>
      </main>
    );
  }

  if (status === 'unauthenticated' || !user) {
    return (
      <main className="ff-auth-page">
        <div style={{ width: '100%', maxWidth: '420px' }}>
          <LoadingState message="Redirecting to sign in..." />
        </div>
      </main>
    );
  }

  // Research has its own conversation sidebar within the same authentication boundary.
  if (pathname === '/app/research') return children;

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await signOut();
      router.replace('/login');
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className={pathname === '/app/documents' ? 'ff-shell ff-library' : 'ff-shell'}>
      {mobileNavOpen ? (
        <div
          className="ff-mobile-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      ) : null}

      <aside className="ff-sidebar" data-mobile-open={mobileNavOpen ? 'true' : 'false'}>
        <div className="ff-brand">
          <div className="ff-brand-mark" aria-hidden="true">
            FF
          </div>
          <div>
            <span className="ff-brand-title">ForgeFlow</span>
            <span className="ff-brand-subtitle">Workspace console</span>
          </div>
        </div>

        <nav className="ff-nav" aria-label="Primary Navigation">
          {NAV_ITEMS.map((item) => {
            const isActive = item.matchExact
              ? pathname === item.href
              : pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.href}
                className="ff-nav-link"
                data-active={isActive ? 'true' : 'false'}
                onClick={() => setMobileNavOpen(false)}
              >
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="ff-sidebar-footer">
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
            <span style={{ fontSize: '0.8rem', fontWeight: 600 }}>
              {user.name ?? 'Authenticated User'}
            </span>
            <span
              style={{
                fontSize: '0.75rem',
                color: 'var(--ff-text-secondary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {user.email}
            </span>
          </div>

          <button
            type="button"
            className="ff-btn ff-btn-sm"
            onClick={() => {
              void handleLogout();
            }}
            disabled={loggingOut}
          >
            {loggingOut ? 'Signing out...' : 'Sign out'}
          </button>
        </div>
      </aside>

      <div className="ff-main-column">
        <header className="ff-topbar">
          <div className="ff-topbar-left">
            <button
              type="button"
              className="ff-btn ff-btn-sm ff-mobile-menu-btn"
              onClick={() => setMobileNavOpen((prev) => !prev)}
              aria-label="Toggle navigation menu"
              aria-expanded={mobileNavOpen}
            >
              Menu
            </button>

            <label
              htmlFor="active-workspace-select"
              style={{ fontSize: '0.8rem', color: 'var(--ff-text-secondary)', fontWeight: 550 }}
            >
              Workspace
            </label>
            <select
              id="active-workspace-select"
              aria-label="Active workspace"
              className="ff-select"
              style={{ width: 'auto', minWidth: 0, maxWidth: '280px' }}
              value={selectedWorkspaceId ?? ''}
              disabled={workspacesLoading || workspaces.length === 0}
              onChange={(e) => selectWorkspace(e.target.value)}
            >
              {workspaces.length === 0 ? (
                <option value="">
                  {workspacesLoading ? 'Loading workspaces...' : 'No workspaces'}
                </option>
              ) : (
                workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name} ({ws.role})
                  </option>
                ))
              )}
            </select>
            {activeWorkspace ? <StatusBadge label={activeWorkspace.role} /> : null}
          </div>

          <div className="ff-topbar-right">
            <Link href="/app/workspaces" className="ff-btn ff-btn-sm">
              + Workspace
            </Link>
          </div>
        </header>

        <main className="ff-main-content">{children}</main>
      </div>
    </div>
  );
}
