const express = require('express');
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const Listing = require("../models/listing.js");
const { isLoggedIn, isOwner,validateListing } = require("../middleware.js");
const listingController = require("../controllers/listings.js");
const Booking = require("../models/booking.js");
const { getHostForListing } = require("../utils/hostAccountHelper.js");
const multer  = require('multer');
const { storage } = require("../cloudConfig.js");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const upload = multer({ storage: storage });  

const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 100, // Limit each IP to 100 payment operations per 15-minute window
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, message: "Too many payment requests from this IP. Please try again after 15 minutes." }
});

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

function escapeRegex(text) {
  if (typeof text !== "string") {
    return "";
  }
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
}

router.get('/api/listings', async (req, res) => {
  try {
    const rawQuery = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rawCategory = typeof req.query.category === "string" ? req.query.category.trim() : "";

    const conditions = [];

    if (rawQuery.length > 0) {
      const escaped = escapeRegex(rawQuery);
      const searchRegex = new RegExp(escaped, "i");
      conditions.push({
        $or: [
          { title: searchRegex },
          { location: searchRegex },
          { country: searchRegex },
          { category: searchRegex },
          { description: searchRegex }
        ]
      });
    }

    if (rawCategory.length > 0 && rawCategory !== 'all') {
      conditions.push({ category: rawCategory });
    }

    const filter = conditions.length > 0 ? { $and: conditions } : {};

    const listings = await Listing.find(filter).populate('owner');
    
    res.json({
      success: true,
      count: listings.length,
      data: listings
    });
  } catch (error) {
    res.status(500).json({ success: false, error: "Failed to retrieve listings." });
  }
});

router
.route("/")
.get(wrapAsync(listingController.index))
.post(
  isLoggedIn,
  upload.single('listing[image]'),
  (req, res, next) => {
    if (!req.body.listing) req.body.listing = {};
    if (req.file) {
      req.body.listing.image = {
        url: req.file.path,
        filename: req.file.filename,
      };
    }
    next();
  },
  validateListing,
  wrapAsync(listingController.createListing)
);


//New Route
  router.get("/new", isLoggedIn, listingController.renderNewForm);



router
.route("/:id")
.get(wrapAsync(listingController.showListing))
 .put(
   isLoggedIn,
   isOwner,
   upload.single('listing[image]'),
   wrapAsync(async (req, res, next) => {
     if (!req.body.listing) req.body.listing = {};
     if (req.file) {
       req.body.listing.image = {
         url: req.file.path,
         filename: req.file.filename,
       };
     } else {
       let listing = await Listing.findById(req.params.id);
       if (listing) req.body.listing.image = listing.image;
     }
     next();
   }),
   validateListing,
   wrapAsync(listingController.updateListing)
 )
.delete(isLoggedIn,isOwner, wrapAsync(listingController.deleteListing));


   //Edit Route
   router.get("/:id/edit", isLoggedIn,isOwner, wrapAsync(listingController.renderEditForm));

// Create Razorpay order
router.post("/:id/create-order", isLoggedIn, paymentLimiter, wrapAsync(async (req, res) => {
    try {
        console.log("POST /:id/create-order called", { params: req.params, body: req.body });
        const { id } = req.params;
        const listing = await Listing.findById(id);

        console.log("create-order listingId:", id);
        if (!listing) {
            req.flash("error", "Listing not found");
            return res.status(404).json({ success: false, message: "Listing not found" });
        }

        const { checkIn, checkOut, guests } = req.body;

        if (!checkIn || !checkOut) {
            req.flash("error", "Please provide valid dates.");
            return res.status(400).json({ success: false, message: "Please provide valid dates." });
        }

    const newCheckIn = new Date(checkIn);
    const newCheckOut = new Date(checkOut);

    if (newCheckOut <= newCheckIn) {
        req.flash("error", "Check-out date must be after check-in date.");
        return res.status(400).json({ success: false, message: "Check-out date must be after check-in date." });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const checkInNormalized = new Date(newCheckIn);
    checkInNormalized.setHours(0, 0, 0, 0);
    const checkOutNormalized = new Date(newCheckOut);
    checkOutNormalized.setHours(0, 0, 0, 0);

    if (checkInNormalized < today || checkOutNormalized < today) {
        req.flash("error", "Past date booking is not allowed.");
        return res.status(400).json({ success: false, message: "Past date booking is not allowed." });
    }

    const overlappingBooking = await Booking.findOne({
        listing: listing._id,
        bookingStatus: "confirmed",
        $and: [
            { checkIn: { $lt: newCheckOut } },
            { checkOut: { $gt: newCheckIn } }
        ]
    });

    if (overlappingBooking) {
        req.flash("error", "This listing is already booked for the selected dates.");
        return res.status(400).json({ success: false, message: "This listing is already booked for the selected dates." });
    }

    const diffTime = newCheckOut - newCheckIn;
    const nights = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    const totalPrice = listing.price * nights;

    console.log("create-order total amount details", { pricePerNight: listing.price, nights, totalPrice });

    const options = {
        amount: totalPrice * 100,
        currency: "INR",
        receipt: `bk_${Date.now()}`,
        notes: {
            listingId: id,
            checkIn,
            checkOut,
            guests: guests || "1"
        }
    };

    const order = await razorpay.orders.create(options);
    console.log("razorpay order response", order);

    res.json({
        success: true,
        order,
        bookingDetails: {
            listingId: id,
            checkIn,
            checkOut,
            guests: guests || "1",
            amount: totalPrice
        }
    });
    } catch (error) {
        console.error("create-order exception", error);
        throw error;
    }
}));

// Verify Razorpay payment
router.post("/:id/verify-payment", isLoggedIn, paymentLimiter, wrapAsync(async (req, res) => {
    try {
        console.log("POST /:id/verify-payment called", { params: req.params, body: req.body });
        const { id } = req.params;
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, bookingDetails } = req.body;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !bookingDetails) {
            req.flash("error", "Payment verification failed.");
            return res.status(400).json({ success: false, message: "Payment verification failed." });
        }

        // 1. Idempotency Check: Prevent duplicate bookings or duplicate Route transfers
        const existingPaymentBooking = await Booking.findOne({
            $or: [
                { razorpay_payment_id: razorpay_payment_id },
                { razorpay_order_id: razorpay_order_id }
            ]
        });
        if (existingPaymentBooking) {
            console.log("Payment already verified and processed for booking:", existingPaymentBooking._id);
            return res.json({
                success: true,
                message: "Payment already verified and booking confirmed.",
                bookingId: existingPaymentBooking._id
            });
        }

        // 2. Cryptographic HMAC Signature Verification
        const generatedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest("hex");

        const isAuthentic = generatedSignature === razorpay_signature;
        console.log("signature verification result", { generatedSignature, razorpay_signature, isAuthentic });

        if (!isAuthentic) {
            req.flash("error", "Payment verification failed.");
            return res.status(400).json({ success: false, message: "Payment verification failed." });
        }

        // 3. Cross-Listing Order Validation
        try {
            const rzpOrder = await razorpay.orders.fetch(razorpay_order_id);
            if (rzpOrder && rzpOrder.notes && rzpOrder.notes.listingId) {
                if (rzpOrder.notes.listingId.toString() !== id.toString()) {
                    console.error("Cross-listing order mismatch detected:", {
                        orderListingId: rzpOrder.notes.listingId,
                        currentListingId: id
                    });
                    req.flash("error", "Security violation: Razorpay order does not belong to this listing.");
                    return res.status(400).json({ success: false, message: "Security violation: Razorpay order does not belong to this listing." });
                }
            }
        } catch (orderFetchErr) {
            console.warn("Razorpay order fetch for listing validation warning:", orderFetchErr.message || orderFetchErr);
        }

        // 4. Fetch Listing and populate owner
        const listing = await Listing.findById(id).populate("owner");
        if (!listing) {
            req.flash("error", "Listing not found");
            return res.status(404).json({ success: false, message: "Listing not found" });
        }

        const newCheckIn = new Date(bookingDetails.checkIn);
        const newCheckOut = new Date(bookingDetails.checkOut);

        // 5. Overlap Check & Payment/Date Race Condition Auto-Refund Protection
        const overlappingBooking = await Booking.findOne({
            listing: listing._id,
            bookingStatus: "confirmed",
            $and: [
                { checkIn: { $lt: newCheckOut } },
                { checkOut: { $gt: newCheckIn } }
            ]
        });

        if (overlappingBooking) {
            console.warn("Booking collision detected: requested dates already booked. Initiating automatic refund.", {
                paymentId: razorpay_payment_id,
                listingId: listing._id,
                checkIn: newCheckIn,
                checkOut: newCheckOut
            });

            let autoRefundSuccess = false;
            let autoRefundError = null;
            try {
                const diffTime = newCheckOut - newCheckIn;
                const nights = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
                const refundPrice = listing.price * nights;
                const refundAmountInPaise = Math.round(refundPrice * 100);

                const refundResult = await razorpay.payments.refund(razorpay_payment_id, {
                    amount: refundAmountInPaise,
                    notes: {
                        listingId: listing._id.toString(),
                        reason: "date_unavailable_auto_refund"
                    }
                });
                console.log("Automatic refund processed successfully due to collision:", refundResult);
                autoRefundSuccess = true;
            } catch (refundErr) {
                console.error("Automatic refund failed during date collision:", refundErr.message || refundErr);
                autoRefundError = refundErr.message || "Automatic refund failed";
            }

            req.flash("error", autoRefundSuccess 
                ? "These dates were just booked by another user. Your payment has been automatically refunded."
                : "These dates were just booked by another user. Please contact support to process your refund.");

            return res.status(409).json({
                success: false,
                message: autoRefundSuccess
                    ? "Selected dates became unavailable. Your payment has been automatically refunded."
                    : "Selected dates became unavailable. Automatic refund failed; our support team will process it.",
                refunded: autoRefundSuccess,
                error: autoRefundError
            });
        }

        // 5. Server-Side Price, Commission & Host Payout Calculation
        const diffTime = newCheckOut - newCheckIn;
        const nights = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        const verifiedTotalPrice = listing.price * nights;

        const commissionPercent = Number(process.env.PLATFORM_COMMISSION_PERCENT || 0);
        const validCommissionPercent = Math.min(Math.max(commissionPercent, 0), 100);
        const platformCommission = Math.round((verifiedTotalPrice * validCommissionPercent / 100) * 100) / 100;
        const hostPayout = Math.round((verifiedTotalPrice - platformCommission) * 100) / 100;

        // 6. Server-Side Host Resolution
        const hostInfo = await getHostForListing(listing);
        const hostId = (hostInfo && hostInfo.success && hostInfo.hostId) ? hostInfo.hostId : (listing.owner?._id || listing.owner);

        let razorpay_transfer_id = null;
        let transferStatus = "pending";
        let transferProcessedAt = null;
        let transferFailedAt = null;
        let transferFailureReason = null;
        let payoutReconciliationStatus = "matched";

        // 7. Route Transfer Execution if host has an active linked account
        if (hostInfo && hostInfo.isHostReadyForRoute && hostPayout > 0) {
            const hostPayoutInPaise = Math.round(hostPayout * 100);
            try {
                console.log("Executing Razorpay Route transfer:", {
                    paymentId: razorpay_payment_id,
                    account: hostInfo.razorpay_account_id,
                    amountInPaise: hostPayoutInPaise
                });

                const transferResponse = await razorpay.payments.transfer(razorpay_payment_id, {
                    transfers: [
                        {
                            account: hostInfo.razorpay_account_id,
                            amount: hostPayoutInPaise,
                            currency: "INR",
                            notes: {
                                listingId: listing._id.toString(),
                                bookingRef: `bk_${razorpay_order_id}`
                            },
                            on_hold: 0
                        }
                    ]
                });

                console.log("Razorpay Route transfer response:", transferResponse);

                if (transferResponse && transferResponse.items && transferResponse.items.length > 0) {
                    razorpay_transfer_id = transferResponse.items[0].id;
                    transferStatus = "processed";
                    transferProcessedAt = new Date();
                    payoutReconciliationStatus = "matched";
                } else if (transferResponse && transferResponse.id) {
                    razorpay_transfer_id = transferResponse.id;
                    transferStatus = "processed";
                    transferProcessedAt = new Date();
                    payoutReconciliationStatus = "matched";
                } else {
                    transferStatus = "processed";
                    transferProcessedAt = new Date();
                    payoutReconciliationStatus = "matched";
                }
            } catch (transferError) {
                console.error("Razorpay Route transfer failed:", transferError.message || transferError);
                transferStatus = "failed";
                transferFailedAt = new Date();
                transferFailureReason = transferError.message || "Razorpay Route transfer failed";
                payoutReconciliationStatus = "flagged";
            }
        } else {
            console.log("Host Route transfer skipped (host not onboarded or payout is 0). Funds retained in platform account.", {
                hostId,
                razorpay_account_id: hostInfo?.razorpay_account_id,
                hostOnboardingStatus: hostInfo?.hostOnboardingStatus
            });
            razorpay_transfer_id = null;
            transferStatus = "pending";
            payoutReconciliationStatus = "matched";
        }

        // 8. Persist Booking Document with full financial breakdown
        const bookingData = {
            user: req.user._id,
            listing: listing._id,
            host: hostId,
            checkIn: newCheckIn,
            checkOut: newCheckOut,
            guests: Number(bookingDetails.guests) || 1,
            totalPrice: verifiedTotalPrice || Number(bookingDetails.amount),
            platformCommission: platformCommission,
            hostPayout: hostPayout,
            razorpay_order_id: razorpay_order_id,
            razorpay_payment_id: razorpay_payment_id,
            razorpay_transfer_id: razorpay_transfer_id,
            transferProcessedAt: transferProcessedAt,
            transferFailedAt: transferFailedAt,
            transferFailureReason: transferFailureReason,
            payoutReconciliationStatus: payoutReconciliationStatus,
            paymentStatus: "completed",
            transferStatus: transferStatus,
            bookingStatus: "confirmed"
        };

        const newBooking = new Booking(bookingData);
        await newBooking.save();
        req.flash("success", "Booking successful!");

        res.json({
            success: true,
            message: "Payment verified and booking confirmed."
        });
    } catch (error) {
        console.error("verify-payment exception", error);
        throw error;
    }
}));

// Checkout Route
router.get("/:id/checkout", isLoggedIn, wrapAsync(async (req, res) => {
    let { id } = req.params;
    let listing = await Listing.findById(id).populate("owner");
    if (!listing) {
        req.flash("error", "Listing not found");
        return res.redirect("/listings");
    }

    let { checkIn, checkOut, guests } = req.query;
    
    if (!checkIn || !checkOut) {
        req.flash("error", "Please provide valid dates.");
        return res.redirect(`/listings/${id}`);
    }

    let newCheckIn = new Date(checkIn);
    let newCheckOut = new Date(checkOut);

    if (newCheckOut <= newCheckIn) {
        req.flash("error", "Check-out date must be after check-in date.");
        return res.redirect(`/listings/${id}`);
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Normalize input dates for past date check
    const checkInNormalized = new Date(newCheckIn);
    checkInNormalized.setHours(0, 0, 0, 0);
    const checkOutNormalized = new Date(newCheckOut);
    checkOutNormalized.setHours(0, 0, 0, 0);

    if (checkInNormalized < today || checkOutNormalized < today) {
        req.flash("error", "Past date booking is not allowed.");
        return res.redirect(`/listings/${id}`);
    }

    // Overlapping booking logic
    const overlappingBooking = await Booking.findOne({
        listing: listing._id,
        bookingStatus: "confirmed",
        $and: [
            { checkIn: { $lt: newCheckOut } },
            { checkOut: { $gt: newCheckIn } }
        ]
    });

    if (overlappingBooking) {
        req.flash("error", "This listing is already booked for the selected dates.");
        return res.redirect(`/listings/${id}`);
    }

    let diffTime = Math.abs(newCheckOut - newCheckIn);
    let nights = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    let totalPrice = listing.price * nights;

    res.render("listings/checkout.ejs", { 
        listing, 
        checkIn: newCheckIn.toDateString(), 
        checkOut: newCheckOut.toDateString(), 
        guests, 
        nights, 
        totalPrice,
        checkInRaw: checkIn,
        checkOutRaw: checkOut,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID
    });
}));

// Create Booking (Deprecated Direct Route - Enforces checkout payment verification)
router.post("/:id/book", isLoggedIn, wrapAsync(async (req, res) => {
    let { id } = req.params;
    let { checkIn, checkOut, guests } = req.body;
    req.flash("error", "Direct booking without payment verification is disabled. Please complete checkout.");
    const queryParams = new URLSearchParams({
        ...(checkIn ? { checkIn } : {}),
        ...(checkOut ? { checkOut } : {}),
        ...(guests ? { guests } : {})
    }).toString();
    res.redirect(`/listings/${id}/checkout${queryParams ? `?${queryParams}` : ''}`);
}));

// Cancel Booking, Process Refund, and Reverse Host Route Transfer
router.delete("/:id/book", isLoggedIn, wrapAsync(async (req, res) => {
    let { id } = req.params;

    // 1. Authorization & Idempotency: Find active confirmed booking owned by current user
    const booking = await Booking.findOne({
        user: req.user._id,
        listing: id,
        bookingStatus: "confirmed"
    });

    if (!booking) {
        req.flash("error", "No active confirmed booking found to cancel.");
        return res.redirect(`/listings/${id}`);
    }

    console.log("Cancelling booking:", {
        bookingId: booking._id,
        userId: req.user._id,
        listingId: id,
        paymentStatus: booking.paymentStatus,
        transferStatus: booking.transferStatus,
        totalPrice: booking.totalPrice,
        razorpay_payment_id: booking.razorpay_payment_id,
        razorpay_transfer_id: booking.razorpay_transfer_id
    });

    let refundSuccess = false;

    // 2. Case B: Host transfer WAS processed -> Reverse transfer first
    if (booking.paymentStatus === "completed" && booking.transferStatus === "processed" && booking.razorpay_transfer_id) {
        try {
            console.log("Initiating Razorpay Route transfer reversal for transferId:", booking.razorpay_transfer_id);
            const reversalResponse = await razorpay.transfers.reverse(booking.razorpay_transfer_id);
            console.log("Razorpay transfer reversal response:", reversalResponse);
            booking.transferStatus = "reversed";
            if (reversalResponse && reversalResponse.id) {
                booking.razorpay_reversal_id = reversalResponse.id;
            }
            booking.reversalProcessedAt = new Date();
        } catch (reversalError) {
            console.error("Razorpay transfer reversal error:", reversalError.message || reversalError);
            // Transfer status remains 'processed' to allow operational retry/reconciliation
        }
    }

    // 3. Process Customer Refund if payment was captured
    if (booking.paymentStatus === "completed" && booking.razorpay_payment_id && booking.totalPrice > 0) {
        try {
            const refundAmountInPaise = Math.round(booking.totalPrice * 100);
            console.log("Initiating Razorpay payment refund for paymentId:", {
                paymentId: booking.razorpay_payment_id,
                amountInPaise: refundAmountInPaise
            });

            const refundResponse = await razorpay.payments.refund(booking.razorpay_payment_id, {
                amount: refundAmountInPaise,
                notes: {
                    bookingId: booking._id.toString(),
                    listingId: id,
                    reason: "customer_cancellation"
                }
            });

            console.log("Razorpay payment refund response:", refundResponse);
            booking.paymentStatus = "refunded";
            booking.refundedAt = new Date();
            refundSuccess = true;
        } catch (refundError) {
            console.error("Razorpay payment refund error:", refundError.message || refundError);
            // Payment status remains 'completed' if refund API call failed
        }
    }

    // 4. Update Booking Status to Cancelled & Save Audit Record
    booking.bookingStatus = "cancelled";
    await booking.save();


    if (booking.paymentStatus === "refunded") {
        req.flash("success", "Booking cancelled and refund processed successfully!");
    } else if (booking.paymentStatus === "completed" && !refundSuccess) {
        req.flash("error", "Booking cancelled, but automatic refund failed. Our support team will process it.");
    } else {
        req.flash("success", "Booking cancelled successfully!");
    }

    res.redirect(`/listings/${id}`);
}));

module.exports = router;