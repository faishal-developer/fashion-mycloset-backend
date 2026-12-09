import type { SupportAvailability } from '../experience/storefront/storefront.types.js';

export type ConversationStatus =
  'open' | 'waiting_customer' | 'waiting_staff' | 'closed';

export type MessageSenderKind = 'customer' | 'guest' | 'staff' | 'system';

export interface MessageInput {
  clientMessageKey: string; // UUID v4
  body: string; // 1..4000 characters
}

export interface ConversationInput {
  productId?: string; // UUID
  orderId?: string; // UUID
  firstMessage: MessageInput;
}

export interface ProductSummaryView {
  id: string;
  title: string;
  slug?: string;
}

export type SupportAvailabilityView = SupportAvailability;

export interface ConversationView {
  id: string;
  status: ConversationStatus;
  productSummary: ProductSummaryView | null;
  orderPublicNumber: string | null;
  lastMessageAt: string | null;
  unreadCount: number;
  supportAvailability: SupportAvailabilityView;
}

export interface MessageView {
  id: string;
  conversationId: string;
  senderKind: MessageSenderKind;
  body: string;
  sentAt: string;
  readAt: string | null;
}

export interface ConversationCreated {
  conversation: ConversationView;
  message: MessageView;
  conversationToken: string | null;
}

export interface CustomerCallerContext {
  type: 'customer';
  customerProfileId: string;
  userId: string;
  displayName: string;
  email?: string;
  phone?: string;
}

export interface GuestCallerContext {
  type: 'guest';
  rawGuestToken?: string;
  guestTokenHash?: string;
  guestOrderToken?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface StaffCallerEngagementContext {
  type: 'staff';
  staffId: string;
  userId: string;
  displayName?: string;
}

export type CallerEngagementContext =
  CustomerCallerContext | GuestCallerContext | StaffCallerEngagementContext;

export type CustomerCallerEngagementContext = CustomerCallerContext;

export interface ConversationRow {
  id: string;
  customer_id: string | null;
  guest_token_hash: string | null;
  product_id: string | null;
  order_id: string | null;
  assigned_staff_id: string | null;
  status: ConversationStatus;
  last_message_at: Date | string | null;
  updated_at: Date | string;
  created_at: Date | string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  sender_user_id: string | null;
  sender_kind: MessageSenderKind;
  client_message_key: string;
  body: string;
  sent_at: Date | string;
  read_at: Date | string | null;
  created_at: Date | string;
}

export interface ConversationListQuery {
  limit?: number;
  cursor?: string;
}

export interface MessageQuery {
  after?: string;
  before?: string;
  limit?: number;
}

export interface MessagePageMeta {
  nextCursor: string | null;
  prevCursor: string | null;
  hasMore: boolean;
  serverTime: string;
  recommendedPollSeconds: number;
}

export interface MessagePage {
  data: MessageView[];
  meta: MessagePageMeta;
}

export interface ReadMarkerInput {
  throughMessageId: string;
}

export interface AdminConversationView extends ConversationView {
  customerId: string | null;
  customerDisplayName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  assignedStaffId: string | null;
  assignedStaffDisplayName: string | null;
  lastMessagePreview: string | null;
  isGuest: boolean;
  updatedAt: string;
  createdAt: string;
}

export interface ConversationPatchInput {
  status?: ConversationStatus;
  assignedStaffId?: string | null;
}

export interface AdminConversationListQuery {
  cursor?: string;
  limit?: number;
  status?: ConversationStatus;
  unreadOnly?: boolean;
  assignedStaffId?: string; // UUID or 'unassigned'
}

export interface CannedReplyView {
  id: string;
  title: string;
  content: {
    en: string;
    bn?: string;
  };
  category?: string;
}

export type ProductRequestStatus =
  'new' | 'reviewing' | 'available' | 'contacted' | 'closed' | 'rejected';

export interface ProductRequestContact {
  channel: 'email' | 'sms';
  value: string;
}

export interface ProductRequestInput {
  desiredName: string;
  contact: ProductRequestContact;
  categoryId?: string | null;
  variantId?: string | null;
  preferredVariation?: Record<string, unknown> | null;
  minPriceMinor?: number | null;
  maxPriceMinor?: number | null;
  referenceUrl?: string | null;
  comments?: string | null;
}

export interface ProductRequestPatchInput {
  status?: ProductRequestStatus;
  assignedStaffId?: string | null;
  categoryId?: string | null;
  variantId?: string | null;
}

export interface ProductRequestView {
  id: string;
  desiredName: string;
  categoryId: string | null;
  variantId: string | null;
  preferredVariation: Record<string, unknown>;
  minPriceMinor: number | null;
  maxPriceMinor: number | null;
  referenceUrl: string | null;
  comments: string | null;
  status: ProductRequestStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AdminProductRequestSummaryView {
  id: string;
  desiredName: string;
  customerId: string | null;
  customerDisplayName: string | null;
  categoryId: string | null;
  categoryTitle: string | null;
  variantId: string | null;
  variantTitle: string | null;
  assignedStaffId: string | null;
  assignedStaffDisplayName: string | null;
  preferredVariation: Record<string, unknown>;
  minPriceMinor: number | null;
  maxPriceMinor: number | null;
  referenceUrl: string | null;
  comments: string | null;
  status: ProductRequestStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AdminProductRequestDetailView extends AdminProductRequestSummaryView {
  contact: ProductRequestContact;
}

export interface AdminProductRequestListQuery {
  cursor?: string;
  limit?: number;
  status?: ProductRequestStatus;
  categoryId?: string;
  variantId?: string;
}

export interface ProductRequestRecord {
  id: string;
  customer_id: string | null;
  category_id: string | null;
  variant_id: string | null;
  assigned_staff_id: string | null;
  desired_name: string;
  preferred_variation: Record<string, unknown>;
  min_price_minor: bigint | null;
  max_price_minor: bigint | null;
  contact_ciphertext: Buffer;
  contact_hash: string;
  reference_url: string | null;
  comments: string | null;
  status: ProductRequestStatus;
  updated_at: Date;
  created_at: Date;
}

// -------------------------------------------------------------
// Reviews Domain Types (ENG-005)
// -------------------------------------------------------------

export type ReviewStatus = 'pending' | 'published' | 'rejected' | 'withdrawn';
export type ReviewChannel = 'website' | 'phone';

export interface WebsitePublicationConsentInput {
  policyVersion: string;
  granted: true;
}

export interface PhonePublicationConsentInput {
  policyVersion: string;
  method: 'phone';
  granted: true;
  recordedAt: string; // ISO8601
  evidenceSummary: string; // 1..500
}

export interface WebsiteReviewInput {
  productId: string;
  orderItemId: string;
  rating: number; // 1..5
  body: string; // 10..3000
  displayName: string; // 1..100
  publicationConsent: WebsitePublicationConsentInput;
}

export interface PhoneReviewInput {
  productId: string;
  rating: number; // 1..5
  body: string; // 10..3000
  displayName: string; // 1..100
  customerId?: string | null;
  orderItemId?: string | null;
  publicationConsent: PhonePublicationConsentInput;
}

export interface ReviewEditInput {
  rating?: number;
  body?: string;
  displayName?: string;
  reason: string; // 1..500
}

export interface ReviewModerateInput {
  status: 'published' | 'rejected' | 'withdrawn';
  reason: string; // 1..500
}

export interface PublicReview {
  id: string;
  rating: number;
  body: string;
  displayName: string;
  channel: ReviewChannel;
  verifiedPurchase: boolean;
  publishedAt: string | null;
}

export interface ReviewAggregateSummary {
  averageRating: number;
  totalCount: number;
  ratingDistribution: Record<'1' | '2' | '3' | '4' | '5', number>;
}

export interface PublicReviewPage {
  items: PublicReview[];
  data?: PublicReview[];
  meta: {
    nextCursor: string | null;
    hasMore: boolean;
    aggregate: ReviewAggregateSummary;
    pagination?: {
      limit: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ReviewView extends PublicReview {
  productId: string;
  orderItemId: string | null;
  status: ReviewStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AdminReviewSummaryView {
  id: string;
  productId: string;
  orderItemId: string | null;
  customerId: string | null;
  collectedByStaffId: string | null;
  rating: number;
  body: string;
  displayName: string;
  channel: ReviewChannel;
  verifiedPurchase: boolean;
  status: ReviewStatus;
  revision: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewRevisionView {
  id: string;
  reviewId: string;
  revision: number;
  rating: number;
  body: string;
  status: ReviewStatus;
  changedByUserId: string | null;
  reason: string;
  createdAt: string;
}

export interface AdminReviewDetailView extends AdminReviewSummaryView {
  consentSummary: {
    id: string;
    purpose: string;
    decision: string;
    policyVersion: string;
    occurredAt: string;
    source: string;
  } | null;
  revisions: ReviewRevisionView[];
}

export interface ReviewListQuery {
  cursor?: string;
  limit?: number;
  status?: ReviewStatus;
  productId?: string;
  channel?: ReviewChannel;
}

export interface PublicReviewQuery {
  cursor?: string;
  limit?: number;
  locale?: string;
}

export interface ReviewRow {
  id: string;
  product_id: string;
  order_item_id: string | null;
  customer_id: string | null;
  collected_by_staff_id: string | null;
  publication_consent_id: string | null;
  rating: number;
  display_name: string;
  body: string;
  status: ReviewStatus;
  verified_purchase: boolean;
  channel: ReviewChannel;
  revision: bigint | number;
  published_at: Date | string | null;
  updated_at: Date | string;
  created_at: Date | string;
}

export interface ReviewRevisionRow {
  id: string;
  review_id: string;
  revision: bigint | number;
  rating: number;
  body: string;
  status: ReviewStatus;
  changed_by_user_id: string | null;
  reason: string;
  created_at: Date | string;
}

// ---------------------------------------------------------------------------
// ENG-006: Restock Subscriptions Types & DTOs
// ---------------------------------------------------------------------------

export type RestockSubscriptionStatus =
  'active' | 'paused' | 'fulfilled' | 'withdrawn';

export type RestockChannel = 'email' | 'sms';

export interface RestockSubscribeInput {
  channel: RestockChannel;
  policyVersion: string;
  consent: true;
}

export interface RestockSubscriptionView {
  id: string;
  variantId: string;
  channel: RestockChannel;
  status: RestockSubscriptionStatus;
  createdAt: string;
}

export interface RestockSubscriptionPage {
  data: RestockSubscriptionView[];
  meta: {
    pagination: {
      limit: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  };
}

export interface AdminRestockSubscriptionView {
  id: string;
  variantId: string;
  customerId: string | null;
  channel: RestockChannel;
  status: RestockSubscriptionStatus;
  lastNotifiedCycle: string | null;
  consentSummary: {
    consentEventId: string;
    purpose: string;
    policyVersion: string;
    grantedAt: string;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminRestockSubscriptionPage {
  data: AdminRestockSubscriptionView[];
  meta: {
    pagination: {
      limit: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  };
}

export interface RestockNotifyInput {
  reason: string;
}

export interface NotificationOperationView {
  operationId: string;
  queuedCount: number;
  suppressedCount: number;
  statusUrl: string;
}

export interface RestockSubscriptionListQuery {
  cursor?: string;
  limit?: number;
  variantId?: string;
  status?: RestockSubscriptionStatus;
}

export interface RestockSubscriptionRow {
  id: string;
  customer_id: string | null;
  variant_id: string;
  contact_hash: string;
  contact_ciphertext: Buffer | Uint8Array;
  consent_event_id: string;
  status: RestockSubscriptionStatus;
  last_notified_cycle: string | null;
  updated_at: Date | string;
  created_at: Date | string;
}

// ---------------------------------------------------------------------------
// ENG-007: Notification Outcomes, Retries & Diagnostics Types & DTOs
// ---------------------------------------------------------------------------

export type NotificationStatus = 'queued' | 'sent' | 'failed' | 'suppressed';

export type NotificationPurpose =
  'transactional' | 'marketing' | 'restock' | 'support';

export type NotificationChannel = 'email' | 'sms' | 'in_app';

export interface NotificationView {
  id: string;
  channel: NotificationChannel;
  purpose: NotificationPurpose;
  status: NotificationStatus;
  maskedDestination: string;
  templateKey: string;
  sentAt: string | null;
  createdAt: string;
  sanitizedFailureCode: string | null;
}

export interface NotificationPage {
  data: NotificationView[];
  meta: {
    pagination: {
      limit: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  };
}

export interface NotificationListQuery {
  cursor?: string;
  limit?: number;
  status?: NotificationStatus;
  purpose?: NotificationPurpose;
  channel?: NotificationChannel;
}

export interface NotificationRetryInput {
  reason: string;
}

export interface NotificationRow {
  id: string;
  customer_id: string | null;
  order_id: string | null;
  restock_subscription_id: string | null;
  consent_event_id: string | null;
  channel: NotificationChannel;
  purpose: NotificationPurpose;
  destination_ciphertext: Buffer | Uint8Array;
  deduplication_key: string;
  template_key: string;
  template_data: Record<string, unknown>;
  status: NotificationStatus;
  sent_at: Date | string | null;
  provider_reference: string | null;
  updated_at: Date | string;
  created_at: Date | string;
}
