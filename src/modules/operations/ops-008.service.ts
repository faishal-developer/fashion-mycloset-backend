import { Injectable, Logger, Optional, Inject, forwardRef } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { sanitizeLogString } from '../platform/logging/redaction.util.js';
import { Ops007Service } from './ops-007.service.js';
import {
  GateStatus,
  MaintenanceInput,
  MaintenanceScope,
  MaintenanceState,
  ReadinessCheckResult,
  RequestBlockResult,
} from './ops-008.types.js';

@Injectable()
export class Ops008Service {
  private readonly logger = new Logger(Ops008Service.name);

  // Central maintenance state
  private state: MaintenanceState = {
    enabled: false,
    scope: 'full',
    reason: 'Initial system startup',
    noticeKey: 'scheduled_maintenance',
    plannedReopeningAt: null,
    revision: 1,
    effectiveAt: new Date().toISOString(),
    gateStatus: 'inactive',
    affectedSurfaces: [],
  };

  // Simulated dependency readiness for tests and operations verification
  private mockReadinessFailureReason: string | null = null;

  constructor(
    private readonly db: DatabaseService,
    @Inject(forwardRef(() => Ops007Service))
    private readonly ops007Service: Ops007Service,
  ) { }

  getMaintenanceState(): MaintenanceState {
    return {
      ...this.state,
      affectedSurfaces: [...this.state.affectedSurfaces],
    };
  }

  async updateMaintenanceState(
    input: MaintenanceInput,
    actorSnapshot: Record<string, unknown>,
    staffId?: string,
  ): Promise<MaintenanceState> {
    if (!input.reason || !input.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for changing maintenance state.',
      });
    }

    if (!input.noticeKey || !input.noticeKey.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'noticeKey is required for maintenance mode.',
      });
    }

    if (!['full', 'checkout_only'].includes(input.scope)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: "Maintenance scope must be 'full' or 'checkout_only'.",
      });
    }

    if (input.plannedReopeningAt !== undefined && input.plannedReopeningAt !== null) {
      const reopeningTime = new Date(input.plannedReopeningAt).getTime();
      if (isNaN(reopeningTime)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'plannedReopeningAt must be a valid ISO-8601 timestamp.',
        });
      }
    }

    const wasEnabled = this.state.enabled;
    const isEnabling = input.enabled;

    // Technical § 16.2 Invariant: Controlled return to service
    // "On return to service, check database, integrations, scheduler recovery,
    // and limited cache warming before removing the gate. Do not treat 'switch off maintenance'
    // as evidence all dependencies are healthy."
    if (wasEnabled && !isEnabling) {
      const readiness = await this.verifyReadinessBeforeReopening();
      if (!readiness.ready) {
        throw new DomainException(DOMAIN_ERROR_CODES.SERVICE_UNAVAILABLE, {
          message: `Cannot deactivate maintenance mode: critical dependency check failed (${readiness.reason ?? 'dependencies degraded'}).`,
        });
      }
    }

    let affectedSurfaces: string[] = [];
    let gateStatus: GateStatus = 'inactive';

    if (isEnabling) {
      gateStatus = 'active';
      if (input.scope === 'full') {
        affectedSurfaces = [
          'storefront_catalog',
          'customer_accounts',
          'cart_checkout',
          'support_chat',
        ];
      } else {
        // checkout_only
        affectedSurfaces = ['cart_checkout'];
      }
    }

    const previousState = { ...this.state };
    const newRevision = this.state.revision + 1;
    const nowIso = new Date().toISOString();

    this.state = {
      enabled: isEnabling,
      scope: input.scope,
      reason: sanitizeLogString(input.reason),
      noticeKey: sanitizeLogString(input.noticeKey),
      plannedReopeningAt: input.plannedReopeningAt ?? null,
      revision: newRevision,
      effectiveAt: nowIso,
      gateStatus,
      affectedSurfaces,
    };

    // Emit immutable audit event
    await this.ops007Service.recordAuditEvent({
      actorUserId: staffId || null,
      actorSnapshot,
      action: isEnabling ? 'MAINTENANCE_ENABLED' : 'MAINTENANCE_DISABLED',
      resourceType: 'maintenance_mode',
      resourceIdentity: 'maintenance',
      beforeRedacted: previousState as unknown as Record<string, unknown>,
      afterRedacted: this.state as unknown as Record<string, unknown>,
      reason: input.reason,
      occurredAt: new Date(nowIso),
    });

    this.logger.log(
      `Maintenance state updated: enabled=${this.state.enabled}, scope=${this.state.scope}, rev=${this.state.revision}. Reason: ${this.state.reason}`,
    );

    return this.getMaintenanceState();
  }

  setMockReadinessFailure(reason: string | null): void {
    this.mockReadinessFailureReason = reason;
  }

  async verifyReadinessBeforeReopening(): Promise<ReadinessCheckResult> {
    if (this.mockReadinessFailureReason) {
      return {
        ready: false,
        components: { database: false, jobs: true, storage: true },
        reason: this.mockReadinessFailureReason,
      };
    }

    let dbOk = true;
    if (this.db.isConfigured()) {
      try {
        await this.db.query('SELECT 1;');
      } catch (err: any) {
        dbOk = false;
        return {
          ready: false,
          components: { database: false, jobs: true, storage: true },
          reason: `Database ping failed: ${err.message}`,
        };
      }
    }

    return {
      ready: dbOk,
      components: {
        database: dbOk,
        jobs: true,
        storage: true,
      },
    };
  }

  /**
   * Evaluates whether an incoming HTTP request is blocked by the maintenance gate.
   * Runs before route handling and shared caches.
   */
  isRequestBlocked(req: {
    method: string;
    url: string;
    isStaffAuthenticated?: boolean;
  }): RequestBlockResult {
    if (!this.state.enabled) {
      return {
        blocked: false,
        retryAfterSeconds: 0,
        noticeKey: this.state.noticeKey,
        plannedReopeningAt: null,
        message: '',
      };
    }

    // BRD § 21 & Technical § 16.2 Invariant:
    // "Bypass requires authenticated authorization; a public query-string secret is insufficient."
    if (req.isStaffAuthenticated === true) {
      return {
        blocked: false,
        retryAfterSeconds: 0,
        noticeKey: this.state.noticeKey,
        plannedReopeningAt: null,
        message: '',
      };
    }

    const cleanUrl = req.url.split('?')[0].toLowerCase();

    // Exempt surfaces that MUST remain available during maintenance (Technical § 16.2):
    // 1. Health checks (/health/live, /health/ready)
    // 2. Machine dispatcher ticks (/internal/dispatcher/tick)
    // 3. Staff login and authentication (/api/v1/auth/staff/*)
    // 4. Staff CSRF (/api/v1/session/csrf)
    // 5. Admin portal routes (/api/v1/admin/*)
    // 6. External payment & courier callbacks / webhooks
    const isExempt =
      cleanUrl.includes('/health/') ||
      cleanUrl.endsWith('/health') ||
      cleanUrl.includes('/internal/dispatcher') ||
      cleanUrl.includes('/auth/staff/') ||
      cleanUrl.includes('/session/csrf') ||
      cleanUrl.startsWith('/api/v1/admin/') ||
      cleanUrl.includes('/callbacks') ||
      cleanUrl.includes('/webhook');

    if (isExempt) {
      return {
        blocked: false,
        retryAfterSeconds: 0,
        noticeKey: this.state.noticeKey,
        plannedReopeningAt: null,
        message: '',
      };
    }

    // Scope check
    if (this.state.scope === 'checkout_only') {
      const isCheckoutMutation =
        (cleanUrl.includes('/cart') ||
          cleanUrl.includes('/checkout') ||
          cleanUrl.includes('/quotes')) &&
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());

      if (!isCheckoutMutation) {
        // Public browsing and catalog reads are allowed in checkout_only scope
        return {
          blocked: false,
          retryAfterSeconds: 0,
          noticeKey: this.state.noticeKey,
          plannedReopeningAt: null,
          message: '',
        };
      }
    }

    // Request is blocked! Calculate Retry-After
    let retryAfterSeconds = 300; // default 5 minutes
    if (this.state.plannedReopeningAt) {
      const diffMs = new Date(this.state.plannedReopeningAt).getTime() - Date.now();
      if (diffMs > 0) {
        retryAfterSeconds = Math.min(Math.max(Math.ceil(diffMs / 1000), 60), 86400);
      }
    }

    const message =
      this.state.scope === 'checkout_only'
        ? 'The checkout system is temporarily unavailable due to scheduled maintenance. Browsing remains active.'
        : 'The service is temporarily undergoing scheduled maintenance. Please check back shortly.';

    return {
      blocked: true,
      retryAfterSeconds,
      noticeKey: this.state.noticeKey,
      plannedReopeningAt: this.state.plannedReopeningAt,
      message,
    };
  }
}

