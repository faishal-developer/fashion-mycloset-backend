import type { PermissionAction } from './identity.types.js';

export interface PermissionDefinition {
  module: string;
  action: PermissionAction;
  code: string;
  governanceOnly: boolean;
}

export const PERMISSIONS_CATALOG: readonly PermissionDefinition[] = [
  // 1. Catalog
  {
    module: 'catalog',
    action: 'view',
    code: 'catalog.view',
    governanceOnly: false,
  },
  {
    module: 'catalog',
    action: 'create',
    code: 'catalog.create',
    governanceOnly: false,
  },
  {
    module: 'catalog',
    action: 'edit',
    code: 'catalog.edit',
    governanceOnly: false,
  },
  {
    module: 'catalog',
    action: 'delete',
    code: 'catalog.delete',
    governanceOnly: false,
  },
  {
    module: 'catalog',
    action: 'publish',
    code: 'catalog.publish',
    governanceOnly: false,
  },
  {
    module: 'catalog',
    action: 'manage',
    code: 'catalog.manage',
    governanceOnly: false,
  },

  // 2. Media
  {
    module: 'media',
    action: 'view',
    code: 'media.view',
    governanceOnly: false,
  },
  {
    module: 'media',
    action: 'create',
    code: 'media.create',
    governanceOnly: false,
  },
  {
    module: 'media',
    action: 'edit',
    code: 'media.edit',
    governanceOnly: false,
  },
  {
    module: 'media',
    action: 'delete',
    code: 'media.delete',
    governanceOnly: false,
  },

  // 3. Content
  {
    module: 'content',
    action: 'view',
    code: 'content.view',
    governanceOnly: false,
  },
  {
    module: 'content',
    action: 'edit',
    code: 'content.edit',
    governanceOnly: false,
  },
  {
    module: 'content',
    action: 'publish',
    code: 'content.publish',
    governanceOnly: false,
  },

  // 4. Campaigns
  {
    module: 'campaigns',
    action: 'view',
    code: 'campaigns.view',
    governanceOnly: false,
  },
  {
    module: 'campaigns',
    action: 'create',
    code: 'campaigns.create',
    governanceOnly: false,
  },
  {
    module: 'campaigns',
    action: 'edit',
    code: 'campaigns.edit',
    governanceOnly: false,
  },
  {
    module: 'campaigns',
    action: 'delete',
    code: 'campaigns.delete',
    governanceOnly: false,
  },

  // 5. Promotions
  {
    module: 'promotions',
    action: 'view',
    code: 'promotions.view',
    governanceOnly: false,
  },
  {
    module: 'promotions',
    action: 'create',
    code: 'promotions.create',
    governanceOnly: false,
  },
  {
    module: 'promotions',
    action: 'edit',
    code: 'promotions.edit',
    governanceOnly: false,
  },
  {
    module: 'promotions',
    action: 'delete',
    code: 'promotions.delete',
    governanceOnly: false,
  },

  // 6. Orders
  {
    module: 'orders',
    action: 'view',
    code: 'orders.view',
    governanceOnly: false,
  },
  {
    module: 'orders',
    action: 'create',
    code: 'orders.create',
    governanceOnly: false,
  },
  {
    module: 'orders',
    action: 'edit',
    code: 'orders.edit',
    governanceOnly: false,
  },
  {
    module: 'orders',
    action: 'manage',
    code: 'orders.manage',
    governanceOnly: false,
  },
  {
    module: 'orders',
    action: 'refund',
    code: 'orders.refund',
    governanceOnly: false,
  },

  // 7. Delivery
  {
    module: 'delivery',
    action: 'view',
    code: 'delivery.view',
    governanceOnly: false,
  },
  {
    module: 'delivery',
    action: 'create',
    code: 'delivery.create',
    governanceOnly: false,
  },
  {
    module: 'delivery',
    action: 'edit',
    code: 'delivery.edit',
    governanceOnly: false,
  },
  {
    module: 'delivery',
    action: 'manage',
    code: 'delivery.manage',
    governanceOnly: false,
  },

  // 8. Inventory
  {
    module: 'inventory',
    action: 'view',
    code: 'inventory.view',
    governanceOnly: false,
  },
  {
    module: 'inventory',
    action: 'manage',
    code: 'inventory.manage',
    governanceOnly: false,
  },

  // 9. Customers
  {
    module: 'customers',
    action: 'view',
    code: 'customers.view',
    governanceOnly: false,
  },
  {
    module: 'customers',
    action: 'manage',
    code: 'customers.manage',
    governanceOnly: false,
  },

  // 10. Engagement
  {
    module: 'engagement',
    action: 'view',
    code: 'engagement.view',
    governanceOnly: false,
  },
  {
    module: 'engagement',
    action: 'create',
    code: 'engagement.create',
    governanceOnly: false,
  },
  {
    module: 'engagement',
    action: 'edit',
    code: 'engagement.edit',
    governanceOnly: false,
  },
  {
    module: 'engagement',
    action: 'publish',
    code: 'engagement.publish',
    governanceOnly: false,
  },
  {
    module: 'engagement',
    action: 'manage',
    code: 'engagement.manage',
    governanceOnly: false,
  },

  // 11. Reports
  {
    module: 'reports',
    action: 'view',
    code: 'reports.view',
    governanceOnly: false,
  },
  {
    module: 'reports',
    action: 'export',
    code: 'reports.export',
    governanceOnly: false,
  },

  // 12. Finance
  {
    module: 'finance',
    action: 'view',
    code: 'finance.view',
    governanceOnly: false,
  },
  {
    module: 'finance',
    action: 'create',
    code: 'finance.create',
    governanceOnly: false,
  },
  {
    module: 'finance',
    action: 'edit',
    code: 'finance.edit',
    governanceOnly: false,
  },
  {
    module: 'finance',
    action: 'manage',
    code: 'finance.manage',
    governanceOnly: false,
  },

  // 13. Settings
  {
    module: 'settings',
    action: 'view',
    code: 'settings.view',
    governanceOnly: false,
  },
  {
    module: 'settings',
    action: 'manage',
    code: 'settings.manage',
    governanceOnly: true,
  },

  // 14. Jobs
  { module: 'jobs', action: 'view', code: 'jobs.view', governanceOnly: true },
  {
    module: 'jobs',
    action: 'execute',
    code: 'jobs.execute',
    governanceOnly: true,
  },
  {
    module: 'jobs',
    action: 'manage',
    code: 'jobs.manage',
    governanceOnly: true,
  },

  // 15. Retention
  {
    module: 'retention',
    action: 'view',
    code: 'retention.view',
    governanceOnly: true,
  },
  {
    module: 'retention',
    action: 'manage',
    code: 'retention.manage',
    governanceOnly: true,
  },

  // 16. Diagnostics
  {
    module: 'diagnostics',
    action: 'view',
    code: 'diagnostics.view',
    governanceOnly: true,
  },
  {
    module: 'diagnostics',
    action: 'manage',
    code: 'diagnostics.manage',
    governanceOnly: true,
  },

  // 17. Audit
  { module: 'audit', action: 'view', code: 'audit.view', governanceOnly: true },
  {
    module: 'audit',
    action: 'export',
    code: 'audit.export',
    governanceOnly: true,
  },

  // 18. Backups
  {
    module: 'backups',
    action: 'view',
    code: 'backups.view',
    governanceOnly: true,
  },
  {
    module: 'backups',
    action: 'execute',
    code: 'backups.execute',
    governanceOnly: true,
  },
];

export const GOVERNANCE_ONLY_PERMISSION_CODES: ReadonlySet<string> = new Set(
  PERMISSIONS_CATALOG.filter((p) => p.governanceOnly).map((p) => p.code),
);

export const STANDARD_BUSINESS_PERMISSION_CODES: ReadonlySet<string> = new Set(
  PERMISSIONS_CATALOG.filter((p) => !p.governanceOnly).map((p) => p.code),
);
