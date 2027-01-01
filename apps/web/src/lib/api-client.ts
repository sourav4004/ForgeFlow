import type {
  AgentPassageDto,
  AgentRunDto,
  AgentStepListDto,
  ConversationDetailDto,
  ConversationListDto,
  CreateAgentRunRequestDto,
  AuthLogoutResponse,
  AuthTokenResponse,
  AuthUserDto,
  CreateExecutionRequestDto,
  CreateExecutionResponseDto,
  CreateWorkflowRequestDto,
  CreateWorkspaceRequestDto,
  DocumentDetailDto,
  DocumentListQueryDto,
  DocumentListResponseDto,
  DocumentUploadResponseDto,
  ExecutionDetailDto,
  ExecutionEventListQueryDto,
  ExecutionEventListResponseDto,
  ExecutionListQueryDto,
  ExecutionListResponseDto,
  LoginRequestDto,
  NodeExecutionListQueryDto,
  NodeExecutionListResponseDto,
  PublishWorkflowResponseDto,
  RegisterRequestDto,
  UpdateWorkflowRequestDto,
  WorkflowDetailDto,
  WorkflowListQueryDto,
  WorkflowListResponseDto,
  WorkflowVersionDetailDto,
  WorkflowVersionListQueryDto,
  WorkflowVersionListResponseDto,
  WorkspaceDto,
  WorkspaceListQueryDto,
  WorkspaceListResponseDto,
} from '@flowforge/contracts';
import { getApiBaseUrl } from './config';
import { ApiClientError, type ApiValidationIssue } from './errors';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
}

interface RequestOptions {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly authMode?: 'none' | 'bearer' | 'cookie';
  readonly signal?: AbortSignal;
}

function buildQueryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

function parseIssues(raw: unknown): readonly ApiValidationIssue[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const issues: ApiValidationIssue[] = [];
  for (const item of raw) {
    if (typeof item === 'object' && item !== null) {
      const record = item as { readonly path?: unknown; readonly message?: unknown };
      if (typeof record.message === 'string') {
        const path = Array.isArray(record.path)
          ? record.path.filter(
              (seg): seg is string | number => typeof seg === 'string' || typeof seg === 'number',
            )
          : [];
        issues.push({ path, message: record.message });
      }
    }
  }
  return issues;
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  const fallbackMessage = response.statusText || `HTTP ${response.status} request failed.`;
  try {
    const raw = (await response.json()) as Record<string, unknown>;
    const statusCode = typeof raw['statusCode'] === 'number' ? raw['statusCode'] : response.status;
    const errorName = typeof raw['error'] === 'string' ? raw['error'] : 'Request Error';
    const errorCode =
      typeof raw['code'] === 'string' && raw['code'].length > 0 ? raw['code'] : undefined;
    const message = typeof raw['message'] === 'string' ? raw['message'] : fallbackMessage;
    const issues = parseIssues(raw['issues']);
    return new ApiClientError(statusCode, errorName, message, issues, errorCode);
  } catch {
    return new ApiClientError(response.status, 'Request Error', fallbackMessage);
  }
}

/**
 * Credentialed browser HTTP client for `@flowforge/api` (`/api/v1`).
 *
 * SECURITY MODEL:
 * - Access JWTs live strictly in memory (never written to localStorage/sessionStorage or logged).
 * - HttpOnly refresh cookies flow automatically via `credentials: 'include'`.
 * - Concurrent refreshes and 401 retries coalesce onto one single-flight `refreshSession()` promise
 *   to avoid backend token-family reuse revocation.
 */
export class FlowForgeApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private accessToken: string | null = null;
  private currentUser: AuthUserDto | null = null;
  private inflightRefresh: Promise<AuthTokenResponse | null> | null = null;
  private sessionUpdateListeners = new Set<(tokenResponse: AuthTokenResponse | null) => void>();

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? getApiBaseUrl()).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  public getAccessToken(): string | null {
    return this.accessToken;
  }

  public getCurrentUser(): AuthUserDto | null {
    return this.currentUser;
  }

  public subscribeSessionChange(
    listener: (tokenResponse: AuthTokenResponse | null) => void,
  ): () => void {
    this.sessionUpdateListeners.add(listener);
    return () => {
      this.sessionUpdateListeners.delete(listener);
    };
  }

  public clearLocalSession(): void {
    this.accessToken = null;
    this.currentUser = null;
    this.notifySessionListeners(null);
  }

  /**
   * Restores session on startup if needed, joining any active in-flight refresh
   * and avoiding redundant `/auth/refresh` replays across React StrictMode mounts.
   */
  public async ensureRestoredSession(): Promise<AuthTokenResponse | null> {
    if (this.accessToken !== null && this.currentUser !== null) {
      return {
        accessToken: this.accessToken,
        tokenType: 'Bearer',
        expiresInSeconds: 0,
        user: this.currentUser,
      };
    }
    return this.refreshSession();
  }

  public async register(input: RegisterRequestDto): Promise<AuthTokenResponse> {
    const response = await this.request<AuthTokenResponse>('/auth/register', {
      method: 'POST',
      body: input,
      authMode: 'cookie',
    });
    this.setSession(response);
    return response;
  }

  public async login(input: LoginRequestDto): Promise<AuthTokenResponse> {
    const response = await this.request<AuthTokenResponse>('/auth/login', {
      method: 'POST',
      body: input,
      authMode: 'cookie',
    });
    this.setSession(response);
    return response;
  }

  public refreshSession(): Promise<AuthTokenResponse | null> {
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }

    const promise = this.performRefresh().finally(() => {
      if (this.inflightRefresh === promise) {
        this.inflightRefresh = null;
      }
    });

    this.inflightRefresh = promise;
    return promise;
  }

  public async logout(): Promise<AuthLogoutResponse> {
    try {
      return await this.request<AuthLogoutResponse>('/auth/logout', {
        method: 'POST',
        authMode: 'cookie',
      });
    } finally {
      this.clearLocalSession();
    }
  }

  public async getMe(): Promise<AuthUserDto> {
    const user = await this.request<AuthUserDto>('/auth/me', {
      method: 'GET',
      authMode: 'bearer',
    });
    this.currentUser = user;
    return user;
  }

  public createWorkspace(input: CreateWorkspaceRequestDto): Promise<WorkspaceDto> {
    return this.request<WorkspaceDto>('/workspaces', {
      method: 'POST',
      body: input,
      authMode: 'bearer',
    });
  }

  public listWorkspaces(query: WorkspaceListQueryDto = {}): Promise<WorkspaceListResponseDto> {
    const qs = buildQueryString({ limit: query.limit, cursor: query.cursor });
    return this.request<WorkspaceListResponseDto>(`/workspaces${qs}`, {
      method: 'GET',
      authMode: 'bearer',
    });
  }

  public getWorkspace(workspaceId: string): Promise<WorkspaceDto> {
    return this.request<WorkspaceDto>(`/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: 'GET',
      authMode: 'bearer',
    });
  }

  public createWorkflow(
    workspaceId: string,
    input: CreateWorkflowRequestDto,
  ): Promise<WorkflowDetailDto> {
    return this.request<WorkflowDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows`,
      {
        method: 'POST',
        body: input,
        authMode: 'bearer',
      },
    );
  }

  public listWorkflows(
    workspaceId: string,
    query: WorkflowListQueryDto = {},
  ): Promise<WorkflowListResponseDto> {
    const qs = buildQueryString({ limit: query.limit, cursor: query.cursor });
    return this.request<WorkflowListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows${qs}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public getWorkflow(workspaceId: string, workflowId: string): Promise<WorkflowDetailDto> {
    return this.request<WorkflowDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public updateWorkflow(
    workspaceId: string,
    workflowId: string,
    input: UpdateWorkflowRequestDto,
  ): Promise<WorkflowDetailDto> {
    return this.request<WorkflowDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}`,
      {
        method: 'PATCH',
        body: input,
        authMode: 'bearer',
      },
    );
  }

  public publishWorkflow(
    workspaceId: string,
    workflowId: string,
  ): Promise<PublishWorkflowResponseDto> {
    return this.request<PublishWorkflowResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}/publish`,
      {
        method: 'POST',
        authMode: 'bearer',
      },
    );
  }

  public listWorkflowVersions(
    workspaceId: string,
    workflowId: string,
    query: WorkflowVersionListQueryDto = {},
  ): Promise<WorkflowVersionListResponseDto> {
    const qs = buildQueryString({ limit: query.limit, cursor: query.cursor });
    return this.request<WorkflowVersionListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}/versions${qs}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public getWorkflowVersion(
    workspaceId: string,
    workflowId: string,
    versionId: string,
  ): Promise<WorkflowVersionDetailDto> {
    return this.request<WorkflowVersionDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(versionId)}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public createExecution(
    workspaceId: string,
    workflowId: string,
    idempotencyKey: string,
    input: CreateExecutionRequestDto,
  ): Promise<CreateExecutionResponseDto> {
    return this.request<CreateExecutionResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}/executions`,
      {
        method: 'POST',
        body: input,
        headers: {
          'Idempotency-Key': idempotencyKey,
        },
        authMode: 'bearer',
      },
    );
  }

  public listWorkspaceExecutions(
    workspaceId: string,
    query: ExecutionListQueryDto = {},
  ): Promise<ExecutionListResponseDto> {
    const qs = buildQueryString({
      limit: query.limit,
      cursor: query.cursor,
      workflowId: query.workflowId,
      workflowVersionId: query.workflowVersionId,
      status: query.status,
    });
    return this.request<ExecutionListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/executions${qs}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public listWorkflowExecutions(
    workspaceId: string,
    workflowId: string,
    query: ExecutionListQueryDto = {},
  ): Promise<ExecutionListResponseDto> {
    const qs = buildQueryString({
      limit: query.limit,
      cursor: query.cursor,
      workflowId: query.workflowId,
      workflowVersionId: query.workflowVersionId,
      status: query.status,
    });
    return this.request<ExecutionListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/workflows/${encodeURIComponent(workflowId)}/executions${qs}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public getExecution(workspaceId: string, executionId: string): Promise<ExecutionDetailDto> {
    return this.request<ExecutionDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/executions/${encodeURIComponent(executionId)}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public listExecutionEvents(
    workspaceId: string,
    executionId: string,
    query: ExecutionEventListQueryDto = {},
  ): Promise<ExecutionEventListResponseDto> {
    const qs = buildQueryString({
      limit: query.limit,
      cursor: query.cursor,
      nodeId: query.nodeId,
    });
    return this.request<ExecutionEventListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/executions/${encodeURIComponent(executionId)}/events${qs}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  public listExecutionNodes(
    workspaceId: string,
    executionId: string,
    query: NodeExecutionListQueryDto = {},
  ): Promise<NodeExecutionListResponseDto> {
    const qs = buildQueryString({
      limit: query.limit,
      cursor: query.cursor,
      status: query.status,
    });
    return this.request<NodeExecutionListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/executions/${encodeURIComponent(executionId)}/nodes${qs}`,
      {
        method: 'GET',
        authMode: 'bearer',
      },
    );
  }

  private setSession(response: AuthTokenResponse): void {
    this.accessToken = response.accessToken;
    this.currentUser = response.user;
    this.notifySessionListeners(response);
  }

  private notifySessionListeners(session: AuthTokenResponse | null): void {
    for (const listener of this.sessionUpdateListeners) {
      listener(session);
    }
  }

  private async performRefresh(): Promise<AuthTokenResponse | null> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
        },
      });
    } catch {
      this.clearLocalSession();
      return null;
    }

    if (!response.ok) {
      this.clearLocalSession();
      return null;
    }

    const tokenPayload = (await response.json()) as AuthTokenResponse;
    this.setSession(tokenPayload);
    return tokenPayload;
  }

  public async uploadDocument(
    workspaceId: string,
    file: File,
    displayName?: string,
  ): Promise<DocumentUploadResponseDto> {
    const form = new FormData();
    form.append('file', file);
    if (displayName && displayName.trim().length > 0) {
      form.append('displayName', displayName.trim());
    }
    return this.request<DocumentUploadResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/documents`,
      {
        method: 'POST',
        body: form,
      },
    );
  }

  public async listDocuments(
    workspaceId: string,
    query: Partial<DocumentListQueryDto> = {},
    options?: { readonly signal?: AbortSignal },
  ): Promise<DocumentListResponseDto> {
    const qs = buildQueryString({
      limit: query.limit,
      cursor: query.cursor,
      status: query.status,
    });
    return this.request<DocumentListResponseDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/documents${qs}`,
      {
        method: 'GET',
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    );
  }

  public async getDocument(workspaceId: string, documentId: string): Promise<DocumentDetailDto> {
    return this.request<DocumentDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(documentId)}`,
      { method: 'GET' },
    );
  }

  public listConversations(workspaceId: string, signal: AbortSignal, cursor?: string) {
    const params = buildQueryString({ limit: 30, cursor });
    return this.request<ConversationListDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/conversations${params}`,
      { method: 'GET', signal },
    );
  }

  public getConversation(workspaceId: string, id: string, signal: AbortSignal, cursor?: string) {
    const params = buildQueryString({ limit: 30, cursor });
    return this.request<ConversationDetailDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/conversations/${encodeURIComponent(id)}${params}`,
      { method: 'GET', signal },
    );
  }

  public createAgentRun(
    workspaceId: string,
    key: string,
    body: CreateAgentRunRequestDto,
    signal: AbortSignal,
  ) {
    return this.request<AgentRunDto>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-runs`, {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body,
      signal,
    });
  }

  public getAgentRun(workspaceId: string, id: string, signal: AbortSignal) {
    return this.request<AgentRunDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-runs/${encodeURIComponent(id)}`,
      { method: 'GET', signal },
    );
  }

  public listAgentSteps(workspaceId: string, id: string, signal: AbortSignal) {
    // At most 7 decision turns, 6 tool actions and one final response.
    return this.request<AgentStepListDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-runs/${encodeURIComponent(id)}/steps?limit=100`,
      { method: 'GET', signal },
    );
  }

  public cancelAgentRun(workspaceId: string, id: string, signal: AbortSignal) {
    return this.request<AgentRunDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-runs/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', signal },
    );
  }

  public getAgentPassage(
    workspaceId: string,
    runId: string,
    sourceId: string,
    signal: AbortSignal,
  ) {
    return this.request<AgentPassageDto>(
      `/workspaces/${encodeURIComponent(workspaceId)}/agent-runs/${encodeURIComponent(runId)}/sources/${encodeURIComponent(sourceId)}`,
      { method: 'GET', signal },
    );
  }

  private async request<TOutput>(path: string, options: RequestOptions): Promise<TOutput> {
    const authMode = options.authMode ?? 'bearer';

    if (authMode === 'bearer' && !this.accessToken) {
      const refreshed = await this.refreshSession();
      if (!refreshed) {
        throw new ApiClientError(401, 'Unauthorized', 'Authentication required.');
      }
    }

    const response = await this.sendFetch(path, options);

    if (response.status === 401 && authMode === 'bearer') {
      const refreshed = await this.refreshSession();
      if (!refreshed) {
        throw await parseErrorResponse(response);
      }
      const retryResponse = await this.sendFetch(path, options);
      if (!retryResponse.ok) {
        if (retryResponse.status === 401) {
          this.clearLocalSession();
        }
        throw await parseErrorResponse(retryResponse);
      }
      return (await retryResponse.json()) as TOutput;
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return (await response.json()) as TOutput;
  }

  private async sendFetch(path: string, options: RequestOptions): Promise<Response> {
    const isFormData = options.body instanceof FormData;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.body !== undefined && !isFormData ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
      ...((options.authMode ?? 'bearer') === 'bearer' && this.accessToken
        ? { Authorization: `Bearer ${this.accessToken}` }
        : {}),
    };

    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method,
        credentials: 'include',
        headers,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.body !== undefined
          ? { body: isFormData ? (options.body as FormData) : JSON.stringify(options.body) }
          : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      throw new ApiClientError(
        0,
        'Network Error',
        'Unable to reach the FlowForge API server. Verify it is running and reachable.',
      );
    }
  }
}

export const defaultApiClient = new FlowForgeApiClient();
