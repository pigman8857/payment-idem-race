import { connect, model } from 'mongoose';
import { ProductSchema } from './products/product.schema';

async function seed() {
  const url =
    process.env.MONGO_URL ??
    'mongodb://localhost:27017/payment_idem_race?replicaSet=rs0&directConnection=true';
  const conn = await connect(url);
  const Product = model('Product', ProductSchema);

  await Product.deleteMany({});
  const p = await Product.create({ name: 'Limited Widget', priceCents: 1000, stock: 10 });

  console.log('Seeded product:');
  console.log('  id:    ', p.id);
  console.log('  stock: ', p.stock);
  console.log('');
  console.log('Run a load test with:');
  console.log(`  PRODUCT_ID=${p.id} node loadtests/phase-0-autocannon.js`);
  console.log(`  PRODUCT_ID=${p.id} k6 run loadtests/phase-0.k6.js`);

  await conn.disconnect();
}

seed().catch((e) => {
  console.error(e);
  process.exit(1);
});
