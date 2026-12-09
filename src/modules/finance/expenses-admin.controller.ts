import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { ExpensesService } from './expenses.service.js';
import { ExpensesValidatorService } from './expenses-validator.service.js';

@Controller('admin/expenses')
@UseGuards(StaffAuthGuard)
export class ExpensesAdminController {
  constructor(
    private readonly expensesService: ExpensesService,
    private readonly validator: ExpensesValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/expenses
   * Reads keyset cursor-paginated list of expenses with filters.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Get()
  @RequirePermissions('finance.view')
  async listExpenses(
    @Query() rawQuery: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const query = this.validator.validateExpenseListQuery(rawQuery);
    const result = await this.expensesService.listExpenses(query);
    reply.status(HttpStatus.OK).send(result);
  }

  /**
   * POST /api/v1/admin/expenses
   * Creates a new business expense in draft status.
   * Access: S:finance.create, K
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Post()
  @RequirePermissions('finance.create')
  async createExpense(
    @Body() rawBody: unknown,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const input = this.validator.validateExpenseInput(rawBody);
    const idempotencyKey = rawIdempotencyKey
      ? rawIdempotencyKey.trim()
      : undefined;

    const result = await this.expensesService.createExpense(
      input,
      req.staffAuthority!,
      idempotencyKey,
    );

    reply.header('ETag', result.expenseETag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED).send({
      data: result.expenseView,
      ...result.expenseView,
    });
  }

  /**
   * GET /api/v1/admin/expenses/:expenseId
   * Retrieves single expense by ID with ETag.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Get(':expenseId')
  @RequirePermissions('finance.view')
  async getExpense(
    @Param('expenseId') rawExpenseId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const expenseId = this.validator.validateExpenseId(rawExpenseId);
    const result = await this.expensesService.getExpenseById(expenseId);

    reply.header('ETag', result.expenseETag);
    reply.status(HttpStatus.OK).send({
      data: result.expenseView,
      ...result.expenseView,
    });
  }

  /**
   * PATCH /api/v1/admin/expenses/:expenseId
   * Modifies an expense under If-Match ETag (Draft only).
   * Access: S:finance.edit, M
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Patch(':expenseId')
  @RequirePermissions('finance.edit')
  async patchExpense(
    @Param('expenseId') rawExpenseId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const expenseId = this.validator.validateExpenseId(rawExpenseId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validatePatchExpenseInput(rawBody);

    const result = await this.expensesService.patchExpense(
      expenseId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.expenseETag);
    reply.status(HttpStatus.OK).send({
      data: result.expenseView,
      ...result.expenseView,
    });
  }

  /**
   * POST /api/v1/admin/expenses/:expenseId/post
   * Transitions draft expense to posted status making amounts immutable.
   * Access: S:finance.manage, M
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Post(':expenseId/post')
  @RequirePermissions('finance.manage')
  async postExpense(
    @Param('expenseId') rawExpenseId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const expenseId = this.validator.validateExpenseId(rawExpenseId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validatePostExpenseInput(rawBody);

    const result = await this.expensesService.postExpense(
      expenseId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.expenseETag);
    reply.status(HttpStatus.OK).send({
      data: result.expenseView,
      ...result.expenseView,
    });
  }

  /**
   * POST /api/v1/admin/expenses/:expenseId/reverse
   * Posts an audited reversal for a posted expense with mandatory reason.
   * Access: S:finance.manage, M
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Post(':expenseId/reverse')
  @RequirePermissions('finance.manage')
  async reverseExpense(
    @Param('expenseId') rawExpenseId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const expenseId = this.validator.validateExpenseId(rawExpenseId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateReverseExpenseInput(rawBody);

    const result = await this.expensesService.reverseExpense(
      expenseId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.expenseETag);
    reply.status(HttpStatus.OK).send({
      data: result.expenseView,
      ...result.expenseView,
    });
  }
}
