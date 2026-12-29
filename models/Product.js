const mongoose = require("mongoose");

const productSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    price: { type: Number, required: true, min: 0 },
    flashPrice: { type: Number, required: true, min: 0 },
    initialStock: { type: Number, required: true, min: 0 },
    stock: { type: Number, required: true, min: 0 },
    startTime: { type: Date, default: () => new Date() },
    endTime: { type: Date, default: () => new Date(Date.now() + 24 * 60 * 60 * 1000) },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Product", productSchema);
