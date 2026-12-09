import { Injectable } from '@nestjs/common';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  CANONICAL_CONFIGURATION_REGISTRY,
  MAX_CONFIGURATION_PAYLOAD_BYTES,
  MAX_HOMEPAGE_GRAPH_BYTES,
  MAX_HOMEPAGE_SECTIONS,
  MAX_HOMEPAGE_TARGETS,
  MAX_HOMEPAGE_SECTION_PRESENTATION_BYTES,
} from './configuration-registry.js';
import type {
  ConfigurationSchemaDefinition,
  HomepageSectionInput,
  HomepageSectionPresentation,
  HomepageSectionType,
  HomepageTargetInput,
  HomepageTargetKind,
} from './configuration.types.js';

@Injectable()
export class ConfigurationValidatorService {
  /**
   * Resolves the schema definition for a key, or throws 404 NOT_FOUND.
   */
  resolveSchema(key: string): ConfigurationSchemaDefinition {
    const schema = CANONICAL_CONFIGURATION_REGISTRY[key];
    if (!schema) {
      throw new DomainException('NOT_FOUND', {
        message: `Unknown configuration key: '${key}'`,
      });
    }
    return schema;
  }

  /**
   * Validates and sanitizes a configuration payload against its registered schema.
   * Throws DomainException('VALIDATION_FAILED') if constraints are violated.
   */
  validatePayload(
    key: string,
    schemaVersion: number,
    payload: unknown,
  ): Record<string, unknown> {
    const schema = this.resolveSchema(key);

    if (schemaVersion !== schema.currentSchemaVersion) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Invalid schemaVersion ${schemaVersion} for key '${key}'. Expected ${schema.currentSchemaVersion}.`,
      });
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Configuration payload must be a non-null object for key '${key}'.`,
      });
    }

    const jsonStr = JSON.stringify(payload);
    const byteSize = Buffer.byteLength(jsonStr, 'utf-8');

    if (
      byteSize > schema.maxByteSize ||
      byteSize > MAX_CONFIGURATION_PAYLOAD_BYTES
    ) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Configuration payload size (${byteSize} bytes) exceeds maximum allowable limit of ${schema.maxByteSize} bytes.`,
      });
    }

    // 1. Recursive scan for script tags, javascript: URI, and inline HTML handlers
    this.assertNoUnsafeMarkup(payload);

    // 2. Key-specific schema invariants
    this.validateKeySpecificRules(key, payload as Record<string, unknown>);

    return payload as Record<string, unknown>;
  }

  /**
   * Generates sanitized render data and eligibility warnings for draft preview.
   */
  generatePreview(
    key: string,
    payload: Record<string, unknown>,
    locale: 'bn' | 'en' = 'bn',
  ): {
    sanitizedRenderData: Record<string, unknown>;
    eligibilityWarnings: string[];
  } {
    const warnings: string[] = [];
    const sanitizedRenderData = JSON.parse(JSON.stringify(payload));

    if (key === 'policies') {
      const requiredPages = [
        'delivery',
        'return',
        'privacy',
        'terms',
        'about',
        'contact',
      ];
      for (const page of requiredPages) {
        const pageData = payload[page] as Record<string, any> | undefined;
        if (!pageData) {
          warnings.push(`Missing policy page definition: '${page}'`);
        } else if (!pageData.body || !pageData.body[locale]) {
          warnings.push(
            `Missing ${locale.toUpperCase()} content for policy '${page}'`,
          );
        }
      }
    } else if (key === 'notification_templates') {
      const templates = (payload.templates as Array<Record<string, any>>) ?? [];
      if (templates.length === 0) {
        warnings.push('No notification templates configured');
      }
    }

    return { sanitizedRenderData, eligibilityWarnings: warnings };
  }

  private assertNoUnsafeMarkup(value: unknown, path = ''): void {
    if (typeof value === 'string') {
      const lower = value.toLowerCase();
      if (
        lower.includes('<script') ||
        lower.includes('</script>') ||
        lower.includes('javascript:') ||
        lower.includes('<iframe') ||
        lower.includes('<object') ||
        lower.includes('<embed') ||
        /\bon\w+\s*=/i.test(value)
      ) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Unsafe executable markup or script detected at '${path || 'root'}'.`,
        });
      }
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        this.assertNoUnsafeMarkup(value[i], `${path}[${i}]`);
      }
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        this.assertNoUnsafeMarkup(v, path ? `${path}.${k}` : k);
      }
    }
  }

  private validateKeySpecificRules(
    key: string,
    payload: Record<string, unknown>,
  ): void {
    if (key === 'theme') {
      this.validateTheme(payload);
    } else if (key === 'notification_templates') {
      this.validateNotificationTemplates(payload);
    } else if (key === 'support_hours') {
      this.validateSupportHours(payload);
    } else if (key === 'canned_replies') {
      this.validateCannedReplies(payload);
    } else if (key === 'navigation') {
      this.validateNavigation(payload);
    }
  }

  private validateTheme(payload: Record<string, unknown>): void {
    const colors = payload.colors as Record<string, unknown> | undefined;
    if (!colors || typeof colors !== 'object') {
      throw new DomainException('VALIDATION_FAILED', {
        message: "Theme payload requires a 'colors' object.",
      });
    }

    const hexColorRegex = /^#[0-9a-fA-F]{6}$/;
    for (const [name, color] of Object.entries(colors)) {
      if (typeof color !== 'string' || !hexColorRegex.test(color)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Theme color '${name}' must be a valid #RRGGBB hex code. Got: '${String(color)}'`,
        });
      }
    }

    if (payload.borderRadius !== undefined) {
      const r = Number(payload.borderRadius);
      if (!Number.isInteger(r) || r < 0 || r > 24) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Theme borderRadius must be an integer between 0 and 24.',
        });
      }
    }

    if (payload.fontScale !== undefined) {
      const s = Number(payload.fontScale);
      if (isNaN(s) || s < 0.8 || s > 1.5) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Theme fontScale must be a number between 0.8 and 1.5.',
        });
      }
    }

    if (payload.themeMode !== undefined) {
      if (
        typeof payload.themeMode !== 'string' ||
        !['light', 'dark', 'system'].includes(payload.themeMode)
      ) {
        throw new DomainException('VALIDATION_FAILED', {
          message: "Theme themeMode must be 'light', 'dark', or 'system'.",
        });
      }
    }
  }

  private validateNotificationTemplates(
    payload: Record<string, unknown>,
  ): void {
    const templates = payload.templates;
    if (!Array.isArray(templates)) {
      throw new DomainException('VALIDATION_FAILED', {
        message:
          "Notification templates payload must contain a 'templates' array.",
      });
    }

    if (templates.length > 100) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Maximum of 100 notification templates exceeded.',
      });
    }

    for (const t of templates) {
      if (!t || typeof t !== 'object') {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Each notification template must be a valid object.',
        });
      }

      const templateKey = String(t.key ?? '');
      const bodyBn = t.body?.bn ? String(t.body.bn) : '';
      const bodyEn = t.body?.en ? String(t.body.en) : '';
      const combined = `${bodyBn} ${bodyEn}`;

      // Strict security rule: otpCode variable ONLY allowed for customer_registration_otp and password_reset_otp
      const hasOtpVariable = combined.includes('{{otpCode}}');
      const isAuthOtpTemplate =
        templateKey === 'customer_registration_otp' ||
        templateKey === 'password_reset_otp';

      if (hasOtpVariable && !isAuthOtpTemplate) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Variable '{{otpCode}}' is strictly forbidden on non-authentication template '${templateKey}'.`,
        });
      }

      // Check for illegal or dangerous variable attempts
      const variableMatches = combined.match(/\{\{([^}]+)\}\}/g) ?? [];
      const allowedVars = Array.isArray(t.allowedVariables)
        ? t.allowedVariables
        : [
            'otpCode',
            'customerName',
            'orderNumber',
            'payableTotal',
            'trackingNumber',
            'courierName',
          ];

      for (const rawVar of variableMatches) {
        const varName = rawVar.replace(/[{}]/g, '').trim();
        if (!allowedVars.includes(varName)) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Unrecognized or unauthorized template variable '${rawVar}' in template '${templateKey}'.`,
          });
        }
      }
    }
  }

  private validateSupportHours(payload: Record<string, unknown>): void {
    if (payload.weeklySchedule && !Array.isArray(payload.weeklySchedule)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: "support_hours 'weeklySchedule' must be an array.",
      });
    }

    if (payload.holidays && !Array.isArray(payload.holidays)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: "support_hours 'holidays' must be an array.",
      });
    }

    if (Array.isArray(payload.holidays) && payload.holidays.length > 30) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'support_hours holidays cannot exceed 30 dates.',
      });
    }
  }

  private validateCannedReplies(payload: Record<string, unknown>): void {
    const replies = payload.replies;
    if (!Array.isArray(replies)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: "canned_replies payload must contain a 'replies' array.",
      });
    }

    if (replies.length > 100) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'canned_replies cannot exceed 100 items.',
      });
    }

    for (const r of replies) {
      if (r?.content) {
        const bnLen = r.content.bn ? String(r.content.bn).length : 0;
        const enLen = r.content.en ? String(r.content.en).length : 0;
        if (bnLen > 4000 || enLen > 4000) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Canned reply '${r.id || 'unknown'}' content exceeds 4000 character maximum.`,
          });
        }
      }
    }
  }

  private validateNavigation(payload: Record<string, unknown>): void {
    const entries = payload.entries;
    if (!Array.isArray(entries)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: "navigation payload must contain an 'entries' array.",
      });
    }

    if (entries.length > 50) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'navigation entries cannot exceed 50 items.',
      });
    }

    for (const e of entries) {
      if (typeof e?.path === 'string' && !e.path.startsWith('/')) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `navigation path '${e.path}' must be a local path starting with '/'.`,
        });
      }
    }
  }

  /**
   * Validates and normalizes homepage graph sections and targets against strict invariants.
   * Throws DomainException('VALIDATION_FAILED') if caps or formats are violated.
   */
  validateHomepageSections(
    sections: unknown,
    entireBodyBytes: number,
  ): HomepageSectionInput[] {
    if (!Array.isArray(sections)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'homepageSections must be an array.',
      });
    }

    if (sections.length > MAX_HOMEPAGE_SECTIONS) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Maximum of ${MAX_HOMEPAGE_SECTIONS} homepage sections exceeded. Got ${sections.length}.`,
      });
    }

    if (entireBodyBytes > MAX_HOMEPAGE_GRAPH_BYTES) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Homepage draft payload size (${entireBodyBytes} bytes) exceeds maximum allowable limit of ${MAX_HOMEPAGE_GRAPH_BYTES} bytes.`,
      });
    }

    const validTypes: HomepageSectionType[] = [
      'hero',
      'primary_categories',
      'campaign',
      'new_arrivals',
      'trending',
      'bestsellers',
      'offers',
      'recommendations',
      'testimonials',
      'recently_viewed',
      'trust',
      'custom_collection',
    ];

    const seenKeys = new Set<string>();
    let totalTargets = 0;
    const validatedSections: HomepageSectionInput[] = [];

    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section at index ${i} must be a valid non-null object.`,
        });
      }

      this.assertNoUnsafeMarkup(s);

      const sectionKey = (s as any).sectionKey;
      if (
        typeof sectionKey !== 'string' ||
        sectionKey.trim().length === 0 ||
        sectionKey.length > 64
      ) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section at index ${i} must have a valid sectionKey string between 1 and 64 characters.`,
        });
      }

      if (seenKeys.has(sectionKey)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Duplicate sectionKey '${sectionKey}' found in homepage sections.`,
        });
      }
      seenKeys.add(sectionKey);

      const type = (s as any).type;
      if (!validTypes.includes(type)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Invalid section type '${type}' for section '${sectionKey}'. Allowed: ${validTypes.join(', ')}`,
        });
      }

      const enabled = (s as any).enabled;
      if (typeof enabled !== 'boolean') {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section '${sectionKey}' requires a boolean 'enabled' field.`,
        });
      }

      const sortOrder = (s as any).sortOrder;
      if (!Number.isInteger(sortOrder)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section '${sectionKey}' requires an integer 'sortOrder'.`,
        });
      }

      const title = (s as any).title;
      if (!title || typeof title !== 'object' || Array.isArray(title)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section '${sectionKey}' requires a valid 'title' object.`,
        });
      }
      if (
        (title.bn !== undefined && typeof title.bn !== 'string') ||
        (title.en !== undefined && typeof title.en !== 'string')
      ) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section '${sectionKey}' title languages must be strings.`,
        });
      }

      const campaignId = (s as any).campaignId;
      if (
        campaignId !== undefined &&
        campaignId !== null &&
        (!uuidRegex.test(campaignId) || typeof campaignId !== 'string')
      ) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section '${sectionKey}' campaignId must be a valid UUID.`,
        });
      }

      const bannerAssetId = (s as any).bannerAssetId;
      if (
        bannerAssetId !== undefined &&
        bannerAssetId !== null &&
        (!uuidRegex.test(bannerAssetId) || typeof bannerAssetId !== 'string')
      ) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage section '${sectionKey}' bannerAssetId must be a valid UUID.`,
        });
      }

      let validatedPresentation: HomepageSectionPresentation | undefined;
      const presentation = (s as any).presentation;
      if (presentation !== undefined && presentation !== null) {
        if (typeof presentation !== 'object' || Array.isArray(presentation)) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Homepage section '${sectionKey}' presentation must be an object.`,
          });
        }
        const presBytes = Buffer.byteLength(
          JSON.stringify(presentation),
          'utf-8',
        );
        if (presBytes > MAX_HOMEPAGE_SECTION_PRESENTATION_BYTES) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Homepage section '${sectionKey}' presentation size exceeds 2 KiB limit.`,
          });
        }

        // Strict allowlist: columns, cardLimit, alignment. All other keys fail 422
        const allowedPresKeys = new Set(['columns', 'cardLimit', 'alignment']);
        for (const k of Object.keys(presentation)) {
          if (!allowedPresKeys.has(k)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Unknown presentation attribute '${k}' on homepage section '${sectionKey}'.`,
            });
          }
        }

        if (presentation.columns !== undefined) {
          const col = Number(presentation.columns);
          if (!Number.isInteger(col) || col < 1 || col > 4) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Homepage section '${sectionKey}' presentation columns must be an integer between 1 and 4.`,
            });
          }
        }

        if (presentation.cardLimit !== undefined) {
          const limit = Number(presentation.cardLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 8) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Homepage section '${sectionKey}' presentation cardLimit must be an integer between 1 and 8.`,
            });
          }
        }

        if (presentation.alignment !== undefined) {
          if (
            presentation.alignment !== 'start' &&
            presentation.alignment !== 'center'
          ) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Homepage section '${sectionKey}' presentation alignment must be 'start' or 'center'.`,
            });
          }
        }

        validatedPresentation = {
          columns: presentation.columns,
          cardLimit: presentation.cardLimit,
          alignment: presentation.alignment,
        };
      }

      let validatedTargets: HomepageTargetInput[] | undefined;
      const targets = (s as any).targets;
      if (targets !== undefined && targets !== null) {
        if (!Array.isArray(targets)) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Homepage section '${sectionKey}' targets must be an array.`,
          });
        }

        totalTargets += targets.length;
        if (totalTargets > MAX_HOMEPAGE_TARGETS) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Total homepage targets count (${totalTargets}) exceeds maximum allowable limit of ${MAX_HOMEPAGE_TARGETS}.`,
          });
        }

        const seenTargetEntities = new Set<string>();
        validatedTargets = [];

        for (let j = 0; j < targets.length; j++) {
          const t = targets[j];
          if (!t || typeof t !== 'object' || Array.isArray(t)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Target at index ${j} in section '${sectionKey}' must be an object.`,
            });
          }

          const allowedKinds: HomepageTargetKind[] = [
            'product',
            'category',
            'collection',
            'review',
          ];
          const kind = (t as any).kind;
          if (!allowedKinds.includes(kind)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Target at index ${j} in section '${sectionKey}' has invalid kind '${kind}'. Allowed: ${allowedKinds.join(', ')}`,
            });
          }

          const targetId = (t as any).targetId;
          if (typeof targetId !== 'string' || !uuidRegex.test(targetId)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Target at index ${j} in section '${sectionKey}' must have a valid UUID targetId.`,
            });
          }

          const entityKey = `${kind}:${targetId}`;
          if (seenTargetEntities.has(entityKey)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Duplicate target '${entityKey}' in section '${sectionKey}'.`,
            });
          }
          seenTargetEntities.add(entityKey);

          const targetSortOrder = (t as any).sortOrder;
          if (!Number.isInteger(targetSortOrder)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Target at index ${j} in section '${sectionKey}' must have an integer sortOrder.`,
            });
          }

          validatedTargets.push({
            kind,
            targetId,
            sortOrder: targetSortOrder,
          });
        }
      }

      validatedSections.push({
        sectionKey,
        type,
        enabled,
        sortOrder,
        title: {
          bn: title.bn ?? undefined,
          en: title.en ?? undefined,
        },
        campaignId: campaignId ?? null,
        bannerAssetId: bannerAssetId ?? null,
        presentation: validatedPresentation,
        targets: validatedTargets ?? [],
      });
    }

    return validatedSections;
  }
}
