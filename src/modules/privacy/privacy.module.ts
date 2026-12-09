import { Module, OnModuleInit } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { OperationsModule } from '../operations/operations.module.js';
import { OutboxHandlerRegistry } from '../operations/outbox/outbox-handler.registry.js';
import { PrivacyConsentService } from './privacy-consent.service.js';
import { PrivacyController } from './privacy.controller.js';
import { PrivacyGuard } from './privacy.guard.js';
import { PrivacyRedactionOutboxHandler } from './privacy-redaction-outbox.handler.js';
import { REDACTION_OUTBOX_TOPIC } from './privacy.constants.js';

@Module({
  imports: [PlatformModule, IdentityModule, OperationsModule],
  controllers: [PrivacyController],
  providers: [
    PrivacyConsentService,
    PrivacyGuard,
    PrivacyRedactionOutboxHandler,
  ],
  exports: [PrivacyConsentService, PrivacyGuard, PrivacyRedactionOutboxHandler],
})
export class PrivacyModule implements OnModuleInit {
  constructor(
    private readonly handlerRegistry: OutboxHandlerRegistry,
    private readonly redactionOutboxHandler: PrivacyRedactionOutboxHandler,
  ) {}

  onModuleInit(): void {
    this.handlerRegistry.register(
      REDACTION_OUTBOX_TOPIC,
      this.redactionOutboxHandler,
    );
  }
}
