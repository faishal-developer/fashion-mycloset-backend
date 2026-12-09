/**
 * Build-time OpenAPI 3.1.0 generator and contract audit engine for B2C ClothMart Backend.
 * Strictly conforms to task-backlog.md Complete API operation ownership appendix,
 * API SPECIFICATION.md all 18 sections, and ERD.schema.json.
 * 
 * Invariant: Build-only toolchain, zero runtime memory overhead in production.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const backendRoot = path.resolve(__dirname, '..');
export const projectRoot = path.resolve(backendRoot, '..');

export const OPENAPI_VERSION = '3.1.0';

/**
 * All 40+ canonical enums from API SPECIFICATION.md § 18 and ERD.schema.json
 */
export const RESPONSE_ENUMS = {
  UserStatus: ['pending_registration', 'active', 'disabled', 'anonymized'],
  StaffRoleCode: ['super_admin', 'admin', 'maker_agent'],
  StaffProfileStatus: ['active', 'disabled'],
  StaffPermissionOverrideEffect: ['allow', 'deny'],
  AuthSessionAudience: ['customer', 'staff'],
  VerificationChallengePurpose: ['registration', 'password_reset'],
  ConsentEventPurpose: ['analytics', 'marketing', 'restock', 'support', 'review_publication', 'order_demographics'],
  ConsentEventDecision: ['grant', 'withdraw'],
  MediaAssetPurpose: ['product', 'brand', 'banner', 'review', 'video_thumbnail'],
  MediaAssetStatus: ['ready', 'published', 'archived'],
  BrandStatus: ['active', 'archived'],
  CategoryStatus: ['active', 'archived'],
  CategoryRootKey: ['clothing', 'bags', 'baby-products', 'jewellery-imitation-gold'],
  ProductStatus: ['draft', 'published', 'archived'],
  VariantStatus: ['active', 'archived'],
  CollectionStatus: ['draft', 'published', 'archived'],
  ProductLinkKind: ['related', 'complementary'],
  CampaignStatus: ['draft', 'active', 'paused', 'ended', 'archived'],
  PromotionTriggerType: ['automatic', 'coupon'],
  PromotionBenefitType: ['fixed', 'percentage', 'free_delivery', 'quantity_tier'],
  PromotionTargetScope: ['all', 'selected'],
  PromotionDeliveryPolicy: ['none', 'eligible_items', 'whole_order'],
  PromotionStatus: ['draft', 'active', 'paused', 'archived'],
  PromotionTierBenefitType: ['fixed', 'percentage'],
  CouponCustomerScope: ['all_registered', 'selected'],
  CouponStatus: ['active', 'paused', 'archived'],
  ConfigurationVersionState: ['draft', 'published', 'superseded'],
  CartStatus: ['active', 'converted', 'merged', 'abandoned'],
  CheckoutAttemptStatus: ['started', 'quoted', 'submitted', 'expired', 'failed'],
  OrderFulfillmentStatus: [
    'pending', 'confirmed', 'processing', 'packed', 'shipped',
    'out_for_delivery', 'delivered', 'cancelled', 'failed_delivery',
    'partially_returned', 'returned'
  ],
  OrderPaymentStatus: [
    'unpaid', 'pending', 'paid', 'partially_paid', 'partially_refunded', 'refunded', 'failed'
  ],
  PaymentAttemptMethod: ['cod', 'digital'],
  PaymentAttemptStatus: [
    'initiated', 'pending', 'captured', 'partially_captured', 'failed', 'cancelled', 'uncertain'
  ],
  RefundStatus: [
    'requested', 'approved', 'submitted', 'succeeded', 'failed', 'uncertain', 'rejected', 'cancelled'
  ],
  OrderCreditDirection: ['credit', 'reversal'],
  ShipmentStatus: [
    'pending', 'booked', 'shipped', 'out_for_delivery', 'delivered', 'failed_delivery', 'returned', 'cancelled'
  ],
  ReturnKind: ['return', 'exchange', 'failed_delivery'],
  ReturnStatus: [
    'requested', 'approved', 'in_transit', 'received', 'inspected', 'closed', 'rejected'
  ],
  ReturnItemDisposition: ['pending', 'quarantine', 'sellable', 'damaged', 'mixed', 'rejected'],
  SettlementStatus: ['imported', 'partially_matched', 'matched', 'disputed'],
  StockReservationStatus: ['active', 'released', 'consumed', 'expired'],
  StockMovementKind: [
    'receive', 'reserve', 'release', 'ship', 'return_receive', 'inspection', 'adjust', 'reverse'
  ],
  ProductRequestStatus: ['new', 'reviewing', 'available', 'contacted', 'closed', 'rejected'],
  RestockSubscriptionStatus: ['active', 'paused', 'fulfilled', 'withdrawn'],
  ReviewChannel: ['website', 'phone'],
  ReviewStatus: ['pending', 'published', 'rejected', 'withdrawn'],
  ConversationStatus: ['open', 'waiting_customer', 'waiting_staff', 'closed'],
  MessageSenderKind: ['customer', 'guest', 'staff', 'system'],
  NotificationChannel: ['email', 'sms', 'in_app'],
  NotificationPurpose: ['transactional', 'marketing', 'restock', 'support'],
  NotificationStatus: ['queued', 'sent', 'failed', 'suppressed'],
  OrderAttributionModel: ['first_touch', 'last_touch', 'assisted'],
  ExpenseStatus: ['draft', 'posted', 'reversed'],
  ScheduledJobCatchupPolicy: ['skip', 'latest', 'bounded_replay'],
  JobRunTriggerType: ['schedule', 'manual', 'recovery'],
  JobRunStatus: ['queued', 'running', 'retry_wait', 'succeeded', 'failed', 'cancelled'],
  ReportExportFormat: ['csv', 'xlsx'],
  ReportExportStatus: ['queued', 'running', 'ready', 'failed', 'expired'],
  ErrorGroupSeverity: ['warn', 'error', 'fatal'],
  ErrorGroupStatus: ['open', 'acknowledged', 'resolved', 'ignored'],
  RetentionManifestStatus: [
    'planned', 'verified', 'purging', 'completed', 'blocked', 'failed'
  ],
  BackupRunStatus: ['running', 'uploaded', 'verified', 'failed', 'expired'],
};

/**
 * Standard reusable schemas
 */
export const CORE_SCHEMAS = {
  MoneyMinor: {
    type: 'string',
    pattern: '^(0|[1-9][0-9]*)$',
    description: 'Non-negative integer monetary amount in BDT minor units (poisha). Must not exceed PostgreSQL bigint limit (9223372036854775807).'
  },
  SignedMoneyMinor: {
    type: 'string',
    pattern: '^-?(0|[1-9][0-9]*)$',
    description: 'Signed integer monetary amount in BDT minor units (poisha).'
  },
  UUID: {
    type: 'string',
    format: 'uuid',
    pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    description: 'RFC 4122 canonical UUID'
  },
  DateTimeString: {
    type: 'string',
    format: 'date-time',
    description: 'ISO 8601 UTC timestamp string'
  },
  PageInfo: {
    type: 'object',
    required: ['limit', 'hasMore', 'nextCursor'],
    additionalProperties: false,
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      hasMore: { type: 'boolean' },
      nextCursor: { type: ['string', 'null'] }
    }
  },
  ErrorDetail: {
    type: 'object',
    required: ['field', 'code', 'message'],
    additionalProperties: false,
    properties: {
      field: { type: 'string' },
      code: { type: 'string' },
      message: { type: 'string' }
    }
  },
  ErrorEnvelope: {
    type: 'object',
    required: ['error'],
    additionalProperties: false,
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message', 'requestId', 'retryable'],
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          requestId: { type: 'string', format: 'uuid' },
          retryable: { type: 'boolean' },
          details: {
            type: 'array',
            items: { $ref: '#/components/schemas/ErrorDetail' }
          }
        }
      }
    }
  },
  CsrfContext: {
    type: 'object',
    required: ['csrfToken'],
    additionalProperties: false,
    properties: {
      csrfToken: { type: 'string', description: 'CSRF token bound to audience/session' }
    }
  },
  RegistrationInput: {
    type: 'object',
    required: ['identifier', 'password', 'acceptedTermsVersion'],
    additionalProperties: false,
    properties: {
      identifier: { type: 'string', minLength: 3, maxLength: 255, description: 'Email address or BD phone number' },
      password: { type: 'string', minLength: 8, maxLength: 128 },
      displayName: { type: 'string', minLength: 1, maxLength: 100 },
      acceptedTermsVersion: { type: 'string', minLength: 1, maxLength: 64 },
      locale: { type: 'string', enum: ['bn', 'en'], default: 'bn' }
    }
  },
  RegistrationChallenge: {
    type: 'object',
    required: ['challengeId', 'expiresAt', 'cooldownSeconds', 'channel'],
    additionalProperties: false,
    properties: {
      challengeId: { $ref: '#/components/schemas/UUID' },
      expiresAt: { $ref: '#/components/schemas/DateTimeString' },
      cooldownSeconds: { type: 'integer' },
      channel: { type: 'string', enum: ['sms', 'email'] }
    }
  },
  RegistrationVerifyInput: {
    type: 'object',
    required: ['otp'],
    additionalProperties: false,
    properties: {
      otp: { type: 'string', pattern: '^[0-9]{6}$', description: '6-digit registration OTP' }
    }
  },
  LoginInput: {
    type: 'object',
    required: ['identifier', 'password'],
    additionalProperties: false,
    properties: {
      identifier: { type: 'string', minLength: 3, maxLength: 255 },
      password: { type: 'string', minLength: 1, maxLength: 128 }
    }
  },
  AuthContext: {
    type: 'object',
    required: ['userId', 'audience', 'status'],
    additionalProperties: false,
    properties: {
      userId: { $ref: '#/components/schemas/UUID' },
      staffId: { $ref: '#/components/schemas/UUID' },
      audience: { $ref: '#/components/schemas/AuthSessionAudience' },
      status: { $ref: '#/components/schemas/UserStatus' },
      displayName: { type: ['string', 'null'] },
      email: { type: ['string', 'null'] },
      phone: { type: ['string', 'null'] },
      roles: { type: 'array', items: { type: 'string' } },
      permissions: { type: 'array', items: { type: 'string' } }
    }
  },
  AuthSession: {
    type: 'object',
    required: ['id', 'audience', 'createdAt', 'lastSeenAt', 'ipAddress', 'userAgent'],
    additionalProperties: false,
    properties: {
      id: { $ref: '#/components/schemas/UUID' },
      audience: { $ref: '#/components/schemas/AuthSessionAudience' },
      createdAt: { $ref: '#/components/schemas/DateTimeString' },
      lastSeenAt: { $ref: '#/components/schemas/DateTimeString' },
      ipAddress: { type: 'string' },
      userAgent: { type: 'string' },
      isCurrent: { type: 'boolean' }
    }
  },
  PasswordChangeInput: {
    type: 'object',
    required: ['currentPassword', 'newPassword'],
    additionalProperties: false,
    properties: {
      currentPassword: { type: 'string' },
      newPassword: { type: 'string', minLength: 8, maxLength: 128 }
    }
  },
  PasswordResetRequestInput: {
    type: 'object',
    required: ['identifier'],
    additionalProperties: false,
    properties: {
      identifier: { type: 'string', minLength: 3, maxLength: 255 }
    }
  },
  PasswordResetChallenge: {
    type: 'object',
    required: ['challengeId', 'expiresAt', 'cooldownSeconds'],
    additionalProperties: false,
    properties: {
      challengeId: { $ref: '#/components/schemas/UUID' },
      expiresAt: { $ref: '#/components/schemas/DateTimeString' },
      cooldownSeconds: { type: 'integer' }
    }
  },
  ResetPasswordInput: {
    type: 'object',
    required: ['challengeId', 'otp', 'newPassword'],
    additionalProperties: false,
    properties: {
      challengeId: { $ref: '#/components/schemas/UUID' },
      otp: { type: 'string', pattern: '^[0-9]{6}$' },
      newPassword: { type: 'string', minLength: 8, maxLength: 128 }
    }
  },
  AddressObject: {
    type: 'object',
    required: ['recipientName', 'phone', 'countryCode', 'district', 'area', 'addressLine', 'districtCode', 'areaCode'],
    additionalProperties: false,
    properties: {
      recipientName: { type: 'string', minLength: 1, maxLength: 100 },
      phone: { type: 'string', pattern: '^\\+8801[3-9][0-9]{8}$' },
      countryCode: { type: 'string', enum: ['BD'] },
      district: { type: 'string', minLength: 1, maxLength: 100 },
      area: { type: 'string', minLength: 1, maxLength: 100 },
      addressLine: { type: 'string', minLength: 5, maxLength: 255 },
      districtCode: { type: 'string', minLength: 2, maxLength: 20 },
      areaCode: { type: 'string', minLength: 2, maxLength: 40 }
    }
  },
  QuoteInput: {
    type: 'object',
    required: ['cartRevision', 'shippingAddress', 'deliveryMethodCode', 'paymentMethod'],
    additionalProperties: false,
    properties: {
      cartRevision: { type: 'string' },
      shippingAddress: { $ref: '#/components/schemas/AddressObject' },
      deliveryMethodCode: { type: 'string' },
      paymentMethod: { type: 'string', enum: ['cod'] },
      couponCode: { type: 'string', maxLength: 32 },
      locale: { type: 'string', enum: ['bn', 'en'], default: 'bn' }
    }
  },
  QuoteTotals: {
    type: 'object',
    required: ['subtotalMinor', 'discountMinor', 'deliveryMinor', 'taxMinor', 'payableMinor'],
    additionalProperties: false,
    properties: {
      subtotalMinor: { $ref: '#/components/schemas/MoneyMinor' },
      discountMinor: { $ref: '#/components/schemas/MoneyMinor' },
      deliveryMinor: { $ref: '#/components/schemas/MoneyMinor' },
      taxMinor: { $ref: '#/components/schemas/MoneyMinor' },
      payableMinor: { $ref: '#/components/schemas/MoneyMinor' }
    }
  },
  QuoteView: {
    type: 'object',
    required: ['checkoutId', 'quoteFingerprint', 'expiresAt', 'cartRevision', 'currency', 'shippingAddress', 'delivery', 'totals', 'paymentMethod', 'status'],
    additionalProperties: false,
    properties: {
      checkoutId: { $ref: '#/components/schemas/UUID' },
      quoteFingerprint: { type: 'string' },
      expiresAt: { $ref: '#/components/schemas/DateTimeString' },
      cartRevision: { type: 'string' },
      currency: { type: 'string', enum: ['BDT'] },
      items: { type: 'array', items: { type: 'object' } },
      shippingAddress: { $ref: '#/components/schemas/AddressObject' },
      delivery: {
        type: 'object',
        required: ['methodCode', 'zoneCode', 'amountMinor'],
        additionalProperties: false,
        properties: {
          methodCode: { type: 'string' },
          zoneCode: { type: 'string' },
          amountMinor: { $ref: '#/components/schemas/MoneyMinor' }
        }
      },
      discounts: { type: 'array', items: { type: 'object' } },
      totals: { $ref: '#/components/schemas/QuoteTotals' },
      warnings: { type: 'array', items: { type: 'string' } },
      paymentMethod: { type: 'string', enum: ['cod'] },
      status: { $ref: '#/components/schemas/CheckoutAttemptStatus' }
    }
  },
  DemographicsInput: {
    type: 'object',
    required: ['ageBand', 'gender', 'consent'],
    additionalProperties: false,
    properties: {
      ageBand: { type: 'string', enum: ['18_24', '25_34', '35_44', '45_54', '55_64', '65_plus', 'unknown'] },
      gender: { type: 'string', enum: ['woman', 'man', 'non_binary', 'another_identity', 'prefer_not_to_say', 'unknown'] },
      consent: {
        type: 'object',
        required: ['decision', 'policyVersion'],
        additionalProperties: false,
        properties: {
          decision: { type: 'string', enum: ['grant'] },
          policyVersion: { type: 'string', minLength: 1, maxLength: 64 }
        }
      }
    }
  },
  PlaceOrderInput: {
    type: 'object',
    required: ['quoteFingerprint', 'acceptedTermsVersion'],
    additionalProperties: false,
    properties: {
      quoteFingerprint: { type: 'string' },
      acceptedTermsVersion: { type: 'string', maxLength: 64 },
      demographics: { $ref: '#/components/schemas/DemographicsInput' },
      marketingConsent: {
        type: 'object',
        required: ['policyVersion', 'decision'],
        additionalProperties: false,
        properties: {
          policyVersion: { type: 'string' },
          decision: { type: 'string', enum: ['grant', 'withdraw'] }
        }
      },
      campaignCode: { type: 'string', maxLength: 64 }
    }
  },
  PlacedOrder: {
    type: 'object',
    required: ['orderId', 'publicNumber', 'checkoutId', 'fulfillmentStatus', 'paymentStatus', 'paymentMethod', 'payableMinor', 'currency', 'placedAt', 'receiptToken'],
    additionalProperties: false,
    properties: {
      orderId: { $ref: '#/components/schemas/UUID' },
      publicNumber: { type: 'string' },
      checkoutId: { $ref: '#/components/schemas/UUID' },
      fulfillmentStatus: { $ref: '#/components/schemas/OrderFulfillmentStatus' },
      paymentStatus: { $ref: '#/components/schemas/OrderPaymentStatus' },
      paymentMethod: { type: 'string', enum: ['cod'] },
      payableMinor: { $ref: '#/components/schemas/MoneyMinor' },
      currency: { type: 'string', enum: ['BDT'] },
      placedAt: { $ref: '#/components/schemas/DateTimeString' },
      receiptToken: { type: ['string', 'null'] }
    }
  },
  JobSchedulePatch: {
    type: 'object',
    required: ['cronExpression', 'reason'],
    additionalProperties: false,
    properties: {
      cronExpression: { type: 'string' },
      timezone: { type: 'string', default: 'Asia/Dhaka' },
      batchSize: { type: 'integer', minimum: 1, maximum: 1000 },
      enabled: { type: 'boolean' },
      reason: { type: 'string', minLength: 5, maxLength: 500 }
    }
  },
  RestoreDrillInput: {
    type: 'object',
    additionalProperties: false,
    properties: {
      targetDatabaseUri: { type: 'string' },
      pausedSideEffects: { type: 'array', items: { type: 'string' } },
      reason: { type: 'string', minLength: 5, maxLength: 500 }
    }
  },
  RestoreDrillResult: {
    type: 'object',
    required: ['backupId', 'status', 'startedAt', 'completedAt', 'measuredRpoHours', 'measuredRtoMinutes', 'controlTotals', 'sideEffectReconciliation'],
    additionalProperties: false,
    properties: {
      backupId: { $ref: '#/components/schemas/UUID' },
      status: { type: 'string', enum: ['succeeded', 'failed'] },
      startedAt: { $ref: '#/components/schemas/DateTimeString' },
      completedAt: { $ref: '#/components/schemas/DateTimeString' },
      measuredRpoHours: { type: 'number' },
      measuredRtoMinutes: { type: 'number' },
      databaseReadable: { type: 'boolean' },
      controlTotals: {
        type: 'object',
        required: ['ordersCount', 'totalMinorUnits', 'inventorySkus', 'inventoryUnitsBalance', 'staffRolesCount', 'auditEventsCount'],
        additionalProperties: false,
        properties: {
          ordersCount: { type: 'integer' },
          totalMinorUnits: { $ref: '#/components/schemas/MoneyMinor' },
          inventorySkus: { type: 'integer' },
          inventoryUnitsBalance: { type: 'integer' },
          staffRolesCount: { type: 'integer' },
          auditEventsCount: { type: 'integer' }
        }
      },
      sideEffectReconciliation: {
        type: 'object',
        required: ['pausedSideEffects', 'reconciledOrdersCount', 'blindReplaysBlockedCount', 'sourceDeduplicationProof'],
        additionalProperties: false,
        properties: {
          pausedSideEffects: { type: 'array', items: { type: 'string' } },
          reconciledOrdersCount: { type: 'integer' },
          blindReplaysBlockedCount: { type: 'integer' },
          sourceDeduplicationProof: { type: 'boolean' }
        }
      }
    }
  }
};

/**
 * Reads and parses the 286 expanded operations from task-backlog.md
 */
export function loadBacklogOperations(root = projectRoot) {
  const backlogPath = path.join(root, 'task-backlog.md');
  const backlogContent = fs.readFileSync(backlogPath, 'utf8');

  const sectionIndex = backlogContent.indexOf('## Complete API operation ownership');
  if (sectionIndex === -1) {
    throw new Error('Could not find "## Complete API operation ownership" in task-backlog.md');
  }

  const section = backlogContent.slice(sectionIndex);
  const rows = section.split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('|') && !l.includes('---') && !l.includes('Accountable task') && l.includes('task-backlog.md#'));

  return rows.map((line, idx) => {
    const parts = line.split(/(?<!\\)\|/).map(s => s.trim()).filter(Boolean);
    const method = parts[0].toUpperCase();
    const rawPath = parts[1].replace(/`/g, '');
    const task = parts[2].replace(/[\[\]]/g, '').split('(')[0];
    const access = parts[3];
    const request = parts[4].replace(/`/g, '');
    const success = parts[5].replace(/`/g, '');
    const qualifiers = parts[6] || '';

    // Convert :param to {param} for OpenAPI
    const openApiPath = rawPath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');

    return {
      index: idx + 1,
      method,
      path: openApiPath,
      rawPath,
      task,
      access,
      request,
      success,
      qualifiers,
    };
  });
}

/**
 * Assigns an OpenAPI tag based on path
 */
export function resolveTag(p) {
  if (p.startsWith('/session') || p.startsWith('/auth')) return 'Identity & Authentication';
  if (p.startsWith('/storefront') || p.startsWith('/catalog') || p.startsWith('/delivery') || p.startsWith('/content')) return 'Storefront & Public Catalog';
  if (p.startsWith('/me')) return 'Customer Account & Saved';
  if (p.startsWith('/cart') || p.startsWith('/checkout')) return 'Cart & Checkout';
  if (p.startsWith('/orders') || p.startsWith('/guest/orders')) return 'Orders & Customer Tracking';
  if (p.startsWith('/reviews') || p.startsWith('/product-requests') || p.startsWith('/conversations') || p.startsWith('/privacy') || p.startsWith('/tracking') || p.startsWith('/diagnostics/browser-events')) return 'Customer Engagement & Privacy';
  if (p.startsWith('/admin/products') || p.startsWith('/admin/variants') || p.startsWith('/admin/categories') || p.startsWith('/admin/brands') || p.startsWith('/admin/collections') || p.startsWith('/admin/tags') || p.startsWith('/admin/media') || p.startsWith('/admin/delivery-zones') || p.startsWith('/admin/delivery-rates') || p.startsWith('/admin/url-redirects')) return 'Admin Catalog & Media';
  if (p.startsWith('/admin/campaigns') || p.startsWith('/admin/promotions') || p.startsWith('/admin/coupons')) return 'Admin Campaigns & Promotions';
  if (p.startsWith('/admin/configuration')) return 'Admin Content & Configuration';
  if (p.startsWith('/admin/orders') || p.startsWith('/admin/shipments') || p.startsWith('/admin/returns') || p.startsWith('/admin/settlements') || p.startsWith('/admin/inventory')) return 'Admin Orders & Logistics';
  if (p.startsWith('/admin/customers') || p.startsWith('/admin/conversations') || p.startsWith('/admin/reviews') || p.startsWith('/admin/product-requests') || p.startsWith('/admin/notifications')) return 'Admin Engagement & Support';
  if (p.startsWith('/admin/staff') || p.startsWith('/admin/reports') || p.startsWith('/admin/expenses')) return 'Admin Staff & Finance';
  if (p.startsWith('/admin/jobs') || p.startsWith('/admin/job-runs') || p.startsWith('/admin/retention') || p.startsWith('/admin/operations') || p.startsWith('/admin/settings') || p.startsWith('/admin/errors') || p.startsWith('/admin/diagnostics') || p.startsWith('/admin/audit-events') || p.startsWith('/admin/cache') || p.startsWith('/admin/backups')) return 'Admin Operations & Maintenance';
  if (p.startsWith('/health') || p.startsWith('/internal')) return 'System, Health & Machine';
  return 'General';
}

/**
 * Generates a clean operation ID
 */
export function generateOperationId(method, p) {
  const parts = p.split('/').filter(Boolean).map(part => {
    if (part.startsWith('{') && part.endsWith('}')) {
      return 'By' + part.slice(1, -1).charAt(0).toUpperCase() + part.slice(1, -1).slice(1);
    }
    return part.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('');
  });
  return method.toLowerCase() + parts.join('');
}

/**
 * Resolves security schemes for an operation
 */
export function resolveSecurity(access) {
  if (access === 'P') return [];
  if (access === 'Machine only') return [{ MachineSecret: [] }];
  if (access === 'Refresh JWT') return [{ RefreshTokenAuth: [] }];
  if (access === 'Receipt proof') return [{ GuestOrderToken: [] }];
  if (access === 'Guest conversation proof') return [{ GuestConversationToken: [] }];
  if (access === 'C' || access.startsWith('C,')) return [{ CustomerBearerAuth: [] }, { CookieAuth: [] }];
  if (access === 'G' || access.startsWith('G,')) return [{ GuestContext: [] }];
  if (access === 'G or C') return [{ CustomerBearerAuth: [] }, { CookieAuth: [] }, { GuestContext: [] }];
  if (access.includes('S:')) {
    const match = access.match(/S:([a-z0-9_.]+)/);
    const perm = match ? match[1] : 'staff.access';
    return [{ StaffBearerAuth: [perm] }, { CookieAuth: [] }];
  }
  return [{ CustomerBearerAuth: [] }, { CookieAuth: [] }];
}

/**
 * Builds the complete OpenAPI 3.1.0 document
 */
export function buildOpenApiDocument(operations = loadBacklogOperations()) {
  const paths = {};

  for (const op of operations) {
    if (!paths[op.path]) {
      paths[op.path] = {};
    }

    const pathItem = paths[op.path];
    const methodLower = op.method.toLowerCase();
    const tag = resolveTag(op.path);
    const operationId = generateOperationId(op.method, op.path);

    // Extract path parameters
    const parameters = [];
    const pathParamMatches = [...op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)];
    for (const match of pathParamMatches) {
      const name = match[1];
      const isUuid = name.toLowerCase().endsWith('id') || name.toLowerCase().endsWith('uuid');
      parameters.push({
        name,
        in: 'path',
        required: true,
        description: `Path parameter: ${name}`,
        schema: isUuid ? { $ref: '#/components/schemas/UUID' } : { type: 'string' }
      });
    }

    // Extract query parameters from request field
    if (op.method === 'GET' && op.request !== 'None' && op.request !== 'Empty JSON') {
      const queryParts = op.request.split(',').map(s => s.trim());
      for (const q of queryParts) {
        if (!q) continue;
        const isOptional = q.endsWith('?');
        const cleanName = q.replace(/[\?`]/g, '').trim();
        if (cleanName && !cleanName.includes('{') && !cleanName.includes('}') && cleanName !== 'Standard cursor query' && cleanName !== 'OrderListQuery' && cleanName !== 'ProductListQuery' && cleanName !== 'MessageQuery') {
          parameters.push({
            name: cleanName,
            in: 'query',
            required: !isOptional && !q.includes('?'),
            description: `Query parameter: ${cleanName}`,
            schema: { type: 'string' }
          });
        }
      }
    }

    // Idempotency-Key header for 'K' operations
    if (op.access.includes('K')) {
      parameters.push({
        name: 'Idempotency-Key',
        in: 'header',
        required: true,
        description: 'Mandatory UUID v4 idempotency key for safe client retries without double-execution (API SPEC § 2.1).',
        schema: { $ref: '#/components/schemas/UUID' }
      });
    }

    // If-Match ETag header for 'M' operations
    if (op.access.includes('M')) {
      parameters.push({
        name: 'If-Match',
        in: 'header',
        required: true,
        description: 'Mandatory strong resource ETag header for optimistic concurrency control (API SPEC § 2.1). Missing yields 428, stale yields 412.',
        schema: { type: 'string' }
      });
    }

    // X-CSRF-Token for browser-facing mutations
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(op.method) && op.access !== 'Machine only') {
      parameters.push({
        name: 'X-CSRF-Token',
        in: 'header',
        required: true,
        description: 'Anti-CSRF token required on all browser mutating operations (API SPEC § 2.1 & § 3.1).',
        schema: { type: 'string' }
      });
    }

    // Capability headers for receipt proof or guest conversations
    if (op.access.includes('Receipt proof')) {
      parameters.push({
        name: 'X-Guest-Order-Token',
        in: 'header',
        required: true,
        description: 'Private guest receipt capability token for order status and invoice access (API SPEC § 2.1).',
        schema: { type: 'string' }
      });
    }

    if (op.access.includes('Guest conversation proof')) {
      parameters.push({
        name: 'X-Conversation-Token',
        in: 'header',
        required: true,
        description: 'Private guest conversation token for support thread access (API SPEC § 2.1).',
        schema: { type: 'string' }
      });
    }

    // Build Request Body if applicable
    let requestBody = undefined;
    if (['POST', 'PUT', 'PATCH'].includes(op.method) && op.request !== 'None' && op.request !== 'Empty JSON') {
      let schemaRef = '#/components/schemas/SingleResourceEnvelope';
      if (op.request === 'RegistrationInput') schemaRef = '#/components/schemas/RegistrationInput';
      else if (op.request === 'RegistrationVerifyInput') schemaRef = '#/components/schemas/RegistrationVerifyInput';
      else if (op.request === 'LoginInput') schemaRef = '#/components/schemas/LoginInput';
      else if (op.request === 'PasswordChangeInput') schemaRef = '#/components/schemas/PasswordChangeInput';
      else if (op.request === 'ResetPasswordInput') schemaRef = '#/components/schemas/ResetPasswordInput';
      else if (op.request === 'QuoteInput') schemaRef = '#/components/schemas/QuoteInput';
      else if (op.request === 'PlaceOrderInput') schemaRef = '#/components/schemas/PlaceOrderInput';
      else if (op.request === 'JobSchedulePatch') schemaRef = '#/components/schemas/JobSchedulePatch';
      else if (op.request === 'RestoreDrillInput') schemaRef = '#/components/schemas/RestoreDrillInput';

      requestBody = {
        required: true,
        description: `Request payload: ${op.request}`,
        content: {
          'application/json': {
            schema: {
              $ref: schemaRef
            }
          }
        }
      };
    }

    // Build Success and Error Responses
    const responses = {};
    const successMatch = op.success.match(/^(\d{3})\s*(.*)$/);
    const statusCode = successMatch ? successMatch[1] : '200';
    const successPayload = successMatch ? successMatch[2] : 'Success';

    if (statusCode === '204') {
      responses['204'] = {
        description: 'No Content: Operation succeeded with no response body.'
      };
    } else {
      let successSchema = { $ref: '#/components/schemas/SingleResourceEnvelope' };
      if (successPayload.startsWith('Page<')) {
        successSchema = {
          type: 'object',
          required: ['data', 'meta'],
          additionalProperties: false,
          properties: {
            data: { type: 'array', items: { type: 'object' } },
            meta: {
              type: 'object',
              required: ['pagination'],
              properties: {
                pagination: { $ref: '#/components/schemas/PageInfo' }
              }
            }
          }
        };
      } else if (successPayload === 'CsrfContext') {
        successSchema = { $ref: '#/components/schemas/CsrfContext' };
      } else if (successPayload === 'RegistrationChallenge') {
        successSchema = { $ref: '#/components/schemas/RegistrationChallenge' };
      } else if (successPayload === 'AuthContext') {
        successSchema = { $ref: '#/components/schemas/AuthContext' };
      } else if (successPayload === 'QuoteView') {
        successSchema = { $ref: '#/components/schemas/QuoteView' };
      } else if (successPayload === 'PlacedOrder') {
        successSchema = { $ref: '#/components/schemas/PlacedOrder' };
      } else if (successPayload === 'RestoreDrillResult') {
        successSchema = { $ref: '#/components/schemas/RestoreDrillResult' };
      }

      responses[statusCode] = {
        description: `Success: ${successPayload}`,
        content: {
          'application/json': {
            schema: successSchema
          }
        }
      };
    }

    // Standard client error responses conforming to API SPECIFICATION.md § 2.3
    responses['400'] = {
      description: 'Bad Request: Malformed JSON or invalid syntax',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
    };
    if (op.access !== 'P') {
      responses['401'] = {
        description: 'Unauthorized: Authentication required or invalid/expired session token',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
      responses['403'] = {
        description: 'Forbidden: Insufficient permissions, CSRF failure, or customer requirement',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
    }
    if (op.path.includes('{') || op.method === 'GET') {
      responses['404'] = {
        description: 'Not Found: Target entity or resource does not exist',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
    }
    if (['POST', 'PUT', 'PATCH'].includes(op.method)) {
      responses['422'] = {
        description: 'Unprocessable Entity: Schema validation failed, unknown fields, or domain constraint violation',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
      responses['409'] = {
        description: 'Conflict: State transition rejected, inventory unavailable, quote changed, or idempotency conflict',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
    }
    if (op.access.includes('M')) {
      responses['428'] = {
        description: 'Precondition Required: Missing mandatory If-Match header',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
      responses['412'] = {
        description: 'Precondition Failed: Stale ETag edit conflict',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
      };
    }
    responses['500'] = {
      description: 'Internal Server Error: Unexpected failure (redacted, with requestId)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
    };
    responses['503'] = {
      description: 'Service Unavailable: Maintenance mode active or service degraded',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } }
    };

    pathItem[methodLower] = {
      tags: [tag],
      summary: `[${op.task}] ${op.method} ${op.path}`,
      description: `Accountable task: ${op.task}. Access requirement: ${op.access}. Request: ${op.request}. Success: ${op.success}. Qualifiers: ${op.qualifiers}`,
      operationId,
      parameters,
      ...(requestBody ? { requestBody } : {}),
      responses,
      security: resolveSecurity(op.access),
    };
  }

  // Construct components schemas combining core and section 18 enums
  const schemas = {
    ...CORE_SCHEMAS,
  };

  for (const [enumName, values] of Object.entries(RESPONSE_ENUMS)) {
    schemas[enumName] = {
      type: 'string',
      enum: values,
      description: `Canonical Section 18 Enum: ${enumName}`
    };
  }

  // Add generic SingleResourceEnvelope wrapper
  schemas.SingleResourceEnvelope = {
    type: 'object',
    required: ['data'],
    additionalProperties: false,
    properties: {
      data: { type: 'object' },
      meta: {
        type: 'object',
        properties: {
          asOf: { $ref: '#/components/schemas/DateTimeString' }
        }
      }
    }
  };

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: 'B2C ClothMart API',
      version: '1.2.0',
      description: 'Authoritative OpenAPI 3.1.0 contract for the Campaign-Personalized B2C Commerce Platform Lean MVP. All monetary amounts are integer minor units (BDT). Base path: /api/v1. Base timezone: Asia/Dhaka.',
      contact: {
        name: 'B2C ClothMart Engineering',
        email: 'engineering@clothmart.example'
      },
      license: {
        name: 'Proprietary',
        identifier: 'UNLICENSED'
      }
    },
    servers: [
      {
        url: 'https://www.shop.example/api/v1',
        description: 'Production B2C Commerce API'
      },
      {
        url: 'http://localhost:3000/api/v1',
        description: 'Local development server'
      }
    ],
    security: [
      { CustomerBearerAuth: [] },
      { CookieAuth: [] }
    ],
    tags: [
      { name: 'Identity & Authentication', description: 'Customer & staff authentication, session lifecycle, and registration' },
      { name: 'Storefront & Public Catalog', description: 'Public browse, categories, search, filters, and products' },
      { name: 'Customer Account & Saved', description: 'Customer profiles, saved delivery addresses, and wishlists' },
      { name: 'Cart & Checkout', description: 'Cart management, price quoting, and COD checkout placement' },
      { name: 'Orders & Customer Tracking', description: 'Customer and guest order tracking, invoices, and claims' },
      { name: 'Customer Engagement & Privacy', description: 'Customer chat, reviews, restock alerts, and consent choices' },
      { name: 'Admin Catalog & Media', description: 'Product management, taxonomy, brands, collections, and media assets' },
      { name: 'Admin Campaigns & Promotions', description: 'Marketing campaigns, promotion rules, tiers, and coupons' },
      { name: 'Admin Content & Configuration', description: 'CMS pages, draft lifecycle, and homepage graph management' },
      { name: 'Admin Orders & Logistics', description: 'Order processing, shipment tracking, dispatches, and inventory' },
      { name: 'Admin Engagement & Support', description: 'Staff support chat, review moderation, and notification audit' },
      { name: 'Admin Staff & Finance', description: 'Staff permissions, operational expenses, and financial reporting' },
      { name: 'Admin Operations & Maintenance', description: 'Scheduled jobs, retention manifests, error groups, cache, and backups' },
      { name: 'System, Health & Machine', description: 'Liveness, readiness probes, and machine dispatcher hooks' }
    ],
    paths,
    components: {
      securitySchemes: {
        CustomerBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Customer JWT access token returned from customer authentication'
        },
        StaffBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Staff JWT access token with role and permission scopes'
        },
        CookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'cm_access_token',
          description: 'HTTP-only secure session cookie for browser requests'
        },
        RefreshTokenAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'cm_refresh_token',
          description: 'HTTP-only secure rotation token for auth refresh operations'
        },
        GuestContext: {
          type: 'apiKey',
          in: 'cookie',
          name: 'cm_cart_session',
          description: 'Scoped anonymous guest cookie for cart and quote lifecycle'
        },
        GuestOrderToken: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Guest-Order-Token',
          description: 'Receipt capability for private guest order queries and invoice printing'
        },
        GuestConversationToken: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Conversation-Token',
          description: 'Private capability token for anonymous guest support conversation'
        },
        MachineSecret: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Machine-Secret',
          description: 'Secret token for internal automated task triggers (e.g. cron dispatcher)'
        }
      },
      schemas
    }
  };
}

/**
 * CLI runner that writes docs/openapi.json
 */
export function generateOpenApiFiles() {
  const operations = loadBacklogOperations(projectRoot);
  console.log(`Loaded ${operations.length} operations from task-backlog.md Complete API operation ownership appendix.`);

  const doc = buildOpenApiDocument(operations);
  const jsonContent = JSON.stringify(doc, null, 2);

  // Paths to emit
  const backendDocsDir = path.join(backendRoot, 'docs');
  const projectDocsDir = path.join(projectRoot, 'docs');

  if (!fs.existsSync(backendDocsDir)) fs.mkdirSync(backendDocsDir, { recursive: true });
  if (!fs.existsSync(projectDocsDir)) fs.mkdirSync(projectDocsDir, { recursive: true });

  const backendOpenApiPath = path.join(backendDocsDir, 'openapi.json');
  const projectOpenApiPath = path.join(projectDocsDir, 'openapi.json');

  fs.writeFileSync(backendOpenApiPath, jsonContent, 'utf8');
  fs.writeFileSync(projectOpenApiPath, jsonContent, 'utf8');

  console.log(`Generated OpenAPI 3.1.0 document successfully:`);
  console.log(` - ${backendOpenApiPath} (${jsonContent.length} bytes)`);
  console.log(` - ${projectOpenApiPath} (${jsonContent.length} bytes)`);

  return doc;
}

// If executed directly from node CLI
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  generateOpenApiFiles();
}

