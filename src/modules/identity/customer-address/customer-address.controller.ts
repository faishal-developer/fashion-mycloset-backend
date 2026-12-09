import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  CustomerAuthGuard,
  type AuthenticatedCustomerRequest,
} from '../guards/customer-auth.guard.js';
import { CustomerAddressService } from './customer-address.service.js';
import {
  validateSavedAddressInput,
  validateSavedAddressPatchInput,
  validateAddressQueryInput,
  type SavedAddress,
} from './customer-address.dto.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import type { Page } from '../../platform/pagination/cursor.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Controller('me/addresses')
@UseGuards(CustomerAuthGuard)
export class CustomerAddressController {
  constructor(private readonly addressService: CustomerAddressService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async listAddresses(
    @Req() req: AuthenticatedCustomerRequest,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<SavedAddress>> {
    const query = validateAddressQueryInput(rawQuery);
    return this.addressService.listAddresses(req.user.id, query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createAddress(
    @Req() req: AuthenticatedCustomerRequest,
    @Body() rawBody: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<SavedAddress> {
    const input = validateSavedAddressInput(rawBody);
    const { address, etag } = await this.addressService.createAddress(
      req.user.id,
      input,
    );
    res.header('ETag', etag);
    return address;
  }

  @Patch(':addressId')
  @HttpCode(HttpStatus.OK)
  async updateAddress(
    @Req() req: AuthenticatedCustomerRequest,
    @Param('addressId') addressId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<SavedAddress> {
    if (!UUID_REGEX.test(addressId)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid addressId format, must be UUID',
        details: [
          {
            field: 'addressId',
            code: 'INVALID_FORMAT',
            message: 'Must be a valid UUID',
          },
        ],
      });
    }

    const input = validateSavedAddressPatchInput(rawBody);
    const { address, etag } = await this.addressService.updateAddress(
      req.user.id,
      addressId,
      input,
      ifMatch,
    );
    res.header('ETag', etag);
    return address;
  }

  @Delete(':addressId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteAddress(
    @Req() req: AuthenticatedCustomerRequest,
    @Param('addressId') addressId: string,
  ): Promise<void> {
    if (!UUID_REGEX.test(addressId)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid addressId format, must be UUID',
        details: [
          {
            field: 'addressId',
            code: 'INVALID_FORMAT',
            message: 'Must be a valid UUID',
          },
        ],
      });
    }

    await this.addressService.deleteAddress(req.user.id, addressId);
  }
}
