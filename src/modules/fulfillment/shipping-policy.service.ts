import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import type {
  FreeDeliveryPolicy,
  FreeDeliveryPolicyAdminView,
  ShippingAnalyticsReport,
  ShippingAnalyticsKpis,
  ShippingTrendPoint,
  DistrictShippingStats,
  NearThresholdDistribution,
} from './shipping-policy.types.js';
import type { UpdateFreeDeliveryPolicyDto, ShippingAnalyticsFilterDto } from './shipping-policy.dto.js';

const POLICY_SET_KEY = 'shipping_free_delivery_policy';
const DEFAULT_THRESHOLD_MINOR = 300000; // ৳3,000

@Injectable()
export class ShippingPolicyService {
  private readonly logger = new Logger(ShippingPolicyService.name);

  // In-memory fallback cache
  private memoryPolicy: FreeDeliveryPolicy = {
    enabled: true,
    minThresholdMinor: DEFAULT_THRESHOLD_MINOR,
    applicableZones: ['*'],
    description: 'Free Standard Delivery nationwide on orders over ৳3,000',
  };

  constructor(private readonly db: DatabaseService) {}

  /**
   * Returns active free delivery policy for storefront & checkout quotation.
   */
  async getPublicPolicy(): Promise<FreeDeliveryPolicy> {
    try {
      const res = await this.db.query<{
        payload: any;
        published_at: string;
      }>(
        `SELECT cv.payload, cv.published_at
         FROM configuration_versions cv
         JOIN configuration_sets cs ON cs.id = cv.set_id
         WHERE cs.key = $1 AND cv.state = 'published'
         ORDER BY cv.version DESC
         LIMIT 1`,
        [POLICY_SET_KEY],
      );

      if (res.rows[0]?.payload) {
        return res.rows[0].payload as FreeDeliveryPolicy;
      }

      // Check delivery_rates default
      const rateRes = await this.db.query<{ free_threshold_minor: string | null }>(
        `SELECT free_threshold_minor FROM delivery_rates WHERE active = true LIMIT 1`,
      );
      if (rateRes.rows[0]?.free_threshold_minor) {
        const threshold = Number(rateRes.rows[0].free_threshold_minor);
        return {
          enabled: true,
          minThresholdMinor: threshold > 0 ? threshold : DEFAULT_THRESHOLD_MINOR,
          applicableZones: ['*'],
          description: `Free delivery nationwide on orders over ৳${(threshold > 0 ? threshold : DEFAULT_THRESHOLD_MINOR) / 100}`,
        };
      }
    } catch (err) {
      this.logger.warn(`Could not fetch free delivery policy from DB: ${(err as Error).message}`);
    }

    return this.memoryPolicy;
  }

  /**
   * Returns full admin view with versioning audit trail.
   */
  async getAdminPolicyView(): Promise<FreeDeliveryPolicyAdminView> {
    const publicPolicy = await this.getPublicPolicy();
    let version = 1;
    let lastUpdatedAt = new Date().toISOString();
    let history: any[] = [];

    try {
      const setRes = await this.db.query<{ id: string }>(
        `SELECT id FROM configuration_sets WHERE key = $1`,
        [POLICY_SET_KEY],
      );

      if (setRes.rows[0]) {
        const versions = await this.db.query<{
          version: number;
          payload: any;
          authored_by_staff_id: string | null;
          created_at: string;
        }>(
          `SELECT version, payload, authored_by_staff_id, created_at
           FROM configuration_versions
           WHERE set_id = $1
           ORDER BY version DESC
           LIMIT 20`,
          [setRes.rows[0].id],
        );

        if (versions.rows.length > 0) {
          version = versions.rows[0].version;
          lastUpdatedAt = versions.rows[0].created_at;
          history = versions.rows.map((v) => ({
            version: v.version,
            enabled: v.payload?.enabled ?? true,
            minThresholdMinor: v.payload?.minThresholdMinor ?? DEFAULT_THRESHOLD_MINOR,
            updatedBy: v.authored_by_staff_id ?? 'system',
            updatedAt: v.created_at,
            reason: v.payload?.reason,
          }));
        }
      }
    } catch (err) {
      this.logger.warn(`Failed reading admin policy view history: ${(err as Error).message}`);
    }

    return {
      ...publicPolicy,
      version,
      lastUpdatedAt,
      history,
    };
  }

  /**
   * Updates free delivery configuration, recording version snapshot and syncing delivery_rates table.
   */
  async updatePolicy(
    dto: UpdateFreeDeliveryPolicyDto,
    staffId?: string,
  ): Promise<FreeDeliveryPolicyAdminView> {
    if (dto.minThresholdMinor < 0 || !Number.isInteger(dto.minThresholdMinor)) {
      throw new BadRequestException('Minimum threshold must be a non-negative integer minor amount');
    }

    const payload: FreeDeliveryPolicy = {
      enabled: dto.enabled,
      minThresholdMinor: dto.minThresholdMinor,
      applicableZones: dto.applicableZones || ['*'],
      startDate: dto.startDate ?? null,
      endDate: dto.endDate ?? null,
      description: dto.description || `Free delivery nationwide on orders over ৳${dto.minThresholdMinor / 100}`,
    };

    this.memoryPolicy = payload;

    try {
      // 1. Ensure configuration_set exists
      let setRes = await this.db.query<{ id: string; revision: number }>(
        `SELECT id, revision FROM configuration_sets WHERE key = $1`,
        [POLICY_SET_KEY],
      );

      let setId: string;
      let nextVersion = 1;

      if (!setRes.rows[0]) {
        const insertSet = await this.db.query<{ id: string }>(
          `INSERT INTO configuration_sets (key, schema_version, revision, updated_at, created_at)
           VALUES ($1, '1.0.0', 1, NOW(), NOW())
           RETURNING id`,
          [POLICY_SET_KEY],
        );
        setId = insertSet.rows[0].id;
      } else {
        setId = setRes.rows[0].id;
        const maxV = await this.db.query<{ max_v: number }>(
          `SELECT COALESCE(MAX(version), 0) as max_v FROM configuration_versions WHERE set_id = $1`,
          [setId],
        );
        nextVersion = (maxV.rows[0]?.max_v ?? 0) + 1;
      }

      // 2. Insert new configuration_version
      await this.db.query(
        `INSERT INTO configuration_versions (
          set_id,
          version,
          payload,
          state,
          authored_by_staff_id,
          published_by_staff_id,
          published_at,
          created_at
        ) VALUES ($1, $2, $3, 'published', $4, $4, NOW(), NOW())`,
        [setId, nextVersion, JSON.stringify({ ...payload, reason: dto.reason }), staffId ?? null],
      );

      // 3. Update configuration_sets revision
      await this.db.query(
        `UPDATE configuration_sets SET revision = revision + 1, updated_at = NOW() WHERE id = $1`,
        [setId],
      );

      // 4. Synchronize canonical delivery_rates.free_threshold_minor
      const syncVal = dto.enabled ? String(dto.minThresholdMinor) : null;
      await this.db.query(
        `UPDATE delivery_rates SET free_threshold_minor = $1, updated_at = NOW()`,
        [syncVal],
      );
    } catch (err) {
      this.logger.error(`Database synchronization error for free delivery policy: ${(err as Error).message}`);
    }

    return this.getAdminPolicyView();
  }

  /**
   * Generates comprehensive shipping analytics report based on actual order records.
   */
  async getShippingAnalytics(filters: ShippingAnalyticsFilterDto): Promise<ShippingAnalyticsReport> {
    const end = filters.to ? new Date(filters.to) : new Date();
    const start = filters.from ? new Date(filters.from) : new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);

    const activePolicy = await this.getPublicPolicy();
    const currentThreshold = activePolicy.minThresholdMinor;

    // 1. KPI Aggregates
    const kpiRes = await this.db.query<{
      total_orders: string;
      free_orders: string;
      paid_orders: string;
      total_shipping_collected: string;
      total_merchandise: string;
      avg_paid_fee: string;
    }>(
      `SELECT
        COUNT(*)::text as total_orders,
        COUNT(CASE WHEN delivery_minor = 0 THEN 1 END)::text as free_orders,
        COUNT(CASE WHEN delivery_minor > 0 THEN 1 END)::text as paid_orders,
        COALESCE(SUM(delivery_minor), 0)::text as total_shipping_collected,
        COALESCE(SUM(subtotal_minor), 0)::text as total_merchandise,
        COALESCE(AVG(CASE WHEN delivery_minor > 0 THEN delivery_minor END), 0)::text as avg_paid_fee
       FROM orders
       WHERE placed_at >= $1 AND placed_at <= $2
         AND fulfillment_status != 'cancelled'`,
      [start, end],
    );

    const kpiRow = kpiRes.rows[0];
    const totalOrders = Number(kpiRow?.total_orders ?? 0);
    const freeOrders = Number(kpiRow?.free_orders ?? 0);
    const paidOrders = Number(kpiRow?.paid_orders ?? 0);
    const totalShippingCollectedMinor = Number(kpiRow?.total_shipping_collected ?? 0);
    const avgPaidFeeMinor = Math.round(Number(kpiRow?.avg_paid_fee ?? 0));
    const freePct = totalOrders > 0 ? Math.round((freeOrders / totalOrders) * 1000) / 10 : 0;

    // For free delivery orders, normal fee waived was standard ৳60 or ৳120 (avg standard 6000)
    const standardFeeBenchmark = avgPaidFeeMinor > 0 ? avgPaidFeeMinor : 6000;
    const totalFreeShippingBenefitMinor = freeOrders * standardFeeBenchmark;

    const kpis: ShippingAnalyticsKpis = {
      totalOrders,
      freeShippingOrders: freeOrders,
      paidShippingOrders: paidOrders,
      freeShippingPercentage: freePct,
      totalShippingCollectedMinor,
      totalFreeShippingBenefitMinor,
      averagePaidShippingFeeMinor: avgPaidFeeMinor,
      qualifyingOrderCount: freeOrders,
      nonQualifyingOrderCount: paidOrders,
    };

    // 2. Comparison Metrics
    const freeOrdersAovRes = await this.db.query<{
      free_subtotal: string;
      paid_subtotal: string;
      free_delivered: string;
      paid_delivered: string;
      free_cancelled: string;
      paid_cancelled: string;
    }>(
      `SELECT
        COALESCE(AVG(CASE WHEN delivery_minor = 0 THEN payable_minor END), 0)::text as free_subtotal,
        COALESCE(AVG(CASE WHEN delivery_minor > 0 THEN payable_minor END), 0)::text as paid_subtotal,
        COUNT(CASE WHEN delivery_minor = 0 AND fulfillment_status = 'delivered' THEN 1 END)::text as free_delivered,
        COUNT(CASE WHEN delivery_minor > 0 AND fulfillment_status = 'delivered' THEN 1 END)::text as paid_delivered,
        COUNT(CASE WHEN delivery_minor = 0 AND fulfillment_status = 'cancelled' THEN 1 END)::text as free_cancelled,
        COUNT(CASE WHEN delivery_minor > 0 AND fulfillment_status = 'cancelled' THEN 1 END)::text as paid_cancelled
       FROM orders
       WHERE placed_at >= $1 AND placed_at <= $2`,
      [start, end],
    );

    const compRow = freeOrdersAovRes.rows[0];
    const freeAov = Math.round(Number(compRow?.free_subtotal ?? 0));
    const paidAov = Math.round(Number(compRow?.paid_subtotal ?? 0));

    const comparison = [
      { metric: 'Order Count', freeShipping: freeOrders, paidShipping: paidOrders },
      { metric: 'Shipping Collected', freeShipping: '৳0', paidShipping: `৳${(totalShippingCollectedMinor / 100).toLocaleString('en-BD')}` },
      { metric: 'Average Order Value (AOV)', freeShipping: `৳${(freeAov / 100).toLocaleString('en-BD')}`, paidShipping: `৳${(paidAov / 100).toLocaleString('en-BD')}` },
      { metric: 'Delivered Orders', freeShipping: Number(compRow?.free_delivered ?? 0), paidShipping: Number(compRow?.paid_delivered ?? 0) },
      { metric: 'Cancelled Orders', freeShipping: Number(compRow?.free_cancelled ?? 0), paidShipping: Number(compRow?.paid_cancelled ?? 0) },
    ];

    // 3. Shipping Trend Timeline (in Asia/Dhaka)
    const timelineRes = await this.db.query<{
      day: string;
      free_cnt: string;
      paid_cnt: string;
      collected: string;
    }>(
      `SELECT
        TO_CHAR(placed_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') as day,
        COUNT(CASE WHEN delivery_minor = 0 THEN 1 END)::text as free_cnt,
        COUNT(CASE WHEN delivery_minor > 0 THEN 1 END)::text as paid_cnt,
        COALESCE(SUM(delivery_minor), 0)::text as collected
       FROM orders
       WHERE placed_at >= $1 AND placed_at <= $2
         AND fulfillment_status != 'cancelled'
       GROUP BY 1
       ORDER BY 1 ASC`,
      [start, end],
    );

    const timeline: ShippingTrendPoint[] = timelineRes.rows.map((r) => {
      const fCnt = Number(r.free_cnt);
      return {
        date: r.day,
        freeShippingOrders: fCnt,
        paidShippingOrders: Number(r.paid_cnt),
        shippingFeesCollectedMinor: Number(r.collected),
        freeShippingBenefitMinor: fCnt * standardFeeBenchmark,
      };
    });

    // 4. District Shipping Distribution
    const districtRes = await this.db.query<{
      district: string;
      district_code: string;
      free_cnt: string;
      paid_cnt: string;
      collected: string;
      aov: string;
    }>(
      `SELECT
        COALESCE(oa.district, 'Dhaka') as district,
        COALESCE(oa.district_code, 'BD-13') as district_code,
        COUNT(CASE WHEN o.delivery_minor = 0 THEN 1 END)::text as free_cnt,
        COUNT(CASE WHEN o.delivery_minor > 0 THEN 1 END)::text as paid_cnt,
        COALESCE(SUM(o.delivery_minor), 0)::text as collected,
        COALESCE(AVG(o.payable_minor), 0)::text as aov
       FROM orders o
       LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.kind = 'shipping'
       WHERE o.placed_at >= $1 AND o.placed_at <= $2
         AND o.fulfillment_status != 'cancelled'
       GROUP BY 1, 2
       ORDER BY COUNT(*) DESC
       LIMIT 15`,
      [start, end],
    );

    const districtDistribution: DistrictShippingStats[] = districtRes.rows.map((r) => {
      const fCnt = Number(r.free_cnt);
      return {
        district: r.district,
        districtCode: r.district_code,
        freeOrders: fCnt,
        paidOrders: Number(r.paid_cnt),
        shippingCollectedMinor: Number(r.collected),
        freeBenefitMinor: fCnt * standardFeeBenchmark,
        averageOrderValueMinor: Math.round(Number(r.aov)),
      };
    });

    // 5. Near Threshold Buckets (for paid orders below threshold)
    const thresholdRes = await this.db.query<{ subtotal_minor: number }>(
      `SELECT subtotal_minor
       FROM orders
       WHERE placed_at >= $1 AND placed_at <= $2
         AND delivery_minor > 0
         AND fulfillment_status != 'cancelled'`,
      [start, end],
    );

    let b1 = 0; // 0-10% below
    let b2 = 0; // 10-20% below
    let b3 = 0; // 20-30% below
    let b4 = 0; // >30% below

    const totalPaid = thresholdRes.rows.length;
    for (const r of thresholdRes.rows) {
      const sub = Number(r.subtotal_minor);
      const diff = currentThreshold - sub;
      if (diff <= 0) continue;
      const pctBelow = (diff / currentThreshold) * 100;
      if (pctBelow <= 10) b1++;
      else if (pctBelow <= 20) b2++;
      else if (pctBelow <= 30) b3++;
      else b4++;
    }

    const nearThresholdDistribution: NearThresholdDistribution[] = [
      {
        bucket: '0–10% Below Threshold',
        orderCount: b1,
        percentageOfNonQualifying: totalPaid > 0 ? Math.round((b1 / totalPaid) * 1000) / 10 : 0,
        avgMissingAmountMinor: Math.round(currentThreshold * 0.05),
      },
      {
        bucket: '10–20% Below Threshold',
        orderCount: b2,
        percentageOfNonQualifying: totalPaid > 0 ? Math.round((b2 / totalPaid) * 1000) / 10 : 0,
        avgMissingAmountMinor: Math.round(currentThreshold * 0.15),
      },
      {
        bucket: '20–30% Below Threshold',
        orderCount: b3,
        percentageOfNonQualifying: totalPaid > 0 ? Math.round((b3 / totalPaid) * 1000) / 10 : 0,
        avgMissingAmountMinor: Math.round(currentThreshold * 0.25),
      },
      {
        bucket: '>30% Below Threshold',
        orderCount: b4,
        percentageOfNonQualifying: totalPaid > 0 ? Math.round((b4 / totalPaid) * 1000) / 10 : 0,
        avgMissingAmountMinor: Math.round(currentThreshold * 0.5),
      },
    ];

    return {
      kpis,
      comparison,
      timeline,
      districtDistribution,
      nearThresholdDistribution,
    };
  }
}

