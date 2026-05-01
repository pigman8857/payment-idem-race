import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type OrderStatus = 'pending' | 'paid' | 'failed';

@Schema({ collection: 'orders', timestamps: true })
export class Order {
  @Prop({ required: true })
  productId: string;

  @Prop({ required: true })
  qty: number;

  @Prop({ required: true })
  amountCents: number;

  @Prop({ required: true, default: 'pending' })
  status: OrderStatus;

  @Prop()
  paymentId?: string;
}

export type OrderDocument = HydratedDocument<Order>;
export const OrderSchema = SchemaFactory.createForClass(Order);
