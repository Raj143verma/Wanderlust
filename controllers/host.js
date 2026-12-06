const mongoose = require("mongoose");
const Razorpay = require("razorpay");
const Listing = require("../models/listing.js");
const Booking = require("../models/booking.js");
const User = require("../models/user.js");
const { linkHostRazorpayAccount } = require("../utils/hostAccountHelper.js");
const {
    reconcileBookingPayout,
    checkPendingTransferEligibility
} = require("../utils/payoutReconciler.js");

const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID || "rzp_test_placeholder",
    key_secret: process.env.RAZORPAY_KEY_SECRET || "secret_placeholder"
});

/**
 * Masks a Razorpay Linked Account ID for secure presentation.
 * Example: 'acc_1234567890' -> 'acc_1234****'
 *
 * @param {string|null} accountId
 * @returns {string|null}
 */
function maskRazorpayAccountId(accountId) {
    if (!accountId || typeof accountId !== "string") {
        return null;
    }
    const cleanId = accountId.trim();
    if (cleanId.length <= 8) {
        return cleanId.slice(0, 4) + "****";
    }
    return cleanId.slice(0, 8) + "****" + cleanId.slice(-2);
}

/**
 * Host Earnings & Settlement Dashboard Controller
 * Computes authoritative financial KPIs, listing-wise performance metrics,
 * monthly revenue trends, and retrieves booking settlement ledger records.
 */
module.exports.dashboard = async (req, res) => {
    // 1. Authenticated Host Identity (Strict server-side identity, never from client input)
    const hostId = req.user._id;

    // 2. Fetch Fresh Host User Document (Exposing only safe profile fields)
    const hostUser = await User.findById(hostId).select("username email isHost hostOnboardingStatus razorpay_account_id");

    // 3. Find All Listings Owned by this Host
    const hostListings = await Listing.find({ owner: hostId }).lean();
    const hostListingIds = hostListings.map((l) => l._id);

    // 4. Find All Bookings for this Host
    // Queries primary 'host' field with fallback for legacy bookings via hostListingIds
    const hostBookings = await Booking.find({
        $or: [
            { host: hostId },
            { listing: { $in: hostListingIds } }
        ]
    })
    .populate({
        path: "listing",
        select: "title image price location country"
    })
    .populate({
        path: "user",
        select: "username email"
    })
    .sort({ createdAt: -1 });

    // 5. Initialize Financial KPI Accumulators
    let totalGross = 0;
    let totalCommission = 0;
    let totalNetEarnings = 0;
    let processedPayouts = 0;
    let pendingPayouts = 0;
    let failedTransfers = 0;
    let reversedTransfers = 0;
    let refundedVolume = 0;
    let confirmedBookings = 0;
    let cancelledBookings = 0;

    // Listing-wise aggregation map: listingId -> performance metrics
    const listingPerformanceMap = {};
    for (const listing of hostListings) {
        listingPerformanceMap[listing._id.toString()] = {
            listingId: listing._id,
            title: listing.title,
            image: listing.image?.url || null,
            location: listing.location,
            country: listing.country,
            price: listing.price || 0,
            bookingCount: 0,
            grossVolume: 0,
            platformCommission: 0,
            hostEarnings: 0
        };
    }

    // Monthly revenue trend map: "YYYY-MM" -> { year, month, monthName, revenue, hostEarnings, bookingCount }
    const monthlyRevenueMap = {};

    // 6. Single-Pass Iteration over Host Bookings (Strictly using persisted booking fields)
    for (const booking of hostBookings) {
        const isConfirmed = booking.bookingStatus === "confirmed";
        const isCancelled = booking.bookingStatus === "cancelled";
        const isCompletedPayment = booking.paymentStatus === "completed";
        const isRefundedPayment = booking.paymentStatus === "refunded";

        const gross = Number(booking.totalPrice) || 0;
        const commission = Number(booking.platformCommission) || 0;
        const payout = Number(booking.hostPayout) || 0;

        // Booking Status Counts
        if (isConfirmed) {
            confirmedBookings++;
        } else if (isCancelled) {
            cancelledBookings++;
        }

        // Active Confirmed Revenue (Confirmed & Completed Payment)
        if (isConfirmed && isCompletedPayment) {
            totalGross += gross;
            totalCommission += commission;
            totalNetEarnings += payout;

            // Route Transfer Breakdown
            if (booking.transferStatus === "processed") {
                processedPayouts += payout;
            } else if (booking.transferStatus === "pending") {
                pendingPayouts += payout;
            } else if (booking.transferStatus === "failed") {
                failedTransfers += payout;
            }

            // Monthly Trend Aggregation
            if (booking.createdAt) {
                const dateObj = new Date(booking.createdAt);
                const year = dateObj.getFullYear();
                const month = dateObj.getMonth() + 1; // 1-12
                const key = `${year}-${String(month).padStart(2, "0")}`;
                const monthName = dateObj.toLocaleString("en-US", { month: "short", year: "numeric" });

                if (!monthlyRevenueMap[key]) {
                    monthlyRevenueMap[key] = {
                        year,
                        month,
                        monthName,
                        revenue: 0,
                        hostEarnings: 0,
                        bookingCount: 0
                    };
                }
                monthlyRevenueMap[key].revenue += gross;
                monthlyRevenueMap[key].hostEarnings += payout;
                monthlyRevenueMap[key].bookingCount += 1;
            }
        }

        // Reversed Transfer Volume (Cancelled with Reversed Host Transfer)
        if (isCancelled && booking.transferStatus === "reversed") {
            reversedTransfers += payout;
        }

        // Gross Refunded Volume
        if (isRefundedPayment) {
            refundedVolume += gross;
        }

        // Listing-wise Performance Tracking
        const listingIdStr = booking.listing?._id?.toString() || booking.listing?.toString();
        if (listingIdStr && listingPerformanceMap[listingIdStr]) {
            listingPerformanceMap[listingIdStr].bookingCount += 1;
            if (isConfirmed && isCompletedPayment) {
                listingPerformanceMap[listingIdStr].grossVolume += gross;
                listingPerformanceMap[listingIdStr].platformCommission += commission;
                listingPerformanceMap[listingIdStr].hostEarnings += payout;
            }
        }
    }

    // 7. Format & Round Financial Metrics (Ensuring decimal consistency and zero sub-paise drift)
    const metrics = {
        totalGross: Math.round(totalGross * 100) / 100,
        totalCommission: Math.round(totalCommission * 100) / 100,
        totalNetEarnings: Math.round(totalNetEarnings * 100) / 100,
        processedPayouts: Math.round(processedPayouts * 100) / 100,
        pendingPayouts: Math.round(pendingPayouts * 100) / 100,
        failedTransfers: Math.round(failedTransfers * 100) / 100,
        reversedTransfers: Math.round(reversedTransfers * 100) / 100,
        refundedVolume: Math.round(refundedVolume * 100) / 100,
        confirmedBookings,
        cancelledBookings,
        totalBookings: hostBookings.length
    };

    // 8. Prepare Listing-wise Performance Array
    const listingPerformance = Object.values(listingPerformanceMap).map((item) => ({
        ...item,
        grossVolume: Math.round(item.grossVolume * 100) / 100,
        platformCommission: Math.round(item.platformCommission * 100) / 100,
        hostEarnings: Math.round(item.hostEarnings * 100) / 100
    }));

    // 9. Prepare Chronologically Sorted Monthly Revenue Trend Array
    const monthlyRevenue = Object.keys(monthlyRevenueMap)
        .sort()
        .map((key) => ({
            ...monthlyRevenueMap[key],
            revenue: Math.round(monthlyRevenueMap[key].revenue * 100) / 100,
            hostEarnings: Math.round(monthlyRevenueMap[key].hostEarnings * 100) / 100
        }));

    // 10. Sanitized Host Profile (Secrets and raw API tokens excluded)
    const hostProfile = {
        _id: hostUser ? hostUser._id : hostId,
        username: hostUser ? hostUser.username : (req.user.username || "Host"),
        email: hostUser ? hostUser.email : (req.user.email || ""),
        isHost: Boolean(hostUser?.isHost),
        hostOnboardingStatus: hostUser?.hostOnboardingStatus || "not_started",
        razorpay_account_id: maskRazorpayAccountId(hostUser?.razorpay_account_id),
        hasLinkedAccount: Boolean(hostUser?.razorpay_account_id && hostUser.razorpay_account_id.trim() !== ""),
        isReadyForRoute: Boolean(hostUser?.hostOnboardingStatus === "active" && hostUser?.razorpay_account_id)
    };

    // 11. Render Host Dashboard View
    res.render("host/dashboard.ejs", {
        host: hostProfile,
        listings: hostListings,
        bookings: hostBookings,
        metrics,
        listingPerformance,
        monthlyRevenue
    });
};

/**
 * POST /host/payouts/:bookingId/reconcile
 * Authoritative Server-Side Payout & Financial Reconciliation for a single booking.
 * Strictly verifies authenticated host ownership before executing reconciliation.
 */
module.exports.reconcilePayout = async (req, res) => {
    // 1. Resolve host identity strictly from authenticated session
    const hostId = req.user._id;

    // 2. Validate booking ID format
    const { bookingId } = req.params;
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
        return res.status(400).json({
            success: false,
            message: "Invalid booking ID format."
        });
    }

    // 3. Find booking and populate relational references
    const booking = await Booking.findById(bookingId)
        .populate({
            path: "listing",
            populate: { path: "owner" }
        })
        .populate("host")
        .populate("user");

    if (!booking) {
        return res.status(404).json({
            success: false,
            message: "Booking not found."
        });
    }

    // 4. Zero-Trust Ownership Authorization
    // Primary check: booking.host === hostId
    // Legacy fallback: booking.listing.owner === hostId
    let isAuthorized = false;
    if (booking.host) {
        const directHostId = booking.host._id ? booking.host._id.toString() : booking.host.toString();
        if (directHostId === hostId.toString()) {
            isAuthorized = true;
        }
    } else if (booking.listing && booking.listing.owner) {
        const ownerId = booking.listing.owner._id ? booking.listing.owner._id.toString() : booking.listing.owner.toString();
        if (ownerId === hostId.toString()) {
            isAuthorized = true;
        }
    }

    if (!isAuthorized) {
        return res.status(403).json({
            success: false,
            message: "Unauthorized: You do not have permission to reconcile this booking."
        });
    }

    // 5. Execute reconciliation engine
    const reconciliationResult = await reconcileBookingPayout(booking);

    if (!reconciliationResult || !reconciliationResult.success) {
        return res.status(400).json({
            success: false,
            bookingId: booking._id,
            message: reconciliationResult?.reason || "Reconciliation failed.",
            payoutReconciliationStatus: "flagged"
        });
    }

    // 6. Apply only safe proposed database updates (immutable financial amounts preserved)
    const proposed = reconciliationResult.proposedUpdates || {};
    let hasChanges = false;

    if (proposed.paymentStatus && proposed.paymentStatus !== booking.paymentStatus) {
        booking.paymentStatus = proposed.paymentStatus;
        hasChanges = true;
    }
    if (proposed.transferStatus && proposed.transferStatus !== booking.transferStatus) {
        booking.transferStatus = proposed.transferStatus;
        hasChanges = true;
    }
    if (proposed.razorpay_reversal_id && proposed.razorpay_reversal_id !== booking.razorpay_reversal_id) {
        booking.razorpay_reversal_id = proposed.razorpay_reversal_id;
        hasChanges = true;
    }
    if (proposed.transferFailureReason !== undefined && proposed.transferFailureReason !== booking.transferFailureReason) {
        booking.transferFailureReason = proposed.transferFailureReason;
        hasChanges = true;
    }
    if (proposed.transferProcessedAt && !booking.transferProcessedAt) {
        booking.transferProcessedAt = proposed.transferProcessedAt;
        hasChanges = true;
    }
    if (proposed.transferFailedAt && !booking.transferFailedAt) {
        booking.transferFailedAt = proposed.transferFailedAt;
        hasChanges = true;
    }
    if (proposed.refundedAt && !booking.refundedAt) {
        booking.refundedAt = proposed.refundedAt;
        hasChanges = true;
    }
    if (proposed.reversalProcessedAt && !booking.reversalProcessedAt) {
        booking.reversalProcessedAt = proposed.reversalProcessedAt;
        hasChanges = true;
    }
    if (proposed.payoutReconciliationStatus && proposed.payoutReconciliationStatus !== booking.payoutReconciliationStatus) {
        booking.payoutReconciliationStatus = proposed.payoutReconciliationStatus;
        hasChanges = true;
    }

    if (hasChanges) {
        await booking.save();
    }

    // 7. Controlled response for flagged/discrepant states
    if (reconciliationResult.payoutReconciliationStatus === "flagged") {
        return res.status(409).json({
            success: false,
            bookingId: booking._id,
            paymentStatus: booking.paymentStatus,
            transferStatus: booking.transferStatus,
            payoutReconciliationStatus: "flagged",
            flags: reconciliationResult.flags || [],
            reason: "Reconciliation discrepancy detected. Manual operational review required."
        });
    }

    // 8. Controlled success response (Zero sensitive credentials/keys returned)
    return res.json({
        success: true,
        bookingId: booking._id,
        paymentStatus: booking.paymentStatus,
        transferStatus: booking.transferStatus,
        payoutReconciliationStatus: booking.payoutReconciliationStatus,
        razorpayPaymentId: booking.razorpay_payment_id || null,
        razorpayTransferId: booking.razorpay_transfer_id || null,
        razorpayReversalId: booking.razorpay_reversal_id || null,
        transferFailureReason: booking.transferFailureReason || null,
        reconciled: true
    });
};

/**
 * POST /host/payouts/process-pending
 * Audits and reconciles pending/failed payout records belonging to the authenticated host.
 */
module.exports.processPendingPayouts = async (req, res) => {
    // 1. Resolve host identity strictly from authenticated session
    const hostId = req.user._id;

    // 2. Fetch fresh host profile
    const hostUser = await User.findById(hostId).select("isHost hostOnboardingStatus razorpay_account_id");

    const isHostReady = hostUser &&
        hostUser.hostOnboardingStatus === "active" &&
        Boolean(hostUser.razorpay_account_id && hostUser.razorpay_account_id.trim() !== "");

    if (!isHostReady) {
        return res.json({
            success: false,
            message: "Host is not active on Razorpay Route. Please complete onboarding to process payouts.",
            totalChecked: 0,
            eligible: 0,
            reconciled: 0,
            flagged: 0,
            skipped: 0
        });
    }

    // 3. Find listings owned by this host for fallback lookup
    const hostListings = await Listing.find({ owner: hostId }).lean();
    const hostListingIds = hostListings.map((l) => l._id);

    // 4. Query pending or failed bookings belonging strictly to this host
    const pendingBookings = await Booking.find({
        $or: [
            { host: hostId },
            { listing: { $in: hostListingIds } }
        ],
        bookingStatus: "confirmed",
        paymentStatus: "completed",
        hostPayout: { $gt: 0 },
        transferStatus: { $in: ["pending", "failed"] }
    }).populate({
        path: "listing",
        populate: { path: "owner" }
    });

    let eligibleCount = 0;
    let reconciledCount = 0;
    let flaggedCount = 0;
    let skippedCount = 0;

    // 5. Evaluate and reconcile each pending record
    for (const booking of pendingBookings) {
        // Prevent duplicate processing if terminal
        if (booking.transferStatus === "processed" || booking.transferStatus === "reversed") {
            skippedCount++;
            continue;
        }

        const eligibility = await checkPendingTransferEligibility(booking, {
            hostInfo: {
                success: true,
                hostId,
                isHostReadyForRoute: true,
                razorpay_account_id: hostUser.razorpay_account_id
            }
        });

        if (eligibility.eligible) {
            eligibleCount++;
            // Execute deferred Razorpay Route transfer if no transfer ID exists yet
            if (!booking.razorpay_transfer_id && booking.razorpay_payment_id && eligibility.hostPayoutPaise > 0) {
                try {
                    const transferResponse = await razorpay.payments.transfer(booking.razorpay_payment_id, {
                        transfers: [
                            {
                                account: hostUser.razorpay_account_id,
                                amount: eligibility.hostPayoutPaise,
                                currency: "INR",
                                notes: {
                                    listingId: booking.listing?._id?.toString() || booking.listing?.toString() || "",
                                    bookingRef: `bk_${booking.razorpay_order_id || booking._id}`
                                },
                                on_hold: 0
                            }
                        ]
                    });

                    const transferEntity = (transferResponse && transferResponse.items && transferResponse.items[0])
                        ? transferResponse.items[0]
                        : transferResponse;

                    if (transferEntity && transferEntity.id) {
                        booking.razorpay_transfer_id = transferEntity.id;
                    }
                    booking.transferStatus = "processed";
                    booking.transferProcessedAt = new Date();
                    booking.transferFailedAt = null;
                    booking.transferFailureReason = null;
                    booking.payoutReconciliationStatus = "matched";
                    await booking.save();
                    reconciledCount++;
                    continue;
                } catch (transferErr) {
                    booking.transferStatus = "failed";
                    booking.transferFailedAt = new Date();
                    booking.transferFailureReason = transferErr.message || "Deferred Razorpay Route transfer failed";
                    booking.payoutReconciliationStatus = "flagged";
                    await booking.save();
                    flaggedCount++;
                    continue;
                }
            }
        }

        const recResult = await reconcileBookingPayout(booking, {
            expectedHostAccountId: hostUser.razorpay_account_id
        });

        if (recResult && recResult.success) {
            const proposed = recResult.proposedUpdates || {};
            let updated = false;

            if (proposed.transferStatus && proposed.transferStatus !== booking.transferStatus) {
                booking.transferStatus = proposed.transferStatus;
                updated = true;
            }
            if (proposed.razorpay_reversal_id && proposed.razorpay_reversal_id !== booking.razorpay_reversal_id) {
                booking.razorpay_reversal_id = proposed.razorpay_reversal_id;
                updated = true;
            }
            if (proposed.transferFailureReason !== undefined && proposed.transferFailureReason !== booking.transferFailureReason) {
                booking.transferFailureReason = proposed.transferFailureReason;
                updated = true;
            }
            if (proposed.payoutReconciliationStatus && proposed.payoutReconciliationStatus !== booking.payoutReconciliationStatus) {
                booking.payoutReconciliationStatus = proposed.payoutReconciliationStatus;
                updated = true;
            }

            if (updated) {
                await booking.save();
            }

            if (recResult.payoutReconciliationStatus === "flagged") {
                flaggedCount++;
            } else {
                reconciledCount++;
            }
        } else {
            skippedCount++;
        }
    }

    return res.json({
        success: true,
        totalChecked: pendingBookings.length,
        eligible: eligibleCount,
        reconciled: reconciledCount,
        flagged: flaggedCount,
        skipped: skippedCount
    });
};

/**
 * POST /host/onboarding
 * Links or updates a host's Razorpay Route Linked Account ID.
 */
module.exports.onboardHost = async (req, res) => {
    const hostId = req.user._id;
    const { razorpay_account_id } = req.body;

    if (!razorpay_account_id || typeof razorpay_account_id !== "string" || !razorpay_account_id.trim().startsWith("acc_")) {
        req.flash("error", "Please enter a valid Razorpay Linked Account ID starting with 'acc_'.");
        return res.redirect("/host/dashboard");
    }

    try {
        await linkHostRazorpayAccount(hostId, razorpay_account_id.trim(), "active");
        req.flash("success", "Razorpay Route Linked Account connected successfully! Your payouts are now active.");
    } catch (err) {
        req.flash("error", err.message || "Failed to link Razorpay account.");
    }

    return res.redirect("/host/dashboard");
};

