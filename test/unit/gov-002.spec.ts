import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calculateFinancialConservation,
  validateRefundReservationCapacity,
} from '../../src/modules/platform/finance/financial-conservation.util.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

describe('GOV-002: Critical Decisions & Review Pack Verification', () => {
  describe('Financial Facts & Conservation Golden Fixtures (AR-05 / BACKEND-DECISIONS § 1)', () => {
    it('Case 1: Unpaid COD delivery with partial return & price credit', () => {
      // D = 1500.00 BDT = 150000 minor units
      // E = 500.00 BDT = 50000 (30000 returned merchandise + 20000 price credit)
      // C = 0, R = 0
      const result = calculateFinancialConservation({
        deliveredPayableMinor: '150000',
        postedCreditsMinor: '50000',
        capturedCashMinor: '0',
        succeededRefundsMinor: '0',
      });

      expect(result.netPayableMinor).toBe('100000'); // S = 150000 - 50000 = 100000
      expect(result.netCapturedCashMinor).toBe('0'); // N = 0 - 0 = 0
      expect(result.outstandingReceivableMinor).toBe('100000'); // max(S - N, 0)
      expect(result.refundableLiabilityMinor).toBe('0'); // max(N - S, 0)
      expect(result.projectionStatus).toBe('unpaid');
    });

    it('Case 2: Fully paid delivery with partial return & refund payout', () => {
      // D = 250000, C = 250000, E = 80000
      const initial = calculateFinancialConservation({
        deliveredPayableMinor: '250000',
        postedCreditsMinor: '80000',
        capturedCashMinor: '250000',
        succeededRefundsMinor: '0',
      });

      expect(initial.netPayableMinor).toBe('170000'); // S = 250000 - 80000 = 170000
      expect(initial.netCapturedCashMinor).toBe('250000'); // N = 250000
      expect(initial.outstandingReceivableMinor).toBe('0');
      expect(initial.refundableLiabilityMinor).toBe('80000'); // max(250000 - 170000, 0)
      expect(initial.projectionStatus).toBe('paid');

      // Reservation capacity check
      const reservationCheck = validateRefundReservationCapacity({
        refundableLiabilityMinor: initial.refundableLiabilityMinor,
        liveReservationsMinor: '0',
        requestedAmountMinor: '80000',
      });
      expect(reservationCheck.allowed).toBe(true);
      expect(reservationCheck.availableCapacityMinor).toBe('80000');

      // Subsequent refund payout execution: R = 80000
      const postRefund = calculateFinancialConservation({
        deliveredPayableMinor: '250000',
        postedCreditsMinor: '80000',
        capturedCashMinor: '250000',
        succeededRefundsMinor: '80000',
      });

      expect(postRefund.netPayableMinor).toBe('170000');
      expect(postRefund.netCapturedCashMinor).toBe('170000'); // N = 250000 - 80000 = 170000
      expect(postRefund.outstandingReceivableMinor).toBe('0');
      expect(postRefund.refundableLiabilityMinor).toBe('0');
      expect(postRefund.projectionStatus).toBe('partially_refunded');
    });

    it('Case 3: Refund reservation capacity bounds and rejection of excess amounts', () => {
      const check = validateRefundReservationCapacity({
        refundableLiabilityMinor: '50000',
        liveReservationsMinor: '30000',
        requestedAmountMinor: '25000', // exceeds remaining 20000
      });

      expect(check.allowed).toBe(false);
      expect(check.availableCapacityMinor).toBe('20000');
      expect(check.reason).toContain('exceeds available capacity');
    });

    it('Case 4: Fully credited uncollected sale (no fictional cash refund fabricated)', () => {
      // D = 100000, E = 100000, C = 0, R = 0
      const result = calculateFinancialConservation({
        deliveredPayableMinor: '100000',
        postedCreditsMinor: '100000',
        capturedCashMinor: '0',
        succeededRefundsMinor: '0',
      });

      expect(result.netPayableMinor).toBe('0');
      expect(result.netCapturedCashMinor).toBe('0');
      expect(result.outstandingReceivableMinor).toBe('0');
      expect(result.refundableLiabilityMinor).toBe('0');
      // Per BACKEND-DECISIONS § 1: "A fully credited uncollected order may show unpaid with zero receivable, never a fictional refunded cash amount."
      expect(result.projectionStatus).toBe('unpaid');
    });

    it('Case 5: Full delivery, full payment, full return and succeeded refund', () => {
      // D = 200000, E = 200000, C = 200000, R = 200000
      const result = calculateFinancialConservation({
        deliveredPayableMinor: '200000',
        postedCreditsMinor: '200000',
        capturedCashMinor: '200000',
        succeededRefundsMinor: '200000',
      });

      expect(result.netPayableMinor).toBe('0');
      expect(result.netCapturedCashMinor).toBe('0');
      expect(result.outstandingReceivableMinor).toBe('0');
      expect(result.refundableLiabilityMinor).toBe('0');
      expect(result.projectionStatus).toBe('refunded');
    });

    it('Rejects invalid input where credits exceed payable or refunds exceed cash', () => {
      expect(() =>
        calculateFinancialConservation({
          deliveredPayableMinor: '10000',
          postedCreditsMinor: '10001', // E > D
          capturedCashMinor: '10000',
          succeededRefundsMinor: '0',
        }),
      ).toThrowError(/cannot exceed delivered payable/);

      expect(() =>
        calculateFinancialConservation({
          deliveredPayableMinor: '10000',
          postedCreditsMinor: '0',
          capturedCashMinor: '5000',
          succeededRefundsMinor: '5001', // R > C
        }),
      ).toThrowError(/cannot exceed captured cash/);
    });
  });

  describe('Review Pack Evidence Documentation Checks (docs/implementation/gov-002.md)', () => {
    const evidencePath = existsSync(resolve(backendRoot, 'docs/implementation/gov-002.md'))
      ? resolve(backendRoot, 'docs/implementation/gov-002.md')
      : resolve(backendRoot, '../docs/implementation/gov-002.md');

    it('evidence file exists and contains essential Astra Review Pack headings', () => {
      expect(existsSync(evidencePath)).toBe(true);
      const content = readFileSync(evidencePath, 'utf8');

      // Verify all 7 review sections AR-01..AR-07
      expect(content).toContain('AR-01');
      expect(content).toContain('AR-02');
      expect(content).toContain('AR-03');
      expect(content).toContain('AR-04');
      expect(content).toContain('AR-05');
      expect(content).toContain('AR-06');
      expect(content).toContain('AR-07');

      // Verify frozen source document revisions cited
      expect(content).toContain('BRD 2.3');
      expect(content).toContain('TECHNICAL SPECIFICATION.md 1.4');
      expect(content).toContain('ERD.schema.json');
      expect(content).toContain('API SPECIFICATION.md 1.2');
      expect(content).toContain('BACKEND-DECISIONS.md');

      // Verify cache exception remains proposed
      expect(content).toMatch(/proposed exception/i);

      // Verify no-MFA and COD-only boundary statements
      expect(content).toMatch(/strictly no mfa/i);
      expect(content).toMatch(/cod/i);

      // Verify dependent task IDs are mapped
      const requiredTaskIds = [
        'DB-001',
        'DB-006',
        'DB-009',
        'IAM-001',
        'CFG-002',
        'INV-002',
        'CHK-002',
        'FUL-002',
        'RET-003',
        'FIN-001',
        'PAY-001',
        'ANL-003',
        'ANL-005',
        'OPS-005',
        'OPS-008',
        'OPS-011',
        'REL-003',
      ];
      for (const taskId of requiredTaskIds) {
        expect(content).toContain(taskId);
      }
    });
  });
});
