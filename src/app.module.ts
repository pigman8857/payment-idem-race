import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ProductsModule } from './products/products.module';
import { OrdersModule } from './orders/orders.module';
import { CheckoutModule } from './checkout/checkout.module';
import { PaymentsModule } from './payments/payments.module';

const MONGO_URL =
  process.env.MONGO_URL ??
  'mongodb://localhost:27017/payment_idem_race?replicaSet=rs0&directConnection=true';

@Module({
  imports: [
    MongooseModule.forRoot(MONGO_URL),
    ProductsModule,
    OrdersModule,
    PaymentsModule,
    CheckoutModule,
  ],
})
export class AppModule {}
