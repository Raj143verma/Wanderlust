const mongoose = require("mongoose");
const Listing = require("../models/listing.js");
const User = require("../models/user.js");

/**
 * Resolves the listing owner and their Razorpay Linked Account details.
 * Hierarchy: Listing -> owner (User) -> razorpay_account_id
 * 
 * @param {string|mongoose.Types.ObjectId|Object} listingInput - Listing ID or Listing document
 * @returns {Promise<Object>} Resolved host profile & Route readiness status
 */
async function getHostForListing(listingInput) {
    try {
        let listing = listingInput;
        
        // If an ID was provided, or if owner is unpopulated, fetch and populate
        if (!listing || !listing.owner || typeof listing.owner === "string" || listing.owner instanceof mongoose.Types.ObjectId) {
            const idToQuery = (listingInput && listingInput._id) ? listingInput._id : listingInput;
            listing = await Listing.findById(idToQuery).populate("owner");
        }

        if (!listing) {
            return {
                success: false,
                error: "Listing not found",
                host: null,
                razorpay_account_id: null,
                isHostReadyForRoute: false
            };
        }

        if (!listing.owner) {
            return {
                success: false,
                error: "Listing owner not found",
                host: null,
                razorpay_account_id: null,
                isHostReadyForRoute: false
            };
        }

        const host = listing.owner;
        const hasLinkedAccount = Boolean(host.razorpay_account_id && host.razorpay_account_id.trim() !== "");
        const isActive = host.hostOnboardingStatus === "active";

        return {
            success: true,
            listingId: listing._id,
            hostId: host._id,
            hostUsername: host.username || null,
            hostEmail: host.email || null,
            isHost: host.isHost || false,
            razorpay_account_id: host.razorpay_account_id || null,
            hostOnboardingStatus: host.hostOnboardingStatus || "not_started",
            isHostReadyForRoute: Boolean(hasLinkedAccount && isActive)
        };
    } catch (error) {
        return {
            success: false,
            error: error.message,
            host: null,
            razorpay_account_id: null,
            isHostReadyForRoute: false
        };
    }
}

/**
 * Associates a verified Razorpay Linked Account ID with a host User document.
 * 
 * @param {string|mongoose.Types.ObjectId} userId - User ID of the host
 * @param {string} razorpayAccountId - Razorpay Linked Account identifier (acc_xxxxxxxxx)
 * @param {string} status - Onboarding status ('not_started'|'pending'|'active'|'rejected')
 * @returns {Promise<Object>} Updated User document
 */
async function linkHostRazorpayAccount(userId, razorpayAccountId, status = "active") {
    if (!razorpayAccountId || typeof razorpayAccountId !== "string" || !razorpayAccountId.startsWith("acc_")) {
        throw new Error("Invalid Razorpay Linked Account ID format. Expected ID starting with 'acc_'");
    }

    const validStatuses = ["not_started", "pending", "active", "rejected"];
    if (!validStatuses.includes(status)) {
        throw new Error(`Invalid onboarding status '${status}'. Expected one of: ${validStatuses.join(", ")}`);
    }

    const updatedUser = await User.findByIdAndUpdate(
        userId,
        {
            isHost: true,
            razorpay_account_id: razorpayAccountId.trim(),
            hostOnboardingStatus: status
        },
        { new: true, runValidators: true }
    );

    if (!updatedUser) {
        throw new Error("Host user not found.");
    }

    return updatedUser;
}

module.exports = {
    getHostForListing,
    linkHostRazorpayAccount
};
