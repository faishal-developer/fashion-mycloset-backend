import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { ETagService } from '../../platform/concurrency/etag.service.js';
import { CursorService } from '../../platform/pagination/cursor.service.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import type {
  SavedAddress,
  SavedAddressInput,
  SavedAddressPatchInput,
  AddressQueryInput,
} from './customer-address.dto.js';

interface AddressRow {
  id: string;
  customer_id: string;
  label: string;
  recipient_name: string;
  phone_e164: string;
  country_code: string;
  district: string;
  area: string;
  postal_code: string | null;
  address_line: string;
  is_default: boolean;
  updated_at: Date;
  created_at: Date;
}

const MAX_SAVED_ADDRESSES = 20;

@Injectable()
export class CustomerAddressService {
  private readonly logger = new Logger(CustomerAddressService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Resolves the customer_profiles.id from users.id.
   */
  async resolveCustomerId(userId: string): Promise<string> {
    const res = await this.db.query<{ id: string }>(
      `SELECT id FROM customer_profiles WHERE user_id = $1;`,
      [userId],
    );
    if (res.rowCount === 0 || !res.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Customer profile not found for authenticated user',
      });
    }
    return res.rows[0].id;
  }

  /**
   * Lists customer's saved addresses with keyset cursor pagination.
   */
  async listAddresses(
    userId: string,
    query: AddressQueryInput,
    actorScope?: string,
  ): Promise<Page<SavedAddress>> {
    const customerId = await this.resolveCustomerId(userId);
    const limit = query.limit ?? 20;

    let cursorPayload:
      ReturnType<typeof this.cursorService.decodeAndValidateCursor> | undefined;

    if (query.cursor) {
      cursorPayload = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'is_default:desc,created_at:desc,id:desc',
        filters: {},
        scope: actorScope ?? 'customer',
      });
    }

    const params: unknown[] = [customerId];
    let cursorClause = '';

    if (cursorPayload) {
      params.push(cursorPayload.lastValue, cursorPayload.lastId);
      const valIdx = params.length - 1;
      const idIdx = params.length;
      cursorClause = `AND (created_at < $${valIdx} OR (created_at = $${valIdx} AND id < $${idIdx}))`;
    }

    params.push(limit + 1);
    const limitIdx = params.length;

    const sql = `
      SELECT
        id,
        customer_id,
        label,
        recipient_name,
        phone_e164,
        country_code,
        district,
        area,
        postal_code,
        address_line,
        is_default,
        updated_at,
        created_at
      FROM customer_addresses
      WHERE customer_id = $1
      ${cursorClause}
      ORDER BY is_default DESC, created_at DESC, id DESC
      LIMIT $${limitIdx};
    `;

    const res = await this.db.query<AddressRow>(sql, params);
    const mapped = res.rows.map((r) => this.mapRowToSavedAddress(r));

    return this.cursorService.buildPage(mapped, limit, (lastItem) => ({
      sort: 'is_default:desc,created_at:desc,id:desc',
      lastValue: lastItem.createdAt,
      lastId: lastItem.id,
      filters: {},
      scope: actorScope ?? 'customer',
    }));
  }

  /**
   * Creates a new saved address for the authenticated customer.
   * Enforces max 20 address limit and single default invariant.
   */
  async createAddress(
    userId: string,
    input: SavedAddressInput,
  ): Promise<{ address: SavedAddress; etag: string }> {
    const customerId = await this.resolveCustomerId(userId);

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');

      // Lock customer profile row to serialize concurrent address additions
      await client.query(
        `SELECT id FROM customer_profiles WHERE id = $1 FOR UPDATE;`,
        [customerId],
      );

      // Enforce max 20 addresses cap
      const countRes = await client.query<{ count: string }>(
        `SELECT count(*)::int AS count FROM customer_addresses WHERE customer_id = $1;`,
        [customerId],
      );
      const currentCount = parseInt(countRes.rows[0]?.count ?? '0', 10);
      if (currentCount >= MAX_SAVED_ADDRESSES) {
        throw new DomainException('RESOURCE_IN_USE', {
          message: `Customer has reached the maximum limit of ${MAX_SAVED_ADDRESSES} saved addresses`,
        });
      }

      // If this address is designated default, unset any prior default
      if (input.isDefault) {
        await client.query(
          `UPDATE customer_addresses
           SET is_default = FALSE, updated_at = NOW()
           WHERE customer_id = $1 AND is_default = TRUE;`,
          [customerId],
        );
      }

      const insertRes = await client.query<AddressRow>(
        `INSERT INTO customer_addresses (
           id,
           customer_id,
           label,
           recipient_name,
           phone_e164,
           country_code,
           district,
           area,
           postal_code,
           address_line,
           is_default,
           updated_at,
           created_at
         ) VALUES (
           gen_random_uuid(),
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW()
         ) RETURNING *;`,
        [
          customerId,
          input.label,
          input.recipientName,
          input.phone,
          input.countryCode,
          input.district,
          input.area,
          input.postalCode ?? null,
          input.addressLine,
          input.isDefault ?? false,
        ],
      );

      await client.query('COMMIT;');

      const created = this.mapRowToSavedAddress(insertRes.rows[0]);
      const etag = this.etagService.computeStateETag(
        'customer_address',
        created.id,
        created as unknown as Record<string, unknown>,
      );

      return { address: created, etag };
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Updates an existing saved address with optimistic concurrency (If-Match).
   */
  async updateAddress(
    userId: string,
    addressId: string,
    input: SavedAddressPatchInput,
    ifMatch: string | undefined,
  ): Promise<{ address: SavedAddress; etag: string }> {
    const customerId = await this.resolveCustomerId(userId);

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');

      // Lock the specific address row scoped to customer_id
      const selectRes = await client.query<AddressRow>(
        `SELECT * FROM customer_addresses
         WHERE id = $1 AND customer_id = $2
         FOR UPDATE;`,
        [addressId, customerId],
      );

      if (selectRes.rowCount === 0 || !selectRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: 'Saved address not found',
        });
      }

      const current = this.mapRowToSavedAddress(selectRes.rows[0]);
      const currentEtag = this.etagService.computeStateETag(
        'customer_address',
        current.id,
        current as unknown as Record<string, unknown>,
      );

      this.etagService.validateIfMatch(ifMatch, currentEtag);

      // If updating to default, unset any prior default under the transaction
      if (input.isDefault === true) {
        await client.query(
          `UPDATE customer_addresses
           SET is_default = FALSE, updated_at = NOW()
           WHERE customer_id = $1 AND is_default = TRUE AND id != $2;`,
          [customerId, addressId],
        );
      }

      const updatedLabel =
        input.label !== undefined ? input.label : current.label;
      const updatedRecipient =
        input.recipientName !== undefined
          ? input.recipientName
          : current.recipientName;
      const updatedPhone =
        input.phone !== undefined ? input.phone : current.phone;
      const updatedCountry =
        input.countryCode !== undefined
          ? input.countryCode
          : current.countryCode;
      const updatedDistrict =
        input.district !== undefined ? input.district : current.district;
      const updatedArea = input.area !== undefined ? input.area : current.area;
      const updatedAddressLine =
        input.addressLine !== undefined
          ? input.addressLine
          : current.addressLine;
      const updatedPostalCode =
        input.postalCode !== undefined ? input.postalCode : current.postalCode;
      const updatedIsDefault =
        input.isDefault !== undefined ? input.isDefault : current.isDefault;

      const updateRes = await client.query<AddressRow>(
        `UPDATE customer_addresses
         SET
           label = $1,
           recipient_name = $2,
           phone_e164 = $3,
           country_code = $4,
           district = $5,
           area = $6,
           address_line = $7,
           postal_code = $8,
           is_default = $9,
           updated_at = NOW()
         WHERE id = $10 AND customer_id = $11
         RETURNING *;`,
        [
          updatedLabel,
          updatedRecipient,
          updatedPhone,
          updatedCountry,
          updatedDistrict,
          updatedArea,
          updatedAddressLine,
          updatedPostalCode,
          updatedIsDefault,
          addressId,
          customerId,
        ],
      );

      await client.query('COMMIT;');

      const updated = this.mapRowToSavedAddress(updateRes.rows[0]);
      const newEtag = this.etagService.computeStateETag(
        'customer_address',
        updated.id,
        updated as unknown as Record<string, unknown>,
      );

      return { address: updated, etag: newEtag };
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Deletes a customer's saved address. Does not mutate or affect orders.
   */
  async deleteAddress(userId: string, addressId: string): Promise<void> {
    const customerId = await this.resolveCustomerId(userId);

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');

      const selectRes = await client.query<{ id: string }>(
        `SELECT id FROM customer_addresses
         WHERE id = $1 AND customer_id = $2
         FOR UPDATE;`,
        [addressId, customerId],
      );

      if (selectRes.rowCount === 0 || !selectRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: 'Saved address not found',
        });
      }

      await client.query(
        `DELETE FROM customer_addresses
         WHERE id = $1 AND customer_id = $2;`,
        [addressId, customerId],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  private mapRowToSavedAddress(row: AddressRow): SavedAddress {
    return {
      id: row.id,
      label: row.label,
      recipientName: row.recipient_name,
      phone: row.phone_e164,
      countryCode: row.country_code,
      district: row.district,
      area: row.area,
      addressLine: row.address_line,
      postalCode: row.postal_code,
      isDefault: row.is_default,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}
