# Phase 1 — Idempotency Keys: Implementation Code

Copy each block to its destination path. No other files need to change.

---

## New files

### `src/idempotency/idempotency-key.schema.ts`

```typescript
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type IdempotencyStatus = 'in-flight' | 'completed';

@Schema({ collection: 'idempotency_keys', timestamps: true })
export class IdempotencyKey {
  @Prop({ required: true, unique: true })
  key: string;

  @Prop({ required: true })
  requestHash: string;

  @Prop({ required: true, default: 'in-flight' })
  status: IdempotencyStatus;

  @Prop()
  responseStatus?: number;

  @Prop({ type: Object })
  responseBody?: Record<string, any>;

  @Prop()
  createdAt?: Date;
}

export type IdempotencyKeyDocument = HydratedDocument<IdempotencyKey>;
export const IdempotencyKeySchema = SchemaFactory.createForClass(IdempotencyKey);

// Auto-expire records after 24 hours so the collection stays bounded.
IdempotencyKeySchema.index({ createdAt: 1 }, { expireAfterSeconds: 86400 });
```

---

### `src/idempotency/idempotency.service.ts`

```typescript
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { IdempotencyKey, IdempotencyKeyDocument } from './idempotency-key.schema';

@Injectable()
export class IdempotencyService {
  constructor(
    @InjectModel(IdempotencyKey.name)
    private readonly model: Model<IdempotencyKeyDocument>,
  ) {}

  createInFlight(key: string, requestHash: string) {
    return this.model.create({ key, requestHash, status: 'in-flight' });
  }

  findByKey(key: string) {
    return this.model.findOne({ key });
  }

  complete(key: string, responseStatus: number, responseBody: Record<string, any>) {
    return this.model.findOneAndUpdate(
      { key },
      { status: 'completed', responseStatus, responseBody },
      { new: true },
    );
  }
}
```

---

### `src/idempotency/idempotency.interceptor.ts`

```typescript
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { createHash } from 'crypto';
import { EMPTY, Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { IdempotencyService } from './idempotency.service';

function isDuplicateKeyError(e: any): boolean {
  return e?.code === 11000;
}

function hashBody(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly service: IdempotencyService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<any>> {
    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse();

    const key: string | undefined = req.headers['idempotency-key'];
    if (!key) {
      res.status(400).json({ error: 'missing_idempotency_key' });
      return EMPTY;
    }

    const requestHash = hashBody(req.body);

    try {
      await this.service.createInFlight(key, requestHash);
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;

      const record = await this.service.findByKey(key);

      if (record.requestHash !== requestHash) {
        res.status(422).json({ error: 'idempotency_key_body_mismatch' });
        return EMPTY;
      }

      if (record.status === 'in-flight') {
        res.status(409).json({ error: 'in_flight' });
        return EMPTY;
      }

      // status === 'completed' — replay the original response unchanged
      res.status(record.responseStatus).json(record.responseBody);
      return EMPTY;
    }

    // New key — let the request through and persist the response for future replays.
    return next.handle().pipe(
      tap(async (data) => {
        await this.service.complete(key, res.statusCode, data);
      }),
    );
  }
}
```

**Flow:**
```
Request arrives
  │
  ├─ No Idempotency-Key header?  → 400, done
  │
  ├─ INSERT { key, requestHash, status: 'in-flight' }
  │     │
  │     ├─ Succeeds (new key)
  │     │     └─ Pass through → CheckoutService → tap stores response → 'completed'
  │     │
  │     └─ DuplicateKeyError (key seen before)
  │           ├─ requestHash mismatch?   → 422
  │           ├─ status === 'in-flight'? → 409
  │           └─ status === 'completed'? → replay stored response
```

---

### `src/idempotency/idempotency.module.ts`

```typescript
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { IdempotencyKey, IdempotencyKeySchema } from './idempotency-key.schema';
import { IdempotencyService } from './idempotency.service';
import { IdempotencyInterceptor } from './idempotency.interceptor';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: IdempotencyKey.name, schema: IdempotencyKeySchema },
    ]),
  ],
  providers: [IdempotencyService, IdempotencyInterceptor],
  exports: [IdempotencyInterceptor],
})
export class IdempotencyModule {}
```

---

### `loadtests/phase-1-autocannon.js`

```javascript
// Phase 1 — fire 50 concurrent requests with the SAME idempotency key.
// Expected: exactly 1 paid order, stock decremented by 1, all 50 responses identical.
//
// Usage:
//   1. docker compose down && docker compose up -d
//   2. npm run seed              # prints PRODUCT_ID
//   3. npm run start:dev         # in another terminal
//   4. PRODUCT_ID=<id> node loadtests/phase-1-autocannon.js

const autocannon = require('autocannon');
const { randomUUID } = require('crypto');

const productId = process.env.PRODUCT_ID;
if (!productId) {
  console.error('Set PRODUCT_ID env var (printed by `npm run seed`).');
  process.exit(1);
}

const idempotencyKey = randomUUID();
console.log(`Idempotency-Key: ${idempotencyKey}`);
console.log('Firing 50 concurrent requests with the same key...\n');

const instance = autocannon(
  {
    url: 'http://localhost:3000/checkout',
    connections: 50,
    amount: 50,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({ productId, qty: 1 }),
  },
  (err) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
    console.log('\nPass criteria: exactly 1 paid order, stock = 9');
    console.log('\nCheck Mongo:');
    console.log(
      '  docker compose exec mongo mongosh payment_idem_race \\\n' +
      '    --eval "db.products.find({},{stock:1}).pretty()" \\\n' +
      '    --eval "print(\'paid orders:\', db.orders.countDocuments({status:\'paid\'}))" \\\n' +
      '    --eval "db.idempotency_keys.find().pretty()"',
    );
  },
);

autocannon.track(instance);
```

---

## Modified files

### `src/checkout/checkout.controller.ts`

```typescript
import { Body, Controller, Post, UseInterceptors } from '@nestjs/common';
import { CheckoutService } from './checkout.service';
import { IdempotencyInterceptor } from '../idempotency/idempotency.interceptor';

type CheckoutBody = { productId: string; qty: number };

@Controller('checkout')
export class CheckoutController {
  constructor(private readonly service: CheckoutService) {}

  // Phase 0: no Idempotency-Key header, no reservation, no atomicity.
  // Phase 1 will add an Idempotency-Key requirement here.
  @Post()
  @UseInterceptors(IdempotencyInterceptor)
  checkout(@Body() body: CheckoutBody) {
    return this.service.checkout(body.productId, body.qty);
  }
}
```

---

### `src/checkout/checkout.module.ts`

```typescript
import { Module } from '@nestjs/common';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { ProductsModule } from '../products/products.module';
import { OrdersModule } from '../orders/orders.module';
import { PaymentsModule } from '../payments/payments.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';

@Module({
  imports: [ProductsModule, OrdersModule, PaymentsModule, IdempotencyModule],
  controllers: [CheckoutController],
  providers: [CheckoutService],
})
export class CheckoutModule {}
```

---

### `package.json` — add to `"scripts"`

```json
"loadtest:phase-1": "node loadtests/phase-1-autocannon.js"
```

---

## Verification

```bash
# Start infra
docker compose up -d

# Seed (note the PRODUCT_ID printed)
npm run seed

# Start app (separate terminal)
npm run start:dev

# Sanity — missing header → 400
curl -s -X POST http://localhost:3000/checkout \
  -H 'content-type: application/json' \
  -d '{"productId":"<PRODUCT_ID>","qty":1}'
# expected: {"error":"missing_idempotency_key"}

# Load test
PRODUCT_ID=<PRODUCT_ID> node loadtests/phase-1-autocannon.js

# Check Mongo
docker compose exec mongo mongosh payment_idem_race \
  --eval "db.products.find({},{stock:1}).pretty()" \
  --eval "print('paid orders:', db.orders.countDocuments({status:'paid'}))" \
  --eval "db.idempotency_keys.find().pretty()"
```

**Pass criteria:**
- `paid orders: 1`
- `stock: 9`
- 1 document in `idempotency_keys` with `status: "completed"`
- All 50 responses share the same `orderId`
