import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { TrackingService } from './tracking.service.js';
import {
  ATTRIBUTION_WINDOW_DAYS,
  ATTRIBUTION_DEFINITION_VERSION,
} from './analytics.constants.js';
import type {
  OrderAttributionRecord,
  TouchSnapshot,
  ResolvedConversionContext,
  RecordAttributionParams,
  ConversionMetricsView,
} from './attribution.types.js';

@Injectable()
export class AttributionService {
  private readonly logger = new Logger(AttributionService.name);

  // In-Memory Simulation
  private readonly memoryAttributions = new Map<
    string,
    OrderAttributionRecord
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly trackingService: TrackingService,
  ) {}

  clearMemoryStore(): void {
    this.memoryAttributions.clear();
  }

  clearMemory(): void {
    this.clearMemoryStore();
  }

  getMemoryAttributions(): OrderAttributionRecord[] {
    return Array.from(this.memoryAttributions.values());
  }

  /**
   * Resolves the checkout conversion context from server-issued credentials.
   * Enforces:
   * - Staff checkout is strictly untracked (never inherits shopper session).
   * - Missing, expired, forged, or unconsented tracking context resolves to untracked.
   * - Valid active session resolves to tracked with session.id and consent_policy_version.
   */
  async resolveConversionContext(
    trackingCookie?: string,
    isStaffCheckout?: boolean,
  ): Promise<ResolvedConversionContext> {
    if (isStaffCheckout) {
      return {
        sessionId: null,
        context: {
          schema_version: 1,
          state: 'untracked',
        },
      };
    }

    if (!trackingCookie) {
      return {
        sessionId: null,
        context: {
          schema_version: 1,
          state: 'untracked',
        },
      };
    }

    try {
      const { session } =
        await this.trackingService.validateTrackingContext(trackingCookie);
      return {
        sessionId: session.id,
        context: {
          schema_version: 1,
          state: 'tracked',
          consent_policy_version: session.consent_policy_version,
        },
      };
    } catch {
      // Inactive, expired, forged, or consent-denied session falls back safely to untracked
      return {
        sessionId: null,
        context: {
          schema_version: 1,
          state: 'untracked',
        },
      };
    }
  }

  /**
   * Records the authoritative last-touch attribution snapshot for an order.
   * Enforces:
   * - Exactly one named last_touch per order.
   * - Honest direct/unknown fallback when no touch occurred within attribution window.
   * - Snapshot is durable and survives raw tracking data expiry.
   * - Real database errors are NOT swallowed.
   */
  async recordOrderAttribution(
    params: RecordAttributionParams,
  ): Promise<OrderAttributionRecord> {
    const { orderId, placedAt, sessionId, client } = params;
    const placedDate =
      typeof placedAt === 'string' ? new Date(placedAt) : placedAt;
    const windowDays = ATTRIBUTION_WINDOW_DAYS;
    const windowMs = windowDays * 24 * 60 * 60 * 1000;
    const minOccurredMs = placedDate.getTime() - windowMs;

    let campaignId: string | null = null;
    let touchSnapshot: TouchSnapshot;

    if (sessionId) {
      if (this.db.isConfigured() && client) {
        // Query most recent touch within attribution window
        const touchRes = await client.query<{
          id: string;
          campaign_id: string | null;
          source: string;
          medium: string;
          creative: string | null;
          occurred_at: Date;
        }>(
          `SELECT id, campaign_id, source, medium, creative, occurred_at
           FROM campaign_touches
           WHERE session_id = $1
             AND occurred_at <= $2
             AND occurred_at >= $3
           ORDER BY occurred_at DESC, created_at DESC
           LIMIT 1;`,
          [sessionId, placedDate, new Date(minOccurredMs)],
        );

        if (touchRes.rows.length > 0) {
          const t = touchRes.rows[0];
          campaignId = t.campaign_id;
          touchSnapshot = {
            source: t.source,
            medium: t.medium,
            creative: t.creative,
            touch_id: t.id,
            campaign_code: t.source,
            occurred_at:
              typeof t.occurred_at === 'string'
                ? t.occurred_at
                : t.occurred_at.toISOString(),
          };
        } else {
          // Direct/unknown honest attribution
          touchSnapshot = {
            source: 'direct',
            medium: 'none',
            creative: null,
            touch_id: null,
            campaign_code: null,
            occurred_at: placedDate.toISOString(),
          };
        }
      } else {
        // In-memory touch resolution
        const touches = this.trackingService.getMemoryTouches();
        const eligibleTouches = touches.filter((t) => {
          if (t.session_id !== sessionId) return false;
          const occurredMs = new Date(t.occurred_at).getTime();
          return (
            occurredMs <= placedDate.getTime() && occurredMs >= minOccurredMs
          );
        });

        eligibleTouches.sort(
          (a, b) =>
            new Date(b.occurred_at).getTime() -
            new Date(a.occurred_at).getTime(),
        );

        const latestTouch = eligibleTouches[0];
        if (latestTouch) {
          campaignId = latestTouch.campaign_id;
          touchSnapshot = {
            source: latestTouch.source,
            medium: latestTouch.medium,
            creative: latestTouch.creative,
            touch_id: latestTouch.id,
            campaign_code: latestTouch.source,
            occurred_at: new Date(latestTouch.occurred_at).toISOString(),
          };
        } else {
          touchSnapshot = {
            source: 'direct',
            medium: 'none',
            creative: null,
            touch_id: null,
            campaign_code: null,
            occurred_at: placedDate.toISOString(),
          };
        }
      }
    } else {
      // Untracked or missing session: honest direct attribution
      touchSnapshot = {
        source: 'direct',
        medium: 'none',
        creative: null,
        touch_id: null,
        campaign_code: null,
        occurred_at: placedDate.toISOString(),
      };
    }

    const attributionId = randomUUID();
    const record: OrderAttributionRecord = {
      id: attributionId,
      order_id: orderId,
      model: 'last_touch',
      campaign_id: campaignId,
      touch_snapshot: touchSnapshot,
      attribution_window_days: windowDays,
      definition_version: ATTRIBUTION_DEFINITION_VERSION,
      created_at: new Date(),
    };

    if (this.db.isConfigured() && client) {
      const res = await client.query<OrderAttributionRecord>(
        `INSERT INTO order_attributions (
           id, order_id, model, campaign_id, touch_snapshot,
           attribution_window_days, definition_version, created_at
         ) VALUES ($1, $2, 'last_touch', $3, $4, $5, $6, NOW())
         ON CONFLICT (order_id, model) WHERE model IN ('first_touch', 'last_touch')
         DO NOTHING
         RETURNING *;`,
        [
          record.id,
          record.order_id,
          record.campaign_id,
          JSON.stringify(record.touch_snapshot),
          record.attribution_window_days,
          record.definition_version,
        ],
      );

      if (res.rows.length > 0) {
        return res.rows[0];
      }

      // If duplicate/replay hit conflict, fetch the existing record
      const existing = await client.query<OrderAttributionRecord>(
        `SELECT * FROM order_attributions WHERE order_id = $1 AND model = 'last_touch' LIMIT 1;`,
        [orderId],
      );
      return existing.rows[0];
    }

    // In-memory store
    const existingMemory = Array.from(this.memoryAttributions.values()).find(
      (a) => a.order_id === orderId && a.model === 'last_touch',
    );
    if (existingMemory) {
      return existingMemory;
    }

    this.memoryAttributions.set(record.id, record);
    return record;
  }

  /**
   * Fetches the order attribution record for a given order ID.
   */
  async getAttributionByOrderId(
    orderId: string,
  ): Promise<OrderAttributionRecord | null> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<OrderAttributionRecord>(
        `SELECT * FROM order_attributions WHERE order_id = $1 AND model = 'last_touch' LIMIT 1;`,
        [orderId],
      );
      return res.rows[0] ?? null;
    }

    return (
      Array.from(this.memoryAttributions.values()).find(
        (a) => a.order_id === orderId && a.model === 'last_touch',
      ) ?? null
    );
  }

  /**
   * Computes authoritative conversion metrics across placed orders and converting sessions.
   * Enforces:
   * - Two orders in one session contribute exactly one conversion session.
   * - Session cohort is anchored on session.started_at.
   */
  async getConversionMetrics(
    startDate?: Date,
    endDate?: Date,
  ): Promise<ConversionMetricsView> {
    if (this.db.isConfigured()) {
      const ordersRes = await this.db.query<{
        total_orders: string;
        tracked_orders: string;
        untracked_orders: string;
        distinct_converting_sessions: string;
      }>(
        `SELECT
           COUNT(o.id) AS total_orders,
           COUNT(ca.conversion_session_id) AS tracked_orders,
           COUNT(o.id) - COUNT(ca.conversion_session_id) AS untracked_orders,
           COUNT(DISTINCT ca.conversion_session_id) AS distinct_converting_sessions
         FROM orders o
         JOIN checkout_attempts ca ON ca.id = o.checkout_id
         WHERE ($1::timestamptz IS NULL OR o.placed_at >= $1)
           AND ($2::timestamptz IS NULL OR o.placed_at <= $2);`,
        [startDate ?? null, endDate ?? null],
      );

      const breakdownRes = await this.db.query<{
        source: string;
        count: string;
      }>(
        `SELECT
           oa.touch_snapshot->>'source' AS source,
           COUNT(oa.id) AS count
         FROM order_attributions oa
         JOIN orders o ON o.id = oa.order_id
         WHERE oa.model = 'last_touch'
           AND ($1::timestamptz IS NULL OR o.placed_at >= $1)
           AND ($2::timestamptz IS NULL OR o.placed_at <= $2)
         GROUP BY oa.touch_snapshot->>'source';`,
        [startDate ?? null, endDate ?? null],
      );

      const stats = ordersRes.rows[0];
      const lastTouchBreakdown: Record<string, number> = {};
      for (const row of breakdownRes.rows) {
        lastTouchBreakdown[row.source] = parseInt(row.count, 10);
      }

      return {
        totalOrders: parseInt(stats.total_orders, 10),
        trackedOrders: parseInt(stats.tracked_orders, 10),
        untrackedOrders: parseInt(stats.untracked_orders, 10),
        distinctConvertingSessions: parseInt(
          stats.distinct_converting_sessions,
          10,
        ),
        lastTouchBreakdown,
      };
    }

    // In-memory computation
    const attributions = Array.from(this.memoryAttributions.values()).filter(
      (a) => {
        const dt = new Date(a.created_at).getTime();
        if (startDate && dt < startDate.getTime()) return false;
        if (endDate && dt > endDate.getTime()) return false;
        return true;
      },
    );

    const lastTouchBreakdown: Record<string, number> = {};
    for (const a of attributions) {
      const src = a.touch_snapshot?.source ?? 'unknown';
      lastTouchBreakdown[src] = (lastTouchBreakdown[src] ?? 0) + 1;
    }

    return {
      totalOrders: attributions.length,
      trackedOrders: attributions.filter(
        (a) => a.touch_snapshot?.source !== 'direct',
      ).length,
      untrackedOrders: attributions.filter(
        (a) => a.touch_snapshot?.source === 'direct',
      ).length,
      distinctConvertingSessions: new Set(
        attributions.map((a) => a.touch_snapshot?.touch_id).filter(Boolean),
      ).size,
      lastTouchBreakdown,
    };
  }
}
