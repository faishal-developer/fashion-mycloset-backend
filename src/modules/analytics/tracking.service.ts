import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { PrivacyConsentService } from '../privacy/privacy-consent.service.js';
import type { ConsentSubject } from '../privacy/privacy.dto.js';
import {
  SESSION_INACTIVITY_MS,
  SESSION_ABSOLUTE_LIFETIME_MS,
  VISITOR_RETENTION_MS,
} from './analytics.constants.js';
import type {
  TrackingSessionInput,
  TrackingContextView,
  AnalyticsVisitorRecord,
  AnalyticsSessionRecord,
  CampaignTouchRecord,
} from './analytics.types.js';

@Injectable()
export class TrackingService {
  private readonly logger = new Logger(TrackingService.name);
  private readonly signingSecret: string;

  // In-Memory Simulation
  private readonly memoryVisitors = new Map<string, AnalyticsVisitorRecord>();
  private readonly memorySessions = new Map<string, AnalyticsSessionRecord>();
  private readonly memorySessionTokens = new Map<string, string>(); // sessionId -> sessionToken
  private readonly memoryTouches = new Map<string, CampaignTouchRecord>();

  constructor(
    private readonly db: DatabaseService,
    private readonly privacyService: PrivacyConsentService,
  ) {
    this.signingSecret =
      process.env.APP_SECRET ??
      process.env.CURSOR_SIGNING_SECRET ??
      'development-tracking-secret-key-at-least-32-chars';
  }

  clearMemoryStore(): void {
    this.memoryVisitors.clear();
    this.memorySessions.clear();
    this.memorySessionTokens.clear();
    this.memoryTouches.clear();
  }

  clearMemory(): void {
    this.clearMemoryStore();
  }

  getMemorySessions(): AnalyticsSessionRecord[] {
    return Array.from(this.memorySessions.values());
  }

  getMemoryVisitors(): AnalyticsVisitorRecord[] {
    return Array.from(this.memoryVisitors.values());
  }

  getMemoryTouches(): CampaignTouchRecord[] {
    return Array.from(this.memoryTouches.values());
  }

  /**
   * Computes deterministic pseudonymous subject hash.
   */
  computeSubjectHash(subject: ConsentSubject): string {
    if (subject.type === 'customer') {
      return createHash('sha256')
        .update(`customer:${subject.userId}`)
        .digest('hex');
    }
    return subject.anonymousSubjectHash;
  }

  /**
   * Cryptographically signs a tracking token.
   * Format: <sessionId>.<sessionToken>.<hmacSignature>
   */
  signTrackingToken(sessionId: string, sessionToken: string): string {
    const raw = `${sessionId}.${sessionToken}`;
    const sig = createHmac('sha256', this.signingSecret)
      .update(raw, 'utf8')
      .digest('base64url');
    return `${raw}.${sig}`;
  }

  /**
   * Verifies and decodes a tracking token.
   */
  verifyTrackingToken(token: string): { sessionId: string; sessionToken: string } | null {
    if (!token || typeof token !== 'string') {
      return null;
    }
    const parts = token.trim().split('.');
    if (parts.length !== 3) {
      return null;
    }
    const [sessionId, sessionToken, sig] = parts;
    const raw = `${sessionId}.${sessionToken}`;
    const expectedSig = createHmac('sha256', this.signingSecret)
      .update(raw, 'utf8')
      .digest('base64url');

    try {
      const sigBuf = Buffer.from(sig, 'base64url');
      const expectedBuf = Buffer.from(expectedSig, 'base64url');
      if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
        return null;
      }
    } catch {
      return null;
    }

    return { sessionId, sessionToken };
  }

  // ---------------------------------------------------------------------------
  // ESTABLISH TRACKING SESSION
  // ---------------------------------------------------------------------------

  async establishTrackingSession(
    input: TrackingSessionInput,
    subject: ConsentSubject,
    existingCookieToken?: string,
  ): Promise<{
    trackingContextView: TrackingContextView;
    trackingCookieToken: string | null;
    session?: AnalyticsSessionRecord;
  }> {
    // 1. Check current analytics consent
    const hasConsent = await this.privacyService.hasConsent(subject, 'analytics');
    if (!hasConsent) {
      return {
        trackingContextView: {
          trackingEnabled: false,
          sessionExpiresAt: null,
        },
        trackingCookieToken: null,
      };
    }

    if (this.db.isConfigured()) {
      return this.establishSessionDb(input, subject, existingCookieToken);
    }
    return this.establishSessionMemory(input, subject, existingCookieToken);
  }

  // ---------------------------------------------------------------------------
  // VALIDATE TRACKING CONTEXT
  // ---------------------------------------------------------------------------

  async validateTrackingContext(
    cookieToken: string | undefined,
    subject?: ConsentSubject,
  ): Promise<{
    session: AnalyticsSessionRecord;
    visitor?: AnalyticsVisitorRecord;
  }> {
    if (!cookieToken) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Active tracking session or analytics consent context required.',
      });
    }

    const decoded = this.verifyTrackingToken(cookieToken);
    if (!decoded) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Invalid or forged tracking session token.',
      });
    }

    if (this.db.isConfigured()) {
      return this.validateTrackingContextDb(decoded.sessionId, decoded.sessionToken, subject);
    }
    return this.validateTrackingContextMemory(decoded.sessionId, decoded.sessionToken, subject);
  }

  // ---------------------------------------------------------------------------
  // IN-MEMORY ENGINE
  // ---------------------------------------------------------------------------

  private establishSessionMemory(
    input: TrackingSessionInput,
    subject: ConsentSubject,
    existingCookieToken?: string,
  ): {
    trackingContextView: TrackingContextView;
    trackingCookieToken: string;
    session: AnalyticsSessionRecord;
  } {
    const now = new Date();
    const subjectHash = this.computeSubjectHash(subject);

    // 1. Visitor lookup or creation
    let visitor = Array.from(this.memoryVisitors.values()).find(
      (v) => v.subject_hash === subjectHash,
    );
    if (!visitor) {
      visitor = {
        id: randomUUID(),
        subject_hash: subjectHash,
        first_seen_at: now,
        last_seen_at: now,
        expires_at: new Date(now.getTime() + VISITOR_RETENTION_MS),
        created_at: now,
      };
      this.memoryVisitors.set(visitor.id, visitor);
    } else {
      visitor.last_seen_at = now;
      visitor.expires_at = new Date(now.getTime() + VISITOR_RETENTION_MS);
    }

    // 2. Check existing session for extension
    let session: AnalyticsSessionRecord | null = null;
    let sessionToken: string = randomUUID();

    if (existingCookieToken) {
      const decoded = this.verifyTrackingToken(existingCookieToken);
      if (decoded) {
        const candidate = this.memorySessions.get(decoded.sessionId);
        if (candidate && candidate.visitor_id === visitor.id) {
          const expiresAt = new Date(candidate.expires_at).getTime();
          const startedAt = new Date(candidate.started_at).getTime();
          const absoluteDeadline = startedAt + SESSION_ABSOLUTE_LIFETIME_MS;

          // Only extend if NOT expired and within absolute 24h lifetime
          if (now.getTime() < expiresAt && now.getTime() < absoluteDeadline) {
            candidate.last_activity_at = now;
            candidate.expires_at = new Date(
              Math.min(now.getTime() + SESSION_INACTIVITY_MS, absoluteDeadline),
            );
            session = candidate;
            sessionToken = this.memorySessionTokens.get(session.id) ?? sessionToken;
          }
        }
      }
    }

    // 3. New session creation if not extended
    if (!session) {
      const sessionId = randomUUID();
      const sessionHash = createHash('sha256').update(sessionToken).digest('hex');
      const expiresAt = new Date(
        Math.min(now.getTime() + SESSION_INACTIVITY_MS, now.getTime() + SESSION_ABSOLUTE_LIFETIME_MS),
      );

      session = {
        id: sessionId,
        visitor_id: visitor.id,
        session_hash: sessionHash,
        started_at: now,
        last_activity_at: now,
        consent_policy_version: '2026-10-20',
        landing_path: input.landingPath,
        device_class: input.deviceClass,
        expires_at: expiresAt,
        created_at: now,
      };

      this.memorySessions.set(sessionId, session);
      this.memorySessionTokens.set(sessionId, sessionToken);

      // Record campaign touch if campaignCode present
      if (input.campaignCode) {
        const touchId = randomUUID();
        const touch: CampaignTouchRecord = {
          id: touchId,
          session_id: sessionId,
          campaign_id: null,
          occurred_at: now,
          source: input.campaignCode,
          medium: 'referral',
          creative: null,
          expires_at: new Date(now.getTime() + VISITOR_RETENTION_MS),
          created_at: now,
        };
        this.memoryTouches.set(touchId, touch);
      }
    }

    const trackingCookieToken = this.signTrackingToken(session.id, sessionToken);
    return {
      trackingContextView: {
        trackingEnabled: true,
        sessionExpiresAt: new Date(session.expires_at).toISOString(),
      },
      trackingCookieToken,
      session,
    };
  }

  private validateTrackingContextMemory(
    sessionId: string,
    sessionToken: string,
    _subject?: ConsentSubject,
  ): {
    session: AnalyticsSessionRecord;
    visitor?: AnalyticsVisitorRecord;
  } {
    const session = this.memorySessions.get(sessionId);
    if (!session) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Tracking session does not exist.',
      });
    }

    const expectedHash = createHash('sha256').update(sessionToken).digest('hex');
    if (session.session_hash !== expectedHash) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Tracking session token mismatch.',
      });
    }

    const now = Date.now();
    const expiresAt = new Date(session.expires_at).getTime();
    if (now >= expiresAt) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Tracking session has expired. Expired sessions cannot be resurrected.',
      });
    }

    const visitor = session.visitor_id
      ? this.memoryVisitors.get(session.visitor_id)
      : undefined;

    // Extend session activity
    const startedAt = new Date(session.started_at).getTime();
    const absoluteDeadline = startedAt + SESSION_ABSOLUTE_LIFETIME_MS;
    session.last_activity_at = new Date(now);
    session.expires_at = new Date(Math.min(now + SESSION_INACTIVITY_MS, absoluteDeadline));

    return { session, visitor };
  }

  // ---------------------------------------------------------------------------
  // DATABASE ENGINE
  // ---------------------------------------------------------------------------

  private async establishSessionDb(
    input: TrackingSessionInput,
    subject: ConsentSubject,
    existingCookieToken?: string,
  ): Promise<{
    trackingContextView: TrackingContextView;
    trackingCookieToken: string;
    session: AnalyticsSessionRecord;
  }> {
    const subjectHash = this.computeSubjectHash(subject);
    const now = new Date();

    // 1. Upsert Visitor
    const visitorRes = await this.db.query<AnalyticsVisitorRecord>(
      `INSERT INTO analytics_visitors (
        id, subject_hash, first_seen_at, last_seen_at, expires_at, created_at
      ) VALUES (gen_random_uuid(), $1, NOW(), NOW(), NOW() + INTERVAL '30 days', NOW())
      ON CONFLICT (subject_hash) DO UPDATE
      SET last_seen_at = NOW(),
          expires_at = NOW() + INTERVAL '30 days'
      RETURNING *;`,
      [subjectHash],
    );
    const visitor = visitorRes.rows[0];

    // 2. Check if existing active session can be extended
    let session: AnalyticsSessionRecord | null = null;
    let sessionToken: string = randomUUID();

    if (existingCookieToken) {
      const decoded = this.verifyTrackingToken(existingCookieToken);
      if (decoded) {
        const tokenHash = createHash('sha256').update(decoded.sessionToken).digest('hex');
        const sessRes = await this.db.query<AnalyticsSessionRecord>(
          `SELECT * FROM analytics_sessions
           WHERE id = $1 AND session_hash = $2 AND visitor_id = $3
             AND expires_at > NOW() AND started_at >= NOW() - INTERVAL '24 hours';`,
          [decoded.sessionId, tokenHash, visitor.id],
        );
        if (sessRes.rows.length > 0) {
          // Extend session
          const updateRes = await this.db.query<AnalyticsSessionRecord>(
            `UPDATE analytics_sessions
             SET last_activity_at = NOW(),
                 expires_at = LEAST(NOW() + INTERVAL '30 minutes', started_at + INTERVAL '24 hours')
             WHERE id = $1
             RETURNING *;`,
            [decoded.sessionId],
          );
          if (updateRes.rows.length > 0) {
            session = updateRes.rows[0];
            sessionToken = decoded.sessionToken;
          }
        }
      }
    }

    // 3. New Session
    if (!session) {
      const sessionId = randomUUID();
      const sessionHash = createHash('sha256').update(sessionToken).digest('hex');

      const createRes = await this.db.query<AnalyticsSessionRecord>(
        `INSERT INTO analytics_sessions (
          id, visitor_id, session_hash, started_at, last_activity_at,
          consent_policy_version, landing_path, device_class, expires_at, created_at
        ) VALUES ($1, $2, $3, NOW(), NOW(), '2026-10-20', $4, $5, LEAST(NOW() + INTERVAL '30 minutes', NOW() + INTERVAL '24 hours'), NOW())
        RETURNING *;`,
        [sessionId, visitor.id, sessionHash, input.landingPath, input.deviceClass],
      );
      session = createRes.rows[0];

      // Campaign Touch
      if (input.campaignCode) {
        // Try linking to actual campaign ID if matched
        const campRes = await this.db.query<{ id: string }>(
          `SELECT id FROM campaigns WHERE code = $1 OR utm_campaign = $1 LIMIT 1;`,
          [input.campaignCode],
        );
        const campaignId = campRes.rows[0]?.id ?? null;

        await this.db.query(
          `INSERT INTO campaign_touches (
            id, session_id, campaign_id, occurred_at, source, medium, expires_at, created_at
          ) VALUES (gen_random_uuid(), $1, $2, NOW(), $3, 'referral', NOW() + INTERVAL '30 days', NOW());`,
          [sessionId, campaignId, input.campaignCode],
        );
      }
    }

    const trackingCookieToken = this.signTrackingToken(session.id, sessionToken);
    return {
      trackingContextView: {
        trackingEnabled: true,
        sessionExpiresAt: new Date(session.expires_at).toISOString(),
      },
      trackingCookieToken,
      session,
    };
  }

  private async validateTrackingContextDb(
    sessionId: string,
    sessionToken: string,
    _subject?: ConsentSubject,
  ): Promise<{
    session: AnalyticsSessionRecord;
    visitor?: AnalyticsVisitorRecord;
  }> {
    const tokenHash = createHash('sha256').update(sessionToken).digest('hex');

    const res = await this.db.query<AnalyticsSessionRecord>(
      `SELECT * FROM analytics_sessions WHERE id = $1 AND session_hash = $2;`,
      [sessionId, tokenHash],
    );
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Tracking session does not exist or credentials invalid.',
      });
    }

    const session = res.rows[0];
    const now = Date.now();
    const expiresAt = new Date(session.expires_at).getTime();

    if (now >= expiresAt) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
        message: 'Tracking session has expired. Expired sessions cannot be resurrected.',
      });
    }

    // Extend session
    const updateRes = await this.db.query<AnalyticsSessionRecord>(
      `UPDATE analytics_sessions
       SET last_activity_at = NOW(),
           expires_at = LEAST(NOW() + INTERVAL '30 minutes', started_at + INTERVAL '24 hours')
       WHERE id = $1
       RETURNING *;`,
      [sessionId],
    );

    return {
      session: updateRes.rows[0] ?? session,
    };
  }
}

