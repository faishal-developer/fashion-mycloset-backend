import { Module, Global } from '@nestjs/common';
import { LocalStorageProvider } from './local-storage.provider.js';
import { STORAGE_PROVIDER_TOKEN } from './storage.types.js';

@Global()
@Module({
  providers: [
    LocalStorageProvider,
    {
      provide: STORAGE_PROVIDER_TOKEN,
      useExisting: LocalStorageProvider,
    },
  ],
  exports: [LocalStorageProvider, STORAGE_PROVIDER_TOKEN],
})
export class StorageModule {}

