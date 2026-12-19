import type { Metadata } from 'next';
import { AuthProvider } from '../lib/auth-context';
import { WorkspaceProvider } from '../lib/workspace-context';
import './globals.css';

export const metadata: Metadata = {
  title: 'FlowForge AI',
  description: 'Visual workflow orchestration platform for reliable AI automation.',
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
