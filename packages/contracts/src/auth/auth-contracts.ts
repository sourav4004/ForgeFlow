import { z } from 'zod';

export const AUTH_EMAIL_MAX_LENGTH = 254;
export const AUTH_PASSWORD_MIN_LENGTH = 12;
export const AUTH_PASSWORD_MAX_LENGTH = 128;
export const AUTH_NAME_MAX_LENGTH = 100;

export const AUTH_PASSWORD_POLICY_DESCRIPTION =
  'Password must be 12-128 characters, contain no ASCII control characters, and include at least one uppercase letter, one lowercase letter, and one number or symbol.';

function containsControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Canonical email normalization shared across registration and login.
 */
export function normalizeAuthEmail(email: string): string {
  return email.trim().toLowerCase();
}

export const NormalizedEmailSchema = z
  .string()
  .refine((value) => !containsControlCharacters(value), {
    message: 'Email must not contain control characters.',
  })
  .transform((value) => normalizeAuthEmail(value))
  .pipe(
    z
      .string()
      .min(1, 'Email is required.')
      .max(AUTH_EMAIL_MAX_LENGTH, `Email must not exceed ${AUTH_EMAIL_MAX_LENGTH} characters.`)
      .email('Email must be a valid email address.'),
  );

export const PasswordPolicySchema = z
  .string()
  .min(
    AUTH_PASSWORD_MIN_LENGTH,
    `Password must be at least ${AUTH_PASSWORD_MIN_LENGTH} characters.`,
  )
  .max(AUTH_PASSWORD_MAX_LENGTH, `Password must not exceed ${AUTH_PASSWORD_MAX_LENGTH} characters.`)
  .refine((value) => !containsControlCharacters(value), {
    message: 'Password must not contain ASCII control characters.',
  })
  .refine((value) => value.trim().length > 0, {
    message: 'Password cannot be whitespace only.',
  })
  .refine(
    (value) => /[a-z]/.test(value) && /[A-Z]/.test(value) && /(?:[0-9]|[^A-Za-z\s])/.test(value),
    {
      message: AUTH_PASSWORD_POLICY_DESCRIPTION,
    },
  );

export const LoginPasswordSchema = z
  .string()
  .min(1, 'Password is required.')
  .max(AUTH_PASSWORD_MAX_LENGTH, 'Invalid credentials.')
  .refine((value) => !containsControlCharacters(value), {
    message: 'Invalid credentials.',
  });

export const OptionalDisplayNameSchema = z
  .string()
  .refine((value) => !containsControlCharacters(value), {
    message: 'Name must not contain ASCII control characters.',
  })
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(1, 'Name must not be blank when provided.')
      .max(AUTH_NAME_MAX_LENGTH, `Name must not exceed ${AUTH_NAME_MAX_LENGTH} characters.`),
  );

export const RegisterRequestSchema = z
  .object({
    email: NormalizedEmailSchema,
    password: PasswordPolicySchema,
    name: OptionalDisplayNameSchema.optional(),
  })
  .strict();

export type RegisterRequestDto = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z
  .object({
    email: NormalizedEmailSchema,
    password: LoginPasswordSchema,
  })
  .strict();

export type LoginRequestDto = z.infer<typeof LoginRequestSchema>;

export interface AuthUserDto {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly createdAt: string;
}

export interface AuthTokenResponse {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: AuthUserDto;
}

export interface AuthLogoutResponse {
  readonly success: true;
}

export interface AuthenticatedActorDto {
  readonly actorUserId: string;
  readonly email: string;
  readonly name: string | null;
  readonly tokenId: string;
}
