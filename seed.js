require("dotenv").config();
const mongoose = require("mongoose");
const Product = require("./models/Product");
const { getRedisClient, closeRedisClient } = require("./config/redis");

async function seed() {
  const mongoUri = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/flashsale?replicaSet=rs0";
  await mongoose.connect(mongoUri);
  const redis = getRedisClient();

  const initialStock = Number(process.env.SEED_STOCK || 25);
  let product = await Product.findOne({ name: "Nothing Phone (3) — Flash Drop" });
  if (!product) {
    product = await Product.create({
      name: "Nothing Phone (3) — Flash Drop",
      description: "Limited-edition flagship flash sale drop powered by Redis Lua + BullMQ + MongoDB transactions.",
      price: 59999,
      flashPrice: 34999,
      initialStock,
      stock: initialStock,
      startTime: new Date(),
      endTime: new Date(Date.now() + 24 * 60 * 60 * 1000),
      isActive: true,
    });
  } else {
    product.initialStock = initialStock;
    product.stock = initialStock;
    product.isActive = true;
    await product.save();
  }

  // Targeted key update ONLY — never FLUSHALL.
  const id = String(product._id);
  await redis
    .multi()
    .set(`product:${id}:stock`, String(initialStock))
    .del(`product:${id}:sold_out`)
    .del(`product:${id}:details`)
    .exec();

  console.log(`Seeded product ${id} with stock=${initialStock}`);
  await closeRedisClient();
  await mongoose.disconnect();
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
