import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import { Ops007Service } from '../../src/modules/operations/ops-007.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('OPS-008: Maintenance Gate & Central Controls (Unit)', () => {
  let service: Ops008Service;
  let mockDb: any;
  let mockOps007Service: any;
  let recordedAuditEvents: any[] = [];

  beforeEach(() => {
    recordedAuditEvents = [];

    mockDb = {
      isConfigured: () => false,
      query: async () => ({ rows: [] }),
    };

    mockOps007Service = {
      recordAuditEvent: async (evt: any) => {
        recordedAuditEvents.push(evt);
        return evt;
      },
    };

    service = new Ops008Service(
      mockDb as DatabaseService,
      mockOps007Service as Ops007Service,
    );
  });

  describe('1. Initial State & Configuration Validation', () => {
    it('initializes with inactive maintenance state', () => {
      const state = service.getMaintenanceState();
      expect(state.enabled).toBe(false);
      expect(state.scope).toBe('full');
      expect(state.revision).toBe(1);
      expect(state.gateStatus).toBe('inactive');
      expect(state.affectedSurfaces).toEqual([]);
      expect(state.noticeKey).toBe('scheduled_maintenance');
    });

    it('rejects updates with missing or empty reason', async () => {
      await expect(
        service.updateMaintenanceState(
          {
            enabled: true,
            scope: 'full',
            noticeKey: 'emergency_maintenance',
            reason: '   ',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });

    it('rejects updates with invalid scope', async () => {
      await expect(
        service.updateMaintenanceState(
          {
            enabled: true,
            scope: 'invalid_scope' as any,
            noticeKey: 'emergency_maintenance',
            reason: 'Invalid scope test',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });

    it('rejects invalid plannedReopeningAt timestamp', async () => {
      await expect(
        service.updateMaintenanceState(
          {
            enabled: true,
            scope: 'full',
            noticeKey: 'emergency_maintenance',
            plannedReopeningAt: 'not-a-date',
            reason: 'Invalid date format',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });
  });

  describe('2. Enabling Maintenance (Full vs Checkout-Only)', () => {
    it('enables full maintenance and sets all affected surfaces', async () => {
      const reopening = new Date(Date.now() + 3600 * 1000).toISOString();
      const staffId = randomUUID();

      const updated = await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          plannedReopeningAt: reopening,
          reason: 'Performing database indexing and data migration',
        },
        { role: 'owner' },
        staffId,
      );

      expect(updated.enabled).toBe(true);
      expect(updated.scope).toBe('full');
      expect(updated.revision).toBe(2);
      expect(updated.gateStatus).toBe('active');
      expect(updated.affectedSurfaces).toContain('storefront_catalog');
      expect(updated.affectedSurfaces).toContain('cart_checkout');
      expect(updated.affectedSurfaces).toContain('customer_accounts');
      expect(updated.affectedSurfaces).toContain('support_chat');
      expect(updated.plannedReopeningAt).toBe(reopening);

      // Audit recorded
      expect(recordedAuditEvents.length).toBe(1);
      expect(recordedAuditEvents[0].action).toBe('MAINTENANCE_ENABLED');
      expect(recordedAuditEvents[0].actorUserId).toBe(staffId);
    });

    it('enables checkout_only maintenance restricting only cart_checkout', async () => {
      const updated = await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'checkout_only',
          noticeKey: 'inventory_reconciliation',
          reason: 'Pausing checkout while inventory sync completes',
        },
        { role: 'owner' },
      );

      expect(updated.enabled).toBe(true);
      expect(updated.scope).toBe('checkout_only');
      expect(updated.gateStatus).toBe('active');
      expect(updated.affectedSurfaces).toEqual(['cart_checkout']);
    });
  });

  describe('3. Controlled Return to Service & Readiness Checks', () => {
    it('deactivates maintenance mode when dependencies are ready', async () => {
      // First enable maintenance
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          reason: 'Maintenance in progress',
        },
        { role: 'owner' },
      );

      // Reopening verification passes
      const reopening = await service.updateMaintenanceState(
        {
          enabled: false,
          scope: 'full',
          noticeKey: 'system_upgrade',
          reason: 'Maintenance successfully completed',
        },
        { role: 'owner' },
      );

      expect(reopening.enabled).toBe(false);
      expect(reopening.gateStatus).toBe('inactive');
      expect(reopening.affectedSurfaces).toEqual([]);
      expect(reopening.revision).toBe(3);

      expect(recordedAuditEvents.length).toBe(2);
      expect(recordedAuditEvents[1].action).toBe('MAINTENANCE_DISABLED');
    });

    it('refuses to deactivate maintenance mode when dependency check fails', async () => {
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          reason: 'Maintenance in progress',
        },
        { role: 'owner' },
      );

      // Simulate dependency failure
      service.setMockReadinessFailure(
        'Database replication lag exceeds tolerance',
      );

      try {
        await service.updateMaintenanceState(
          {
            enabled: false,
            scope: 'full',
            noticeKey: 'system_upgrade',
            reason: 'Attempting premature return to service',
          },
          { role: 'owner' },
        );
        expect.unreachable('Should have failed');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.SERVICE_UNAVAILABLE);
        expect(err.message).toContain('critical dependency check failed');
      }

      // Maintenance must remain enabled
      expect(service.getMaintenanceState().enabled).toBe(true);
    });
  });

  describe('4. Request Gate Evaluation (isRequestBlocked)', () => {
    it('allows all requests when maintenance is disabled', () => {
      const result = service.isRequestBlocked({
        method: 'GET',
        url: '/api/v1/catalog/products/prod-123',
      });
      expect(result.blocked).toBe(false);
    });

    it('blocks public catalog reads during full maintenance with Retry-After', async () => {
      const reopeningTime = new Date(Date.now() + 1800 * 1000).toISOString(); // 30 min
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'scheduled_maintenance',
          plannedReopeningAt: reopeningTime,
          reason: 'Full maintenance',
        },
        { role: 'owner' },
      );

      const result = service.isRequestBlocked({
        method: 'GET',
        url: '/api/v1/catalog/products/prod-123',
      });

      expect(result.blocked).toBe(true);
      expect(result.retryAfterSeconds).toBeGreaterThanOrEqual(1790);
      expect(result.noticeKey).toBe('scheduled_maintenance');
      expect(result.message).toContain(
        'temporarily undergoing scheduled maintenance',
      );
    });

    it('allows public catalog reads during checkout_only maintenance', async () => {
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'checkout_only',
          noticeKey: 'checkout_pause',
          reason: 'Pausing purchases',
        },
        { role: 'owner' },
      );

      const catalogRead = service.isRequestBlocked({
        method: 'GET',
        url: '/api/v1/catalog/products/prod-123',
      });
      expect(catalogRead.blocked).toBe(false);

      const cartMutation = service.isRequestBlocked({
        method: 'POST',
        url: '/api/v1/cart/items',
      });
      expect(cartMutation.blocked).toBe(true);
      expect(cartMutation.message).toContain(
        'checkout system is temporarily unavailable',
      );

      const checkoutMutation = service.isRequestBlocked({
        method: 'POST',
        url: '/api/v1/checkout/place',
      });
      expect(checkoutMutation.blocked).toBe(true);
    });

    it('allows exempt paths during full maintenance (health, staff auth, admin, dispatcher)', async () => {
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          reason: 'Full upgrade',
        },
        { role: 'owner' },
      );

      expect(
        service.isRequestBlocked({ method: 'GET', url: '/health/live' })
          .blocked,
      ).toBe(false);
      expect(
        service.isRequestBlocked({ method: 'GET', url: '/health/ready' })
          .blocked,
      ).toBe(false);
      expect(
        service.isRequestBlocked({
          method: 'POST',
          url: '/internal/dispatcher/tick',
        }).blocked,
      ).toBe(false);
      expect(
        service.isRequestBlocked({
          method: 'POST',
          url: '/api/v1/auth/staff/login',
        }).blocked,
      ).toBe(false);
      expect(
        service.isRequestBlocked({
          method: 'GET',
          url: '/api/v1/session/csrf?audience=staff',
        }).blocked,
      ).toBe(false);
      expect(
        service.isRequestBlocked({
          method: 'GET',
          url: '/api/v1/admin/settings/maintenance',
        }).blocked,
      ).toBe(false);
    });

    it('allows authenticated staff to bypass maintenance', async () => {
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          reason: 'Full upgrade',
        },
        { role: 'owner' },
      );

      const staffRequest = service.isRequestBlocked({
        method: 'GET',
        url: '/api/v1/catalog/products/prod-123',
        isStaffAuthenticated: true,
      });

      expect(staffRequest.blocked).toBe(false);
    });

    it('rejects public query parameter bypass attempts', async () => {
      await service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          reason: 'Full upgrade',
        },
        { role: 'owner' },
      );

      // Public visitor attempting query string bypass
      const result = service.isRequestBlocked({
        method: 'GET',
        url: '/api/v1/catalog/products/prod-123?bypass=secret_code_123',
        isStaffAuthenticated: false,
      });

      expect(result.blocked).toBe(true);
    });
  });
});
