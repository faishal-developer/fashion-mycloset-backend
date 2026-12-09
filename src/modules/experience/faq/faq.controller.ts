import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Req,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { StaffAuthGuard } from '../../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../../identity/decorators/require-permissions.decorator.js';
import { FaqManagementService } from './faq-management.service.js';
import type {
  CreateFaqCategoryDto,
  UpdateFaqCategoryDto,
  CreateFaqItemDto,
  UpdateFaqItemDto,
  ReorderFaqItemsDto,
} from './faq.dto.js';

@Controller('admin/faq')
@UseGuards(StaffAuthGuard)
export class FaqAdminController {
  constructor(private readonly faqService: FaqManagementService) {}

  /**
   * GET /api/v1/admin/faq
   * Returns full list of FAQ categories and items for the admin console.
   */
  @Get()
  @RequirePermissions('content.view')
  @HttpCode(HttpStatus.OK)
  async getOverview() {
    const data = await this.faqService.getAdminOverview();
    return { data };
  }

  /**
   * POST /api/v1/admin/faq/categories
   * Create an FAQ category.
   */
  @Post('categories')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.CREATED)
  async createCategory(@Body() body: CreateFaqCategoryDto, @Req() req: any) {
    const staffId = req.user?.id;
    const data = await this.faqService.createCategory(body, staffId);
    return { data };
  }

  /**
   * PUT /api/v1/admin/faq/categories/:id
   * Update an FAQ category.
   */
  @Put('categories/:id')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.OK)
  async updateCategory(
    @Param('id') id: string,
    @Body() body: UpdateFaqCategoryDto,
    @Req() req: any,
  ) {
    const staffId = req.user?.id;
    const data = await this.faqService.updateCategory(id, body, staffId);
    return { data };
  }

  /**
   * DELETE /api/v1/admin/faq/categories/:id
   * Safe category deletion (prevented if containing active items).
   */
  @Delete('categories/:id')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.OK)
  async deleteCategory(@Param('id') id: string, @Req() req: any) {
    const staffId = req.user?.id;
    const data = await this.faqService.deleteCategory(id, staffId);
    return { data };
  }

  /**
   * POST /api/v1/admin/faq/items
   * Create an FAQ item.
   */
  @Post('items')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.CREATED)
  async createItem(@Body() body: CreateFaqItemDto, @Req() req: any) {
    const staffId = req.user?.id;
    const data = await this.faqService.createItem(body, staffId);
    return { data };
  }

  /**
   * PUT /api/v1/admin/faq/items/:id
   * Update an FAQ item.
   */
  @Put('items/:id')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.OK)
  async updateItem(
    @Param('id') id: string,
    @Body() body: UpdateFaqItemDto,
    @Req() req: any,
  ) {
    const staffId = req.user?.id;
    const data = await this.faqService.updateItem(id, body, staffId);
    return { data };
  }

  /**
   * DELETE /api/v1/admin/faq/items/:id
   * Archive or delete an FAQ item.
   */
  @Delete('items/:id')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.OK)
  async deleteItem(@Param('id') id: string, @Req() req: any) {
    const staffId = req.user?.id;
    const data = await this.faqService.deleteItem(id, staffId);
    return { data };
  }

  /**
   * POST /api/v1/admin/faq/reorder
   * Reorder FAQ items by ordered ID sequence.
   */
  @Post('reorder')
  @RequirePermissions('content.edit')
  @HttpCode(HttpStatus.OK)
  async reorderItems(@Body() body: ReorderFaqItemsDto, @Req() req: any) {
    const staffId = req.user?.id;
    const data = await this.faqService.reorderItems(body.orderedItemIds, staffId);
    return { data };
  }
}

@Controller('content/faq')
export class FaqPublicController {
  constructor(private readonly faqService: FaqManagementService) {}

  /**
   * GET /api/v1/content/faq
   * Public customer-facing FAQ listing with search and category filtering.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getPublicFaqs(
    @Query('locale') locale?: 'en' | 'bn',
    @Query('categoryId') categoryId?: string,
    @Query('categorySlug') categorySlug?: string,
    @Query('productId') productId?: string,
    @Query('search') search?: string,
  ) {
    const data = await this.faqService.getPublicFaqs({
      locale,
      categoryId,
      categorySlug,
      productId,
      search,
    });
    return { data };
  }
}

