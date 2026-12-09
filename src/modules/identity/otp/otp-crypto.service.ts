import { Injectable } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import type { EncryptedEnvelope, OtpChannel } from './otp.types.js';

@Injectable()
export class OtpCryptoService {
  private readonly encryptionKey: Buffer;
  private readonly otpHmacSecret: string;
  private readonly targetHmacSecret: string;

  constructor() {
    const isProd = process.env.NODE_ENV === 'production';

    // 32-byte (256-bit) encryption key for AES-256-GCM
    const rawEncKey = process.env.OTP_ENCRYPTION_KEY;
    if (!rawEncKey && isProd) {
      throw new Error(
        'Security configuration error: OTP_ENCRYPTION_KEY must be configured in production.',
      );
    }
    const encKeyToUse = rawEncKey || 'default-otp-encryption-key-32b-secret!';
    this.encryptionKey = Buffer.from(
      encKeyToUse.padEnd(32, '0').slice(0, 32),
      'utf-8',
    );

    // Dedicated HMAC secret for OTP code signing
    this.otpHmacSecret =
      process.env.OTP_HMAC_SECRET ||
      process.env.APP_SECRET ||
      'default-otp-hmac-secret-development';
    const rawOtpHmac = process.env.OTP_HMAC_SECRET || process.env.APP_SECRET;
    if (!rawOtpHmac && isProd) {
      throw new Error(
        'Security configuration error: OTP_HMAC_SECRET or APP_SECRET must be configured in production.',
      );
    }
    this.otpHmacSecret = rawOtpHmac || 'default-otp-hmac-secret-development';

    // Dedicated HMAC secret for target identification (zero PII persistence)
    this.targetHmacSecret =
      process.env.TARGET_HMAC_SECRET ||
      process.env.THROTTLE_SECRET ||
      'default-target-hmac-secret-development';
    const rawTargetHmac = process.env.TARGET_HMAC_SECRET || process.env.THROTTLE_SECRET;
    if (!rawTargetHmac && isProd) {
      throw new Error(
        'Security configuration error: TARGET_HMAC_SECRET or THROTTLE_SECRET must be configured in production.',
      );
    }
    this.targetHmacSecret = rawTargetHmac || 'default-target-hmac-secret-development';
  }

  /**
   * Generates a cryptographically secure 6-digit numeric OTP (100000..999999).
   */
  generateNumericCode(): string {
    return randomInt(100000, 1000000).toString();
  }

  /**
   * Computes keyed token hash:
   * HMAC-SHA256(secret, challengeId + ":" + purpose + ":" + generation + ":" + code)
   */
  computeTokenHash(
    challengeId: string,
    purpose: string,
    generation: number,
    code: string,
  ): string {
    const message = `${challengeId}:${purpose}:${generation}:${code}`;
    return createHmac('sha256', this.otpHmacSecret)
      .update(message, 'utf-8')
      .digest('hex');
  }

  /**
   * Constant-time verification of candidate code against stored token hash.
   */
  verifyTokenHash(
    storedTokenHash: string,
    challengeId: string,
    purpose: string,
    generation: number,
    candidateCode: string,
  ): boolean {
    const candidateHash = this.computeTokenHash(
      challengeId,
      purpose,
      generation,
      candidateCode,
    );

    const storedBuf = Buffer.from(storedTokenHash, 'hex');
    const candidateBuf = Buffer.from(candidateHash, 'hex');

    if (storedBuf.length !== candidateBuf.length) {
      return false;
    }

    return timingSafeEqual(storedBuf, candidateBuf);
  }

  /**
   * Computes keyed target hash to prevent persisting cleartext phone/email in verification_challenges.
   */
  computeTargetHash(normalizedTarget: string): string {
    return createHmac('sha256', this.targetHmacSecret)
      .update(normalizedTarget, 'utf-8')
      .digest('hex');
  }

  /**
   * Encrypts plaintext string using AES-256-GCM.
   */
  encrypt(plaintext: string): EncryptedEnvelope {
    const iv = randomBytes(12); // 96-bit recommended IV for GCM
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);

    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf-8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return {
      iv: iv.toString('base64url'),
      authTag: authTag.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
    };
  }

  /**
   * Decrypts AES-256-GCM encrypted envelope.
   */
  decrypt(envelope: EncryptedEnvelope): string {
    const iv = Buffer.from(envelope.iv, 'base64url');
    const authTag = Buffer.from(envelope.authTag, 'base64url');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');

    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);

    return plaintext.toString('utf-8');
  }

  /**
   * Encrypts plaintext string directly into a compact BYTEA Buffer:
   * Format: [12-byte IV][16-byte AuthTag][Ciphertext]
   */
  encryptToBytea(plaintext: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);

    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf-8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return Buffer.concat([iv, authTag, ciphertext]);
  }

  /**
   * Decrypts compact BYTEA Buffer [12-byte IV][16-byte AuthTag][Ciphertext].
   */
  decryptFromBytea(buffer: Buffer): string {
    if (buffer.length < 28) {
      throw new Error('Malformed ciphertext bytea: buffer shorter than IV + authTag (28 bytes).');
    }

    const iv = buffer.subarray(0, 12);
    const authTag = buffer.subarray(12, 28);
    const ciphertext = buffer.subarray(28);

    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);

    return plaintext.toString('utf-8');
  }

  /**
   * Normalizes target according to channel (E.164 phone or trimmed lowercase email).
   */
  normalizeTarget(target: string, channel: OtpChannel): string {
    const trimmed = target.trim();
    if (channel === 'email') {
      return trimmed.toLowerCase();
    }
    // SMS channel: Ensure E.164 standard for Bangladesh (+880...)
    if (trimmed.startsWith('01') && trimmed.length === 11) {
      return `+88${trimmed}`;
    }
    if (trimmed.startsWith('8801') && trimmed.length === 13) {
      return `+${trimmed}`;
    }
    return trimmed;
  }

  /**
   * Redacts destination for secure structured logging.
   * Never logs cleartext phone or email.
   */
  maskTarget(target: string): string {
    if (target.includes('@')) {
      const [local, domain] = target.split('@');
      const maskedLocal = (local?.length ?? 0) <= 2
        ? `${local?.[0] ?? '*'}*`
        : `${local?.[0]}***${local?.[(local?.length ?? 1) - 1]}`;
      return `${maskedLocal}@${domain}`;
    }
    if (target.length >= 7) {
      return `${target.slice(0, 5)}****${target.slice(-3)}`;
    }
    return '***';
  }
}
