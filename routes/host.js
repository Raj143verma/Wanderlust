const express = require("express");
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const { isLoggedIn } = require("../middleware.js");
const hostController = require("../controllers/host.js");

/**
 * GET /host/dashboard
 * Protected Host Earnings & Settlement Dashboard.
 * Access restricted to authenticated users.
 */
router.get("/dashboard", isLoggedIn, wrapAsync(hostController.dashboard));

/**
 * POST /host/onboarding
 * Links or updates the authenticated host's Razorpay Route Linked Account ID.
 */
router.post("/onboarding", isLoggedIn, wrapAsync(hostController.onboardHost));

/**
 * POST /host/payouts/:bookingId/reconcile
 * Protected Host Payout Reconciliation endpoint for a specific booking.
 */
router.post("/payouts/:bookingId/reconcile", isLoggedIn, wrapAsync(hostController.reconcilePayout));

/**
 * POST /host/payouts/process-pending
 * Protected Host Payout Batch Reconciliation endpoint for pending/failed records.
 */
router.post("/payouts/process-pending", isLoggedIn, wrapAsync(hostController.processPendingPayouts));

module.exports = router;

