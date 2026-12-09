import { Controller, Post, Body, Get } from '@nestjs/common';
import { DtoSchema } from '../../src/modules/platform/validation/validation.pipe.js';
import {
  validateMoney,
  validateSignedMoney,
  validateUnitCost,
  validateCanonicalUuid,
  validateCurrency,
  validateDhakaDate,
  validateQuantity,
} from '../../src/modules/platform/validation/rules.js';

@DtoSchema({
  fields: {
    id: { required: true, validator: validateCanonicalUuid() },
    amountMinor: { required: true, validator: validateMoney() },
    signedDelta: { required: false, validator: validateSignedMoney() },
    unitCost: { required: false, validator: validateUnitCost() },
    currency: { required: true, validator: validateCurrency() },
    date: { required: false, validator: validateDhakaDate() },
    quantity: { required: false, validator: validateQuantity(1, 100) },
  },
})
export class TestValidationDto {
  id!: string;
  amountMinor!: string;
  signedDelta?: string;
  unitCost?: string;
  currency!: string;
  date?: string;
  quantity?: number;
}

@Controller('test-validation')
export class TestValidationController {
  @Post()
  validate(@Body() dto: TestValidationDto): {
    success: boolean;
    data: TestValidationDto;
  } {
    return { success: true, data: dto };
  }

  @Get('crash')
  crash(): void {
    throw new Error('Database password was supersecret123 and leaked stack');
  }
}
