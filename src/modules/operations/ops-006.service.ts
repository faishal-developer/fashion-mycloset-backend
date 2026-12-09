import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  ExpiredArtifactsSummary,
  LogStorageAuditSummary,
  STORAGE_LIMITS,
  StorageCapacityStatus,
  StorageDegradationLevel,
} from './ops-006.types.js';
import {
  JobChunkResult,
  JobExecutionContext,
  JobHandler,
} from './jobs/job.types.js';

interface InMemOtpChallenge {
  id: string;
  recipient: string;
  secretHash: string | null;
  otpCode: string | null;
  attempts: number;
  expiresAt: Date;
  status: 'pending' | 'verified' | 'expired';
}

interface InMemAuthSession {
  id: string;
  userId: string;
  revokedAt: Date | null;
  expiresAt: Date;
}

interface InMemCart {
  id: string;
  isGuest: boolean;
  orderId: string | null; // Converted if non-null
  lastActiveAt: Date;
}

interface InMemReportFile {
  id: string;
  status: 'ready' | 'expired';
  createdAt: Date;
}

interface InMemLogSegment {
  id: string;
  byteSize: number;
  createdAt: Date;
  isSecurityAudit: boolean;
}

@Injectable()
export class Ops006Service {
  private readonly logger = new Logger(Ops006Service.name);

  // Storage metrics (default 100 GB total, 40 GB used = 40% NORMAL)
  private totalStorageBytes = 100 * 1024 * 1024 * 1024;
  private usedStorageBytes = 40 * 1024 * 1024 * 1024;

  // In-memory collections for expired artifacts and log storage
  private otpChallenges = new Map<string, InMemOtpChallenge>();
  private authSessions = new Map<string, InMemAuthSession>();
  private carts = new Map<string, InMemCart>();
  private reportFiles = new Map<string, InMemReportFile>();
  private logSegments = new Map<string, InMemLogSegment>();

  constructor(private readonly db: DatabaseService) {
    this.seedSampleArtifacts();
  }

  private seedSampleArtifacts(): void {
    const now = new Date();
    const old35Days = new Date(now.getTime() - 35 * 86400000);
    const old30Hours = new Date(now.getTime() - 30 * 3600000);

    // 1. Seed OTP challenges: one verified old, one pending old, one recent active
    this.otpChallenges.set('otp-1', {
      id: 'otp-1',
      recipient: '+8801700000001',
      secretHash: 'hash-secret-123456',
      otpCode: '123456',
      attempts: 1,
      expiresAt: old35Days,
      status: 'verified',
    });
    this.otpChallenges.set('otp-2', {
      id: 'otp-2',
      recipient: '+8801700000002',
      secretHash: 'hash-secret-654321',
      otpCode: '654321',
      attempts: 3,
      expiresAt: old35Days,
      status: 'expired',
    });
    this.otpChallenges.set('otp-3', {
      id: 'otp-3',
      recipient: '+8801700000003',
      secretHash: 'hash-secret-999999',
      otpCode: '999999',
      attempts: 0,
      expiresAt: new Date(now.getTime() + 300000), // 5 min future
      status: 'pending',
    });

    // 2. Seed auth sessions
    this.authSessions.set('sess-old-revoked', {
      id: 'sess-old-revoked',
      userId: 'user-1',
      revokedAt: old35Days,
      expiresAt: old35Days,
    });
    this.authSessions.set('sess-active', {
      id: 'sess-active',
      userId: 'user-2',
      revokedAt: null,
      expiresAt: new Date(now.getTime() + 7 * 86400000),
    });

    // 3. Seed carts: one abandoned guest cart, one converted guest cart (has orderId), one active guest cart
    this.carts.set('cart-abandoned-guest', {
      id: 'cart-abandoned-guest',
      isGuest: true,
      orderId: null,
      lastActiveAt: old35Days,
    });
    this.carts.set('cart-converted-guest', {
      id: 'cart-converted-guest',
      isGuest: true,
      orderId: 'order-linked-uuid-1',
      lastActiveAt: old35Days,
    });
    this.carts.set('cart-active-guest', {
      id: 'cart-active-guest',
      isGuest: true,
      orderId: null,
      lastActiveAt: now,
    });

    // 4. Seed report exports
    this.reportFiles.set('report-old', {
      id: 'report-old',
      status: 'ready',
      createdAt: old30Hours,
    });
    this.reportFiles.set('report-fresh', {
      id: 'report-fresh',
      status: 'ready',
      createdAt: now,
    });

    // 5. Seed log segments: 22 chunks of 10 MiB = 220 MiB (exceeding 200 MiB limit)
    for (let i = 1; i <= 22; i++) {
      const segId = `log-seg-${i}`;
      this.logSegments.set(segId, {
        id: segId,
        byteSize: STORAGE_LIMITS.LOG_ROTATION_CHUNK_BYTES,
        createdAt: new Date(now.getTime() - (25 - i) * 3600000),
        isSecurityAudit: i === 1, // Segment 1 is a security audit
      });
    }
  }

  // ==========================================
  // Storage Capacity & Quota Degradation
  // ==========================================

  setSimulatedStorage(totalBytes: number, usedBytes: number): void {
    if (totalBytes <= 0 || usedBytes < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Storage byte amounts must be positive numbers.',
      });
    }
    this.totalStorageBytes = totalBytes;
    this.usedStorageBytes = usedBytes;
  }

  getCapacityStatus(): StorageCapacityStatus {
    const percentage = Math.min(
      100,
      Math.round((this.usedStorageBytes / this.totalStorageBytes) * 100),
    );

    let level: StorageDegradationLevel = 'NORMAL';
    let allowHeavyExports = true;
    let allowOptionalIntake = true;
    let allowOrders = true;
    let alertMessage: string | null = null;

    if (percentage >= STORAGE_LIMITS.EXHAUSTED_THRESHOLD_PERCENT) {
      level = 'EXHAUSTED';
      allowHeavyExports = false;
      allowOptionalIntake = false;
      allowOrders = false;
      alertMessage =
        'Storage is 100% full (read-only mode). New order placement and writes are halted to preserve transaction integrity.';
    } else if (percentage >= STORAGE_LIMITS.REJECT_OPTIONAL_THRESHOLD_PERCENT) {
      level = 'CRITICAL';
      allowHeavyExports = false;
      allowOptionalIntake = false;
      allowOrders = true;
      alertMessage =
        'Storage has reached critical threshold (>= 90%). Optional intake and heavy exports are disabled; transaction capacity preserved.';
    } else if (percentage >= STORAGE_LIMITS.DEFER_HEAVY_THRESHOLD_PERCENT) {
      level = 'DEFERRED';
      allowHeavyExports = false;
      allowOptionalIntake = true;
      allowOrders = true;
      alertMessage =
        'Storage has reached heavy-defer threshold (>= 80%). Large report exports and bulk operations deferred.';
    } else if (percentage >= STORAGE_LIMITS.WARN_THRESHOLD_PERCENT) {
      level = 'WARNING';
      allowHeavyExports = true;
      allowOptionalIntake = true;
      allowOrders = true;
      alertMessage =
        'Storage warning (>= 70%). Nonessential writes should be minimized.';
    }

    return {
      totalBytes: this.totalStorageBytes,
      usedBytes: this.usedStorageBytes,
      percentage,
      level,
      allowHeavyExports,
      allowOptionalIntake,
      allowOrders,
      alertMessage,
      evaluatedAt: new Date().toISOString(),
    };
  }

  assertCanAcceptHeavyExport(): void {
    const status = this.getCapacityStatus();
    if (!status.allowHeavyExports) {
      throw new DomainException(DOMAIN_ERROR_CODES.CAPACITY_LIMIT, {
        message: `Heavy exports are temporarily deferred due to storage quota (${status.percentage}% disk used).`,
      });
    }
  }

  assertCanAcceptOptionalIntake(): void {
    const status = this.getCapacityStatus();
    if (!status.allowOptionalIntake) {
      throw new DomainException(DOMAIN_ERROR_CODES.CAPACITY_LIMIT, {
        message: `Optional analytics/media intake is rejected due to critical storage quota (${status.percentage}% disk used).`,
      });
    }
  }

  assertCanAcceptOrders(): void {
    const status = this.getCapacityStatus();
    if (!status.allowOrders) {
      throw new DomainException(DOMAIN_ERROR_CODES.SERVICE_UNAVAILABLE, {
        message:
          'Store is temporarily unable to accept new orders due to storage capacity limits.',
      });
    }
  }

  // ==========================================
  // Expired Artifacts Cleanup
  // ==========================================

  cleanupExpiredArtifacts(): ExpiredArtifactsSummary {
    const startTime = Date.now();
    const now = new Date();
    const cartExpiryCutoff = new Date(
      now.getTime() - STORAGE_LIMITS.GUEST_CART_EXPIRY_DAYS * 86400000,
    );
    const sessionExpiryCutoff = new Date(
      now.getTime() - STORAGE_LIMITS.AUTH_SESSION_EXPIRY_DAYS * 86400000,
    );
    const reportExpiryCutoff = new Date(
      now.getTime() - STORAGE_LIMITS.REPORT_EXPORT_EXPIRY_HOURS * 3600000,
    );

    let prunedOtpChallenges = 0;
    let expiredAuthSessions = 0;
    let expiredGuestCarts = 0;
    let expiredReportFiles = 0;
    let preservedLinkedCarts = 0;

    // 1. Prune OTP secret payloads immediately after verification or expiry
    for (const challenge of this.otpChallenges.values()) {
      if (
        challenge.status === 'verified' ||
        challenge.status === 'expired' ||
        challenge.expiresAt < now
      ) {
        if (challenge.secretHash !== null || challenge.otpCode !== null) {
          challenge.secretHash = null; // Pruned
          challenge.otpCode = null; // Pruned
          prunedOtpChallenges++;
        }
      }
    }

    // 2. Prune expired or revoked auth sessions older than 30 days
    for (const [id, session] of this.authSessions.entries()) {
      if (
        (session.revokedAt && session.revokedAt < sessionExpiryCutoff) ||
        session.expiresAt < sessionExpiryCutoff
      ) {
        this.authSessions.delete(id);
        expiredAuthSessions++;
      }
    }

    // 3. Prune guest carts older than 30 days IF not converted (orderId === null)
    for (const [id, cart] of this.carts.entries()) {
      if (cart.isGuest && cart.lastActiveAt < cartExpiryCutoff) {
        if (cart.orderId !== null) {
          // Converted cart: linked to real order, PRESERVED!
          preservedLinkedCarts++;
        } else {
          // Abandoned guest cart: safe to prune
          this.carts.delete(id);
          expiredGuestCarts++;
        }
      }
    }

    // 4. Prune report export files older than 24 hours
    for (const report of this.reportFiles.values()) {
      if (
        report.createdAt < reportExpiryCutoff &&
        report.status !== 'expired'
      ) {
        report.status = 'expired';
        expiredReportFiles++;
      }
    }

    const duration = Date.now() - startTime;
    this.logger.log(
      `Expired artifacts cleanup completed in ${duration}ms: ${prunedOtpChallenges} OTP secrets pruned, ${expiredAuthSessions} sessions pruned, ${expiredGuestCarts} guest carts pruned (${preservedLinkedCarts} preserved), ${expiredReportFiles} reports expired.`,
    );

    return {
      prunedOtpChallenges,
      expiredAuthSessions,
      expiredGuestCarts,
      expiredReportFiles,
      preservedLinkedCarts,
      executionDurationMs: duration,
      executedAt: now.toISOString(),
    };
  }

  // ==========================================
  // Log Storage & Rotation Audit
  // ==========================================

  executeLogStorageAudit(): LogStorageAuditSummary {
    const now = new Date();
    let totalLogBytes = 0;
    for (const seg of this.logSegments.values()) {
      totalLogBytes += seg.byteSize;
    }

    let rotatedSegments = 0;
    let deletedBytes = 0;
    let auditEventsPreserved = 0;

    // Check if total log bytes exceed 200 MiB limit
    if (totalLogBytes > STORAGE_LIMITS.MAX_LOG_BYTES_TOTAL) {
      // Sort oldest first
      const sorted = Array.from(this.logSegments.values()).sort(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
      );

      for (const seg of sorted) {
        if (totalLogBytes <= STORAGE_LIMITS.MAX_LOG_BYTES_TOTAL) {
          break;
        }

        // Security audits cannot rotate away without approved archive
        if (seg.isSecurityAudit) {
          auditEventsPreserved++;
          continue;
        }

        this.logSegments.delete(seg.id);
        totalLogBytes -= seg.byteSize;
        deletedBytes += seg.byteSize;
        rotatedSegments++;
      }
    }

    this.logger.log(
      `Log storage audit executed: rotated ${rotatedSegments} segments (${deletedBytes} bytes deleted), total now ${totalLogBytes} bytes, preserved ${auditEventsPreserved} security audits.`,
    );

    return {
      totalLogBytes,
      maxAllowedBytes: STORAGE_LIMITS.MAX_LOG_BYTES_TOTAL,
      rotatedSegments,
      deletedBytes,
      auditEventsPreserved,
      executedAt: now.toISOString(),
    };
  }

  // ==========================================
  // Inspection Helpers (for tests)
  // ==========================================

  getOtpChallenge(id: string): InMemOtpChallenge | undefined {
    return this.otpChallenges.get(id);
  }

  getCart(id: string): InMemCart | undefined {
    return this.carts.get(id);
  }

  getReportFile(id: string): InMemReportFile | undefined {
    return this.reportFiles.get(id);
  }

  getLogSegmentsCount(): number {
    return this.logSegments.size;
  }
}

/**
 * Job Handler for 'expired_artifacts' catalog job key.
 */
@Injectable()
export class ExpiredArtifactsJobHandler implements JobHandler {
  readonly handlerKey = 'expired_artifacts';

  constructor(private readonly ops006Service: Ops006Service) {}

  async executeChunk(context: JobExecutionContext): Promise<JobChunkResult> {
    const summary = this.ops006Service.cleanupExpiredArtifacts();

    return {
      processedCount:
        summary.prunedOtpChallenges +
        summary.expiredAuthSessions +
        summary.expiredGuestCarts +
        summary.expiredReportFiles,
      skippedCount: summary.preservedLinkedCarts,
      checkpoint: {
        summary,
        lastRunAt: new Date().toISOString(),
      },
      isFinished: true,
    };
  }
}

/**
 * Job Handler for 'log_storage_audit' catalog job key.
 */
@Injectable()
export class LogStorageAuditJobHandler implements JobHandler {
  readonly handlerKey = 'log_storage_audit';

  constructor(private readonly ops006Service: Ops006Service) {}

  async executeChunk(context: JobExecutionContext): Promise<JobChunkResult> {
    const summary = this.ops006Service.executeLogStorageAudit();

    return {
      processedCount: summary.rotatedSegments,
      skippedCount: summary.auditEventsPreserved,
      checkpoint: {
        summary,
        lastRunAt: new Date().toISOString(),
      },
      isFinished: true,
    };
  }
}
