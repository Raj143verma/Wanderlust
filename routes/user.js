const express = require('express');
const router = express.Router();
const wrapAsync = require('../utils/wrapAsync.js');
const passport = require("passport");
const { saveRedirectUrl } = require('../middleware.js');
const userController = require('../controllers/user.js');
const rateLimit = require("express-rate-limit");

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 100, // Limit each IP to 100 requests per 15-minute window
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: "Too many authentication attempts from this IP. Please try again after 15 minutes."
});

router.route("/signup")
.get(userController.renderSignupForm)
.post(authLimiter, wrapAsync(userController.signup));

router.route("/login")
.get(userController.renderLoginForm)
.post(authLimiter, saveRedirectUrl, 
    passport.authenticate("local",
     { failureRedirect: "/login",
    failureFlash: true
 }), 
 userController.login
 );

router.get("/logout", userController.logout);

module.exports = router;