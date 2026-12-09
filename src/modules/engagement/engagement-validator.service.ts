import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import type {
  AdminConversationListQuery,
  AdminProductRequestListQuery,
  ConversationInput,
  ConversationListQuery,
  ConversationPatchInput,
  ConversationStatus,
  MessageInput,
  MessageQuery,
  NotificationChannel,
  NotificationListQuery,
  NotificationPurpose,
  NotificationRetryInput,
  NotificationStatus,
  PhoneReviewInput,
  ProductRequestContact,
  ProductRequestInput,
  ProductRequestPatchInput,
  ProductRequestStatus,
  PublicReviewQuery,
  ReadMarkerInput,
  RestockChannel,
  RestockNotifyInput,
  RestockSubscribeInput,
  RestockSubscriptionListQuery,
  RestockSubscriptionStatus,
  ReviewChannel,
  ReviewEditInput,
  ReviewListQuery,
  ReviewModerateInput,
  ReviewStatus,
  WebsiteReviewInput,
} from './engagement.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_CONVERSATION_CREATE_FIELDS = new Set([
  'productId',
  'orderId',
  'firstMessage',
]);

const ALLOWED_MESSAGE_FIELDS = new Set(['clientMessageKey', 'body']);

const ALLOWED_LIST_QUERY_FIELDS = new Set(['limit', 'cursor']);

const ALLOWED_ADMIN_LIST_QUERY_FIELDS = new Set([
  'limit',
  'cursor',
  'status',
  'unreadOnly',
  'assignedStaffId',
]);

const ALLOWED_CONVERSATION_PATCH_FIELDS = new Set([
  'status',
  'assignedStaffId',
]);

const ALLOWED_STATUSES = new Set<string>([
  ENGAGEMENT_CONSTANTS.STATUS.OPEN,
  ENGAGEMENT_CONSTANTS.STATUS.WAITING_CUSTOMER,
  ENGAGEMENT_CONSTANTS.STATUS.WAITING_STAFF,
  ENGAGEMENT_CONSTANTS.STATUS.CLOSED,
]);

const ALLOWED_MESSAGE_QUERY_FIELDS = new Set(['after', 'before', 'limit']);

const ALLOWED_READ_MARKER_FIELDS = new Set(['throughMessageId']);

const ALLOWED_PRODUCT_REQUEST_STATUSES = new Set<string>([
  ENGAGEMENT_CONSTANTS.PRODUCT_REQUEST_STATUS.NEW,
  ENGAGEMENT_CONSTANTS.PRODUCT_REQUEST_STATUS.REVIEWING,
  ENGAGEMENT_CONSTANTS.PRODUCT_REQUEST_STATUS.AVAILABLE,
  ENGAGEMENT_CONSTANTS.PRODUCT_REQUEST_STATUS.CONTACTED,
  ENGAGEMENT_CONSTANTS.PRODUCT_REQUEST_STATUS.CLOSED,
  ENGAGEMENT_CONSTANTS.PRODUCT_REQUEST_STATUS.REJECTED,
]);

const ALLOWED_PRODUCT_REQUEST_CREATE_FIELDS = new Set([
  'desiredName',
  'contact',
  'categoryId',
  'variantId',
  'preferredVariation',
  'minPriceMinor',
  'maxPriceMinor',
  'referenceUrl',
  'comments',
]);

const ALLOWED_PRODUCT_REQUEST_PATCH_FIELDS = new Set([
  'status',
  'assignedStaffId',
  'categoryId',
  'variantId',
]);

const ALLOWED_ADMIN_PRODUCT_REQUEST_LIST_QUERY_FIELDS = new Set([
  'limit',
  'cursor',
  'status',
  'categoryId',
  'variantId',
]);

const ALLOWED_WEBSITE_REVIEW_FIELDS = new Set([
  'productId',
  'orderItemId',
  'rating',
  'body',
  'displayName',
  'publicationConsent',
]);

const ALLOWED_WEBSITE_CONSENT_FIELDS = new Set(['policyVersion', 'granted']);

const ALLOWED_PHONE_REVIEW_FIELDS = new Set([
  'productId',
  'rating',
  'body',
  'displayName',
  'customerId',
  'orderItemId',
  'publicationConsent',
]);

const ALLOWED_PHONE_CONSENT_FIELDS = new Set([
  'policyVersion',
  'method',
  'granted',
  'recordedAt',
  'evidenceSummary',
]);

const ALLOWED_REVIEW_EDIT_FIELDS = new Set([
  'rating',
  'body',
  'displayName',
  'reason',
]);

const ALLOWED_REVIEW_MODERATE_FIELDS = new Set(['status', 'reason']);

const ALLOWED_REVIEW_LIST_QUERY_FIELDS = new Set([
  'limit',
  'cursor',
  'status',
  'productId',
  'channel',
]);

const ALLOWED_PUBLIC_REVIEW_QUERY_FIELDS = new Set([
  'limit',
  'cursor',
  'locale',
]);

const ALLOWED_REVIEW_STATUSES = new Set<string>([
  ENGAGEMENT_CONSTANTS.REVIEW_STATUS.PENDING,
  ENGAGEMENT_CONSTANTS.REVIEW_STATUS.PUBLISHED,
  ENGAGEMENT_CONSTANTS.REVIEW_STATUS.REJECTED,
  ENGAGEMENT_CONSTANTS.REVIEW_STATUS.WITHDRAWN,
]);

const ALLOWED_REVIEW_CHANNELS = new Set<string>([
  ENGAGEMENT_CONSTANTS.REVIEW_CHANNELS.WEBSITE,
  ENGAGEMENT_CONSTANTS.REVIEW_CHANNELS.PHONE,
]);

const ALLOWED_RESTOCK_SUBSCRIBE_FIELDS = new Set([
  'channel',
  'policyVersion',
  'consent',
]);

const ALLOWED_RESTOCK_NOTIFY_FIELDS = new Set(['reason']);

const ALLOWED_RESTOCK_LIST_QUERY_FIELDS = new Set([
  'cursor',
  'limit',
  'variantId',
  'status',
]);

const ALLOWED_NOTIFICATION_STATUSES = new Set<string>([
  ENGAGEMENT_CONSTANTS.NOTIFICATION_STATUS.QUEUED,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_STATUS.SENT,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_STATUS.FAILED,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_STATUS.SUPPRESSED,
]);

const ALLOWED_NOTIFICATION_PURPOSES = new Set<string>([
  ENGAGEMENT_CONSTANTS.NOTIFICATION_PURPOSES.TRANSACTIONAL,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_PURPOSES.MARKETING,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_PURPOSES.RESTOCK,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_PURPOSES.SUPPORT,
]);

const ALLOWED_NOTIFICATION_CHANNELS = new Set<string>([
  ENGAGEMENT_CONSTANTS.NOTIFICATION_CHANNELS.EMAIL,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_CHANNELS.SMS,
  ENGAGEMENT_CONSTANTS.NOTIFICATION_CHANNELS.IN_APP,
]);

const ALLOWED_NOTIFICATION_LIST_QUERY_FIELDS = new Set([
  'cursor',
  'limit',
  'status',
  'purpose',
  'channel',
]);

const ALLOWED_NOTIFICATION_RETRY_FIELDS = new Set(['reason']);

const ALLOWED_RESTOCK_CHANNELS = new Set<string>([
  ENGAGEMENT_CONSTANTS.RESTOCK_CHANNELS.EMAIL,
  ENGAGEMENT_CONSTANTS.RESTOCK_CHANNELS.SMS,
]);

const ALLOWED_RESTOCK_STATUSES = new Set<string>([
  ENGAGEMENT_CONSTANTS.RESTOCK_STATUS.ACTIVE,
  ENGAGEMENT_CONSTANTS.RESTOCK_STATUS.PAUSED,
  ENGAGEMENT_CONSTANTS.RESTOCK_STATUS.FULFILLED,
  ENGAGEMENT_CONSTANTS.RESTOCK_STATUS.WITHDRAWN,
]);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BD_PHONE_REGEX = /^\+8801[3-9]\d{8}$/;

@Injectable()
export class EngagementValidatorService {
  /**
   * Validates ConversationInput payload strictly against schema requirements:
   * - Reject unexpected top-level or nested keys with 422 VALIDATION_FAILED
   * - Valid UUIDs for productId and orderId if present
   * - Required firstMessage with valid clientMessageKey (UUID) and trimmed body (1..4000)
   */
  validateConversationInput(rawBody: unknown): ConversationInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_CONVERSATION_CREATE_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    let productId: string | undefined;
    if (bodyObj.productId !== undefined && bodyObj.productId !== null) {
      if (
        typeof bodyObj.productId !== 'string' ||
        !UUID_REGEX.test(bodyObj.productId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field productId must be a valid UUID',
        });
      }
      productId = bodyObj.productId;
    }

    let orderId: string | undefined;
    if (bodyObj.orderId !== undefined && bodyObj.orderId !== null) {
      if (
        typeof bodyObj.orderId !== 'string' ||
        !UUID_REGEX.test(bodyObj.orderId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field orderId must be a valid UUID',
        });
      }
      orderId = bodyObj.orderId;
    }

    if (!bodyObj.firstMessage) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field firstMessage is required',
      });
    }

    const firstMessage = this.validateMessageInput(bodyObj.firstMessage);

    return {
      ...(productId ? { productId } : {}),
      ...(orderId ? { orderId } : {}),
      firstMessage,
    };
  }

  /**
   * Validates MessageInput payload:
   * - Valid clientMessageKey (UUID)
   * - Body: string of length 1..4000
   */
  validateMessageInput(rawMessage: unknown): MessageInput {
    if (
      !rawMessage ||
      typeof rawMessage !== 'object' ||
      Array.isArray(rawMessage)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid message payload: expected JSON object',
      });
    }

    const msgObj = rawMessage as Record<string, unknown>;

    for (const key of Object.keys(msgObj)) {
      if (!ALLOWED_MESSAGE_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in message payload: '${key}' is not allowed`,
        });
      }
    }

    if (
      typeof msgObj.clientMessageKey !== 'string' ||
      !UUID_REGEX.test(msgObj.clientMessageKey)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field clientMessageKey must be a valid UUID',
      });
    }

    if (typeof msgObj.body !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field body must be a string',
      });
    }

    const trimmedBody = msgObj.body.trim();
    if (
      trimmedBody.length < ENGAGEMENT_CONSTANTS.LIMITS.MIN_BODY_LENGTH ||
      trimmedBody.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_BODY_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field body must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_BODY_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_BODY_LENGTH} characters`,
      });
    }

    return {
      clientMessageKey: msgObj.clientMessageKey,
      body: trimmedBody,
    };
  }

  /**
   * Validates message stream query parameters:
   * - Mutually exclusive 'after' and 'before'
   * - Limit: 1..100 (default 50)
   */
  validateMessageQuery(rawQuery: unknown): MessageQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return { limit: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_MESSAGE_PAGE_LIMIT };
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_MESSAGE_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    const hasAfter =
      typeof queryObj.after === 'string' && queryObj.after.trim().length > 0;
    const hasBefore =
      typeof queryObj.before === 'string' && queryObj.before.trim().length > 0;

    if (hasAfter && hasBefore) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          "Mutually exclusive query parameters: cannot specify both 'after' and 'before' cursors",
      });
    }

    let limit: number = ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_MESSAGE_PAGE_LIMIT;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsed = Number(queryObj.limit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter limit must be a positive integer',
        });
      }
      if (parsed > ENGAGEMENT_CONSTANTS.LIMITS.MAX_MESSAGE_PAGE_LIMIT) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Limit exceeds maximum of ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_MESSAGE_PAGE_LIMIT}`,
        });
      }
      limit = parsed;
    }

    return {
      ...(hasAfter ? { after: (queryObj.after as string).trim() } : {}),
      ...(hasBefore ? { before: (queryObj.before as string).trim() } : {}),
      limit,
    };
  }

  /**
   * Validates ReadMarkerInput payload:
   * - Reject unexpected fields with 422
   * - throughMessageId must be a valid UUID
   */
  validateReadMarkerInput(rawBody: unknown): ReadMarkerInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid read marker payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_READ_MARKER_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in read marker payload: '${key}' is not allowed`,
        });
      }
    }

    if (
      typeof bodyObj.throughMessageId !== 'string' ||
      !UUID_REGEX.test(bodyObj.throughMessageId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field throughMessageId must be a valid UUID',
      });
    }

    return {
      throughMessageId: bodyObj.throughMessageId,
    };
  }

  /**
   * Validates a message ID parameter.
   */
  validateMessageId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid messageId: must be a valid UUID',
      });
    }
    return id;
  }

  /**
   * Validates conversation list query parameters.
   */
  validateListQuery(rawQuery: unknown): ConversationListQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return {};
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_LIST_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number | undefined;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsed = Number(queryObj.limit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter limit must be a positive integer',
        });
      }
      limit = Math.min(parsed, ENGAGEMENT_CONSTANTS.LIMITS.MAX_PAGE_LIMIT);
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    return {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    };
  }

  /**
   * Validates a conversation ID parameter.
   */
  validateConversationId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid conversationId: must be a valid UUID',
      });
    }
    return id;
  }

  /**
   * Validates query parameters for admin conversation list (owner inbox triage).
   */
  validateAdminConversationListQuery(
    rawQuery: unknown,
  ): AdminConversationListQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return {};
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_ADMIN_LIST_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number | undefined;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsed = Number(queryObj.limit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter limit must be a positive integer',
        });
      }
      limit = Math.min(
        parsed,
        ENGAGEMENT_CONSTANTS.LIMITS.ADMIN_INBOX_MAX_PAGE_LIMIT,
      );
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    let status: ConversationStatus | undefined;
    if (queryObj.status !== undefined && queryObj.status !== '') {
      if (
        typeof queryObj.status !== 'string' ||
        !ALLOWED_STATUSES.has(queryObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter status: '${String(queryObj.status)}'. Must be one of: open, waiting_customer, waiting_staff, closed`,
        });
      }
      status = queryObj.status as ConversationStatus;
    }

    let unreadOnly: boolean | undefined;
    if (queryObj.unreadOnly !== undefined && queryObj.unreadOnly !== '') {
      if (typeof queryObj.unreadOnly === 'boolean') {
        unreadOnly = queryObj.unreadOnly;
      } else if (queryObj.unreadOnly === 'true') {
        unreadOnly = true;
      } else if (queryObj.unreadOnly === 'false') {
        unreadOnly = false;
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter unreadOnly must be a boolean',
        });
      }
    }

    let assignedStaffId: string | undefined;
    if (
      queryObj.assignedStaffId !== undefined &&
      queryObj.assignedStaffId !== ''
    ) {
      if (typeof queryObj.assignedStaffId !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter assignedStaffId must be a string',
        });
      }
      const trimmed = queryObj.assignedStaffId.trim();
      if (
        trimmed !== ENGAGEMENT_CONSTANTS.FILTERS.ASSIGNED_STAFF_UNASSIGNED &&
        !UUID_REGEX.test(trimmed)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            "Query parameter assignedStaffId must be a valid UUID or 'unassigned'",
        });
      }
      assignedStaffId = trimmed;
    }

    return {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(unreadOnly !== undefined ? { unreadOnly } : {}),
      ...(assignedStaffId !== undefined ? { assignedStaffId } : {}),
    };
  }

  /**
   * Validates ConversationPatchInput payload.
   */
  validateConversationPatchInput(rawBody: unknown): ConversationPatchInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_CONVERSATION_PATCH_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (bodyObj.status === undefined && bodyObj.assignedStaffId === undefined) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'At least one field (status or assignedStaffId) must be provided in patch',
      });
    }

    let status: ConversationStatus | undefined;
    if (bodyObj.status !== undefined) {
      if (
        typeof bodyObj.status !== 'string' ||
        !ALLOWED_STATUSES.has(bodyObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid status: '${String(bodyObj.status)}'. Must be one of: open, waiting_customer, waiting_staff, closed`,
        });
      }
      status = bodyObj.status as ConversationStatus;
    }

    let assignedStaffId: string | null | undefined;
    if (bodyObj.assignedStaffId !== undefined) {
      if (bodyObj.assignedStaffId === null) {
        assignedStaffId = null;
      } else if (
        typeof bodyObj.assignedStaffId === 'string' &&
        UUID_REGEX.test(bodyObj.assignedStaffId.trim())
      ) {
        assignedStaffId = bodyObj.assignedStaffId.trim();
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field assignedStaffId must be a valid UUID or null',
        });
      }
    }

    return {
      ...(status !== undefined ? { status } : {}),
      ...(assignedStaffId !== undefined ? { assignedStaffId } : {}),
    };
  }

  /**
   * Validates product request UUID parameter.
   */
  validateProductRequestId(rawId: string): string {
    if (!rawId || typeof rawId !== 'string' || !UUID_REGEX.test(rawId.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid product request ID: must be a valid UUID',
      });
    }
    return rawId.trim();
  }

  /**
   * Validates ProductRequestInput payload.
   */
  validateProductRequestInput(rawBody: unknown): ProductRequestInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_PRODUCT_REQUEST_CREATE_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (
      typeof bodyObj.desiredName !== 'string' ||
      bodyObj.desiredName.trim().length < 1 ||
      bodyObj.desiredName.trim().length >
        ENGAGEMENT_CONSTANTS.LIMITS.MAX_DESIRED_NAME_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field desiredName must be between 1 and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_DESIRED_NAME_LENGTH} characters`,
      });
    }
    const desiredName = bodyObj.desiredName.trim();

    if (
      !bodyObj.contact ||
      typeof bodyObj.contact !== 'object' ||
      Array.isArray(bodyObj.contact)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field contact must be an object with channel and value',
      });
    }

    const contactObj = bodyObj.contact as Record<string, unknown>;
    for (const key of Object.keys(contactObj)) {
      if (key !== 'channel' && key !== 'value') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown contact field: '${key}' is not allowed`,
        });
      }
    }

    if (contactObj.channel !== 'email' && contactObj.channel !== 'sms') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: "Contact channel must be either 'email' or 'sms'",
      });
    }

    if (
      typeof contactObj.value !== 'string' ||
      contactObj.value.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Contact value must be a non-empty string',
      });
    }

    const trimmedValue = contactObj.value.trim();
    if (contactObj.channel === 'email') {
      if (!EMAIL_REGEX.test(trimmedValue)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Contact value must be a valid email address',
        });
      }
    } else {
      if (!BD_PHONE_REGEX.test(trimmedValue)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Contact value must be a valid Bangladesh E.164 phone number (+8801XXXXXXXXX)',
        });
      }
    }

    const contact: ProductRequestContact = {
      channel: contactObj.channel,
      value: trimmedValue,
    };

    let categoryId: string | null | undefined;
    if (bodyObj.categoryId !== undefined && bodyObj.categoryId !== null) {
      if (
        typeof bodyObj.categoryId !== 'string' ||
        !UUID_REGEX.test(bodyObj.categoryId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field categoryId must be a valid UUID',
        });
      }
      categoryId = bodyObj.categoryId.trim();
    }

    let variantId: string | null | undefined;
    if (bodyObj.variantId !== undefined && bodyObj.variantId !== null) {
      if (
        typeof bodyObj.variantId !== 'string' ||
        !UUID_REGEX.test(bodyObj.variantId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field variantId must be a valid UUID',
        });
      }
      variantId = bodyObj.variantId.trim();
    }

    let preferredVariation: Record<string, unknown> | null | undefined;
    if (
      bodyObj.preferredVariation !== undefined &&
      bodyObj.preferredVariation !== null
    ) {
      if (
        typeof bodyObj.preferredVariation !== 'object' ||
        Array.isArray(bodyObj.preferredVariation)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field preferredVariation must be an object',
        });
      }
      const serialized = JSON.stringify(bodyObj.preferredVariation);
      if (
        Buffer.byteLength(serialized, 'utf-8') >
        ENGAGEMENT_CONSTANTS.LIMITS.MAX_PREFERRED_VARIATION_BYTES
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field preferredVariation exceeds maximum size of ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_PREFERRED_VARIATION_BYTES} bytes`,
        });
      }
      preferredVariation = bodyObj.preferredVariation as Record<
        string,
        unknown
      >;
    }

    let minPriceMinor: number | null | undefined;
    if (bodyObj.minPriceMinor !== undefined && bodyObj.minPriceMinor !== null) {
      const parsed = Number(bodyObj.minPriceMinor);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field minPriceMinor must be a non-negative integer',
        });
      }
      minPriceMinor = parsed;
    }

    let maxPriceMinor: number | null | undefined;
    if (bodyObj.maxPriceMinor !== undefined && bodyObj.maxPriceMinor !== null) {
      const parsed = Number(bodyObj.maxPriceMinor);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field maxPriceMinor must be a non-negative integer',
        });
      }
      maxPriceMinor = parsed;
    }

    if (
      minPriceMinor !== undefined &&
      minPriceMinor !== null &&
      maxPriceMinor !== undefined &&
      maxPriceMinor !== null
    ) {
      if (maxPriceMinor < minPriceMinor) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Field maxPriceMinor must be greater than or equal to minPriceMinor',
        });
      }
    }

    let referenceUrl: string | null | undefined;
    if (bodyObj.referenceUrl !== undefined && bodyObj.referenceUrl !== null) {
      if (typeof bodyObj.referenceUrl !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field referenceUrl must be a string',
        });
      }
      const trimmed = bodyObj.referenceUrl.trim();
      if (
        trimmed.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REFERENCE_URL_LENGTH ||
        !trimmed.startsWith('https://')
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field referenceUrl must be a valid HTTPS URL not exceeding ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REFERENCE_URL_LENGTH} characters`,
        });
      }
      referenceUrl = trimmed;
    }

    let comments: string | null | undefined;
    if (bodyObj.comments !== undefined && bodyObj.comments !== null) {
      if (
        typeof bodyObj.comments !== 'string' ||
        bodyObj.comments.length >
          ENGAGEMENT_CONSTANTS.LIMITS.MAX_COMMENTS_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field comments cannot exceed ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_COMMENTS_LENGTH} characters`,
        });
      }
      comments = bodyObj.comments.trim();
    }

    return {
      desiredName,
      contact,
      ...(categoryId !== undefined ? { categoryId } : {}),
      ...(variantId !== undefined ? { variantId } : {}),
      ...(preferredVariation !== undefined ? { preferredVariation } : {}),
      ...(minPriceMinor !== undefined ? { minPriceMinor } : {}),
      ...(maxPriceMinor !== undefined ? { maxPriceMinor } : {}),
      ...(referenceUrl !== undefined ? { referenceUrl } : {}),
      ...(comments !== undefined ? { comments } : {}),
    };
  }

  /**
   * Validates ProductRequestPatchInput payload.
   */
  validateProductRequestPatchInput(rawBody: unknown): ProductRequestPatchInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_PRODUCT_REQUEST_PATCH_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (
      bodyObj.status === undefined &&
      bodyObj.assignedStaffId === undefined &&
      bodyObj.categoryId === undefined &&
      bodyObj.variantId === undefined
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'At least one field must be provided in product request patch',
      });
    }

    let status: ProductRequestStatus | undefined;
    if (bodyObj.status !== undefined) {
      if (
        typeof bodyObj.status !== 'string' ||
        !ALLOWED_PRODUCT_REQUEST_STATUSES.has(bodyObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid status: '${String(bodyObj.status)}'. Must be one of: new, reviewing, available, contacted, closed, rejected`,
        });
      }
      status = bodyObj.status as ProductRequestStatus;
    }

    let assignedStaffId: string | null | undefined;
    if (bodyObj.assignedStaffId !== undefined) {
      if (bodyObj.assignedStaffId === null) {
        assignedStaffId = null;
      } else if (
        typeof bodyObj.assignedStaffId === 'string' &&
        UUID_REGEX.test(bodyObj.assignedStaffId.trim())
      ) {
        assignedStaffId = bodyObj.assignedStaffId.trim();
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field assignedStaffId must be a valid UUID or null',
        });
      }
    }

    let categoryId: string | null | undefined;
    if (bodyObj.categoryId !== undefined) {
      if (bodyObj.categoryId === null) {
        categoryId = null;
      } else if (
        typeof bodyObj.categoryId === 'string' &&
        UUID_REGEX.test(bodyObj.categoryId.trim())
      ) {
        categoryId = bodyObj.categoryId.trim();
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field categoryId must be a valid UUID or null',
        });
      }
    }

    let variantId: string | null | undefined;
    if (bodyObj.variantId !== undefined) {
      if (bodyObj.variantId === null) {
        variantId = null;
      } else if (
        typeof bodyObj.variantId === 'string' &&
        UUID_REGEX.test(bodyObj.variantId.trim())
      ) {
        variantId = bodyObj.variantId.trim();
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field variantId must be a valid UUID or null',
        });
      }
    }

    return {
      ...(status !== undefined ? { status } : {}),
      ...(assignedStaffId !== undefined ? { assignedStaffId } : {}),
      ...(categoryId !== undefined ? { categoryId } : {}),
      ...(variantId !== undefined ? { variantId } : {}),
    };
  }

  /**
   * Validates AdminProductRequestListQuery parameters.
   */
  validateAdminProductRequestListQuery(
    rawQuery: unknown,
  ): AdminProductRequestListQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return {};
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_ADMIN_PRODUCT_REQUEST_LIST_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number | undefined;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsed = Number(queryObj.limit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter limit must be a positive integer',
        });
      }
      limit = Math.min(
        parsed,
        ENGAGEMENT_CONSTANTS.LIMITS.MAX_PRODUCT_REQUEST_PAGE_LIMIT,
      );
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    let status: ProductRequestStatus | undefined;
    if (queryObj.status !== undefined && queryObj.status !== '') {
      if (
        typeof queryObj.status !== 'string' ||
        !ALLOWED_PRODUCT_REQUEST_STATUSES.has(queryObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter status: '${String(queryObj.status)}'. Must be one of: new, reviewing, available, contacted, closed, rejected`,
        });
      }
      status = queryObj.status as ProductRequestStatus;
    }

    let categoryId: string | undefined;
    if (queryObj.categoryId !== undefined && queryObj.categoryId !== '') {
      if (
        typeof queryObj.categoryId !== 'string' ||
        !UUID_REGEX.test(queryObj.categoryId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter categoryId must be a valid UUID',
        });
      }
      categoryId = queryObj.categoryId.trim();
    }

    let variantId: string | undefined;
    if (queryObj.variantId !== undefined && queryObj.variantId !== '') {
      if (
        typeof queryObj.variantId !== 'string' ||
        !UUID_REGEX.test(queryObj.variantId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter variantId must be a valid UUID',
        });
      }
      variantId = queryObj.variantId.trim();
    }

    return {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(categoryId !== undefined ? { categoryId } : {}),
      ...(variantId !== undefined ? { variantId } : {}),
    };
  }

  /**
   * Validates a review UUID.
   */
  validateReviewId(rawId: string): string {
    if (!rawId || typeof rawId !== 'string' || !UUID_REGEX.test(rawId.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid reviewId: must be a valid UUID',
      });
    }
    return rawId.trim();
  }

  /**
   * Validates customer website review input.
   */
  validateWebsiteReviewInput(rawBody: unknown): WebsiteReviewInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const obj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(obj)) {
      if (!ALLOWED_WEBSITE_REVIEW_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (
      !obj.productId ||
      typeof obj.productId !== 'string' ||
      !UUID_REGEX.test(obj.productId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field productId must be a valid UUID',
      });
    }

    if (
      !obj.orderItemId ||
      typeof obj.orderItemId !== 'string' ||
      !UUID_REGEX.test(obj.orderItemId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field orderItemId must be a valid UUID',
      });
    }

    if (
      typeof obj.rating !== 'number' ||
      !Number.isInteger(obj.rating) ||
      obj.rating < ENGAGEMENT_CONSTANTS.LIMITS.MIN_RATING ||
      obj.rating > ENGAGEMENT_CONSTANTS.LIMITS.MAX_RATING
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field rating must be an integer between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_RATING} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_RATING}`,
      });
    }

    if (typeof obj.body !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field body must be a string',
      });
    }
    const trimmedBody = obj.body.trim();
    if (
      trimmedBody.length < ENGAGEMENT_CONSTANTS.LIMITS.MIN_REVIEW_BODY_LENGTH ||
      trimmedBody.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_BODY_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field body must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_REVIEW_BODY_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_BODY_LENGTH} characters`,
      });
    }

    if (typeof obj.displayName !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field displayName must be a string',
      });
    }
    const trimmedDisplayName = obj.displayName.trim();
    if (
      trimmedDisplayName.length <
        ENGAGEMENT_CONSTANTS.LIMITS.MIN_DISPLAY_NAME_LENGTH ||
      trimmedDisplayName.length >
        ENGAGEMENT_CONSTANTS.LIMITS.MAX_DISPLAY_NAME_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field displayName must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_DISPLAY_NAME_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_DISPLAY_NAME_LENGTH} characters`,
      });
    }

    if (
      !obj.publicationConsent ||
      typeof obj.publicationConsent !== 'object' ||
      Array.isArray(obj.publicationConsent)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field publicationConsent is required and must be an object',
      });
    }
    const consentObj = obj.publicationConsent as Record<string, unknown>;
    for (const key of Object.keys(consentObj)) {
      if (!ALLOWED_WEBSITE_CONSENT_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in publicationConsent: '${key}' is not allowed`,
        });
      }
    }

    if (
      typeof consentObj.policyVersion !== 'string' ||
      consentObj.policyVersion.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'publicationConsent.policyVersion must be a non-empty string',
      });
    }

    if (consentObj.granted !== true) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'publicationConsent.granted must be true to submit a review',
      });
    }

    return {
      productId: obj.productId.trim(),
      orderItemId: obj.orderItemId.trim(),
      rating: obj.rating,
      body: trimmedBody,
      displayName: trimmedDisplayName,
      publicationConsent: {
        policyVersion: consentObj.policyVersion.trim(),
        granted: true,
      },
    };
  }

  /**
   * Validates staff phone review input.
   */
  validatePhoneReviewInput(rawBody: unknown): PhoneReviewInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const obj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(obj)) {
      if (!ALLOWED_PHONE_REVIEW_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (
      !obj.productId ||
      typeof obj.productId !== 'string' ||
      !UUID_REGEX.test(obj.productId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field productId must be a valid UUID',
      });
    }

    if (
      typeof obj.rating !== 'number' ||
      !Number.isInteger(obj.rating) ||
      obj.rating < ENGAGEMENT_CONSTANTS.LIMITS.MIN_RATING ||
      obj.rating > ENGAGEMENT_CONSTANTS.LIMITS.MAX_RATING
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field rating must be an integer between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_RATING} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_RATING}`,
      });
    }

    if (typeof obj.body !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field body must be a string',
      });
    }
    const trimmedBody = obj.body.trim();
    if (
      trimmedBody.length < ENGAGEMENT_CONSTANTS.LIMITS.MIN_REVIEW_BODY_LENGTH ||
      trimmedBody.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_BODY_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field body must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_REVIEW_BODY_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_BODY_LENGTH} characters`,
      });
    }

    if (typeof obj.displayName !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field displayName must be a string',
      });
    }
    const trimmedDisplayName = obj.displayName.trim();
    if (
      trimmedDisplayName.length <
        ENGAGEMENT_CONSTANTS.LIMITS.MIN_DISPLAY_NAME_LENGTH ||
      trimmedDisplayName.length >
        ENGAGEMENT_CONSTANTS.LIMITS.MAX_DISPLAY_NAME_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field displayName must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_DISPLAY_NAME_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_DISPLAY_NAME_LENGTH} characters`,
      });
    }

    let customerId: string | null = null;
    if (
      obj.customerId !== undefined &&
      obj.customerId !== null &&
      obj.customerId !== ''
    ) {
      if (
        typeof obj.customerId !== 'string' ||
        !UUID_REGEX.test(obj.customerId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field customerId must be a valid UUID',
        });
      }
      customerId = obj.customerId.trim();
    }

    let orderItemId: string | null = null;
    if (
      obj.orderItemId !== undefined &&
      obj.orderItemId !== null &&
      obj.orderItemId !== ''
    ) {
      if (
        typeof obj.orderItemId !== 'string' ||
        !UUID_REGEX.test(obj.orderItemId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field orderItemId must be a valid UUID',
        });
      }
      orderItemId = obj.orderItemId.trim();
    }

    if (
      !obj.publicationConsent ||
      typeof obj.publicationConsent !== 'object' ||
      Array.isArray(obj.publicationConsent)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field publicationConsent is required and must be an object',
      });
    }
    const consentObj = obj.publicationConsent as Record<string, unknown>;
    for (const key of Object.keys(consentObj)) {
      if (!ALLOWED_PHONE_CONSENT_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in publicationConsent: '${key}' is not allowed`,
        });
      }
    }

    if (
      typeof consentObj.policyVersion !== 'string' ||
      consentObj.policyVersion.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'publicationConsent.policyVersion must be a non-empty string',
      });
    }

    if (consentObj.method !== 'phone') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'publicationConsent.method must be "phone" for phone review collection',
      });
    }

    if (consentObj.granted !== true) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'publicationConsent.granted must be true to record phone review',
      });
    }

    if (
      typeof consentObj.recordedAt !== 'string' ||
      isNaN(Date.parse(consentObj.recordedAt))
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'publicationConsent.recordedAt must be a valid ISO 8601 timestamp string',
      });
    }

    if (
      typeof consentObj.evidenceSummary !== 'string' ||
      consentObj.evidenceSummary.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'publicationConsent.evidenceSummary must be a non-empty string',
      });
    }
    const trimmedEvidence = consentObj.evidenceSummary.trim();
    if (
      trimmedEvidence.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `publicationConsent.evidenceSummary must not exceed ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH} characters`,
      });
    }

    return {
      productId: obj.productId.trim(),
      rating: obj.rating,
      body: trimmedBody,
      displayName: trimmedDisplayName,
      customerId,
      orderItemId,
      publicationConsent: {
        policyVersion: consentObj.policyVersion.trim(),
        method: 'phone',
        granted: true,
        recordedAt: consentObj.recordedAt,
        evidenceSummary: trimmedEvidence,
      },
    };
  }

  /**
   * Validates staff review edit input.
   */
  validateReviewEditInput(rawBody: unknown): ReviewEditInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const obj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(obj)) {
      if (!ALLOWED_REVIEW_EDIT_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (typeof obj.reason !== 'string' || obj.reason.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field reason is mandatory when editing a review',
      });
    }
    const trimmedReason = obj.reason.trim();
    if (trimmedReason.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field reason must not exceed ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH} characters`,
      });
    }

    let rating: number | undefined;
    if (obj.rating !== undefined) {
      if (
        typeof obj.rating !== 'number' ||
        !Number.isInteger(obj.rating) ||
        obj.rating < ENGAGEMENT_CONSTANTS.LIMITS.MIN_RATING ||
        obj.rating > ENGAGEMENT_CONSTANTS.LIMITS.MAX_RATING
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field rating must be an integer between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_RATING} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_RATING}`,
        });
      }
      rating = obj.rating;
    }

    let body: string | undefined;
    if (obj.body !== undefined) {
      if (typeof obj.body !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field body must be a string',
        });
      }
      const trimmedBody = obj.body.trim();
      if (
        trimmedBody.length <
          ENGAGEMENT_CONSTANTS.LIMITS.MIN_REVIEW_BODY_LENGTH ||
        trimmedBody.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_BODY_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field body must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_REVIEW_BODY_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_BODY_LENGTH} characters`,
        });
      }
      body = trimmedBody;
    }

    let displayName: string | undefined;
    if (obj.displayName !== undefined) {
      if (typeof obj.displayName !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field displayName must be a string',
        });
      }
      const trimmedDisplayName = obj.displayName.trim();
      if (
        trimmedDisplayName.length <
          ENGAGEMENT_CONSTANTS.LIMITS.MIN_DISPLAY_NAME_LENGTH ||
        trimmedDisplayName.length >
          ENGAGEMENT_CONSTANTS.LIMITS.MAX_DISPLAY_NAME_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field displayName must be between ${ENGAGEMENT_CONSTANTS.LIMITS.MIN_DISPLAY_NAME_LENGTH} and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_DISPLAY_NAME_LENGTH} characters`,
        });
      }
      displayName = trimmedDisplayName;
    }

    return {
      ...(rating !== undefined ? { rating } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      reason: trimmedReason,
    };
  }

  /**
   * Validates staff review moderation input.
   */
  validateReviewModerateInput(rawBody: unknown): ReviewModerateInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const obj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(obj)) {
      if (!ALLOWED_REVIEW_MODERATE_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (
      typeof obj.status !== 'string' ||
      !['published', 'rejected', 'withdrawn'].includes(obj.status)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field status must be one of: published, rejected, withdrawn',
      });
    }

    if (typeof obj.reason !== 'string' || obj.reason.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field reason is mandatory when moderating a review',
      });
    }
    const trimmedReason = obj.reason.trim();
    if (trimmedReason.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field reason must not exceed ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH} characters`,
      });
    }

    return {
      status: obj.status as 'published' | 'rejected' | 'withdrawn',
      reason: trimmedReason,
    };
  }

  /**
   * Validates review list query parameters.
   */
  validateReviewListQuery(rawQuery: unknown): ReviewListQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return { limit: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT };
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_REVIEW_LIST_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number = ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsedLimit = Number(queryObj.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Query parameter limit must be an integer between 1 and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_PAGE_LIMIT}`,
        });
      }
      limit = parsedLimit;
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    let status: ReviewStatus | undefined;
    if (queryObj.status !== undefined && queryObj.status !== '') {
      if (
        typeof queryObj.status !== 'string' ||
        !ALLOWED_REVIEW_STATUSES.has(queryObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter status: '${String(queryObj.status)}'. Must be one of: pending, published, rejected, withdrawn`,
        });
      }
      status = queryObj.status as ReviewStatus;
    }

    let productId: string | undefined;
    if (queryObj.productId !== undefined && queryObj.productId !== '') {
      if (
        typeof queryObj.productId !== 'string' ||
        !UUID_REGEX.test(queryObj.productId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter productId must be a valid UUID',
        });
      }
      productId = queryObj.productId.trim();
    }

    let channel: ReviewChannel | undefined;
    if (queryObj.channel !== undefined && queryObj.channel !== '') {
      if (
        typeof queryObj.channel !== 'string' ||
        !ALLOWED_REVIEW_CHANNELS.has(queryObj.channel)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter channel: '${String(queryObj.channel)}'. Must be one of: website, phone`,
        });
      }
      channel = queryObj.channel as ReviewChannel;
    }

    return {
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(productId !== undefined ? { productId } : {}),
      ...(channel !== undefined ? { channel } : {}),
    };
  }

  /**
   * Validates public product reviews query parameters.
   */
  validatePublicReviewQuery(rawQuery: unknown): PublicReviewQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return { limit: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT };
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_PUBLIC_REVIEW_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number = ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsedLimit = Number(queryObj.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Query parameter limit must be an integer between 1 and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_PAGE_LIMIT}`,
        });
      }
      limit = parsedLimit;
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    let locale: string | undefined;
    if (queryObj.locale !== undefined && queryObj.locale !== '') {
      if (typeof queryObj.locale !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter locale must be a string',
        });
      }
      locale = queryObj.locale.trim();
    }

    return {
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(locale !== undefined ? { locale } : {}),
    };
  }

  /**
   * Validates variantId format (rejects non-UUID v4 with 404 NOT_FOUND).
   */
  validateVariantId(rawVariantId: string): string {
    if (
      typeof rawVariantId !== 'string' ||
      !UUID_REGEX.test(rawVariantId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Product variant not found',
      });
    }
    return rawVariantId.trim();
  }

  /**
   * Validates RestockSubscribeInput payload.
   */
  validateRestockSubscribeInput(rawBody: unknown): RestockSubscribeInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_RESTOCK_SUBSCRIBE_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (bodyObj.channel === undefined || bodyObj.channel === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Missing required field: channel',
      });
    }
    if (
      typeof bodyObj.channel !== 'string' ||
      !ALLOWED_RESTOCK_CHANNELS.has(bodyObj.channel)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: "Field channel must be either 'email' or 'sms'",
      });
    }
    const channel = bodyObj.channel as RestockChannel;

    if (bodyObj.policyVersion === undefined || bodyObj.policyVersion === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Missing required field: policyVersion',
      });
    }
    if (
      typeof bodyObj.policyVersion !== 'string' ||
      bodyObj.policyVersion.trim().length === 0 ||
      bodyObj.policyVersion.trim().length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Field policyVersion must be a non-empty string up to 50 characters',
      });
    }
    const policyVersion = bodyObj.policyVersion.trim();

    if (bodyObj.consent === undefined || bodyObj.consent === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Missing required field: consent',
      });
    }
    if (bodyObj.consent !== true) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Explicit affirmative consent (consent: true) is required to subscribe to restock alerts',
      });
    }

    return {
      channel,
      policyVersion,
      consent: true,
    };
  }

  /**
   * Validates RestockNotifyInput payload.
   */
  validateRestockNotifyInput(rawBody: unknown): RestockNotifyInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid payload: expected JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_RESTOCK_NOTIFY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown payload field: '${key}' is not allowed`,
        });
      }
    }

    if (bodyObj.reason === undefined || bodyObj.reason === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Missing required field: reason',
      });
    }
    if (
      typeof bodyObj.reason !== 'string' ||
      bodyObj.reason.trim().length === 0 ||
      bodyObj.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field reason must be a non-empty string up to 500 characters',
      });
    }

    return {
      reason: bodyObj.reason.trim(),
    };
  }

  /**
   * Validates RestockSubscriptionListQuery parameters.
   */
  validateRestockSubscriptionListQuery(
    rawQuery: unknown,
  ): RestockSubscriptionListQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return { limit: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PAGE_LIMIT };
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_RESTOCK_LIST_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number = ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PAGE_LIMIT;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsedLimit = Number(queryObj.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > ENGAGEMENT_CONSTANTS.LIMITS.MAX_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Query parameter limit must be an integer between 1 and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_PAGE_LIMIT}`,
        });
      }
      limit = parsedLimit;
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    let variantId: string | undefined;
    if (queryObj.variantId !== undefined && queryObj.variantId !== '') {
      if (
        typeof queryObj.variantId !== 'string' ||
        !UUID_REGEX.test(queryObj.variantId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter variantId must be a valid UUID',
        });
      }
      variantId = queryObj.variantId.trim();
    }

    let status: RestockSubscriptionStatus | undefined;
    if (queryObj.status !== undefined && queryObj.status !== '') {
      if (
        typeof queryObj.status !== 'string' ||
        !ALLOWED_RESTOCK_STATUSES.has(queryObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter status: '${String(queryObj.status)}'. Must be one of: active, paused, fulfilled, withdrawn`,
        });
      }
      status = queryObj.status as RestockSubscriptionStatus;
    }

    return {
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(variantId !== undefined ? { variantId } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // ENG-007: Notification Outcomes & Retries Validation
  // ---------------------------------------------------------------------------

  /**
   * Validates a notification UUID route parameter.
   */
  validateNotificationId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Notification ID must be a valid UUID',
      });
    }
    return id.trim();
  }

  /**
   * Validates admin notification list query parameters.
   * Allowed keys: cursor, limit, status, purpose, channel.
   */
  validateNotificationListQuery(rawQuery: unknown): NotificationListQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return {
        limit: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_NOTIFICATION_PAGE_LIMIT,
      };
    }

    const queryObj = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(queryObj)) {
      if (!ALLOWED_NOTIFICATION_LIST_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: '${key}'`,
        });
      }
    }

    let limit: number =
      ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_NOTIFICATION_PAGE_LIMIT;
    if (queryObj.limit !== undefined && queryObj.limit !== '') {
      const parsedLimit = Number(queryObj.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > ENGAGEMENT_CONSTANTS.LIMITS.MAX_NOTIFICATION_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Query parameter limit must be an integer between 1 and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_NOTIFICATION_PAGE_LIMIT}`,
        });
      }
      limit = parsedLimit;
    }

    let cursor: string | undefined;
    if (queryObj.cursor !== undefined && queryObj.cursor !== '') {
      if (
        typeof queryObj.cursor !== 'string' ||
        queryObj.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Query parameter cursor must be a non-empty string',
        });
      }
      cursor = queryObj.cursor.trim();
    }

    let status: NotificationStatus | undefined;
    if (queryObj.status !== undefined && queryObj.status !== '') {
      if (
        typeof queryObj.status !== 'string' ||
        !ALLOWED_NOTIFICATION_STATUSES.has(queryObj.status)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter status: '${String(queryObj.status)}'. Must be one of: queued, sent, failed, suppressed`,
        });
      }
      status = queryObj.status as NotificationStatus;
    }

    let purpose: NotificationPurpose | undefined;
    if (queryObj.purpose !== undefined && queryObj.purpose !== '') {
      if (
        typeof queryObj.purpose !== 'string' ||
        !ALLOWED_NOTIFICATION_PURPOSES.has(queryObj.purpose)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter purpose: '${String(queryObj.purpose)}'. Must be one of: transactional, marketing, restock, support`,
        });
      }
      purpose = queryObj.purpose as NotificationPurpose;
    }

    let channel: NotificationChannel | undefined;
    if (queryObj.channel !== undefined && queryObj.channel !== '') {
      if (
        typeof queryObj.channel !== 'string' ||
        !ALLOWED_NOTIFICATION_CHANNELS.has(queryObj.channel)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid query parameter channel: '${String(queryObj.channel)}'. Must be one of: email, sms, in_app`,
        });
      }
      channel = queryObj.channel as NotificationChannel;
    }

    return {
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(purpose !== undefined ? { purpose } : {}),
      ...(channel !== undefined ? { channel } : {}),
    };
  }

  /**
   * Validates retry input for failed notification.
   * Allowed keys: reason.
   */
  validateNotificationRetryInput(rawBody: unknown): NotificationRetryInput {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object',
      });
    }

    const bodyObj = rawBody as Record<string, unknown>;

    for (const key of Object.keys(bodyObj)) {
      if (!ALLOWED_NOTIFICATION_RETRY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property in request body: '${key}'`,
        });
      }
    }

    if (bodyObj.reason === undefined || bodyObj.reason === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Property reason is required',
      });
    }

    if (typeof bodyObj.reason !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Property reason must be a string',
      });
    }

    const trimmedReason = bodyObj.reason.trim();
    if (
      trimmedReason.length === 0 ||
      trimmedReason.length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_RETRY_REASON_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Property reason must be between 1 and ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_RETRY_REASON_LENGTH} characters`,
      });
    }

    return {
      reason: trimmedReason,
    };
  }
}
