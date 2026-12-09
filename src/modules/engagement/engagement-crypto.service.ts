import { Injectable } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import type { ProductRequestContact } from './engagement.types.js';

@Injectable()
export class EngagementCryptoService {
  private readonly encryptionKey: Buffer;
  private readonly hmacSecret: string;

  constructor() {
    const rawKey =
      process.env.ENGAGEMENT_ENCRYPTION_KEY ||
      process.env.APP_SECRET ||
      'cm-engagement-encryption-key-32b-secret!';
    this.encryptionKey = Buffer.from(
      rawKey.padEnd(32, '0').slice(0, 32),
      'utf-8',
    );

    this.hmacSecret =
      process.env.ENGAGEMENT_HMAC_SECRET ||
      process.env.APP_SECRET ||
      'cm-engagement-hmac-secret-development';
  }

  /**
   * Encrypts contact payload using AES-256-GCM.
   * Binary layout: [ 12 bytes IV ][ 16 bytes AuthTag ][ Ciphertext ]
   */
  encryptContact(contact: ProductRequestContact): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);

    const plaintext = JSON.stringify({
      channel: contact.channel,
      value: contact.value.trim(),
    });

    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf-8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return Buffer.concat([iv, authTag, ciphertext]);
  }

  /**
   * Decrypts AES-256-GCM encrypted contact buffer.
   */
  decryptContact(encryptedBuffer: Buffer): ProductRequestContact {
    if (encryptedBuffer.length < 28) {
      throw new Error('Invalid encrypted contact buffer length');
    }

    const iv = encryptedBuffer.subarray(0, 12);
    const authTag = encryptedBuffer.subarray(12, 28);
    const ciphertext = encryptedBuffer.subarray(28);

    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf-8');

    return JSON.parse(decrypted) as ProductRequestContact;
  }

  /**
   * Computes keyed HMAC-SHA256 hash over normalized contact value for deduplication.
   */
  computeContactHash(contact: ProductRequestContact): string {
    const normalized =
      contact.channel === 'email'
        ? `email:${contact.value.trim().toLowerCase()}`
        : `sms:${contact.value.trim()}`;

    return createHmac('sha256', this.hmacSecret)
      .update(normalized, 'utf-8')
      .digest('hex');
  }
}
