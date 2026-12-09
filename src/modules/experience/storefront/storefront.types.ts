import type {
  HomepageSectionPresentation,
  HomepageSectionType,
} from '../configuration/configuration.types.js';
import type { CategoryNode } from '../../catalog/category.dto.js';
import type { CollectionView } from '../../catalog/collection.dto.js';
import type { ProductCard, ImageView } from '../../catalog/product.dto.js';

export type { ImageView };

export interface SupportWeeklyScheduleItem {
  dayOfWeek: number;
  open: string;
  close: string;
  isClosed: boolean;
}

export interface SupportAvailability {
  timezone: string;
  isCurrentlyOpen: boolean;
  weeklySchedule: SupportWeeklyScheduleItem[];
  holidays: string[];
  activeContactChannels: string[];
  offlineMessage?: string;
}

export interface ThemeView {
  colors: {
    primary: string;
    secondary: string;
    background: string;
    text: string;
    accent: string;
  };
  fontFamily: string;
  fontScale: number;
  borderRadius: number;
  themeMode: 'light' | 'dark' | 'system';
}

export interface BusinessIdentityView {
  name: string;
  tagline: string;
  contact: {
    email: string;
    phone: string;
    address: string;
  };
  socialLinks: Array<{ platform: string; url: string }>;
  trustBadges: string[];
}

export interface NavigationEntryView {
  label: string;
  path: string;
}

export interface NavigationView {
  entries: NavigationEntryView[];
}

export interface PolicyVersionSummary {
  key: string;
  title: string;
  version: number;
}

export interface PublicBootstrap {
  locale: 'en' | 'bn';
  contentRevision: string | number;
  theme: ThemeView;
  businessIdentity: BusinessIdentityView;
  navigation: NavigationView;
  supportAvailability: SupportAvailability;
  publicCopy: Record<string, string>;
  policyVersions: PolicyVersionSummary[];
}

export interface CampaignSummary {
  code: string;
  name: string;
  source: string;
  medium: string;
  landingPath: string;
  banner: ImageView | null;
  presentation: {
    layout: 'standard' | 'focused';
    accentColor?: string;
  };
}

export interface PublicReview {
  id: string;
  rating: number;
  body: string;
  displayName: string;
  channel: 'website' | 'phone';
  verifiedPurchase: boolean;
  publishedAt: string;
}

export interface HomeSection {
  key: string;
  type: HomepageSectionType;
  title: string;
  banner: ImageView | null;
  presentation: HomepageSectionPresentation;
  products?: ProductCard[];
  categories?: CategoryNode[];
  testimonials?: PublicReview[];
}

export interface HeroSlideView {
  id: string;
  badgeEn: string;
  badgeBn: string;
  titleEn: string;
  titleBn: string;
  subtitleEn: string;
  subtitleBn: string;
  ctaTextEn: string;
  ctaTextBn: string;
  ctaHref: string;
  secondaryCtaEn?: string;
  secondaryCtaBn?: string;
  secondaryCtaHref?: string;
  promoCode?: string;
  promoTextEn?: string;
  promoTextBn?: string;
  imageUrl: string;
  bgGradient?: string;
}

export interface FlashDealConfigView {
  endsAt: string;
  durationHours: number;
  products?: ProductCard[];
}

export interface HomeView {
  contentRevision: string | number;
  campaign: CampaignSummary | null;
  sections: HomeSection[];
  publicationAt: string;
  heroSlides?: HeroSlideView[];
  flashDeals?: FlashDealConfigView;
}

export interface PrioritizedTargetView {
  kind: 'product' | 'collection' | 'category';
  targetId: string;
  priority: number;
  product?: ProductCard;
  collection?: CollectionView;
  category?: CategoryNode;
}

export interface CampaignLanding {
  code: string;
  name: string;
  source: string;
  medium: string;
  landingPath: string;
  banner: ImageView | null;
  presentation: {
    layout: 'standard' | 'focused';
    accentColor?: string;
  };
  prioritizedTargets: PrioritizedTargetView[];
  homeRevision: string | number;
}

export interface StorefrontBootstrapQuery {
  locale: 'en' | 'bn';
}

export interface StorefrontHomeQuery {
  locale: 'en' | 'bn';
  campaignCode?: string;
}

export interface CampaignLandingQuery {
  locale: 'en' | 'bn';
}
