import { DomainException } from '../../platform/errors/domain-exception.js';
import type { ErrorDetail } from '../../platform/filters/global-exception.filter.js';
import { isCanonicalUuid } from '../../platform/validation/primitives.js';

export type StaffRoleCode = 'super_admin' | 'admin' | 'maker_agent';
export type StaffStatusCode = 'active' | 'disabled';
export type OverrideEffect = 'allow' | 'deny';

export interface RoleView {
  id: string;
  code: StaffRoleCode;
  name: string;
  defaultBusinessAccess: boolean;
}

export interface PermissionView {
  code: string;
  module: string;
  action: string;
  governanceOnly: boolean;
}

export interface StaffOverrideItem {
  permissionCode: string;
  effect: OverrideEffect;
  changedByStaffId: string;
  updatedAt: string;
}

export interface StaffView {
  id: string;
  userId: string;
  displayName: string;
  role: StaffRoleCode;
  status: StaffStatusCode;
  permissionRevision: number;
  effectivePermissions: string[];
  overrides: StaffOverrideItem[];
  createdAt: string;
  updatedAt: string;
}

export interface StaffCreateInput {
  userId: string;
  displayName: string;
  role: StaffRoleCode;
  reason: string;
}

export interface StaffPatchInput {
  displayName?: string;
  role?: StaffRoleCode;
  status?: StaffStatusCode;
  reason: string;
}

export interface PermissionOverrideInputItem {
  permissionCode: string;
  effect: OverrideEffect;
}

export interface PermissionOverridesInput {
  overrides: PermissionOverrideInputItem[];
  reason: string;
}

export interface RevokeSessionsInput {
  reason: string;
}

export interface StaffQueryInput {
  cursor?: string;
  status?: StaffStatusCode;
  limit?: number;
}

export interface PermissionQueryInput {
  module?: string;
}

const ALLOWED_STAFF_ROLES = new Set<StaffRoleCode>([
  'super_admin',
  'admin',
  'maker_agent',
]);

const ALLOWED_STAFF_STATUSES = new Set<StaffStatusCode>(['active', 'disabled']);

const ALLOWED_OVERRIDE_EFFECTS = new Set<OverrideEffect>(['allow', 'deny']);

const MAX_PERMISSION_OVERRIDES = 200;

/**
 * Validates StaffCreateInput conforming to API SPECIFICATION.md § 12.1:
 * - userId: UUID (RFC 4122)
 * - displayName: string (1..100 characters)
 * - role: 'super_admin' | 'admin' | 'maker_agent'
 * - reason: string (5..500 characters)
 */
export function validateStaffCreateInput(data: unknown): StaffCreateInput {
  const details: ErrorDetail[] = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a valid JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'Expected a non-array JSON object',
        },
      ],
    });
  }

  const raw = data as Record<string, unknown>;
  const allowedKeys = new Set(['userId', 'displayName', 'role', 'reason']);

  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      details.push({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Unknown field '${key}' is not allowed in staff creation payload`,
      });
    }
  }

  // userId
  let userId = '';
  if (!('userId' in raw) || typeof raw.userId !== 'string') {
    details.push({
      field: 'userId',
      code: 'REQUIRED_FIELD',
      message: 'userId is required and must be a canonical UUID string',
    });
  } else {
    userId = raw.userId.trim().toLowerCase();
    if (!isCanonicalUuid(userId)) {
      details.push({
        field: 'userId',
        code: 'INVALID_UUID',
        message: 'userId must be a valid canonical UUID',
      });
    }
  }

  // displayName
  let displayName = '';
  if (!('displayName' in raw) || typeof raw.displayName !== 'string') {
    details.push({
      field: 'displayName',
      code: 'REQUIRED_FIELD',
      message: 'displayName is required and must be a string',
    });
  } else {
    displayName = raw.displayName.trim();
    if (displayName.length < 1 || displayName.length > 100) {
      details.push({
        field: 'displayName',
        code: 'INVALID_LENGTH',
        message: 'displayName must be between 1 and 100 characters',
      });
    }
  }

  // role
  let role: StaffRoleCode | undefined;
  if (!('role' in raw) || typeof raw.role !== 'string') {
    details.push({
      field: 'role',
      code: 'REQUIRED_FIELD',
      message: 'role is required (super_admin, admin, maker_agent)',
    });
  } else {
    const roleCandidate = raw.role.trim().toLowerCase() as StaffRoleCode;
    if (!ALLOWED_STAFF_ROLES.has(roleCandidate)) {
      details.push({
        field: 'role',
        code: 'INVALID_ROLE',
        message: 'role must be one of: super_admin, admin, maker_agent',
      });
    } else {
      role = roleCandidate;
    }
  }

  // reason
  let reason = '';
  if (!('reason' in raw) || typeof raw.reason !== 'string') {
    details.push({
      field: 'reason',
      code: 'REQUIRED_FIELD',
      message: 'reason is required and must explain the staff assignment',
    });
  } else {
    reason = raw.reason.trim();
    if (reason.length < 5 || reason.length > 500) {
      details.push({
        field: 'reason',
        code: 'INVALID_LENGTH',
        message: 'reason must be between 5 and 500 characters',
      });
    }
  }

  if (details.length > 0 || !role) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Validation failed for staff creation payload.',
      details,
    });
  }

  return { userId, displayName, role, reason };
}

/**
 * Validates StaffPatchInput conforming to API SPECIFICATION.md § 12.1:
 * - displayName?: string (1..100 characters)
 * - role?: 'super_admin' | 'admin' | 'maker_agent'
 * - status?: 'active' | 'disabled'
 * - reason: string (5..500 characters, mandatory)
 * At least one updatable field (displayName, role, or status) must be present.
 */
export function validateStaffPatchInput(data: unknown): StaffPatchInput {
  const details: ErrorDetail[] = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a valid JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'Expected a non-array JSON object',
        },
      ],
    });
  }

  const raw = data as Record<string, unknown>;
  const allowedKeys = new Set(['displayName', 'role', 'status', 'reason']);

  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      details.push({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Unknown field '${key}' is not allowed in staff patch payload`,
      });
    }
  }

  let displayName: string | undefined;
  if ('displayName' in raw) {
    if (typeof raw.displayName !== 'string') {
      details.push({
        field: 'displayName',
        code: 'INVALID_TYPE',
        message: 'displayName must be a string',
      });
    } else {
      displayName = raw.displayName.trim();
      if (displayName.length < 1 || displayName.length > 100) {
        details.push({
          field: 'displayName',
          code: 'INVALID_LENGTH',
          message: 'displayName must be between 1 and 100 characters',
        });
      }
    }
  }

  let role: StaffRoleCode | undefined;
  if ('role' in raw) {
    if (typeof raw.role !== 'string') {
      details.push({
        field: 'role',
        code: 'INVALID_TYPE',
        message: 'role must be a string',
      });
    } else {
      const candidate = raw.role.trim().toLowerCase() as StaffRoleCode;
      if (!ALLOWED_STAFF_ROLES.has(candidate)) {
        details.push({
          field: 'role',
          code: 'INVALID_ROLE',
          message: 'role must be one of: super_admin, admin, maker_agent',
        });
      } else {
        role = candidate;
      }
    }
  }

  let status: StaffStatusCode | undefined;
  if ('status' in raw) {
    if (typeof raw.status !== 'string') {
      details.push({
        field: 'status',
        code: 'INVALID_TYPE',
        message: 'status must be a string',
      });
    } else {
      const candidate = raw.status.trim().toLowerCase() as StaffStatusCode;
      if (!ALLOWED_STAFF_STATUSES.has(candidate)) {
        details.push({
          field: 'status',
          code: 'INVALID_STATUS',
          message: 'status must be either active or disabled',
        });
      } else {
        status = candidate;
      }
    }
  }

  let reason = '';
  if (!('reason' in raw) || typeof raw.reason !== 'string') {
    details.push({
      field: 'reason',
      code: 'REQUIRED_FIELD',
      message: 'reason is required and must explain the staff modification',
    });
  } else {
    reason = raw.reason.trim();
    if (reason.length < 5 || reason.length > 500) {
      details.push({
        field: 'reason',
        code: 'INVALID_LENGTH',
        message: 'reason must be between 5 and 500 characters',
      });
    }
  }

  if (displayName === undefined && role === undefined && status === undefined) {
    details.push({
      field: 'body',
      code: 'EMPTY_PATCH',
      message:
        'At least one field to update (displayName, role, status) must be provided',
    });
  }

  if (details.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Validation failed for staff patch payload.',
      details,
    });
  }

  return { displayName, role, status, reason };
}

/**
 * Validates PermissionOverridesInput conforming to API SPECIFICATION.md § 12.1:
 * - overrides: Array<{ permissionCode: string, effect: 'allow' | 'deny' }> (max 200 items)
 * - reason: string (5..500 characters)
 */
export function validatePermissionOverridesInput(
  data: unknown,
): PermissionOverridesInput {
  const details: ErrorDetail[] = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a valid JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'Expected a non-array JSON object',
        },
      ],
    });
  }

  const raw = data as Record<string, unknown>;
  const allowedKeys = new Set(['overrides', 'reason']);

  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      details.push({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Unknown field '${key}' is not allowed in permission overrides payload`,
      });
    }
  }

  const overrides: PermissionOverrideInputItem[] = [];
  if (!('overrides' in raw) || !Array.isArray(raw.overrides)) {
    details.push({
      field: 'overrides',
      code: 'REQUIRED_FIELD',
      message:
        'overrides is required and must be an array of permission override items',
    });
  } else {
    if (raw.overrides.length > MAX_PERMISSION_OVERRIDES) {
      details.push({
        field: 'overrides',
        code: 'OVERRIDE_CAP_EXCEEDED',
        message: `Overrides array cannot exceed ${MAX_PERMISSION_OVERRIDES} items`,
      });
    }

    const seenCodes = new Set<string>();

    for (let i = 0; i < raw.overrides.length; i++) {
      const item = raw.overrides[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        details.push({
          field: `overrides[${i}]`,
          code: 'INVALID_ITEM',
          message: 'Override item must be a JSON object',
        });
        continue;
      }

      const itemRaw = item as Record<string, unknown>;
      const itemKeys = Object.keys(itemRaw);
      for (const k of itemKeys) {
        if (k !== 'permissionCode' && k !== 'effect') {
          details.push({
            field: `overrides[${i}].${k}`,
            code: 'UNKNOWN_FIELD',
            message: `Unknown field '${k}' in override item`,
          });
        }
      }

      let permissionCode = '';
      if (
        !('permissionCode' in itemRaw) ||
        typeof itemRaw.permissionCode !== 'string'
      ) {
        details.push({
          field: `overrides[${i}].permissionCode`,
          code: 'REQUIRED_FIELD',
          message: 'permissionCode is required and must be a string',
        });
      } else {
        permissionCode = itemRaw.permissionCode.trim().toLowerCase();
        if (permissionCode.length < 3 || permissionCode.length > 100) {
          details.push({
            field: `overrides[${i}].permissionCode`,
            code: 'INVALID_LENGTH',
            message:
              'permissionCode length must be between 3 and 100 characters',
          });
        } else if (seenCodes.has(permissionCode)) {
          details.push({
            field: `overrides[${i}].permissionCode`,
            code: 'DUPLICATE_PERMISSION_CODE',
            message: `Duplicate permissionCode '${permissionCode}' in overrides array`,
          });
        } else {
          seenCodes.add(permissionCode);
        }
      }

      let effect: OverrideEffect | undefined;
      if (!('effect' in itemRaw) || typeof itemRaw.effect !== 'string') {
        details.push({
          field: `overrides[${i}].effect`,
          code: 'REQUIRED_FIELD',
          message: 'effect is required and must be either allow or deny',
        });
      } else {
        const candidateEffect = itemRaw.effect
          .trim()
          .toLowerCase() as OverrideEffect;
        if (!ALLOWED_OVERRIDE_EFFECTS.has(candidateEffect)) {
          details.push({
            field: `overrides[${i}].effect`,
            code: 'INVALID_EFFECT',
            message: 'effect must be either allow or deny',
          });
        } else {
          effect = candidateEffect;
        }
      }

      if (permissionCode && effect) {
        overrides.push({ permissionCode, effect });
      }
    }
  }

  let reason = '';
  if (!('reason' in raw) || typeof raw.reason !== 'string') {
    details.push({
      field: 'reason',
      code: 'REQUIRED_FIELD',
      message: 'reason is required and must explain the override modification',
    });
  } else {
    reason = raw.reason.trim();
    if (reason.length < 5 || reason.length > 500) {
      details.push({
        field: 'reason',
        code: 'INVALID_LENGTH',
        message: 'reason must be between 5 and 500 characters',
      });
    }
  }

  if (details.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Validation failed for permission overrides payload.',
      details,
    });
  }

  return { overrides, reason };
}

/**
 * Validates RevokeSessionsInput conforming to API SPECIFICATION.md § 12.1:
 * - reason: string (5..500 characters)
 */
export function validateRevokeSessionsInput(
  data: unknown,
): RevokeSessionsInput {
  const details: ErrorDetail[] = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a valid JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'Expected a non-array JSON object',
        },
      ],
    });
  }

  const raw = data as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'reason') {
      details.push({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Unknown field '${key}' is not allowed in revoke sessions payload`,
      });
    }
  }

  let reason = '';
  if (!('reason' in raw) || typeof raw.reason !== 'string') {
    details.push({
      field: 'reason',
      code: 'REQUIRED_FIELD',
      message: 'reason is required and must explain the session revocation',
    });
  } else {
    reason = raw.reason.trim();
    if (reason.length < 5 || reason.length > 500) {
      details.push({
        field: 'reason',
        code: 'INVALID_LENGTH',
        message: 'reason must be between 5 and 500 characters',
      });
    }
  }

  if (details.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Validation failed for revoke sessions payload.',
      details,
    });
  }

  return { reason };
}

/**
 * Validates StaffQueryInput query parameters.
 */
export function validateStaffQueryInput(
  query: Record<string, unknown>,
): StaffQueryInput {
  const result: StaffQueryInput = {};

  if ('cursor' in query && typeof query.cursor === 'string') {
    result.cursor = query.cursor.trim();
  }

  if ('status' in query && typeof query.status === 'string') {
    const candidate = query.status.trim().toLowerCase() as StaffStatusCode;
    if (!ALLOWED_STAFF_STATUSES.has(candidate)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid status filter. Must be active or disabled.',
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'status must be active or disabled',
          },
        ],
      });
    }
    result.status = candidate;
  }

  if ('limit' in query) {
    const parsed = parseInt(String(query.limit), 10);
    if (!isNaN(parsed) && parsed > 0) {
      result.limit = parsed;
    }
  }

  return result;
}

/**
 * Validates PermissionQueryInput query parameters.
 */
export function validatePermissionQueryInput(
  query: Record<string, unknown>,
): PermissionQueryInput {
  const result: PermissionQueryInput = {};

  if ('module' in query && typeof query.module === 'string') {
    const mod = query.module.trim().toLowerCase();
    if (mod.length > 0) {
      result.module = mod;
    }
  }

  return result;
}
