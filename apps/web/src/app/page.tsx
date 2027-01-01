'use client';

import Link from 'next/link';
import { Bookplate, Mark } from './app/research/visuals';
import { useAuth } from '../lib/auth-context';
import './app/research/research.css';

export default function HomePage() {
  const { status } = useAuth();
  return (
    <main className="rf-home">
      <div className="rf-brand">
        <Mark />
        ForgeFlow
      </div>
      <section>
        <Bookplate />
        <h1>Explore the evidence in your papers.</h1>
        <p>
          Compare methods, examine disagreements and trace answers back to the exact passages in
          your documents.
        </p>
        <nav>
          {status === 'loading' ? (
            <span role="status">Checking your session…</span>
          ) : status === 'authenticated' ? (
            <>
              <Link className="rf-primary" href="/app/research">
                Open research assistant
              </Link>
              <Link href="/app">Workspace console</Link>
            </>
          ) : (
            <>
              <Link className="rf-primary" href="/login">
                Sign in
              </Link>
              <Link href="/register">Create account</Link>
            </>
          )}
        </nav>
      </section>
    </main>
  );
}
