import { Module, OnModuleInit, forwardRef } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { OutboxHandlerRegistry } from './outbox/outbox-handler.registry.js';
import { OutboxDispatcherService } from './outbox/outbox-dispatcher.service.js';
import { OutboxWatchdogService } from './outbox/outbox-watchdog.service.js';
import { MachineHmacGuard } from './security/machine-hmac.guard.js';
import { InternalDispatcherController } from './controllers/internal-dispatcher.controller.js';

import { JobHandlerRegistry } from './jobs/job-handler.registry.js';
import { WorkerLeaseService } from './jobs/worker-lease.service.js';
import { JobClaimService } from './jobs/job-claim.service.js';
import { JobRunnerService } from './jobs/job-runner.service.js';
import { JobRecoveryService } from './jobs/job-recovery.service.js';

import { Ops004CronService } from './ops-004.cron.service.js';
import { Ops004Service } from './ops-004.service.js';
import {
  JobsAdminController,
  JobRunsAdminController,
} from './ops-004.controller.js';
import { Ops005Service } from './ops-005.service.js';
import { RetentionAdminController } from './ops-005.controller.js';
import {
  Ops006Service,
  ExpiredArtifactsJobHandler,
  LogStorageAuditJobHandler,
} from './ops-006.service.js';
import { Ops007Service } from './ops-007.service.js';
import {
  OperationsAdminController,
  SettingsAdminController,
  ErrorsAdminController,
  DiagnosticsAdminController,
  AuditAdminController,
} from './ops-007.controller.js';
import { Ops008Service } from './ops-008.service.js';
import { MaintenanceAdminController } from './ops-008.controller.js';
import { OpsCache001Service } from './cache-001.service.js';
import { CacheBenchmarkAdminController } from './cache-001.controller.js';
import {
  OpsCache002Service,
  CacheInvalidationOutboxHandler,
} from './cache-002.service.js';
import { CacheOperationsAdminController } from './cache-002.controller.js';
import {
  Ops010Service,
  BackupJobHandler,
  BackupVerifyJobHandler,
} from './ops-010.service.js';
import { BackupsAdminController } from './ops-010.controller.js';
import { Ops011Service } from './ops-011.service.js';
import { BackupsRestoreAdminController } from './ops-011.controller.js';
import { Grow001Service } from './grow-001.service.js';

@Module({
  imports: [PlatformModule, forwardRef(() => IdentityModule)],
  controllers: [
    InternalDispatcherController,
    JobsAdminController,
    JobRunsAdminController,
    RetentionAdminController,
    OperationsAdminController,
    SettingsAdminController,
    ErrorsAdminController,
    DiagnosticsAdminController,
    AuditAdminController,
    MaintenanceAdminController,
    CacheBenchmarkAdminController,
    CacheOperationsAdminController,
    BackupsAdminController,
    BackupsRestoreAdminController,
  ],
  providers: [
    OutboxHandlerRegistry,
    OutboxDispatcherService,
    OutboxWatchdogService,
    MachineHmacGuard,
    JobHandlerRegistry,
    WorkerLeaseService,
    JobClaimService,
    JobRunnerService,
    JobRecoveryService,
    Ops004CronService,
    Ops004Service,
    Ops005Service,
    Ops006Service,
    ExpiredArtifactsJobHandler,
    LogStorageAuditJobHandler,
    Ops007Service,
    Ops008Service,
    OpsCache001Service,
    OpsCache002Service,
    CacheInvalidationOutboxHandler,
    Ops010Service,
    BackupJobHandler,
    BackupVerifyJobHandler,
    Ops011Service,
    Grow001Service,
  ],
  exports: [
    OutboxHandlerRegistry,
    OutboxDispatcherService,
    OutboxWatchdogService,
    MachineHmacGuard,
    JobHandlerRegistry,
    WorkerLeaseService,
    JobClaimService,
    JobRunnerService,
    JobRecoveryService,
    Ops004CronService,
    Ops004Service,
    Ops005Service,
    Ops006Service,
    ExpiredArtifactsJobHandler,
    LogStorageAuditJobHandler,
    Ops007Service,
    Ops008Service,
    OpsCache001Service,
    OpsCache002Service,
    CacheInvalidationOutboxHandler,
    Ops010Service,
    BackupJobHandler,
    BackupVerifyJobHandler,
    Ops011Service,
    Grow001Service,
  ],
})
export class OperationsModule implements OnModuleInit {
  constructor(
    private readonly unitOfWorkService: UnitOfWorkService,
    private readonly dispatcherService: OutboxDispatcherService,
    private readonly jobHandlerRegistry: JobHandlerRegistry,
    private readonly outboxHandlerRegistry: OutboxHandlerRegistry,
    private readonly expiredArtifactsHandler: ExpiredArtifactsJobHandler,
    private readonly logStorageAuditHandler: LogStorageAuditJobHandler,
    private readonly cacheInvalidationHandler: CacheInvalidationOutboxHandler,
    private readonly backupJobHandler: BackupJobHandler,
    private readonly backupVerifyJobHandler: BackupVerifyJobHandler,
  ) {}

  onModuleInit(): void {
    // Register background job handlers for OPS-006
    this.jobHandlerRegistry.register(this.expiredArtifactsHandler);
    this.jobHandlerRegistry.register(this.logStorageAuditHandler);

    // Register cache invalidation outbox handler for CACHE-002
    this.outboxHandlerRegistry.register(
      'cache.invalidated',
      this.cacheInvalidationHandler,
    );

    // Register backup job handlers for OPS-010
    this.jobHandlerRegistry.register(this.backupJobHandler);
    this.jobHandlerRegistry.register(this.backupVerifyJobHandler);

    // Wire after-commit wake-up hook: whenever UnitOfWork commits outbox events,
    // notify the dispatcher to immediately claim and dispatch pending work.
    this.unitOfWorkService.registerAfterCommitHook(() => {
      this.dispatcherService.wakeUp();
    });
  }
}
