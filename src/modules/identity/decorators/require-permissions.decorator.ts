import { SetMetadata, applyDecorators } from '@nestjs/common';

export const PERMISSIONS_METADATA_KEY = 'identity:permissions';
export const GOVERNANCE_METADATA_KEY = 'identity:governance';

/**
 * Declares required staff permissions for an endpoint.
 * Corresponds to access code `S:module.action` in API SPECIFICATION.md § 3.2.
 */
export function RequirePermissions(...permissions: string[]) {
  return SetMetadata(PERMISSIONS_METADATA_KEY, permissions);
}

/**
 * Declares that an endpoint requires Super Admin governance authority.
 * Corresponds to access code `O` in API SPECIFICATION.md § 3.2.
 */
export function RequireGovernance() {
  return applyDecorators(SetMetadata(GOVERNANCE_METADATA_KEY, true));
}
