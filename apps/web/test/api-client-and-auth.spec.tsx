import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthTokenResponse, AuthUserDto } from '@flowforge/contracts';
import { AppShell } from '../src/components/AppShell';
import LoginPage from '../src/app/login/page';
import RegisterPage from '../src/app/register/page';
import { FlowForgeApiClient, type FetchLike } from '../src/lib/api-client';
import { AuthProvider } from '../src/lib/auth-context';
import { normalizeSafeRedirectPath } from '../src/lib/errors';
import { WorkspaceProvider } from '../src/lib/workspace-context';

const mockReplace = vi.fn();
const mockPush = vi.fn();
let mockPathname = '/app';
let mockSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: mockReplace,
    push: mockPush,
  }),
  usePathname: () => mockPathname,
  useSearchParams: () => mockSearchParams,
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const USER_FIXTURE: AuthUserDto = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'ada@flowforge.dev',
  name: 'Ada Lovelace',
  createdAt: '2026-12-10T10:00:00.000Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Phase 3C API Client & Auth Flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockPathname = '/app';
    mockSearchParams = new URLSearchParams();
  });

  it('stores access JWT strictly in memory and coalesces concurrent refreshSession calls', async () => {
    let refreshCallCount = 0;
    let meCallCount = 0;

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/login')) {
        expect(init?.credentials).toBe('include');
        const payload: AuthTokenResponse = {
          accessToken: 'jwt-initial-token',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        };
        return jsonResponse(200, payload);
      }

      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCallCount += 1;
        expect(init?.credentials).toBe('include');
        await new Promise((resolve) => setTimeout(resolve, 15));
        const payload: AuthTokenResponse = {
          accessToken: 'jwt-rotated-token',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        };
        return jsonResponse(200, payload);
      }

      if (url.endsWith('/api/v1/auth/me')) {
        meCallCount += 1;
        const headers = new Headers(init?.headers);
        const auth = headers.get('Authorization');
        if (auth === 'Bearer jwt-initial-token') {
          return jsonResponse(401, {
            statusCode: 401,
            error: 'Unauthorized',
            message: 'Access token expired.',
          });
        }
        expect(auth).toBe('Bearer jwt-rotated-token');
        return jsonResponse(200, USER_FIXTURE);
      }

      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    await client.login({ email: 'ada@flowforge.dev', password: 'StrongPassword!123' });

    expect(client.getAccessToken()).toBe('jwt-initial-token');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    // Two concurrent protected requests both receive 401 and must coalesce onto one /auth/refresh
    const [u1, u2] = await Promise.all([client.getMe(), client.getMe()]);

    expect(u1.email).toBe('ada@flowforge.dev');
    expect(u2.email).toBe('ada@flowforge.dev');
    expect(refreshCallCount).toBe(1);
    expect(meCallCount).toBe(4);
    expect(client.getAccessToken()).toBe('jwt-rotated-token');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('clears local session state cleanly when refresh fails', async () => {
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/login')) {
        return jsonResponse(200, {
          accessToken: 'jwt-short-lived',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse(401, {
          statusCode: 401,
          error: 'Unauthorized',
          message: 'Refresh session expired.',
        });
      }
      return jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'Expired' });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    await client.login({ email: 'ada@flowforge.dev', password: 'StrongPassword!123' });
    expect(client.getAccessToken()).toBe('jwt-short-lived');

    const refreshed = await client.refreshSession();
    expect(refreshed).toBeNull();
    expect(client.getAccessToken()).toBeNull();
    expect(client.getCurrentUser()).toBeNull();
  });

  it('normalizes redirect paths to prevent open redirects', () => {
    expect(normalizeSafeRedirectPath('/app/workflows', '/app')).toBe('/app/workflows');
    expect(normalizeSafeRedirectPath('//evil.example/phish', '/app')).toBe('/app');
    expect(normalizeSafeRedirectPath('https://evil.example', '/app')).toBe('/app');
    expect(normalizeSafeRedirectPath('/\\evil.example', '/app')).toBe('/app');
    expect(normalizeSafeRedirectPath(null, '/app')).toBe('/app');
  });

  it('validates login and registration inputs and handles API responses', async () => {
    const user = userEvent.setup();
    let loggedIn = false;

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'No cookie' });
      }
      if (url.endsWith('/api/v1/auth/login')) {
        const body = JSON.parse(String(init?.body)) as { email: string; password: string };
        if (body.password === 'WrongPassword1!') {
          return jsonResponse(401, {
            statusCode: 401,
            error: 'Unauthorized',
            message: 'Invalid email or password.',
          });
        }
        loggedIn = true;
        return jsonResponse(200, {
          accessToken: 'jwt-after-login',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.endsWith('/api/v1/auth/register')) {
        return jsonResponse(201, {
          accessToken: 'jwt-after-register',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    mockSearchParams = new URLSearchParams('next=/app/workflows');

    const { rerender } = render(
      <AuthProvider client={client}>
        <LoginPage />
      </AuthProvider>,
    );

    await user.type(screen.getByLabelText('Email address'), 'ada@flowforge.dev');
    await user.type(screen.getByLabelText('Password'), 'WrongPassword1!');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Invalid email or password.')).toBeInTheDocument();
    expect(loggedIn).toBe(false);

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'CorrectPassword123!');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/app/workflows');
    });
    expect(loggedIn).toBe(true);

    // Verify RegisterPage rejects weak password before hitting API
    const regClient = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    mockReplace.mockClear();
    rerender(
      <AuthProvider client={regClient}>
        <RegisterPage />
      </AuthProvider>,
    );

    await user.type(screen.getByLabelText('Email address'), 'new@flowforge.dev');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(
      await screen.findByText('Please satisfy registration field requirements.'),
    ).toBeInTheDocument();

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'ValidPassword123!');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/app');
    });
  });

  it('redirects unauthenticated visitors in AppShell and supports sign out', async () => {
    const user = userEvent.setup();
    mockPathname = '/app/executions';

    const unauthClient = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: async () =>
        jsonResponse(401, { statusCode: 401, error: 'Unauthorized', message: 'Missing cookie' }),
    });

    const { rerender } = render(
      <AuthProvider client={unauthClient}>
        <WorkspaceProvider>
          <AppShell>
            <div>Protected Content</div>
          </AppShell>
        </WorkspaceProvider>
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/login?next=%2Fapp%2Fexecutions');
    });
    expect(screen.queryByText('Protected Content')).not.toBeInTheDocument();

    // Authenticated session + Sign Out
    let logoutCalled = false;
    const authFetch = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse(200, {
          accessToken: 'jwt-restored',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.includes('/api/v1/workspaces')) {
        return jsonResponse(200, { items: [], nextCursor: null, hasMore: false });
      }
      if (url.endsWith('/api/v1/auth/logout')) {
        logoutCalled = true;
        return jsonResponse(200, { success: true });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const authClient = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: authFetch,
    });
    mockReplace.mockClear();

    rerender(
      <AuthProvider client={authClient}>
        <WorkspaceProvider>
          <AppShell>
            <div>Protected Content</div>
          </AppShell>
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('Protected Content')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => {
      expect(logoutCalled).toBe(true);
      expect(authClient.getAccessToken()).toBeNull();
      expect(mockReplace).toHaveBeenCalledWith('/login');
    });
  });
});
