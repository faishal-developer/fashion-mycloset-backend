import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Req,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { EngagementService } from './engagement.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import {
  serializeCookie,
  appendSetCookieHeader,
} from '../platform/http/cookie.util.js';
import type {
  ConversationCreated,
  ConversationView,
  MessagePage,
  MessageView,
  ProductRequestView,
} from './engagement.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller()
export class EngagementController {
  constructor(
    private readonly engagementService: EngagementService,
    private readonly validator: EngagementValidatorService,
  ) {}

  /**
   * POST /api/v1/conversations
   * Access: G (Guest) or C (Customer)
   * Creates a new support conversation or reconciles an idempotent lost-response replay.
   * Sets guest capability token header and scoped HttpOnly cookie for guest requests.
   */
  @Post('conversations')
  @HttpCode(HttpStatus.CREATED)
  async createConversation(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ConversationCreated> {
    const validatedInput = this.validator.validateConversationInput(rawBody);
    const caller = await this.engagementService.resolveCallerContext(req);

    const result = await this.engagementService.createConversation(
      validatedInput,
      caller,
    );

    reply.header('Location', `/api/v1/conversations/${result.conversationId}`);
    reply.header('ETag', result.etag);

    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    if (result.rawGuestToken) {
      reply.header(
        ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN,
        result.rawGuestToken,
      );

      const isSecure =
        req.headers['x-forwarded-proto'] === 'https' ||
        process.env.NODE_ENV === 'production';

      const cookieName = isSecure
        ? ENGAGEMENT_CONSTANTS.COOKIE_NAMES.secureConversationToken
        : ENGAGEMENT_CONSTANTS.COOKIE_NAMES.insecureConversationToken;

      appendSetCookieHeader(
        reply,
        serializeCookie(cookieName, result.rawGuestToken, {
          path: ENGAGEMENT_CONSTANTS.COOKIE_PATH,
          maxAge: ENGAGEMENT_CONSTANTS.COOKIE_MAX_AGE_SECONDS,
          httpOnly: true,
          secure: isSecure,
          sameSite: 'Lax',
        }),
      );
    }

    return result.created;
  }

  /**
   * GET /api/v1/conversations/:conversationId
   * Access: C (Customer) or guest conversation proof
   * Retrieves an owned conversation. Returns 404 NOT_FOUND on ownership mismatch.
   */
  @Get('conversations/:conversationId')
  async getConversation(
    @Param('conversationId') rawId: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ConversationView | void> {
    const conversationId = this.validator.validateConversationId(rawId);
    const caller = await this.engagementService.resolveCallerContext(req);

    const { view, etag } = await this.engagementService.getConversation(
      conversationId,
      caller,
    );

    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === etag) {
      reply.status(HttpStatus.NOT_MODIFIED).send();
      return;
    }

    reply.header('ETag', etag);
    return view;
  }

  /**
   * GET /api/v1/me/conversations
   * Access: C (Customer)
   * Lists conversations for the authenticated customer using keyset cursor pagination.
   */
  @Get('me/conversations')
  async listMemberConversations(
    @Query() rawQuery: unknown,
    @Req() req: FastifyRequest,
  ): Promise<Page<ConversationView>> {
    const validatedQuery = this.validator.validateListQuery(rawQuery);
    const caller = await this.engagementService.resolveCallerContext(req);

    return this.engagementService.listMemberConversations(
      caller,
      validatedQuery,
    );
  }

  /**
   * POST /api/v1/conversations/:conversationId/messages
   * Access: C (Customer) or guest conversation proof
   * Sends an idempotent message in an existing conversation.
   */
  @Post('conversations/:conversationId/messages')
  @HttpCode(HttpStatus.CREATED)
  async sendMessage(
    @Param('conversationId') rawId: string,
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<MessageView> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedInput = this.validator.validateMessageInput(rawBody);
    const caller = await this.engagementService.resolveCallerContext(req);

    const result = await this.engagementService.sendMessage(
      conversationId,
      validatedInput,
      caller,
    );

    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    return result.message;
  }

  /**
   * GET /api/v1/conversations/:conversationId/messages
   * Access: C (Customer) or guest conversation proof
   * Lists messages with keyset cursor polling.
   */
  @Get('conversations/:conversationId/messages')
  async listMessages(
    @Param('conversationId') rawId: string,
    @Query() rawQuery: unknown,
    @Req() req: FastifyRequest,
  ): Promise<MessagePage> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedQuery = this.validator.validateMessageQuery(rawQuery);
    const caller = await this.engagementService.resolveCallerContext(req);

    return this.engagementService.listMessages(
      conversationId,
      validatedQuery,
      caller,
    );
  }

  /**
   * POST /api/v1/conversations/:conversationId/read
   * Access: C (Customer) or guest conversation proof
   * Advances incoming read markers up to throughMessageId.
   */
  @Post('conversations/:conversationId/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async advanceReadMarker(
    @Param('conversationId') rawId: string,
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedInput = this.validator.validateReadMarkerInput(rawBody);
    const caller = await this.engagementService.resolveCallerContext(req);

    await this.engagementService.advanceReadMarker(
      conversationId,
      validatedInput,
      caller,
    );
  }

  /**
   * POST /api/v1/product-requests
   * Access: G (Guest) or C (Customer)
   * Submits a new product request without requiring OTP.
   */
  @Post('product-requests')
  @HttpCode(HttpStatus.CREATED)
  async createProductRequest(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ id: string; status: 'new' }> {
    const validatedInput = this.validator.validateProductRequestInput(rawBody);
    const caller = await this.engagementService.resolveCallerContext(req);

    const result = await this.engagementService.createProductRequest(
      validatedInput,
      caller,
    );

    reply.header('Location', `/api/v1/product-requests/${result.id}`);
    return result;
  }

  /**
   * GET /api/v1/me/product-requests
   * Access: C (Customer)
   * Lists customer's own product requests with keyset cursor pagination.
   */
  @Get('me/product-requests')
  async listMemberProductRequests(
    @Query() rawQuery: unknown,
    @Req() req: FastifyRequest,
  ): Promise<Page<ProductRequestView>> {
    const validatedQuery = this.validator.validateListQuery(rawQuery);
    const caller = await this.engagementService.resolveCallerContext(req);

    return this.engagementService.listMemberProductRequests(
      caller,
      validatedQuery,
    );
  }
}
