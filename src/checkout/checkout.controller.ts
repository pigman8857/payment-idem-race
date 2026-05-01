import { Body, Controller, Post } from '@nestjs/common';
import { CheckoutService } from './checkout.service';

type CheckoutBody = { productId: string; qty: number };

@Controller('checkout')
export class CheckoutController {
  constructor(private readonly service: CheckoutService) {}

  // Phase 0: no Idempotency-Key header, no reservation, no atomicity.
  // Phase 1 will add an Idempotency-Key requirement here.
  @Post()
  checkout(@Body() body: CheckoutBody) {
    return this.service.checkout(body.productId, body.qty);
  }
}
