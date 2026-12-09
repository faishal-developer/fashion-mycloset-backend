export type StaffRoleCode = 'super_admin' | 'admin' | 'maker_agent';

export type PermissionAction =
  | 'view'
  | 'create'
  | 'edit'
  | 'delete'
  | 'export'
  | 'manage'
  | 'publish'
  | 'refund'
  | 'execute';

export interface StaffRoleRecord {
  id: string;
  code: StaffRoleCode;
  name: string;
  defaultBusinessAccess: boolean;
  updatedAt: Date;
  createdAt: Date;
}

export interface PermissionRecord {
  id: string;
  code: string;
  module: string;
  action: PermissionAction;
  governanceOnly: boolean;
  createdAt: Date;
}

export interface StaffProfileRecord {
  id: string;
  userId: string;
  roleId: string;
  displayName: string;
  status: 'active' | 'disabled';
  permissionRevision: number;
  updatedAt: Date;
  createdAt: Date;
}

export interface PermissionOverrideRecord {
  id: string;
  staffId: string;
  permissionId: string;
  effect: 'allow' | 'deny';
  changedByStaffId: string;
  updatedAt: Date;
  createdAt: Date;
}

export interface UserRecord {
  id: string;
  emailNormalized: string | null;
  phoneE164: string | null;
  passwordHash: string | null;
  emailVerifiedAt: Date | null;
  phoneVerifiedAt: Date | null;
  status: 'pending_registration' | 'active' | 'disabled' | 'anonymized';
  authRevision: number;
  lastLoginAt: Date | null;
  updatedAt: Date;
  createdAt: Date;
}

export interface EffectiveStaffAuthority {
  staffId: string;
  userId: string;
  roleCode: StaffRoleCode;
  staffStatus: 'active' | 'disabled';
  userStatus: string;
  permissionRevision: number;
  isSuperAdmin: boolean;
  isGovernance: boolean;
  permissions: ReadonlySet<string>;
  hasPermission(code: string): boolean;
  hasAllPermissions(...codes: string[]): boolean;
}

export interface BootstrapOwnerInput {
  email: string;
  phone: string;
  password: string;
  displayName: string;
  correlationId?: string;
}

export interface BootstrapOwnerResult {
  bootstrapped: boolean;
  reason?: 'ALREADY_EXISTS' | 'SUCCESS';
  staffId?: string;
  userId?: string;
  email?: string;
}

export interface OverrideInput {
  permissionCode: string;
  effect: 'allow' | 'deny';
}
