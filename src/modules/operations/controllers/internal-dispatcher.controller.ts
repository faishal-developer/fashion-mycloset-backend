import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { MachineHmacGuard } from '../security/machine-hmac.guard.js';
import { OutboxDispatcherService } from '../outbox/outbox-dispatcher.service.js';
import { DispatcherTickDto } from './dto/dispatcher-tick.dto.js';

@Controller('internal/dispatcher')
@UseGuards(MachineHmacGuard)
export class InternalDispatcherController {
  constructor(private readonly dispatcherService: OutboxDispatcherService) {}

  /**
   * Internal dispatcher tick endpoint (API Spec § 14.3: POST /internal/dispatcher/tick).
   * Authenticated via Machine HMAC. Triggers an asynchronous batch dispatch cycle.
   * Returns HTTP 202 Accepted.
   */
  @Post('tick')
  @HttpCode(HttpStatus.ACCEPTED)
  triggerTick(@Body() _body: DispatcherTickDto): { accepted: true } {
    this.dispatcherService.wakeUp();
    return { accepted: true };
  }
}
