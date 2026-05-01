import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';

export type ChargeResult = { paymentId: string; status: 'succeeded' | 'failed' };

@Injectable()
export class PaymentsService {
  // Fake provider. Real Stripe-style integration arrives in Phase 3 (intent +
  // webhook). For now, a synchronous "charge" with simulated latency so we can
  // see the race condition window between stock check and stock write.
  async charge(amountCents: number): Promise<ChargeResult> {
    await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
    const succeeded = Math.random() < 0.95;
    return {
      paymentId: randomUUID(),
      status: succeeded ? 'succeeded' : 'failed',
    };
  }
}
