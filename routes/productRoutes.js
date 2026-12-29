const express = require("express");
const { getProductDetails, getPrimaryProduct } = require("../controllers/orderController");

const router = express.Router();

router.get("/primary", getPrimaryProduct);
router.get("/:id", getProductDetails);

module.exports = router;
