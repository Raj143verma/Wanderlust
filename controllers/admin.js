const Booking = require("../models/booking.js");
const Listing = require("../models/listing.js");
const User = require("../models/user.js");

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
 * Standard listing categories supported by the platform schema.
 */
const SCHEMA_CATEGORIES = [
    "Trending",
    "Rooms",
    "Iconic Cities",
    "Mountains",
    "Beach",
    "Castles",
    "Artic",
    "Camping",
    "Farmland",
    "Domes"
];

/**
 * Platform Administration Dashboard Controller (Strictly Read-Only)
 * Aggregates global platform financial volume, Route transfer health,
 * host onboarding metrics, listing inventory analytics, and recent transactions.
 */
module.exports.dashboard = async (req, res) => {
    // 1. Fetch All Bookings across the Platform (Populating safe display fields)
    const bookings = await Booking.find({})
        .populate({
            path: "listing",
            select: "title price location country image owner"
        })
        .populate({
            path: "user",
            select: "username email"
        })
        .populate({
            path: "host",
            select: "username email hostOnboardingStatus razorpay_account_id"
        })
        .sort({ createdAt: -1 });

    // 2. Initialize Financial KPI Accumulators
    let totalGross = 0;
    let totalCommission = 0;
    let totalHostPayout = 0;
    let processedPayouts = 0;
    let pendingPayouts = 0;
    let failedTransfers = 0;
    let reversedTransfers = 0;
    let refundedVolume = 0;
    let confirmedBookings = 0;
    let cancelledBookings = 0;

    for (const booking of bookings) {
        const isConfirmed = booking.bookingStatus === "confirmed";
        const isCancelled = booking.bookingStatus === "cancelled";
        const isCompletedPayment = booking.paymentStatus === "completed";
        const isRefundedPayment = booking.paymentStatus === "refunded";

        const gross = Number(booking.totalPrice) || 0;
        const commission = Number(booking.platformCommission) || 0;
        const payout = Number(booking.hostPayout) || 0;

        if (isConfirmed) {
            confirmedBookings++;
        } else if (isCancelled) {
            cancelledBookings++;
        }

        // Active Confirmed Revenue (Confirmed & Completed Payment)
        if (isConfirmed && isCompletedPayment) {
            totalGross += gross;
            totalCommission += commission;
            totalHostPayout += payout;

            if (booking.transferStatus === "pending") {
                pendingPayouts += payout;
            }
        }

        // Route Transfer Lifecycle Breakdown
        if (booking.transferStatus === "processed") {
            processedPayouts += payout;
        } else if (booking.transferStatus === "failed") {
            failedTransfers += payout;
        } else if (booking.transferStatus === "reversed") {
            reversedTransfers += payout;
        }

        // Gross Refunded Volume
        if (isRefundedPayment) {
            refundedVolume += gross;
        }
    }

    const financialMetrics = {
        totalBookings: bookings.length,
        confirmedBookings,
        cancelledBookings,
        grossBookingVolume: Math.round(totalGross * 100) / 100,
        platformCommission: Math.round(totalCommission * 100) / 100,
        hostPayoutAllocation: Math.round(totalHostPayout * 100) / 100,
        processedPayouts: Math.round(processedPayouts * 100) / 100,
        pendingPayouts: Math.round(pendingPayouts * 100) / 100,
        failedTransfers: Math.round(failedTransfers * 100) / 100,
        reversedTransfers: Math.round(reversedTransfers * 100) / 100,
        refundedVolume: Math.round(refundedVolume * 100) / 100
    };

    // 3. Host / Razorpay Route Oversight
    const totalHosts = await User.countDocuments({ isHost: true });
    const activeRouteHosts = await User.countDocuments({ isHost: true, hostOnboardingStatus: "active" });
    const pendingRouteHosts = await User.countDocuments({ isHost: true, hostOnboardingStatus: "pending" });
    const rejectedRouteHosts = await User.countDocuments({ isHost: true, hostOnboardingStatus: "rejected" });
    const notStartedRouteHosts = await User.countDocuments({ isHost: true, hostOnboardingStatus: "not_started" });

    const hostMetrics = {
        totalHosts,
        activeRouteHosts,
        pendingRouteHosts,
        rejectedRouteHosts,
        notStartedRouteHosts
    };

    // Fetch Host Directory with safe profile fields
    const hostUsers = await User.find({ isHost: true })
        .select("username email hostOnboardingStatus razorpay_account_id isHost")
        .lean();

    // Map listing counts per host
    const allListings = await Listing.find({}).select("title category owner price location country image").lean();
    const listingCountByHost = {};
    for (const listing of allListings) {
        if (listing.owner) {
            const ownerIdStr = listing.owner.toString();
            listingCountByHost[ownerIdStr] = (listingCountByHost[ownerIdStr] || 0) + 1;
        }
    }

    const hostsDirectory = hostUsers.map((h) => ({
        _id: h._id,
        username: h.username || "Host",
        email: h.email || "",
        hostOnboardingStatus: h.hostOnboardingStatus || "not_started",
        razorpay_account_id: maskRazorpayAccountId(h.razorpay_account_id),
        hasLinkedAccount: Boolean(h.razorpay_account_id && h.razorpay_account_id.trim() !== ""),
        listingCount: listingCountByHost[h._id.toString()] || 0
    }));

    // 4. Listing Inventory & Category Analytics
    const totalListings = allListings.length;
    const categoryCountMap = {};
    for (const cat of SCHEMA_CATEGORIES) {
        categoryCountMap[cat] = 0;
    }

    for (const listing of allListings) {
        const cat = listing.category || "Trending";
        categoryCountMap[cat] = (categoryCountMap[cat] || 0) + 1;
    }

    const categoryDistribution = Object.keys(categoryCountMap).map((catName) => {
        const count = categoryCountMap[catName];
        const percentage = totalListings > 0 ? Math.round((count / totalListings) * 1000) / 10 : 0;
        return {
            category: catName,
            count,
            percentage
        };
    });

    // 5. Recent Platform Bookings with Safe Fallbacks
    const recentBookings = bookings.slice(0, 50).map((b) => ({
        _id: b._id,
        createdAt: b.createdAt,
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        totalPrice: Number(b.totalPrice) || 0,
        platformCommission: Number(b.platformCommission) || 0,
        hostPayout: Number(b.hostPayout) || 0,
        paymentStatus: b.paymentStatus || "pending",
        bookingStatus: b.bookingStatus || "confirmed",
        transferStatus: b.transferStatus || "pending",
        payoutReconciliationStatus: b.payoutReconciliationStatus || "matched",
        transferFailureReason: b.transferFailureReason || null,
        guestName: b.user ? (b.user.username || b.user.email || "Unknown User") : "Unknown User",
        guestEmail: b.user?.email || "",
        hostName: b.host ? (b.host.username || b.host.email || "Unknown Host") : (b.listing?.owner ? "Listing Owner" : "Unknown Host"),
        hostEmail: b.host?.email || "",
        listingTitle: b.listing ? (b.listing.title || "Untitled Listing") : "Listing unavailable",
        listingLocation: b.listing ? `${b.listing.location || ""}, ${b.listing.country || ""}`.trim().replace(/^,\s*|,\s*$/g, "") : "Location unavailable",
        razorpay_payment_id: b.razorpay_payment_id || null,
        razorpay_order_id: b.razorpay_order_id || null,
        razorpay_transfer_id: b.razorpay_transfer_id || null
    }));

    // 6. Render Platform Administration Dashboard
    res.render("admin/dashboard.ejs", {
        adminUser: {
            username: req.user.username || "Admin",
            email: req.user.email || ""
        },
        financialMetrics,
        hostMetrics,
        hostsDirectory,
        totalListings,
        categoryDistribution,
        recentBookings
    });
};
