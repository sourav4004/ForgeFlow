'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, type FormEvent } from 'react';
import { LoginRequestSchema } from '@flowforge/contracts';
import { ErrorAlert } from '../../components/ui';
import { useAuth } from '../../lib/auth-context';
import { ApiClientError, normalizeSafeRedirectPath } from '../../lib/errors';

function LoginFormContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { status, signIn } = useAuth();

  const nextPath = normalizeSafeRedirectPath(searchParams?.get('next'), '/app');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (status === 'authenticated') {
      router.replace(nextPath);
    }
  }, [status, nextPath, router]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    const parsed = LoginRequestSchema.safeParse({ email, password });
    if (!parsed.success) {
      setError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Please enter a valid email address and password.',
          parsed.error.issues.map((issue) => ({
            path: issue.path.filter(
              (s): s is string | number => typeof s === 'string' || typeof s === 'number',
            ),
            message: issue.message,
          })),
        ),
      );
      return;
    }

    setSubmitting(true);
    try {
      await signIn(parsed.data);
      router.replace(nextPath);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="ff-auth-page">
      <div className="ff-auth-card">
        <div>
          <Link href="/" style={{ fontSize: '0.8rem', color: 'var(--ff-accent-text)' }}>
            &larr; FlowForge AI
          </Link>
          <h1 className="ff-page-title" style={{ marginTop: '0.5rem' }}>
            Sign in to FlowForge
          </h1>
          <p className="ff-page-subtitle">
            Access your workspaces, workflow definitions, and execution logs.
          </p>
        </div>

        <ErrorAlert error={error} />

        <form
          onSubmit={(e) => {
            void handleSubmit(e);
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}
          noValidate
        >
          <div className="ff-field">
            <label className="ff-label" htmlFor="login-email">
              Email address
            </label>
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              className="ff-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={submitting}
              required
            />
          </div>

          <div className="ff-field">
            <label className="ff-label" htmlFor="login-password">
              Password
            </label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              className="ff-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
              required
            />
          </div>

          <button type="submit" className="ff-btn ff-btn-primary" disabled={submitting}>
            {submitting ? 'Signing in...' : 'Sign in'}
          </button>
        </form>

        <p style={{ fontSize: '0.85rem', color: 'var(--ff-text-secondary)' }}>
          Need an account?{' '}
          <Link href="/register" style={{ color: 'var(--ff-accent-text)', fontWeight: 550 }}>
            Create one
          </Link>
        </p>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <main className="ff-auth-page">
          <div className="ff-auth-card">Loading sign-in form...</div>
        </main>
      }
    >
      <LoginFormContent />
    </Suspense>
  );
}
