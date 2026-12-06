const express = require("express");
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const { isLoggedIn } = require("../middleware.js");
const bookingController = require("../controllers/booking.js");

/**
 * GET /bookings
 * Customer Trips & Bookings Portal.
 * Requires authenticated session.
 */
router.get("/", isLoggedIn, wrapAsync(bookingController.myBookings));

module.exports = router;
