const mongoose = require("mongoose");

const orderSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, unique: true, index: true },
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
      index: true,
    },
    buyerId: { type: String, default: "anonymous", index: true },
    idempotencyKey: { type: String, required: true, unique: true, index: true },
    quantity: { type: Number, required: true, min: 1, max: 5, default: 1 },
    unitPrice: { type: Number, required: true, min: 0, default: 0 },
    status: {
      type: String,
      enum: ["QUEUED", "PROCESSING", "CONFIRMED", "FAILED"],
      default: "CONFIRMED",
      index: true,
    },
    failureReason: { type: String, default: null },
    latencyMs: { type: Number, default: 0 },
  },
  { timestamps: true }
);

orderSchema.index({ productId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("Order", orderSchema);
