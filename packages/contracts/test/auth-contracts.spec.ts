import { describe, expect, it } from 'vitest';
import {
  AUTH_PASSWORD_MIN_LENGTH,
  LoginRequestSchema,
  NormalizedEmailSchema,
  normalizeAuthEmail,
  PasswordPolicySchema,
  RegisterRequestSchema,
} from '../src/index.js';

describe('@flowforge/contracts - Auth Contracts', () => {
  it('normalizes email addresses consistently across registration and login', () => {
    expect(normalizeAuthEmail('  Alice.Smith@Example.COM ')).toBe('alice.smith@example.com');
    expect(NormalizedEmailSchema.parse('  Alice.Smith@Example.COM  ')).toBe(
      'alice.smith@example.com',
    );
    expect(LoginRequestSchema.parse({ email: '  USER@Domain.IO ', password: 'x' }).email).toBe(
      'user@domain.io',
    );
  });

  it('rejects malformed, overly long, or control-character emails', () => {
    expect(NormalizedEmailSchema.safeParse('not-an-email').success).toBe(false);
    expect(NormalizedEmailSchema.safeParse('').success).toBe(false);
    expect(NormalizedEmailSchema.safeParse('a@b.c\n').success).toBe(false);
    expect(NormalizedEmailSchema.safeParse(`${'a'.repeat(245)}@example.com`).success).toBe(false);
  });

  it('enforces the documented password policy on registration while rejecting weak passwords', () => {
    expect(PasswordPolicySchema.safeParse('ValidPassw0rd!').success).toBe(true);
    expect(PasswordPolicySchema.safeParse('A'.repeat(AUTH_PASSWORD_MIN_LENGTH - 1)).success).toBe(
      false,
    );
    expect(PasswordPolicySchema.safeParse('alllowercase123!').success).toBe(false);
    expect(PasswordPolicySchema.safeParse('ALLUPPERCASE123!').success).toBe(false);
    expect(PasswordPolicySchema.safeParse('OnlyLettersNoNums').success).toBe(false);
    expect(PasswordPolicySchema.safeParse('ValidPass1!\u0000').success).toBe(false);
    expect(PasswordPolicySchema.safeParse(`${'Aa1!'.repeat(33)}`).success).toBe(false);
  });

  it('rejects unexpected injected actor or workspace identity properties on registration and login', () => {
    const regResult = RegisterRequestSchema.safeParse({
      email: 'alice@example.com',
      password: 'ValidPassw0rd!',
      actorUserId: 'spoofed-id',
    });
    expect(regResult.success).toBe(false);

    const loginResult = LoginRequestSchema.safeParse({
      email: 'alice@example.com',
      password: 'ValidPassw0rd!',
      role: 'OWNER',
    });
    expect(loginResult.success).toBe(false);
  });
});
