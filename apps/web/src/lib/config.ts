const DEFAULT_API_BASE_URL = 'http://localhost:4000/api/v1';

/**
 * Resolves and validates the FlowForge backend API base URL including `/api/v1`.
 */
export function getApiBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
  const candidate = raw && raw.length > 0 ? raw : DEFAULT_API_BASE_URL;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid NEXT_PUBLIC_API_BASE_URL '${candidate}'. Must be an http/https URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported API URL protocol '${parsed.protocol}'. Expected http: or https:.`);
  }

  return candidate.replace(/\/+$/, '');
}
