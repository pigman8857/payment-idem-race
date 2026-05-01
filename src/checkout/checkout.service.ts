import { Injectable } from '@nestjs/common';
import { ProductsService } from '../products/products.service';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';

@Injectable()
export class CheckoutService {
  constructor(
    private readonly products: ProductsService,
    private readonly orders: OrdersService,
    private readonly payments: PaymentsService,
  ) {}

  // Phase 0 — the broken flow we will dismantle and rebuild.
  //   1. read stock
  //   2. charge payment (slow — opens the race window)
  //   3. decrement stock
  // Under load: many requests pass step 1 with the same value, all charge,
  // all decrement, stock goes negative, customers get charged for nothing.
  async checkout(productId: string, qty: number) {
    const product = await this.products.findById(productId);
    if (product.stock < qty) {
      return { error: 'out_of_stock' };
    }

    const amountCents = product.priceCents * qty;
    const order = await this.orders.create({ productId, qty, amountCents });

    const charge = await this.payments.charge(amountCents);
    if (charge.status !== 'succeeded') {
      await this.orders.markFailed(order.id);
      return { orderId: order.id, status: 'failed' };
    }

    await this.products.naiveDecrementStock(productId, qty);
    await this.orders.markPaid(order.id, charge.paymentId);

    return { orderId: order.id, paymentId: charge.paymentId, status: 'paid' };
  }
}
