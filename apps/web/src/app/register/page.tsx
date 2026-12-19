'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { AUTH_PASSWORD_POLICY_DESCRIPTION, RegisterRequestSchema } from '@flowforge/contracts';
import { ErrorAlert } from '../../components/ui';
import { useAuth } from '../../lib/auth-context';
import { ApiClientError } from '../../lib/errors';

export default function RegisterPage() {
  const router = useRouter();
  const { status, signUp } = useAuth();

  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (status === 'authenticated') {
      router.replace('/app');
    }
  }, [status, router]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    const payload = name.trim().length > 0 ? { email, name, password } : { email, password };
    const parsed = RegisterRequestSchema.safeParse(payload);
    if (!parsed.success) {
      setError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Please satisfy registration field requirements.',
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
      await signUp(parsed.data);
      router.replace('/app');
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
            Create your account
          </h1>
          <p className="ff-page-subtitle">
            Register an identity to create workspaces and orchestrate workflows.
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
            <label className="ff-label" htmlFor="reg-name">
              Display name (optional)
            </label>
            <input
              id="reg-name"
              name="name"
              type="text"
              autoComplete="name"
              className="ff-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={submitting}
              placeholder="Ada Lovelace"
            />
          </div>

          <div className="ff-field">
            <label className="ff-label" htmlFor="reg-email">
              Email address
            </label>
            <input
              id="reg-email"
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
            <label className="ff-label" htmlFor="reg-password">
              Password
            </label>
            <input
              id="reg-password"
              name="password"
              type="password"
              autoComplete="new-password"
              className="ff-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
              required
            />
            <span className="ff-help">{AUTH_PASSWORD_POLICY_DESCRIPTION}</span>
          </div>

          <button type="submit" className="ff-btn ff-btn-primary" disabled={submitting}>
            {submitting ? 'Creating account...' : 'Create account'}
          </button>
        </form>

        <p style={{ fontSize: '0.85rem', color: 'var(--ff-text-secondary)' }}>
          Already registered?{' '}
          <Link href="/login" style={{ color: 'var(--ff-accent-text)', fontWeight: 550 }}>
            Sign in
          </Link>
        </p>
      </div>
    </main>
  );
}
