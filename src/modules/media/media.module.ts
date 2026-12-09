import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { StorageModule } from '../platform/storage/storage.module.js';
import { MediaService } from './media.service.js';
import {
  AdminMediaController,
  PublicMediaFilesController,
} from './media.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule, StorageModule],
  controllers: [AdminMediaController, PublicMediaFilesController],
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}
