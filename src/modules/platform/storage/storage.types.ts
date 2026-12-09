export interface StoredFile {
  key: string;
  url: string;
  byteSize: number;
  mimeType: string;
  originalName: string;
}

export interface StorageUploadOptions {
  folder?: string;
  allowedMimeTypes?: readonly string[];
  maxBytes?: number;
}

export interface StorageProvider {
  upload(
    buffer: Buffer,
    originalName: string,
    mimeType: string,
    options?: StorageUploadOptions,
  ): Promise<StoredFile>;

  delete(key: string): Promise<void>;

  getUrl(key: string): string;
}

export const STORAGE_PROVIDER_TOKEN = Symbol('STORAGE_PROVIDER_TOKEN');

