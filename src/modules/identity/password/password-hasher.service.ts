import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import {
  randomBytes,
  scrypt,
  timingSafeEqual,
  type BinaryLike,
  type ScryptOptions,
} from 'node:crypto';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  type PasswordHasherConfig,
  type ScryptParameters,
  DEFAULT_PASSWORD_HASHER_CONFIG,
} from './password.types.js';

function runScrypt(
  password: BinaryLike,
  salt: BinaryLike,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        return reject(err);
      }
      resolve(derivedKey);
    });
  });
}

@Injectable()
export class PasswordHasherService {
  private readonly logger = new Logger(PasswordHasherService.name);
  private readonly config: PasswordHasherConfig;
  private activeCount = 0;
  private queue: Array<{
    task: () => Promise<void>;
    reject: (err: any) => void;
    timer: NodeJS.Timeout;
  }> = [];

  // Precomputed dummy hash for constant-time authentication floors (anti-enumeration)
  private dummyHash: string =
    '$scrypt$N=16384,r=8,p=1$7465737473616c743132333435363738$d41d8cd98f00b204e9800998ecf8427e941d8cd98f00b204e9800998ecf8427e941d8cd98f00b204e9800998ecf8427e941d8cd98f00b204e9800998ecf8427e';

  constructor(
    @Optional()
    @Inject('PASSWORD_HASHER_CONFIG')
    customConfig?: Partial<PasswordHasherConfig>,
  ) {
    this.config = {
      ...DEFAULT_PASSWORD_HASHER_CONFIG,
      ...customConfig,
    };
  }

  /**
   * Hashes a plaintext password using scrypt within the bounded concurrency governor.
   */
  async hashPassword(password: string): Promise<string> {
    this.validatePasswordLength(password);
    return this.executeWithGovernor(async () => {
      return this.computeScryptHash(password, this.config.scryptParams);
    });
  }

  /**
   * Verifies a plaintext password against a modular scrypt hash string in constant time.
   */
  async verifyPassword(password: string, storedHash: string): Promise<boolean> {
    if (!password || !storedHash) {
      return false;
    }
    this.validatePasswordLength(password);

    return this.executeWithGovernor(async () => {
      return this.verifyScryptHash(password, storedHash);
    });
  }

  /**
   * Performs a dummy password verification floor against a realistic scrypt hash.
   *
   * Used when an account is not found during login to ensure uniform response timing
   * and thwart account enumeration side-channel analysis.
   */
  async verifyDummyPassword(password: string): Promise<boolean> {
    const validPassword =
      password.length >= this.config.minPasswordLength &&
      password.length <= this.config.maxPasswordLength
        ? password
        : 'fallback-dummy-password-1234';

    await this.executeWithGovernor(async () => {
      await this.verifyScryptHash(validPassword, this.dummyHash);
    }).catch(() => {
      // Swallowed intentionally for uniform timing floor
    });

    return false;
  }

  /**
   * Returns current governor stats for observability and diagnostics.
   */
  getGovernorStats() {
    return {
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      maxConcurrent: this.config.maxConcurrentHashes,
      maxQueueLength: this.config.maxQueueLength,
    };
  }

  private validatePasswordLength(password: string): void {
    if (
      password.length < this.config.minPasswordLength ||
      password.length > this.config.maxPasswordLength
    ) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Password length must be between ${this.config.minPasswordLength} and ${this.config.maxPasswordLength} characters.`,
      });
    }
  }

  /**
   * Executes a heavy scrypt operation under the bounded concurrency governor.
   *
   * Sheds excess load immediately with CAPACITY_LIMIT (retryable) if queue is full,
   * protecting the 1 GB host RAM budget against parallel hash flooding.
   */
  private async executeWithGovernor<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.activeCount < this.config.maxConcurrentHashes) {
      this.activeCount++;
      try {
        return await operation();
      } finally {
        this.activeCount--;
        this.processNextInQueue();
      }
    }

    if (this.queue.length >= this.config.maxQueueLength) {
      this.logger.warn(
        `Password hashing queue saturated (${this.queue.length} >= ${this.config.maxQueueLength}). Shedding load.`,
      );
      throw new DomainException('CAPACITY_LIMIT', {
        message: 'Authentication service is busy. Please try again shortly.',
      });
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((item) => item.timer === timer);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        reject(
          new DomainException('CAPACITY_LIMIT', {
            message: 'Password hashing request timed out in queue.',
          }),
        );
      }, this.config.queueTimeoutMs);

      this.queue.push({
        task: async () => {
          clearTimeout(timer);
          try {
            const res = await operation();
            resolve(res);
          } catch (err) {
            reject(err);
          }
        },
        reject,
        timer,
      });
    });
  }

  private processNextInQueue(): void {
    if (
      this.queue.length > 0 &&
      this.activeCount < this.config.maxConcurrentHashes
    ) {
      const next = this.queue.shift();
      if (next) {
        this.activeCount++;
        void next.task().finally(() => {
          this.activeCount--;
          this.processNextInQueue();
        });
      }
    }
  }

  private async computeScryptHash(
    password: string,
    params: ScryptParameters,
  ): Promise<string> {
    const salt = randomBytes(16);
    const derivedKey = await runScrypt(password, salt, params.keyLength, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: 64 * 1024 * 1024,
    });

    return `$scrypt$N=${params.N},r=${params.r},p=${params.p}$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
  }

  private async verifyScryptHash(
    password: string,
    storedHash: string,
  ): Promise<boolean> {
    const parts = storedHash.split('$').filter(Boolean);
    if (parts.length !== 4 || parts[0] !== 'scrypt') {
      return false;
    }

    const [, paramStr, saltHex, hashHex] = parts;
    if (!paramStr || !saltHex || !hashHex) {
      return false;
    }

    const nMatch = /N=(\d+)/.exec(paramStr);
    const rMatch = /r=(\d+)/.exec(paramStr);
    const pMatch = /p=(\d+)/.exec(paramStr);

    if (
      !nMatch ||
      !rMatch ||
      !pMatch ||
      !nMatch[1] ||
      !rMatch[1] ||
      !pMatch[1]
    ) {
      return false;
    }

    const N = parseInt(nMatch[1], 10);
    const r = parseInt(rMatch[1], 10);
    const p = parseInt(pMatch[1], 10);

    const salt = Buffer.from(saltHex, 'hex');
    const expectedHash = Buffer.from(hashHex, 'hex');

    try {
      const actualHash = await runScrypt(password, salt, expectedHash.length, {
        N,
        r,
        p,
        maxmem: 64 * 1024 * 1024,
      });

      if (actualHash.length !== expectedHash.length) {
        return false;
      }

      return timingSafeEqual(actualHash, expectedHash);
    } catch {
      return false;
    }
  }
}
