import { Injectable, type OnModuleInit } from '@nestjs/common';
import { hash as argon2Hash, type Options, verify as argon2Verify } from '@node-rs/argon2';

// Numeric value 2 corresponds to Argon2id in `@node-rs/argon2` (explicitly referenced via literal
// to satisfy `isolatedModules: true` without touching ambient `const enum` imports).
const ARGON2ID_ALGORITHM_ID = 2 as NonNullable<Options['algorithm']>;

const ARGON2ID_OPTIONS: Options = {
  algorithm: ARGON2ID_ALGORITHM_ID,
  memoryCost: 19456, // 19 MiB (OWASP baseline for Argon2id)
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};

const DUMMY_PASSWORD_INPUT = 'FlowForge-Dummy-Timing-Mitigation-Secret-Check!';

/**
 * Passwords are hashed exclusively with Argon2id via `@node-rs/argon2`.
 * Also supplies a precomputed dummy Argon2id verification path so invalid/missing email lookups
 * incur symmetric CPU verification cost during login attempts.
 */
@Injectable()
export class PasswordHasherService implements OnModuleInit {
  private dummyHashPromise: Promise<string> | null = null;

  public async onModuleInit(): Promise<void> {
    await this.getDummyHash();
  }

  public async hashPassword(plaintext: string): Promise<string> {
    return argon2Hash(plaintext, ARGON2ID_OPTIONS);
  }

  public async verifyPassword(
    storedHash: string | null,
    candidatePassword: string,
  ): Promise<boolean> {
    if (!storedHash || !storedHash.startsWith('$argon2id$')) {
      const dummyHash = await this.getDummyHash();
      await argon2Verify(dummyHash, candidatePassword).catch(() => false);
      return false;
    }

    try {
      return await argon2Verify(storedHash, candidatePassword);
    } catch {
      return false;
    }
  }

  private getDummyHash(): Promise<string> {
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = argon2Hash(DUMMY_PASSWORD_INPUT, ARGON2ID_OPTIONS);
    }
    return this.dummyHashPromise;
  }
}
