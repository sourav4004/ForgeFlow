import type { Metadata } from 'next';
import { AuthProvider } from '../lib/auth-context';
import { WorkspaceProvider } from '../lib/workspace-context';
import './globals.css';

export const metadata: Metadata = {
  title: 'ForgeFlow · Research assistant',
  description:
    'Ask questions across your workspace documents and inspect the passages behind each answer.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>
        <AuthProvider>
          <WorkspaceProvider>{children}</WorkspaceProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
