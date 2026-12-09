/**
 * CACHE-002: Types and Data Contracts for Approved Bounded Cache & Invalidation
 * Conforms to:
 * - Technical Specification §6.1, §6.2, §6.3, §15.1
 * - API Specification §14.3, §15.1
 * - ADR-004 & task-backlog.md CACHE-002
 */

import { OperationView } from './ops-007.types.js';

export type CacheInvalidationScope =
  | 'product'
  | 'category'
  | 'collection'
  | 'campaign'
  | 'content';

export const ALLOWED_INVALIDATION_SCOPES: readonly CacheInvalidationScope[] = [
  'product',
  'category',
  'collection',
  'campaign',
  'content',
] as const;

export interface CacheInvalidationInput {
  scope: CacheInvalidationScope;
  resourceId?: string;
  locale?: string;
  reason: string;
}

export interface CacheOperation {
  operationId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  statusUrl: string;
  scope: CacheInvalidationScope;
  resourceId?: string;
  locale?: string;
  invalidatedCount: number;
  propagatedAt: string;
  propagationLagMs: number;
}

export interface CacheInvalidationEventPayload {
  operationId: string;
  scope: CacheInvalidationScope;
  resourceId?: string;
  locale?: string;
  reason: string;
  newGeneration: string;
  initiatedBy: {
    staffId?: string;
    role?: string;
  };
  occurredAt: string;
}

export interface GenerationRecord {
  namespace: string;
  resourceId: string;
  generation: number;
  generationToken: string;
  updatedAt: string;
}

export type { OperationView };

