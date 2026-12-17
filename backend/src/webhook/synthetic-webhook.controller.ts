import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiExcludeEndpoint, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipRateLimit } from '../common/rate-limit/rate-limit.decorator';
import {
  SyntheticWebhookCheckService,
  SyntheticWebhookStatus,
} from './synthetic-webhook-check.service';

/** Standing test endpoint and result of the synthetic webhook delivery check (#1105). */
@ApiTags('Monitoring')
@Controller({ path: 'synthetic/webhook-delivery', version: VERSION_NEUTRAL })
export class SyntheticWebhookController {
  constructor(private readonly check: SyntheticWebhookCheckService) {}

  @Get()
  @SkipRateLimit()
  @ApiOperation({
    summary: 'Synthetic webhook delivery status',
    description:
      'Result of the latest end-to-end webhook delivery check. Returns 503 when the last ' +
      'synthetic event was not delivered, or when checks have stopped running.',
  })
  @ApiResponse({ status: 200, description: 'Delivery works, or the check is disabled or pending' })
  @ApiResponse({ status: 503, description: 'Webhook delivery is broken or no longer checked' })
  getStatus(): SyntheticWebhookStatus {
    const result = this.check.getStatus();
    if (result.status === 'failing' || result.status === 'stale') {
      throw new ServiceUnavailableException(result);
    }
    return result;
  }

  @Post('receiver')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiExcludeEndpoint()
  async receive(
    @Body() body: unknown,
    @Headers('x-trustflow-signature') signature?: string,
  ): Promise<void> {
    if (!(await this.check.receive(body, signature))) {
      throw new UnauthorizedException('Invalid synthetic webhook signature');
    }
  }
}
