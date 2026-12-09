import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { OrderReportValidatorService } from './rep-001.validator.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  CampaignReportQuery,
  CampaignReport,
  CampaignReportRow,
} from './rep-003.types.js';

export interface InMemCampaignStat {
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  views: number;
  sessions: number;
  convertingSessions: number;
  orders: number;
  revenueMinor: bigint;
  spendMinor: bigint;
}

@Injectable()
export class CampaignsReportService {
  private readonly logger = new Logger(CampaignsReportService.name);

  // In-memory simulation stats
  private readonly memoryCampaigns = new Map<string, InMemCampaignStat>();

  constructor(
    private readonly db: DatabaseService,
    private readonly validator: OrderReportValidatorService,
  ) {}

  clearMemory(): void {
    this.memoryCampaigns.clear();
  }

  seedCampaign(stat: InMemCampaignStat): void {
    this.memoryCampaigns.set(stat.campaignId, stat);
  }

  async getCampaignReport(
    query: CampaignReportQuery,
    authority: EffectiveStaffAuthority,
  ): Promise<CampaignReport> {
    const resolved = this.validator.validateAndResolveQuery({
      preset: query.preset ?? 'last_30_days',
      startDate: query.startDate ?? query.from,
      endDate: query.endDate ?? query.to,
      from: query.from,
      to: query.to,
      limit: query.limit,
      cursor: query.cursor,
    });

    const hasFinanceView = authority.hasPermission('finance.view');
    const revenueBasis = query.revenueBasis ?? 'placed';

    const all = Array.from(this.memoryCampaigns.values());
    const filtered = query.campaignId
      ? all.filter((c) => c.campaignId === query.campaignId)
      : all;

    const rows: CampaignReportRow[] = filtered.map((c) => {
      const conversionRate =
        c.sessions > 0
          ? Math.round((c.convertingSessions / c.sessions) * 10000) / 10000
          : null;

      let revenueMinor: string | null = null;
      let spendMinor: string | null = null;
      let cpaMinor: string | null = null;
      let roas: number | null = null;

      if (hasFinanceView) {
        revenueMinor = c.revenueMinor.toString();
        spendMinor = c.spendMinor.toString();

        // CPA = spend / convertingSessions (or spend / orders)
        if (c.orders > 0 && c.spendMinor > 0n) {
          cpaMinor = (c.spendMinor / BigInt(c.orders)).toString();
        }

        // ROAS = revenue / spend
        if (c.spendMinor > 0n) {
          roas =
            Math.round((Number(c.revenueMinor) / Number(c.spendMinor)) * 100) /
            100;
        }
      }

      return {
        campaignId: c.campaignId,
        campaignCode: c.campaignCode,
        campaignName: c.campaignName,
        views: c.views,
        sessions: c.sessions,
        convertingSessions: c.convertingSessions,
        orders: c.orders,
        conversionRate,
        revenueMinor,
        spendMinor,
        cpaMinor,
        roas,
      };
    });

    const limit = query.limit ?? 50;
    const paged = rows.slice(0, limit);
    const hasMore = rows.length > limit;

    return {
      model: 'last_touch',
      period: {
        from: resolved.startUtc.toISOString(),
        to: resolved.endUtc.toISOString(),
        timezone: 'Asia/Dhaka',
      },
      revenueBasis,
      coverage: 'complete',
      acquisitionBasis: 'last_touch_cohort',
      campaigns: paged,
      pagination: {
        nextCursor: null,
        hasMore,
      },
      asOf: new Date().toISOString(),
    };
  }
}
