import { DtoSchema } from '../../../platform/validation/validation.pipe.js';

@DtoSchema({
  fields: {
    tickId: {
      required: true,
      validator: (val: unknown) => ({
        valid: typeof val === 'string' && val.trim().length > 0,
        code: 'INVALID_VALUE',
        message: 'Field "tickId" must be a non-empty string.',
      }),
    },
    issuedAt: {
      required: true,
      validator: (val: unknown) => ({
        valid: typeof val === 'string' && val.trim().length > 0,
        code: 'INVALID_VALUE',
        message: 'Field "issuedAt" must be a non-empty string.',
      }),
    },
  },
})
export class DispatcherTickDto {
  tickId!: string;
  issuedAt!: string;
}
