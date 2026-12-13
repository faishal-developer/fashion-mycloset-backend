import { Injectable, Logger } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  StorageProvider,
  StoredFile,
  StorageUploadOptions,
} from './storage.types.js';

@Injectable()
export class LocalStorageProvider implements StorageProvider {
  private readonly logger = new Logger(LocalStorageProvider.name);
  private readonly baseDir: string;
  private readonly publicBaseUrl: string;

  constructor() {
    // Store in configured STORAGE_DIR or default backend/storage/uploads directory
    const configuredDir = process.env.STORAGE_DIR?.trim();
    this.baseDir = configuredDir
      ? path.resolve(configuredDir)
      : path.resolve(process.cwd(), 'storage', 'uploads');
    this.publicBaseUrl =
      process.env.STORAGE_PUBLIC_URL?.trim() ||
      'http://localhost:3001/api/v1/media/files';
    this.initDir();
  }

  private async initDir(): Promise<void> {
    try {
      await fs.mkdir(this.baseDir, { recursive: true });
    } catch (err: any) {
      this.logger.error(`Failed to initialize storage directory: ${err.message}`);
    }
  }

  async upload(
    buffer: Buffer,
    originalName: string,
    mimeType: string,
    options?: StorageUploadOptions,
  ): Promise<StoredFile> {
    await this.initDir();

    // Generate safe unique key
    const ext = path.extname(originalName).toLowerCase() || this.getExtensionFromMime(mimeType);
    const uniqueKey = `${randomUUID()}${ext}`;
    const filePath = path.join(this.baseDir, uniqueKey);

    await fs.writeFile(filePath, buffer);

    const fileUrl = `${this.publicBaseUrl}/${uniqueKey}`;

    return {
      key: uniqueKey,
      url: fileUrl,
      byteSize: buffer.length,
      mimeType,
      originalName,
    };
  }

  async delete(key: string): Promise<void> {
    try {
      const sanitizedKey = path.basename(key);
      const filePath = path.join(this.baseDir, sanitizedKey);
      await fs.unlink(filePath);
    } catch (err: any) {
      this.logger.warn(`Failed to delete local storage file ${key}: ${err.message}`);
    }
  }

  getUrl(key: string): string {
    const sanitizedKey = path.basename(key);
    return `${this.publicBaseUrl}/${sanitizedKey}`;
  }

  async getFilePath(key: string): Promise<string | null> {
    const sanitizedKey = path.basename(key);
    const filePath = path.join(this.baseDir, sanitizedKey);
    try {
      await fs.access(filePath);
      return filePath;
    } catch {
      return null;
    }
  }

  private getExtensionFromMime(mime: string): string {
    switch (mime) {
      case 'image/jpeg':
        return '.jpg';
      case 'image/png':
        return '.png';
      case 'image/webp':
        return '.webp';
      case 'image/avif':
        return '.avif';
      default:
        return '.bin';
    }
  }
}
