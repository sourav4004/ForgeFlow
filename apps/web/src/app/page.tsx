'use client';

import Link from 'next/link';
import { useAuth } from '../lib/auth-context';

export default function HomePage() {
  const { status, user } = useAuth();

  return (
    <main className="ff-auth-page">
      <div
        className="ff-card"
        style={{
          maxWidth: '680px',
          width: '100%',
          padding: '2.25rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '1.25rem',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '1rem',
            flexWrap: 'wrap',
          }}
        >
          <span className="ff-badge" data-tone="accent">
            Phase 3C Console
          </span>
          <span style={{ fontSize: '0.8rem', color: 'var(--ff-text-muted)' }}>
            Immutable DAG Versioning &bull; Transactional Outbox
          </span>
        </div>

        <div>
          <h1 style={{ fontSize: '2rem', fontWeight: 700, letterSpacing: '-0.025em' }}>
            FlowForge AI
          </h1>
          <p style={{ marginTop: '0.5rem', color: 'var(--ff-text-secondary)', fontSize: '1rem' }}>
            Tenant-isolated workflow orchestration for structured DAG authoring, publish-readiness
            verification, immutable workflow snapshots, and reliable execution requests.
          </p>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: '0.75rem',
          }}
        >
          <div className="ff-card ff-card-compact" style={{ background: 'var(--ff-bg-subtle)' }}>
            <strong style={{ display: 'block', fontSize: '0.85rem' }}>Draft & Visual DAG</strong>
            <span style={{ fontSize: '0.8rem', color: 'var(--ff-text-secondary)' }}>
              Author INPUT, TRANSFORM, and OUTPUT nodes validated against shared Zod contracts.
            </span>
          </div>
          <div className="ff-card ff-card-compact" style={{ background: 'var(--ff-bg-subtle)' }}>
            <strong style={{ display: 'block', fontSize: '0.85rem' }}>Immutable Publishing</strong>
            <span style={{ fontSize: '0.8rem', color: 'var(--ff-text-secondary)' }}>
              Static DAG readiness checks lock verified graphs into versioned PostgreSQL snapshots.
            </span>
          </div>
          <div className="ff-card ff-card-compact" style={{ background: 'var(--ff-bg-subtle)' }}>
            <strong style={{ display: 'block', fontSize: '0.85rem' }}>Idempotent Executions</strong>
            <span style={{ fontSize: '0.8rem', color: 'var(--ff-text-secondary)' }}>
              Submit execution requests cleanly with client idempotency keys and audit timelines.
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
          {status === 'authenticated' && user ? (
            <>
              <Link href="/app" className="ff-btn ff-btn-primary">
                Open Workspace Console
              </Link>
              <span style={{ fontSize: '0.85rem', color: 'var(--ff-text-secondary)' }}>
                Signed in as {user.email}
              </span>
            </>
          ) : status === 'loading' ? (
            <span style={{ fontSize: '0.85rem', color: 'var(--ff-text-secondary)' }}>
              Checking active session...
            </span>
          ) : (
            <>
              <Link href="/login" className="ff-btn ff-btn-primary">
                Sign in
              </Link>
              <Link href="/register" className="ff-btn">
                Create account
              </Link>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
