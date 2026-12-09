import { Controller, Post, Body, Req, Res, HttpStatus } from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { TrackingService } from './tracking.service.js';
import { EventIntakeService } from './event-intake.service.js';
import { AnalyticsValidatorService } from './analytics-validator.service.js';
import { PrivacyConsentService } from '../privacy/privacy-consent.service.js';
import {
  parseCookies,
  serializeCookie,
  appendSetCookieHeader,
} from '../platform/http/cookie.util.js';
import {
  TRACKING_COOKIE_NAMES,
  TRACKING_COOKIE_PATH,
} from './analytics.constants.js';

@Controller('tracking')
export class TrackingController {
  constructor(
    private readonly trackingService: TrackingService,
    private readonly eventIntakeService: EventIntakeService,
    private readonly validator: AnalyticsValidatorService,
    private readonly privacyService: PrivacyConsentService,
  ) {}

  /**
   * POST /api/v1/tracking/session
   * Establishes or extends a server-bound tracking session.
   * Access: G or C
   * Conforms to API SPECIFICATION.md § 4.3.
   */
  @Post('session')
  async establishSession(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const input = this.validator.validateTrackingSessionInput(rawBody);

    // Resolve subject from authenticated customer token or anonymous guest cookie
    const { subject } = await this.privacyService.resolveSubject(req, true);

    const cookies = parseCookies(req.headers.cookie);
    const cookieName =
      process.env.NODE_ENV === 'production'
        ? TRACKING_COOKIE_NAMES.secure
        : TRACKING_COOKIE_NAMES.insecure;
    const existingCookie =
      cookies[cookieName] ??
      cookies[TRACKING_COOKIE_NAMES.insecure] ??
      cookies[TRACKING_COOKIE_NAMES.secure];

    const result = await this.trackingService.establishTrackingSession(
      input,
      subject,
      existingCookie,
    );

    const isSecure = process.env.NODE_ENV === 'production';

    if (result.trackingCookieToken) {
      const cookieStr = serializeCookie(
        cookieName,
        result.trackingCookieToken,
        {
          path: TRACKING_COOKIE_PATH,
          maxAge: 86400, // 24 hours max
          httpOnly: true,
          secure: isSecure,
          sameSite: 'Lax',
        },
      );
      appendSetCookieHeader(reply, cookieStr);
    } else {
      // Clear tracking cookie if analytics consent is not granted / withdrawn
      const clearStr = serializeCookie(cookieName, '', {
        path: TRACKING_COOKIE_PATH,
        maxAge: 0,
        expires: new Date(0),
        httpOnly: true,
        secure: isSecure,
        sameSite: 'Lax',
      });
      appendSetCookieHeader(reply, clearStr);
    }

    reply.status(HttpStatus.OK).send(result.trackingContextView);
  }

  /**
   * POST /api/v1/tracking/events
   * Accepts a batch of observed browser telemetry events under tracking context.
   * Access: Tracking context
   * Conforms to API SPECIFICATION.md § 4.3.
   */
  @Post('events')
  async trackEvents(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const cookies = parseCookies(req.headers.cookie);
    const cookieName =
      process.env.NODE_ENV === 'production'
        ? TRACKING_COOKIE_NAMES.secure
        : TRACKING_COOKIE_NAMES.insecure;
    const trackingCookie =
      cookies[cookieName] ??
      cookies[TRACKING_COOKIE_NAMES.insecure] ??
      cookies[TRACKING_COOKIE_NAMES.secure];

    // Validate active tracking session credentials
    const { session } =
      await this.trackingService.validateTrackingContext(trackingCookie);

    // Validate request envelope & size limit
    const rawBodyLength = req.headers['content-length']
      ? parseInt(req.headers['content-length'], 10)
      : undefined;
    const batchInput = this.validator.validateEventBatchEnvelope(
      rawBody,
      rawBodyLength,
    );

    const result = await this.eventIntakeService.processEventBatch(
      batchInput,
      session,
    );

    reply.status(HttpStatus.OK).send(result);
  }
}
