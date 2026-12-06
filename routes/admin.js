const express = require("express");
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const { isAdmin } = require("../middleware.js");
const adminController = require("../controllers/admin.js");

/**
 * GET /admin/dashboard
 * Protected Platform Administration Dashboard.
 * Strictly restricted to authenticated administrators.
 */
router.get("/dashboard", isAdmin, wrapAsync(adminController.dashboard));

module.exports = router;
