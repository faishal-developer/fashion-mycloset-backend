export const ENGAGEMENT_CONSTANTS = {
  COOKIE_NAMES: {
    secureConversationToken: '__Secure-cm_conversation_token',
    insecureConversationToken: 'cm_conversation_token',
  },
  COOKIE_PATH: '/api/v1/conversations',
  COOKIE_MAX_AGE_SECONDS: 30 * 24 * 60 * 60, // 30 days

  HEADERS: {
    CONVERSATION_TOKEN: 'x-conversation-token',
    GUEST_ORDER_TOKEN: 'x-guest-order-token',
  },

  TOKEN_PREFIX: 'gct_v1_',
  KEY_VERSION: 'v1',
  DEFAULT_SECRET: 'cm-dev-guest-conversation-v1-secret-32-chars',

  LIMITS: {
    MIN_BODY_LENGTH: 1,
    MAX_BODY_LENGTH: 4000,
    DEFAULT_PAGE_LIMIT: 20,
    MAX_PAGE_LIMIT: 50,
    DEFAULT_MESSAGE_PAGE_LIMIT: 50,
    MAX_MESSAGE_PAGE_LIMIT: 100,
    RECOMMENDED_POLL_SECONDS: 15,
    PREVIEW_MAX_LENGTH: 160,
    ADMIN_INBOX_DEFAULT_PAGE_LIMIT: 50,
    ADMIN_INBOX_MAX_PAGE_LIMIT: 100,
    MAX_DESIRED_NAME_LENGTH: 200,
    MAX_PREFERRED_VARIATION_BYTES: 1024,
    MAX_COMMENTS_LENGTH: 2000,
    MAX_REFERENCE_URL_LENGTH: 2048,
    DEFAULT_PRODUCT_REQUEST_PAGE_LIMIT: 50,
    MAX_PRODUCT_REQUEST_PAGE_LIMIT: 100,
    MIN_RATING: 1,
    MAX_RATING: 5,
    MIN_REVIEW_BODY_LENGTH: 10,
    MAX_REVIEW_BODY_LENGTH: 3000,
    MIN_DISPLAY_NAME_LENGTH: 1,
    MAX_DISPLAY_NAME_LENGTH: 100,
    MAX_REASON_LENGTH: 500,
    DEFAULT_REVIEW_PAGE_LIMIT: 20,
    MAX_REVIEW_PAGE_LIMIT: 50,
    DEFAULT_NOTIFICATION_PAGE_LIMIT: 20,
    MAX_NOTIFICATION_PAGE_LIMIT: 100,
    MAX_RETRY_REASON_LENGTH: 255,
  },

  REVIEW_STATUS: {
    PENDING: 'pending',
    PUBLISHED: 'published',
    REJECTED: 'rejected',
    WITHDRAWN: 'withdrawn',
  } as const,

  REVIEW_CHANNELS: {
    WEBSITE: 'website',
    PHONE: 'phone',
  } as const,

  FILTERS: {
    ASSIGNED_STAFF_UNASSIGNED: 'unassigned',
  },

  STATUS: {
    OPEN: 'open',
    WAITING_CUSTOMER: 'waiting_customer',
    WAITING_STAFF: 'waiting_staff',
    CLOSED: 'closed',
  } as const,

  PRODUCT_REQUEST_STATUS: {
    NEW: 'new',
    REVIEWING: 'reviewing',
    AVAILABLE: 'available',
    CONTACTED: 'contacted',
    CLOSED: 'closed',
    REJECTED: 'rejected',
  } as const,

  RESTOCK_STATUS: {
    ACTIVE: 'active',
    PAUSED: 'paused',
    FULFILLED: 'fulfilled',
    WITHDRAWN: 'withdrawn',
  } as const,

  RESTOCK_CHANNELS: {
    EMAIL: 'email',
    SMS: 'sms',
  } as const,

  NOTIFICATION_STATUS: {
    QUEUED: 'queued',
    SENT: 'sent',
    FAILED: 'failed',
    SUPPRESSED: 'suppressed',
  } as const,

  NOTIFICATION_PURPOSES: {
    TRANSACTIONAL: 'transactional',
    MARKETING: 'marketing',
    RESTOCK: 'restock',
    SUPPORT: 'support',
  } as const,

  NOTIFICATION_CHANNELS: {
    EMAIL: 'email',
    SMS: 'sms',
    IN_APP: 'in_app',
  } as const,

  SENDER_KIND: {
    CUSTOMER: 'customer',
    GUEST: 'guest',
    STAFF: 'staff',
    SYSTEM: 'system',
  } as const,
} as const;
