export interface AuthUserRecord {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly createdAt: Date;
}

export interface AuthUserCredentialsRecord extends AuthUserRecord {
  readonly passwordHash: string | null;
}

export interface AuthSessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly familyId: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly replacedBySessionId: string | null;
  readonly createdAt: Date;
}

export interface CreateUserWithSessionInput {
  readonly email: string;
  readonly name?: string | null;
  readonly passwordHash: string;
  readonly sessionId: string;
  readonly familyId: string;
  readonly tokenHash: string;
  readonly expiresInMs: number;
}

export interface CreateAuthSessionInput {
  readonly userId: string;
  readonly sessionId: string;
  readonly familyId: string;
  readonly tokenHash: string;
  readonly expiresInMs: number;
}

export interface RotateRefreshSessionInput {
  readonly currentTokenHash: string;
  readonly newSessionId: string;
  readonly newTokenHash: string;
  readonly expiresInMs: number;
}

export type RotateRefreshSessionResult =
  | {
      readonly status: 'rotated';
      readonly user: AuthUserRecord;
      readonly session: AuthSessionRecord;
    }
  | {
      readonly status: 'reused_revoked';
      readonly familyId: string;
    }
  | {
      readonly status: 'expired';
    }
  | {
      readonly status: 'invalid';
    };
