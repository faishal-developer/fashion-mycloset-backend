import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { AttributionService } from '../../src/modules/analytics/attribution.service.js';
import { TrackingService } from '../../src/modules/analytics/tracking.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('ANL-002 Unit: AttributionService', () => {
  let attributionService: AttributionService;
  let trackingService: TrackingService;
  let mockDbService: any;
  let mockPrivacyService: any;

  beforeEach(() => {
    mockDbService = {
      isConfigured: () => false,
      query: vi.fn(),
    };

    mockPrivacyService = {
      hasConsent: vi.fn().mockResolvedValue(true),
      resolveSubject: vi.fn(),
    };

    trackingService = new TrackingService(mockDbService, mockPrivacyService);
    attributionService = new AttributionService(mockDbService, trackingService);
  });

  describe('resolveConversionContext', () => {
    it('returns untracked context when no tracking cookie is provided', async () => {
      const res = await attributionService.resolveConversionContext(
        undefined,
        false,
      );
      expect(res.sessionId).toBeNull();
      expect(res.context).toEqual({
        schema_version: 1,
        state: 'untracked',
      });
      expect(
        Buffer.byteLength(JSON.stringify(res.context), 'utf8'),
      ).toBeLessThanOrEqual(256);
    });

    it('returns untracked context when checkout is initiated by staff (phone/admin order)', async () => {
      // Create a valid session first
      const sessionResult = await trackingService.establishTrackingSession(
        { landingPath: '/home', deviceClass: 'desktop' },
        { type: 'guest', anonymousSubjectHash: 'subject-123' },
      );
      expect(sessionResult.trackingCookieToken).toBeDefined();

      // Even with a valid tracking cookie, staff checkout MUST resolve to untracked
      const res = await attributionService.resolveConversionContext(
        sessionResult.trackingCookieToken!,
        true, // isStaffCheckout = true
      );

      expect(res.sessionId).toBeNull();
      expect(res.context).toEqual({
        schema_version: 1,
        state: 'untracked',
      });
    });

    it('returns tracked context with session ID and policy version for valid active session', async () => {
      const sessionResult = await trackingService.establishTrackingSession(
        { landingPath: '/collection/summer', deviceClass: 'mobile' },
        { type: 'guest', anonymousSubjectHash: 'subject-456' },
      );
      expect(sessionResult.trackingCookieToken).toBeDefined();

      const res = await attributionService.resolveConversionContext(
        sessionResult.trackingCookieToken!,
        false,
      );

      expect(res.sessionId).toBe(sessionResult.session?.id);
      expect(res.context).toEqual({
        schema_version: 1,
        state: 'tracked',
        consent_policy_version: '2026-10-20',
      });
      expect(
        Buffer.byteLength(JSON.stringify(res.context), 'utf8'),
      ).toBeLessThanOrEqual(256);
    });

    it('falls back safely to untracked when tracking token is forged or invalid', async () => {
      const forgedToken = `${randomUUID()}.${randomUUID()}.invalid-sig`;
      const res = await attributionService.resolveConversionContext(
        forgedToken,
        false,
      );

      expect(res.sessionId).toBeNull();
      expect(res.context).toEqual({
        schema_version: 1,
        state: 'untracked',
      });
    });

    it('falls back safely to untracked when session has expired', async () => {
      const sessionResult = await trackingService.establishTrackingSession(
        { landingPath: '/home', deviceClass: 'desktop' },
        { type: 'guest', anonymousSubjectHash: 'subject-exp' },
      );
      expect(sessionResult.session).toBeDefined();

      // Expire session
      sessionResult.session!.expires_at = new Date(Date.now() - 5000);

      const res = await attributionService.resolveConversionContext(
        sessionResult.trackingCookieToken!,
        false,
      );

      expect(res.sessionId).toBeNull();
      expect(res.context).toEqual({
        schema_version: 1,
        state: 'untracked',
      });
    });
  });

  describe('recordOrderAttribution', () => {
    it('records honest direct attribution snapshot when order is untracked (sessionId is null)', async () => {
      const orderId = randomUUID();
      const placedAt = new Date();

      const attribution = await attributionService.recordOrderAttribution({
        orderId,
        placedAt,
        sessionId: null,
      });

      expect(attribution.order_id).toBe(orderId);
      expect(attribution.model).toBe('last_touch');
      expect(attribution.campaign_id).toBeNull();
      expect(attribution.touch_snapshot).toEqual({
        source: 'direct',
        medium: 'none',
        creative: null,
        touch_id: null,
        campaign_code: null,
        occurred_at: placedAt.toISOString(),
      });
      expect(attribution.attribution_window_days).toBe(30);
      expect(attribution.definition_version).toBe(1);
    });

    it('snapshots campaign touch when session has a touch within the 30-day window', async () => {
      // Establish session with campaign code
      const sessionResult = await trackingService.establishTrackingSession(
        {
          landingPath: '/eid-panjabi',
          deviceClass: 'desktop',
          campaignCode: 'EID_SPECIAL_2026',
        },
        { type: 'guest', anonymousSubjectHash: 'subject-touch-1' },
      );

      const sessionId = sessionResult.session!.id;
      const orderId = randomUUID();
      const placedAt = new Date(Date.now() + 1000);

      const attribution = await attributionService.recordOrderAttribution({
        orderId,
        placedAt,
        sessionId,
      });

      expect(attribution.order_id).toBe(orderId);
      expect(attribution.model).toBe('last_touch');
      expect(attribution.touch_snapshot.source).toBe('EID_SPECIAL_2026');
      expect(attribution.touch_snapshot.campaign_code).toBe('EID_SPECIAL_2026');
      expect(attribution.touch_snapshot.medium).toBe('referral');
      expect(attribution.touch_snapshot.touch_id).toBeDefined();
    });

    it('falls back to direct attribution when touch occurred outside the 30-day attribution window', async () => {
      const placedAt = new Date();

      // Establish session with campaign code
      const sessionResult = await trackingService.establishTrackingSession(
        {
          landingPath: '/eid-panjabi',
          deviceClass: 'desktop',
          campaignCode: 'OLD_CAMPAIGN',
        },
        { type: 'guest', anonymousSubjectHash: 'subject-stale-touch' },
      );

      const sessionId = sessionResult.session!.id;
      // Artificially age the campaign touch beyond 30 days (31 days ago)
      const touches = trackingService.getMemoryTouches();
      const touch = touches.find((t) => t.session_id === sessionId);
      expect(touch).toBeDefined();
      touch!.occurred_at = new Date(
        placedAt.getTime() - 31 * 24 * 60 * 60 * 1000,
      );

      const orderId = randomUUID();
      const attribution = await attributionService.recordOrderAttribution({
        orderId,
        placedAt,
        sessionId,
      });

      // Stale touch must be excluded -> honest direct attribution
      expect(attribution.model).toBe('last_touch');
      expect(attribution.touch_snapshot.source).toBe('direct');
      expect(attribution.touch_snapshot.medium).toBe('none');
      expect(attribution.campaign_id).toBeNull();
    });

    it('returns existing attribution on idempotent replay without altering saved data', async () => {
      const orderId = randomUUID();
      const placedAt = new Date();

      const first = await attributionService.recordOrderAttribution({
        orderId,
        placedAt,
        sessionId: null,
      });

      const replay = await attributionService.recordOrderAttribution({
        orderId,
        placedAt,
        sessionId: null,
      });

      expect(replay.id).toBe(first.id);
      expect(attributionService.getMemoryAttributions().length).toBe(1);
    });
  });

  describe('Conversion Metrics Distinct Counting', () => {
    it('counts one distinct converting session when two orders are placed from the same session', async () => {
      const sessionResult = await trackingService.establishTrackingSession(
        {
          landingPath: '/panjabi',
          deviceClass: 'desktop',
          campaignCode: 'FB_SUMMER',
        },
        { type: 'guest', anonymousSubjectHash: 'subject-multi-order' },
      );

      const sessionId = sessionResult.session!.id;

      // Order 1 from session
      await attributionService.recordOrderAttribution({
        orderId: randomUUID(),
        placedAt: new Date(),
        sessionId,
      });

      // Order 2 from SAME session
      await attributionService.recordOrderAttribution({
        orderId: randomUUID(),
        placedAt: new Date(),
        sessionId,
      });

      const metrics = await attributionService.getConversionMetrics();
      expect(metrics.totalOrders).toBe(2);
      expect(metrics.distinctConvertingSessions).toBe(1);
      expect(metrics.lastTouchBreakdown['FB_SUMMER']).toBe(2);
    });
  });
});
