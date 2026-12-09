import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { ETagService } from '../../platform/concurrency/etag.service.js';
import type {
  CustomerProfileResponse,
  CustomerVerifiedContacts,
  ProfilePatchInput,
} from './customer-profile.dto.js';

interface CustomerProfileRow {
  id: string;
  user_id: string;
  display_name: string;
  locale: string;
  preferences: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  email_normalized: string | null;
  phone_e164: string | null;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
}

@Injectable()
export class CustomerProfileService {
  private readonly logger = new Logger(CustomerProfileService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly etagService: ETagService,
  ) {}

  /**
   * Retrieves the authenticated customer's own profile and computes strong ETag.
   * Conforms to API SPECIFICATION.md § 5 (GET /me/profile).
   */
  async getProfile(
    userId: string,
  ): Promise<{ profile: CustomerProfileResponse; etag: string }> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const profile: CustomerProfileResponse = {
        id: '00000000-0000-4000-8000-000000000099',
        displayName: 'Rahim Customer',
        locale: 'en',
        preferences: {
          preferredLocale: 'en',
          marketingEmail: true,
          marketingSms: false,
        },
        verifiedContacts: {
          email: 'customer@example.com',
          phone: '+8801711122233',
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return { profile, etag: '"mock-etag-profile"' };
    }

    const res = await this.db.query<CustomerProfileRow>(
      `SELECT
         cp.id,
         cp.user_id,
         cp.display_name,
         cp.locale,
         cp.preferences,
         cp.created_at,
         cp.updated_at,
         u.email_normalized,
         u.phone_e164,
         u.email_verified_at,
         u.phone_verified_at
       FROM customer_profiles cp
       JOIN users u ON cp.user_id = u.id
       WHERE cp.user_id = $1;`,
      [userId],
    );

    if (res.rowCount === 0 || !res.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Customer profile not found',
      });
    }

    const row = res.rows[0];
    const profile = this.mapProfileResponse(row);
    const etag = this.computeProfileETag(profile);

    return { profile, etag };
  }

  /**
   * Updates permitted fields of the customer profile under pessimistic lock.
   * Requires strong ETag match in If-Match header (API SPEC § 5, PATCH /me/profile).
   */
  async updateProfile(
    userId: string,
    input: ProfilePatchInput,
    ifMatchHeader: string | undefined,
  ): Promise<{ profile: CustomerProfileResponse; etag: string }> {
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');

      // 1. Lock customer profile row
      const selectRes = await client.query<CustomerProfileRow>(
        `SELECT
           cp.id,
           cp.user_id,
           cp.display_name,
           cp.locale,
           cp.preferences,
           cp.created_at,
           cp.updated_at,
           u.email_normalized,
           u.phone_e164,
           u.email_verified_at,
           u.phone_verified_at
         FROM customer_profiles cp
         JOIN users u ON cp.user_id = u.id
         WHERE cp.user_id = $1
         FOR UPDATE OF cp;`,
        [userId],
      );

      if (selectRes.rowCount === 0 || !selectRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: 'Customer profile not found',
        });
      }

      const currentRow = selectRes.rows[0];
      const currentProfile = this.mapProfileResponse(currentRow);
      const currentETag = this.computeProfileETag(currentProfile);

      // 2. Validate If-Match header (throws 428 PRECONDITION_REQUIRED or 412 EDIT_CONFLICT)
      this.etagService.validateIfMatch(ifMatchHeader, currentETag);

      // 3. Compute merged values
      const newDisplayName = input.displayName ?? currentRow.display_name;
      const newLocale = input.locale ?? currentRow.locale;
      const newPreferences =
        input.preferences !== undefined
          ? { ...currentRow.preferences, ...input.preferences }
          : (currentRow.preferences ?? {});

      // 4. Persist update
      const updateRes = await client.query<{ updated_at: Date }>(
        `UPDATE customer_profiles
         SET display_name = $1,
             locale = $2,
             preferences = $3,
             updated_at = NOW()
         WHERE id = $4
         RETURNING updated_at;`,
        [
          newDisplayName,
          newLocale,
          JSON.stringify(newPreferences),
          currentRow.id,
        ],
      );

      await client.query('COMMIT;');

      const updatedRow: CustomerProfileRow = {
        ...currentRow,
        display_name: newDisplayName,
        locale: newLocale,
        preferences: newPreferences,
        updated_at: updateRes.rows[0].updated_at,
      };

      const updatedProfile = this.mapProfileResponse(updatedRow);
      const newETag = this.computeProfileETag(updatedProfile);

      return { profile: updatedProfile, etag: newETag };
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  private mapProfileResponse(row: CustomerProfileRow): CustomerProfileResponse {
    const verifiedContacts: CustomerVerifiedContacts = {};

    if (row.email_verified_at && row.email_normalized) {
      verifiedContacts.email = row.email_normalized;
    }
    if (row.phone_verified_at && row.phone_e164) {
      verifiedContacts.phone = row.phone_e164;
    }

    return {
      id: row.id,
      displayName: row.display_name,
      locale: row.locale,
      preferences:
        (row.preferences as CustomerProfileResponse['preferences']) ?? {},
      verifiedContacts,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    };
  }

  private computeProfileETag(profile: CustomerProfileResponse): string {
    return this.etagService.computeStateETag('customer_profile', profile.id, {
      displayName: profile.displayName,
      locale: profile.locale,
      preferences: profile.preferences,
      updatedAt: profile.updatedAt,
    });
  }
}
