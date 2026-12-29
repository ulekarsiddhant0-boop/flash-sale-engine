const express = require("express");
const checkoutRateLimiter = require("../middleware/rateLimiter");
const { placeOrder, getRecentOrders } = require("../controllers/orderController");

const router = express.Router();

router.post("/orders", checkoutRateLimiter, placeOrder);
router.post("/checkout", checkoutRateLimiter, placeOrder);
router.get("/orders", getRecentOrders);

module.exports = router;
