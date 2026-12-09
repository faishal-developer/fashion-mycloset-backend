import { Injectable } from '@nestjs/common';
import {
  APPROVED_DISTRICTS,
  APPROVED_AREAS,
  type RawDistrict,
  type RawArea,
} from './delivery-dictionary.data.js';
import type { District } from './delivery.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

@Injectable()
export class DeliveryDictionaryService {
  private readonly districtsByCode = new Map<string, RawDistrict>();
  private readonly areasByCode = new Map<string, RawArea>();
  private readonly areasByDistrictCode = new Map<string, RawArea[]>();

  constructor() {
    for (const district of APPROVED_DISTRICTS) {
      this.districtsByCode.set(district.code, district);
      this.areasByDistrictCode.set(district.code, []);
    }

    for (const area of APPROVED_AREAS) {
      this.areasByCode.set(area.code, area);
      const list = this.areasByDistrictCode.get(area.districtCode);
      if (list) {
        list.push(area);
      } else {
        this.areasByDistrictCode.set(area.districtCode, [area]);
      }
    }
  }

  /**
   * Returns all approved districts localized by requested locale.
   */
  getAllDistricts(locale: 'en' | 'bn' = 'en'): District[] {
    return APPROVED_DISTRICTS.map((d) => ({
      code: d.code,
      name: locale === 'bn' ? d.nameBn : d.nameEn,
    }));
  }

  /**
   * Gets a single district by code.
   */
  getDistrict(code: string, locale: 'en' | 'bn' = 'en'): District | null {
    const raw = this.districtsByCode.get(code);
    if (!raw) return null;
    return {
      code: raw.code,
      name: locale === 'bn' ? raw.nameBn : raw.nameEn,
    };
  }

  /**
   * Checks if a district code exists in the approved dictionary.
   */
  isValidDistrictCode(code: string): boolean {
    return this.districtsByCode.has(code);
  }

  /**
   * Checks if an area code exists in the approved dictionary.
   */
  isValidAreaCode(code: string): boolean {
    return this.areasByCode.has(code);
  }

  /**
   * Gets raw area definition by code.
   */
  getRawArea(code: string): RawArea | null {
    return this.areasByCode.get(code) ?? null;
  }

  /**
   * Gets all areas for a specific district.
   */
  getAreasForDistrict(districtCode: string): RawArea[] {
    return this.areasByDistrictCode.get(districtCode) ?? [];
  }

  /**
   * Asserts that an area code exists and strictly belongs to the specified district code.
   * Throws 422 VALIDATION_FAILED if district is unknown, area is unknown, or area does not match district.
   */
  assertAreaBelongsToDistrict(districtCode: string, areaCode: string): void {
    if (!this.isValidDistrictCode(districtCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown district code: ${districtCode}`,
        details: [
          {
            field: 'districtCode',
            code: 'INVALID_DISTRICT',
            message: 'District code does not exist in delivery dictionary',
          },
        ],
      });
    }

    const area = this.areasByCode.get(areaCode);
    if (!area) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown area code: ${areaCode}`,
        details: [
          {
            field: 'areaCode',
            code: 'INVALID_AREA',
            message: 'Area code does not exist in delivery dictionary',
          },
        ],
      });
    }

    if (area.districtCode !== districtCode) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Area code ${areaCode} does not belong to district ${districtCode}`,
        details: [
          {
            field: 'areaCode',
            code: 'AREA_DISTRICT_MISMATCH',
            message: `Area belongs to district ${area.districtCode}, not ${districtCode}`,
          },
        ],
      });
    }
  }

  /**
   * Localized name resolution helper.
   */
  resolveAreaName(area: RawArea, locale: 'en' | 'bn' = 'en'): string {
    return locale === 'bn' ? area.nameBn : area.nameEn;
  }
}
