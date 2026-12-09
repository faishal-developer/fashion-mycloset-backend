import { describe, it, expect } from 'vitest';
import {
  computeBillableKg,
  computeDeliveryCharge,
  type WeightItem,
} from './delivery-pricing.util.js';
import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';

describe('FND-006: Delivery Pricing & Weight Primitives', () => {
  describe('computeBillableKg', () => {
    it('computes billable kg as ceil(sum(qty * weight_grams) / 1000)', () => {
      const items: WeightItem[] = [
        { quantity: 1, weightGrams: 400 },
        { quantity: 2, weightGrams: 300 }, // 600g
      ]; // total 1000g -> ceil(1000 / 1000) = 1kg
      expect(computeBillableKg(items)).toBe(1);

      const items2: WeightItem[] = [
        { quantity: 1, weightGrams: 1001 }, // 1001g -> 2kg
      ];
      expect(computeBillableKg(items2)).toBe(2);

      const items3: WeightItem[] = [
        { quantity: 1, weightGrams: 1 }, // 1g -> 1kg
      ];
      expect(computeBillableKg(items3)).toBe(1);

      const items0: WeightItem[] = [];
      expect(computeBillableKg(items0)).toBe(0);
    });

    it('throws WEIGHT_REQUIRED (422) if weight is missing and requireWeights is true', () => {
      const items: WeightItem[] = [{ quantity: 1, weightGrams: null }];
      try {
        computeBillableKg(items, true);
        expect.unreachable('Should have thrown WEIGHT_REQUIRED');
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(DomainException);
        expect((err as DomainException).code).toBe(
          DOMAIN_ERROR_CODES.WEIGHT_REQUIRED,
        );
      }
    });

    it('allows missing weights when requireWeights is false', () => {
      const items: WeightItem[] = [
        { quantity: 1, weightGrams: null },
        { quantity: 1, weightGrams: 500 },
      ];
      expect(computeBillableKg(items, false)).toBe(1);
    });

    it('rejects negative weights', () => {
      const items: WeightItem[] = [{ quantity: 1, weightGrams: -100 }];
      expect(() => computeBillableKg(items)).toThrow(DomainException);
    });
  });

  describe('computeDeliveryCharge', () => {
    it('calculates total delivery charge = base + (perKg * billableKg) + codFee', () => {
      // Base: BDT 60 (6000 minor)
      // perKg: BDT 20 (2000 minor)
      // billableKg: 3
      // codFee: BDT 10 (1000 minor)
      // Total = 6000 + 6000 + 1000 = 13000
      const charge = computeDeliveryCharge('6000', '2000', 3, '1000');
      expect(charge).toBe('13000');
    });

    it('handles zero weight and zero codFee', () => {
      const charge = computeDeliveryCharge('5000', '1500', 0, '0');
      expect(charge).toBe('5000');
    });

    it('rejects negative billable kg', () => {
      expect(() => computeDeliveryCharge('5000', '1000', -1)).toThrow(
        DomainException,
      );
    });
  });
});
