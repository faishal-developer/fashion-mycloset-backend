import { Injectable, Logger, Optional } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';
import { RedisService } from '../../platform/redis/redis.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../platform/errors/error-catalog.js';
import { ConfigurationService } from '../configuration/configuration.service.js';
import { CANONICAL_CONFIGURATION_REGISTRY } from '../configuration/configuration-registry.js';
import { HomepageGraphService } from '../configuration/homepage-graph.service.js';
import { ProductService } from '../../catalog/product.service.js';
import type { ProductCard } from '../../catalog/product.dto.js';
import { CategoryService } from '../../catalog/category.service.js';
import { CollectionService } from '../../catalog/collection.service.js';
import { CampaignService } from '../../marketing/campaign.service.js';
import { STOREFRONT_CONSTANTS } from './storefront.constants.js';
import type {
  BusinessIdentityView,
  CampaignLanding,
  CampaignSummary,
  HomeSection,
  HomeView,
  ImageView,
  NavigationView,
  PolicyVersionSummary,
  PrioritizedTargetView,
  PublicBootstrap,
  PublicReview,
  SupportAvailability,
  SupportWeeklyScheduleItem,
  ThemeView,
  HeroSlideView,
  FlashDealConfigView,
} from './storefront.types.js';

interface MemoryMediaAsset {
  id: string;
  imageUrl: string;
  thumbnailUrl: string | null;
  width: number;
  height: number;
  altI18n: { en: string; bn?: string };
  byteSize: number;
}

interface MemoryReview {
  id: string;
  rating: number;
  body: string;
  displayName: string;
  channel: 'website' | 'phone';
  verifiedPurchase: boolean;
  status: 'published' | 'pending_approval' | 'rejected' | 'archived';
  publishedAt: string;
}

@Injectable()
export class StorefrontService {
  private readonly logger = new Logger(StorefrontService.name);

  // In-memory fallback registries for offline/test environments
  private readonly memoryAssets = new Map<string, MemoryMediaAsset>();
  private readonly memoryReviews: MemoryReview[] = [];

  constructor(
    private readonly db: DatabaseService,
    private readonly configService: ConfigurationService,
    private readonly homepageGraph: HomepageGraphService,
    private readonly productService: ProductService,
    private readonly categoryService: CategoryService,
    private readonly collectionService: CollectionService,
    private readonly campaignService: CampaignService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  /**
   * Resets in-memory mocks for test isolation.
   */
  resetMemoryStore(): void {
    this.memoryAssets.clear();
    this.memoryReviews.length = 0;
  }

  /**
   * Seeds an in-memory media asset for testing.
   */
  seedMemoryMediaAsset(asset: MemoryMediaAsset): void {
    this.memoryAssets.set(asset.id, asset);
  }

  /**
   * Seeds an in-memory review for testing.
   */
  seedMemoryReview(review: MemoryReview): void {
    this.memoryReviews.push(review);
  }

  /**
   * GET /api/v1/storefront/bootstrap
   * Public storefront bootstrap projection (Cache C300, max 64 KiB).
   * Conforms to API SPECIFICATION.md § 4.1 & § 4.2.
   */
  async getBootstrap(locale: 'en' | 'bn'): Promise<PublicBootstrap> {
    const cacheKey = `storefront:bootstrap:${locale}`;
    if (process.env.NODE_ENV !== 'test' && this.redisService?.isReady()) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as PublicBootstrap;
        } catch {
          // Ignore corrupted cache entry and recompute
        }
      }
    }

    // 1. Fetch published configuration sets concurrently
    const [themeSet, identitySet, navSet, supportSet, copySet, policySet] =
      await Promise.all([
        this.configService.getPublishedVersion('theme'),
        this.configService.getPublishedVersion('business_identity'),
        this.configService.getPublishedVersion('navigation'),
        this.configService.getPublishedVersion('support_hours'),
        this.configService.getPublishedVersion('public_copy'),
        this.configService.getPublishedVersion('policies'),
      ]);

    // 2. Format Theme
    const themePayload = (themeSet?.payload ?? {}) as Record<string, any>;
    const theme: ThemeView = {
      colors: themePayload.colors ?? {
        primary: '#1E40AF',
        secondary: '#0F766E',
        background: '#FFFFFF',
        text: '#111827',
        accent: '#F59E0B',
      },
      fontFamily: themePayload.fontFamily ?? 'Inter',
      fontScale: themePayload.fontScale ?? 1.0,
      borderRadius: themePayload.borderRadius ?? 8,
      themeMode: themePayload.themeMode ?? 'light',
    };

    // 3. Format Business Identity
    const idPayload = (identitySet?.payload ?? {}) as Record<string, any>;
    const taglineRaw = idPayload.tagline ?? {};
    const businessIdentity: BusinessIdentityView = {
      name: idPayload.name ?? 'b2cClothMart',
      tagline:
        (locale === 'bn' ? taglineRaw.bn : taglineRaw.en) ||
        taglineRaw.en ||
        '',
      contact: idPayload.contact ?? {
        email: 'support@example.com',
        phone: '+8801700000000',
        address: 'Dhaka, Bangladesh',
      },
      socialLinks: idPayload.socialLinks ?? [],
      trustBadges: idPayload.trustBadges ?? [
        '100% Authentic',
        'Cash on Delivery',
        'Easy 7-day Return',
      ],
    };

    // 4. Format Navigation
    const navPayload = (navSet?.payload ?? {}) as Record<string, any>;
    const rawEntries = Array.isArray(navPayload.entries)
      ? navPayload.entries
      : [];
    const navigation: NavigationView = {
      entries: rawEntries.map((e: any) => ({
        label:
          (locale === 'bn' ? e.label?.bn : e.label?.en) || e.label?.en || '',
        path: e.path ?? '/',
      })),
    };

    // 5. Format Support Availability
    const supportPayload = (supportSet?.payload ?? {}) as Record<string, any>;
    const supportAvailability = this.computeDhakaAvailability(
      supportPayload.weeklySchedule ?? [],
      supportPayload.holidays ?? [],
      supportPayload.timezone ?? 'Asia/Dhaka',
    );

    // 6. Format Public Copy
    const copyPayload = (copySet?.payload ?? {}) as Record<string, any>;
    const publicCopy: Record<string, string> = {};
    for (const [key, val] of Object.entries(copyPayload)) {
      if (val && typeof val === 'object') {
        const localized = (val as any)[locale] || (val as any).en || '';
        publicCopy[key] = String(localized);
      }
    }

    // 7. Format Policy Versions
    const defaultPolicies = (CANONICAL_CONFIGURATION_REGISTRY.policies?.defaultPayload ?? {}) as Record<string, any>;
    const policyPayload = (policySet?.payload && Object.keys(policySet.payload).length > 0
      ? policySet.payload
      : defaultPolicies) as Record<string, any>;
    const policyVersions: PolicyVersionSummary[] = [];
    for (const [key, val] of Object.entries(policyPayload)) {
      if (val && typeof val === 'object') {
        const titleRaw = (val as any).title;
        const title =
          (locale === 'bn' ? titleRaw?.bn : titleRaw?.en) ||
          titleRaw?.en ||
          key;
        policyVersions.push({
          key,
          title,
          version: policySet?.version ?? 1,
        });
      }
    }

    // Determine composite contentRevision
    const revisions = [
      themeSet?.version ?? 1,
      identitySet?.version ?? 1,
      navSet?.version ?? 1,
      supportSet?.version ?? 1,
      copySet?.version ?? 1,
      policySet?.version ?? 1,
    ];
    const contentRevision = Math.max(...revisions);

    const bootstrap: PublicBootstrap = {
      locale,
      contentRevision,
      theme,
      businessIdentity,
      navigation,
      supportAvailability,
      publicCopy,
      policyVersions,
    };

    // Enforce 64 KiB payload ceiling
    const serialized = JSON.stringify(bootstrap);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > STOREFRONT_CONSTANTS.MAX_BOOTSTRAP_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.PAYLOAD_TOO_LARGE, {
        message: `Storefront bootstrap payload exceeded 64 KiB ceiling (${byteSize} bytes).`,
      });
    }

    if (process.env.NODE_ENV !== 'test' && this.redisService?.isReady()) {
      void this.redisService.set(cacheKey, serialized, 300);
    }

    return bootstrap;
  }

  /**
   * GET /api/v1/storefront/home
   * Public storefront home projection (Cache C60, max 256 KiB).
   * Conforms to API SPECIFICATION.md § 4.1 & § 4.2.
   */
  async getHome(locale: 'en' | 'bn', campaignCode?: string): Promise<HomeView> {
    const cacheKey = `storefront:home:${locale}:${campaignCode ?? 'default'}`;
    if (process.env.NODE_ENV !== 'test' && this.redisService?.isReady()) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as HomeView;
        } catch {
          // Ignore corrupted cache entry and recompute
        }
      }
    }

    // 1. Resolve campaign (if provided)
    let campaign: CampaignSummary | null = null;
    if (campaignCode) {
      campaign = await this.resolveCampaignSummary(campaignCode, locale);
    }

    // 2. Load published homepage configuration
    const homepageSet =
      await this.configService.getPublishedVersion('homepage');
    const contentRevision = homepageSet?.version ?? 1;
    const publicationAt = homepageSet?.publishedAt ?? new Date().toISOString();
    const rawSections = homepageSet?.homepageSections ?? [];

    // Filter enabled sections and limit to initial 8 sections
    const enabledSections = rawSections
      .filter((s) => s.enabled !== false)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .slice(0, STOREFRONT_CONSTANTS.MAX_HOME_SECTIONS);

    // Track distinct product card IDs across the entire home view (max 48)
    const distinctProductIds = new Set<string>();
    const sections: HomeSection[] = [];

    for (const sec of enabledSections) {
      const title =
        (locale === 'bn' ? sec.title?.bn : sec.title?.en) ||
        sec.title?.en ||
        '';

      const banner = sec.bannerAssetId
        ? await this.resolveImageView(sec.bannerAssetId, locale)
        : null;

      const presentation = sec.presentation ?? {
        columns: 4,
        cardLimit: 8,
        alignment: 'start',
      };

      const homeSection: HomeSection = {
        key: sec.sectionKey,
        type: sec.type,
        title,
        banner,
        presentation,
      };

      // Handle section types
      if (homeSection.type === 'primary_categories') {
        // Resolve 4 root categories
        try {
          homeSection.categories =
            await this.categoryService.getPublicRoots(locale);
        } catch (err) {
          this.logger.warn(`Failed resolving primary categories: ${err}`);
          homeSection.categories = [];
        }
      } else if (homeSection.type === 'testimonials') {
        // Resolve published verified reviews (max 8)
        homeSection.testimonials = await this.resolvePublicReviews();
      } else if (homeSection.type === 'recently_viewed') {
        // Shared public projection: no private browsing history leaked
        homeSection.products = [];
      } else {
        // Product card sections (hero, campaign, new_arrivals, trending, bestsellers, offers, custom_collection)
        const targetList = sec.targets ?? [];
        const cardLimit = Math.min(
          presentation.cardLimit ?? STOREFRONT_CONSTANTS.MAX_CARDS_PER_SECTION,
          STOREFRONT_CONSTANTS.MAX_CARDS_PER_SECTION,
        );

        const targetProductIds: string[] = [];
        for (const t of targetList) {
          const prodId = t.kind === 'product' ? t.targetId : null;
          if (prodId && typeof prodId === 'string') {
            // Check global distinct cards ceiling
            if (
              distinctProductIds.size <
              STOREFRONT_CONSTANTS.MAX_DISTINCT_HOME_CARDS
            ) {
              targetProductIds.push(prodId);
              distinctProductIds.add(prodId);
            }
          }
          if (targetProductIds.length >= cardLimit) break;
        }

        if (targetProductIds.length > 0) {
          try {
            homeSection.products =
              await this.productService.resolveProductCards(
                targetProductIds,
                locale,
              );
          } catch (err) {
            this.logger.warn(
              `Failed resolving product cards for section ${homeSection.key}: ${err}`,
            );
            homeSection.products = [];
          }
        } else {
          homeSection.products = [];
        }
      }

      sections.push(homeSection);
    }

    const defaultHeroSlides: HeroSlideView[] = [
      {
        id: 'slide-1',
        badgeEn: 'Festive Eid 2026 Collection',
        badgeBn: 'ঈদ উৎসব স্পেশাল কালেকশন ২০২৬',
        titleEn: 'Heritage Handloom & Royal Jamdani',
        titleBn: 'ঐতিহ্যবাহী ঢাকাই জামদানি ও রাজকীয় সিল্ক',
        subtitleEn:
          'Crafted by legendary weavers of Bangladesh. Experience sheer luxury with intricate zari embroidery.',
        subtitleBn:
          'বাংলার ঐতিহ্যবাহী তাঁতিদের নিপুণ হাতের কাজ। সোনালী জরির নকশা ও নিখুঁত ফিনিশিংয়ে অনন্য উৎসবের রূপ।',
        ctaTextEn: "Shop Women's Ethnic",
        ctaTextBn: 'শাড়ির কালেকশন দেখুন',
        ctaHref: '/category/clothing',
        secondaryCtaEn: 'View Flash Deals',
        secondaryCtaBn: 'ফ্ল্যাশ ডিল দেখুন',
        secondaryCtaHref: '/search?filter=flash_deals',
        promoCode: 'EID2026',
        promoTextEn: 'Use code EID2026 for extra 20% discount',
        promoTextBn: 'EID2026 কোড ব্যবহারে বাড়তি ২০% ছাড়',
        imageUrl:
          'https://images.unsplash.com/photo-1610030469983-98e550d6193c?auto=format&fit=crop&w=1400&q=80',
        bgGradient: 'from-amber-950/80 via-slate-900/60 to-slate-950/90',
      },
      {
        id: 'slide-2',
        badgeEn: "Men's Luxury Edition",
        badgeBn: 'পুরুষদের প্রিমিয়াম সংস্করণ',
        titleEn: 'Master-Tailored Jacquard Panjabi',
        titleBn: 'অভিজাত জাকোয়ার্ড ও কটন পাঞ্জাবি',
        subtitleEn:
          '100% fine combed cotton and contemporary cut. Defined for Friday prayers, weddings, and celebrations.',
        subtitleBn:
          '১০০% প্রিমিয়াম সুতি ও আকর্ষণীয় কাটিং। জুমার নামাজ, বিয়ে এবং যেকোনো উৎসবের জন্য শ্রেষ্ঠ পছন্দ।',
        ctaTextEn: "Explore Men's Wear",
        ctaTextBn: 'পাঞ্জাবি ও পুরুষদের পোশাক',
        ctaHref: '/category/clothing',
        secondaryCtaEn: 'View Accessories',
        secondaryCtaBn: 'লেদার এক্সেসরিজ',
        secondaryCtaHref: '/category/bags',
        promoCode: 'MEN15',
        promoTextEn: 'Use code MEN15 for 15% OFF',
        promoTextBn: 'MEN15 ব্যবহারে পাচ্ছেন ১৫% ছাড়',
        imageUrl:
          'https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?auto=format&fit=crop&w=1400&q=80',
        bgGradient: 'from-sky-950/80 via-slate-900/60 to-slate-950/90',
      },
      {
        id: 'slide-3',
        badgeEn: 'Pure Heritage Leather',
        badgeBn: 'খাঁটি দেশীয় লেদার ক্রাফট',
        titleEn: 'Executive Handcrafted Leather Bags',
        titleBn: 'হাতে তৈরি ১০০% জেনুইন লেদার ব্যাগ ও ব্যাকপ্যাক',
        subtitleEn:
          'Full-grain cowhide leather engineered for everyday durability, tech laptops, and global travel.',
        subtitleBn:
          'আসল গরুর চামড়ায় নিপুণ কারিগরদের তৈরি। ল্যাপটপ এবং দীর্ঘ ভ্রমণে স্থায়িত্বের বিশ্বস্ত সঙ্গী।',
        ctaTextEn: 'Discover Bags',
        ctaTextBn: 'ব্যাগ কালেকশন দেখুন',
        ctaHref: '/category/bags',
        secondaryCtaEn: 'All Departments',
        secondaryCtaBn: 'সব বিভাগ',
        secondaryCtaHref: '/categories',
        promoCode: 'LEATHER10',
        promoTextEn: 'Complimentary Leather Conditioner Included',
        promoTextBn: 'ফ্রি লেদার কন্ডিশনার সাথে দেওয়া হচ্ছে',
        imageUrl:
          'https://images.unsplash.com/photo-1548036328-c9fa89d128fa?auto=format&fit=crop&w=1400&q=80',
        bgGradient: 'from-stone-950/80 via-slate-900/60 to-slate-950/90',
      },
      {
        id: 'slide-4',
        badgeEn: 'Royal 24K Gold Plated',
        badgeBn: '২৪ ক্যারেট গোল্ড প্লেটেড কালেকশন',
        titleEn: 'Antique Kundan & Bridal Chokers',
        titleBn: 'জমকালো ব্রাইডাল কুন্দন ও চোকার সেট',
        subtitleEn:
          'Authentic heritage aesthetics with micro-plated 24K gold and a 1-year durability guarantee.',
        subtitleBn:
          'আসল সোনার মতো উজ্জ্বল ফিনিশিং, প্রিমিয়াম পাথর এবং ১ বছরের কালার গ্যারান্টি।',
        ctaTextEn: 'Shop Bridal Jewellery',
        ctaTextBn: 'জুয়েলারি কালেকশন',
        ctaHref: '/category/jewellery-imitation-gold',
        secondaryCtaEn: 'Baby Collection',
        secondaryCtaBn: 'বেবি প্রোডাক্টস',
        secondaryCtaHref: '/category/baby-products',
        promoCode: 'ROYAL20',
        promoTextEn: 'Free Gift Box with every Jewellery Order',
        promoTextBn: 'জুয়েলারি অর্ডারে আকর্ষণীয় গিফট বক্স ফ্রি',
        imageUrl:
          'https://images.unsplash.com/photo-1535632066927-ab7c9ab60908?auto=format&fit=crop&w=1400&q=80',
        bgGradient: 'from-rose-950/80 via-slate-900/60 to-slate-950/90',
      },
    ];

    const flashEndsAt = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
    let flashDealProducts: ProductCard[] = [];
    try {
      const prodRes = await this.productService.getPublicProducts({
        locale,
        limit: 12,
        sort: 'trending',
        options: {},
      });
      flashDealProducts = prodRes.data
        .filter(
          (p) =>
            p.compareAtMinor &&
            Number(p.compareAtMinor) > Number(p.priceFromMinor),
        )
        .slice(0, 4);
    } catch {
      flashDealProducts = [];
    }

    const flashDeals: FlashDealConfigView = {
      endsAt: (homepageSet?.payload?.flashDeals as any)?.endsAt || flashEndsAt,
      durationHours:
        (homepageSet?.payload?.flashDeals as any)?.durationHours || 6,
      products: flashDealProducts,
    };

    const homeView: HomeView = {
      contentRevision,
      campaign,
      sections,
      publicationAt,
      heroSlides:
        (homepageSet?.payload?.heroSlides as any) || defaultHeroSlides,
      flashDeals,
    };

    // Enforce 256 KiB payload ceiling
    const serialized = JSON.stringify(homeView);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > STOREFRONT_CONSTANTS.MAX_HOME_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.PAYLOAD_TOO_LARGE, {
        message: `Storefront home payload exceeded 256 KiB ceiling (${byteSize} bytes).`,
      });
    }

    if (process.env.NODE_ENV !== 'test' && this.redisService?.isReady()) {
      void this.redisService.set(cacheKey, serialized, 60);
    }

    return homeView;
  }

  /**
   * GET /api/v1/content/campaigns/:code
   * Public campaign landing projection (Cache C60).
   * Conforms to API SPECIFICATION.md § 4.1 & § 4.2.
   */
  async getCampaignLanding(
    code: string,
    locale: 'en' | 'bn',
  ): Promise<CampaignLanding> {
    const now = new Date();

    let campaignRow: any = null;
    let targets: any[] = [];

    if (this.db.isConfigured()) {
      const res = await this.db.query<any>(
        `SELECT id, public_code, name, source, medium, landing_path,
                banner_asset_id, presentation, starts_at, ends_at, status
         FROM campaigns
         WHERE public_code = $1;`,
        [code],
      );
      campaignRow = res.rows[0];

      if (campaignRow) {
        const targetsRes = await this.db.query<any>(
          `SELECT id, campaign_id, product_id, collection_id, category_id, priority
           FROM campaign_targets
           WHERE campaign_id = $1
           ORDER BY priority ASC, created_at ASC;`,
          [campaignRow.id],
        );
        targets = targetsRes.rows;
      }
    } else {
      // In-memory campaign search
      const authority = {
        staffId: 'system',
        userId: 'system',
        roleCode: 'super_admin' as const,
        staffStatus: 'active' as const,
        userStatus: 'active',
        permissionRevision: 1,
        isSuperAdmin: true,
        isGovernance: true,
        permissions: new Set(['*']),
        hasPermission: () => true,
        hasAllPermissions: () => true,
      };

      const list = await this.campaignService.listCampaigns(
        { q: code },
        authority,
      );
      const match = list.data.find(
        (c) => c.publicCode.toLowerCase() === code.toLowerCase(),
      );
      if (match) {
        const full = await this.campaignService.getCampaignById(
          match.id,
          authority,
        );
        campaignRow = {
          id: full.campaign.id,
          public_code: full.campaign.publicCode,
          name: full.campaign.name,
          source: full.campaign.source,
          medium: full.campaign.medium,
          landing_path: full.campaign.landingPath,
          banner_asset_id: full.campaign.bannerAssetId,
          presentation: full.campaign.presentation,
          starts_at: full.campaign.startsAt,
          ends_at: full.campaign.endsAt,
          status: full.campaign.status,
        };
        targets = full.campaign.targets ?? [];
      }
    }

    // 404 if not found or not active or outside active schedule
    if (!campaignRow) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Campaign with code "${code}" not found.`,
      });
    }

    if (campaignRow.status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Campaign with code "${code}" is not active.`,
      });
    }

    const startsAt = new Date(campaignRow.starts_at);
    if (now.getTime() < startsAt.getTime()) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Campaign with code "${code}" has not started yet.`,
      });
    }

    if (campaignRow.ends_at) {
      const endsAt = new Date(campaignRow.ends_at);
      if (now.getTime() > endsAt.getTime()) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Campaign with code "${code}" has expired.`,
        });
      }
    }

    // Resolve banner
    const banner = campaignRow.banner_asset_id
      ? await this.resolveImageView(campaignRow.banner_asset_id, locale)
      : null;

    // Resolve targets
    const prioritizedTargets: PrioritizedTargetView[] = [];
    for (const t of targets) {
      let kind: 'product' | 'collection' | 'category' = 'product';
      let targetId = '';

      if (t.product_id || t.productId || t.kind === 'product') {
        kind = 'product';
        targetId = t.product_id ?? t.productId ?? t.targetId;
      } else if (t.collection_id || t.collectionId || t.kind === 'collection') {
        kind = 'collection';
        targetId = t.collection_id ?? t.collectionId ?? t.targetId;
      } else if (t.category_id || t.categoryId || t.kind === 'category') {
        kind = 'category';
        targetId = t.category_id ?? t.categoryId ?? t.targetId;
      }

      const item: PrioritizedTargetView = {
        kind,
        targetId,
        priority: t.priority ?? 0,
      };

      if (kind === 'product' && targetId) {
        try {
          const cards = await this.productService.resolveProductCards(
            [targetId],
            locale,
          );
          if (cards.length > 0) {
            item.product = cards[0];
          }
        } catch {
          // ignore individual card failure
        }
      }

      prioritizedTargets.push(item);
    }

    // Fetch published home revision
    const homepageSet =
      await this.configService.getPublishedVersion('homepage');
    const homeRevision = homepageSet?.version ?? 1;

    const presentation =
      typeof campaignRow.presentation === 'string'
        ? JSON.parse(campaignRow.presentation)
        : (campaignRow.presentation ?? { layout: 'standard' });

    return {
      code: campaignRow.public_code,
      name: campaignRow.name,
      source: campaignRow.source,
      medium: campaignRow.medium,
      landingPath: campaignRow.landing_path,
      banner,
      presentation,
      prioritizedTargets,
      homeRevision,
    };
  }

  // --- Internal Resolvers ---

  private async resolveCampaignSummary(
    campaignCode: string,
    locale: 'en' | 'bn',
  ): Promise<CampaignSummary | null> {
    const now = new Date();

    let row: any = null;
    if (this.db.isConfigured()) {
      const res = await this.db.query<any>(
        `SELECT public_code, name, source, medium, landing_path, banner_asset_id,
                presentation, starts_at, ends_at, status
         FROM campaigns
         WHERE public_code = $1;`,
        [campaignCode],
      );
      row = res.rows[0];
    } else {
      const authority = {
        staffId: 'system',
        userId: 'system',
        roleCode: 'super_admin' as const,
        staffStatus: 'active' as const,
        userStatus: 'active',
        permissionRevision: 1,
        isSuperAdmin: true,
        isGovernance: true,
        permissions: new Set(['*']),
        hasPermission: () => true,
        hasAllPermissions: () => true,
      };

      const list = await this.campaignService.listCampaigns(
        { q: campaignCode },
        authority,
      );
      const match = list.data.find(
        (c) => c.publicCode.toLowerCase() === campaignCode.toLowerCase(),
      );
      if (match) {
        row = {
          public_code: match.publicCode,
          name: match.name,
          source: match.source,
          medium: match.medium,
          landing_path: match.landingPath,
          banner_asset_id: match.bannerAssetId,
          presentation: match.presentation,
          starts_at: match.startsAt,
          ends_at: match.endsAt,
          status: match.status,
        };
      }
    }

    if (!row || row.status !== 'active') {
      return null;
    }

    const startsAt = new Date(row.starts_at);
    if (now.getTime() < startsAt.getTime()) {
      return null;
    }

    if (row.ends_at) {
      const endsAt = new Date(row.ends_at);
      if (now.getTime() > endsAt.getTime()) {
        return null;
      }
    }

    const banner = row.banner_asset_id
      ? await this.resolveImageView(row.banner_asset_id, locale)
      : null;

    const presentation =
      typeof row.presentation === 'string'
        ? JSON.parse(row.presentation)
        : (row.presentation ?? { layout: 'standard' });

    return {
      code: row.public_code,
      name: row.name,
      source: row.source,
      medium: row.medium,
      landingPath: row.landing_path,
      banner,
      presentation,
    };
  }

  private async resolveImageView(
    assetId: string,
    locale: 'en' | 'bn',
  ): Promise<ImageView | null> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        image_url: string;
        thumbnail_url: string | null;
        width: number;
        height: number;
        alt_i18n: any;
        byte_size: number;
      }>(
        `SELECT id, image_url, thumbnail_url, width, height, alt_i18n, byte_size
         FROM media_assets
         WHERE id = $1;`,
        [assetId],
      );
      const row = res.rows[0];
      if (!row) return null;

      const altRaw = row.alt_i18n;
      const alt =
        typeof altRaw === 'object' && altRaw !== null
          ? (locale === 'bn' ? altRaw.bn : altRaw.en) || altRaw.en || ''
          : '';

      return {
        url: row.image_url,
        thumbnailUrl: row.thumbnail_url,
        width: Number(row.width),
        height: Number(row.height),
        alt,
        byteSize: Number(row.byte_size),
      };
    }

    const mem = this.memoryAssets.get(assetId);
    if (!mem) return null;

    return {
      url: mem.imageUrl,
      thumbnailUrl: mem.thumbnailUrl,
      width: mem.width,
      height: mem.height,
      alt:
        (locale === 'bn' ? mem.altI18n.bn : mem.altI18n.en) ||
        mem.altI18n.en ||
        '',
      byteSize: mem.byteSize,
    };
  }

  private async resolvePublicReviews(): Promise<PublicReview[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<any>(
        `SELECT id, rating, body, verified_purchase, channel, published_at
         FROM reviews
         WHERE status = 'published'
         ORDER BY published_at DESC, id DESC
         LIMIT 8;`,
      );
      return res.rows.map((r: any) => ({
        id: r.id,
        rating: Number(r.rating),
        body: r.body,
        displayName: 'Verified Buyer',
        channel: r.channel as 'website' | 'phone',
        verifiedPurchase: Boolean(r.verified_purchase),
        publishedAt:
          r.published_at instanceof Date
            ? r.published_at.toISOString()
            : String(r.published_at),
      }));
    }

    return this.memoryReviews
      .filter((r) => r.status === 'published')
      .slice(0, 8)
      .map((r) => ({
        id: r.id,
        rating: r.rating,
        body: r.body,
        displayName: r.displayName,
        channel: r.channel,
        verifiedPurchase: r.verifiedPurchase,
        publishedAt: r.publishedAt,
      }));
  }

  private computeDhakaAvailability(
    weeklySchedule: SupportWeeklyScheduleItem[],
    holidays: string[],
    timezone: string,
  ): SupportAvailability {
    const now = new Date();
    // Compute current time in Asia/Dhaka
    const dhakaStr = now.toLocaleString('en-US', { timeZone: timezone });
    const dhakaDate = new Date(dhakaStr);
    const dayOfWeek = dhakaDate.getDay();
    const currentMinutes = dhakaDate.getHours() * 60 + dhakaDate.getMinutes();

    const year = dhakaDate.getFullYear();
    const month = String(dhakaDate.getMonth() + 1).padStart(2, '0');
    const day = String(dhakaDate.getDate()).padStart(2, '0');
    const todayKey = `${year}-${month}-${day}`;

    const isHoliday = holidays.includes(todayKey);
    const todaySchedule = weeklySchedule.find((s) => s.dayOfWeek === dayOfWeek);

    let isCurrentlyOpen = false;
    if (
      !isHoliday &&
      todaySchedule &&
      !todaySchedule.isClosed &&
      typeof todaySchedule.open === 'string' &&
      typeof todaySchedule.close === 'string'
    ) {
      const [openH, openM] = todaySchedule.open.split(':').map(Number);
      const [closeH, closeM] = todaySchedule.close.split(':').map(Number);
      const openMinutes = (openH || 0) * 60 + (openM || 0);
      const closeMinutes = (closeH || 0) * 60 + (closeM || 0);
      isCurrentlyOpen =
        currentMinutes >= openMinutes && currentMinutes < closeMinutes;
    }

    return {
      timezone,
      isCurrentlyOpen,
      weeklySchedule,
      holidays,
      activeContactChannels: ['chat', 'email', 'phone'],
      offlineMessage: isCurrentlyOpen
        ? undefined
        : 'Our customer support team is currently offline. Please leave a message.',
    };
  }
}
