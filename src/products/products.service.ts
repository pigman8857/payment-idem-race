import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Product, ProductDocument } from './product.schema';

@Injectable()
export class ProductsService {
  constructor(@InjectModel(Product.name) private readonly model: Model<ProductDocument>) {}

  async findById(id: string) {
    const p = await this.model.findById(id);
    if (!p) throw new NotFoundException('product not found');
    return p;
  }

  // Phase 0: deliberately naive read-modify-write. Two concurrent callers will
  // both load stock=N, both compute N-1, both save N-1. Oversell guaranteed.
  // Phase 2 replaces this with an atomic conditional update.
  async naiveDecrementStock(id: string, qty: number) {
    const product = await this.model.findById(id);
    if (!product) throw new NotFoundException('product not found');
    if (product.stock < qty) {
      throw new Error('insufficient stock');
    }
    product.stock -= qty;
    await product.save();
    return product;
  }
}
