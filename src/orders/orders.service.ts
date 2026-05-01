import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Order, OrderDocument } from './order.schema';

@Injectable()
export class OrdersService {
  constructor(@InjectModel(Order.name) private readonly model: Model<OrderDocument>) {}

  create(input: { productId: string; qty: number; amountCents: number }) {
    return this.model.create(input);
  }

  markPaid(id: string, paymentId: string) {
    return this.model.findByIdAndUpdate(id, { status: 'paid', paymentId }, { new: true });
  }

  markFailed(id: string) {
    return this.model.findByIdAndUpdate(id, { status: 'failed' }, { new: true });
  }
}
