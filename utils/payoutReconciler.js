const Razorpay = require("razorpay");
const Booking = require("../models/booking.js");
const Listing = require("../models/listing.js");
const { getHostForListing } = require("./hostAccountHelper.js");

/**
 * Initializes or returns a Razorpay client instance.
 * Reuses standard project environment variables (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET).
 * Accepts an optional custom/mock client for unit and integration testing.
 *
 * @param {Object} [customClient]
 * @returns {Razorpay}
 */
function getRazorpayClient(customClient = null) {
    if (customClient) {
        return customClient;
    }
    const keyId = process.env.RAZORPAY_KEY_ID || "rzp_test_placeholder";
    const keySecret = process.env.RAZORPAY_KEY_SECRET || "secret_placeholder";
    return new Razorpay({
        key_id: keyId,
        key_secret: keySecret
    });
}


/**
 * Converts INR amounts to integer paise safely.
 *
 * @param {number|string} inrAmount
 * @returns {number}
 */
function toPaise(inrAmount) {
    return Math.round(Number(inrAmount || 0) * 100);
}

/**
 * Validates whether a proposed state transition is permissible under terminal-state invariant rules.
 *
 * @param {string} currentState
 * @param {string} proposedState
 * @param {"payment"|"transfer"|"booking"} type
 * @returns {{ allowed: boolean, reason?: string }}
 */
function validateStateTransition(currentState, proposedState, type) {
    if (!currentState || currentState === proposedState) {
        return { allowed: true };
    }

    if (type === "payment") {
        // Terminal states: refunded and failed cannot be reverted to completed or pending
        if (currentState === "refunded" && proposedState !== "refunded") {
            return {
                allowed: false,
                reason: `Invalid transition: Terminal payment status '${currentState}' cannot be changed to '${proposedState}'.`
            };
        }
    }

    if (type === "transfer") {
        // Terminal states: reversed transfer cannot revert to processed or pending
        if (currentState === "reversed" && proposedState !== "reversed") {
            return {
                allowed: false,
                reason: `Invalid transition: Terminal transfer status '${currentState}' cannot be changed to '${proposedState}'.`
            };
        }
    }

    if (type === "booking") {
        // Terminal states: cancelled booking cannot revert to confirmed
        if (currentState === "cancelled" && proposedState === "confirmed") {
            return {
                allowed: false,
                reason: `Invalid transition: Cancelled booking cannot be reverted to confirmed.`
            };
        }
    }

    return { allowed: true };
}

/**
 * Reconciles the payment state of a booking against Razorpay's authoritative payment entity.
 *
 * @param {Object} booking - Booking document or object with payment fields
 * @param {Object} [options]
 * @param {Object} [options.razorpayClient] - Optional Razorpay instance for testing
 * @param {Object} [options.rzpPayment] - Optional pre-fetched Razorpay payment entity
 * @returns {Promise<Object>} Payment reconciliation result
 */
async function reconcilePayment(booking, options = {}) {
    const flags = [];
    const paymentId = booking.razorpay_payment_id;

    if (!paymentId) {
        return {
            success: false,
            hasPaymentId: false,
            reason: "Booking does not have a razorpay_payment_id to reconcile.",
            flags: ["missing_payment_id"]
        };
    }

    const razorpay = getRazorpayClient(options.razorpayClient);
    let rzpPayment = options.rzpPayment;

    if (!rzpPayment) {
        try {
            rzpPayment = await razorpay.payments.fetch(paymentId);
        } catch (error) {
            return {
                success: false,
                hasPaymentId: true,
                paymentId,
                error: error.message || "Failed to fetch Razorpay payment",
                flags: ["razorpay_payment_fetch_error"]
            };
        }
    }

    if (!rzpPayment || !rzpPayment.id) {
        return {
            success: false,
            hasPaymentId: true,
            paymentId,
            reason: "Empty or invalid payment entity returned from Razorpay.",
            flags: ["invalid_razorpay_payment_response"]
        };
    }

    // 1. Amount Verification (Paise-level integer precision)
    const expectedAmountPaise = toPaise(booking.totalPrice);
    const actualAmountPaise = Number(rzpPayment.amount) || 0;
    const amountRefundedPaise = Number(rzpPayment.amount_refunded) || 0;
    const amountMatched = expectedAmountPaise === actualAmountPaise;

    if (!amountMatched) {
        flags.push("payment_amount_mismatch");
    }

    // 2. Map Razorpay Payment Status to MongoDB Booking Status
    let mappedPaymentStatus = "pending";
    const rzpStatus = rzpPayment.status; // 'created', 'authorized', 'captured', 'refunded', 'failed'

    if (rzpStatus === "captured") {
        if (amountRefundedPaise >= actualAmountPaise && actualAmountPaise > 0) {
            mappedPaymentStatus = "refunded";
        } else {
            mappedPaymentStatus = "completed";
        }
    } else if (rzpStatus === "refunded") {
        mappedPaymentStatus = "refunded";
    } else if (rzpStatus === "failed") {
        mappedPaymentStatus = "failed";
    } else if (rzpStatus === "authorized" || rzpStatus === "created") {
        mappedPaymentStatus = "pending";
    }

    // 3. State Transition Validation & Terminal State Protection
    let proposedPaymentStatus = mappedPaymentStatus;
    const transitionCheck = validateStateTransition(booking.paymentStatus, mappedPaymentStatus, "payment");
    if (!transitionCheck.allowed) {
        flags.push("impossible_payment_state_transition");
        proposedPaymentStatus = booking.paymentStatus; // Retain current safe terminal state
    }

    // If booking was cancelled and payment was refunded, safeguard confirmed resurrection
    if (booking.bookingStatus === "cancelled" && mappedPaymentStatus === "completed") {
        flags.push("captured_payment_on_cancelled_booking");
    }

    // 4. Timestamp Calculation
    let refundedAt = booking.refundedAt || null;
    if (mappedPaymentStatus === "refunded" && !refundedAt) {
        refundedAt = new Date();
    }

    return {
        success: true,
        hasPaymentId: true,
        paymentId: rzpPayment.id,
        orderId: rzpPayment.order_id || booking.razorpay_order_id || null,
        razorpayStatus: rzpStatus,
        currentPaymentStatus: booking.paymentStatus,
        proposedPaymentStatus,
        expectedAmountPaise,
        actualAmountPaise,
        amountRefundedPaise,
        amountMatched,
        refundedAt,
        flags
    };
}

/**
 * Reconciles the Route transfer state of a booking against Razorpay's authoritative transfer entity.
 *
 * @param {Object} booking - Booking document or object with transfer fields
 * @param {Object} [options]
 * @param {Object} [options.razorpayClient] - Optional Razorpay instance for testing
 * @param {Object} [options.rzpTransfer] - Optional pre-fetched Razorpay transfer entity
 * @param {string} [options.expectedHostAccountId] - Expected destination linked account ID
 * @returns {Promise<Object>} Transfer reconciliation result
 */
async function reconcileTransfer(booking, options = {}) {
    const flags = [];
    const transferId = booking.razorpay_transfer_id;

    if (!transferId) {
        return {
            success: true,
            hasTransferId: false,
            transferId: null,
            currentTransferStatus: booking.transferStatus || "pending",
            proposedTransferStatus: booking.transferStatus || "pending",
            flags: []
        };
    }

    const razorpay = getRazorpayClient(options.razorpayClient);
    let rzpTransfer = options.rzpTransfer;

    if (!rzpTransfer) {
        try {
            rzpTransfer = await razorpay.transfers.fetch(transferId);
        } catch (error) {
            return {
                success: false,
                hasTransferId: true,
                transferId,
                error: error.message || "Failed to fetch Razorpay transfer",
                flags: ["razorpay_transfer_fetch_error"]
            };
        }
    }

    if (!rzpTransfer || !rzpTransfer.id) {
        return {
            success: false,
            hasTransferId: true,
            transferId,
            reason: "Empty or invalid transfer entity returned from Razorpay.",
            flags: ["invalid_razorpay_transfer_response"]
        };
    }

    // 1. Amount Verification (Paise-level integer precision)
    const expectedPayoutPaise = toPaise(booking.hostPayout);
    const actualTransferPaise = Number(rzpTransfer.amount) || 0;
    const amountReversedPaise = Number(rzpTransfer.amount_reversed) || 0;
    const amountMatched = expectedPayoutPaise === actualTransferPaise;

    if (!amountMatched) {
        flags.push("transfer_amount_mismatch");
    }

    // 2. Destination Account Verification
    const destinationAccount = rzpTransfer.recipient || rzpTransfer.account || null;
    const expectedHostAccountId = options.expectedHostAccountId || null;
    let accountMatched = true;

    if (expectedHostAccountId && destinationAccount) {
        if (expectedHostAccountId.trim() !== destinationAccount.trim()) {
            accountMatched = false;
            flags.push("transfer_destination_account_mismatch");
        }
    }

    // 3. Map Razorpay Transfer Status to MongoDB Transfer Status
    let mappedTransferStatus = "pending";
    const rzpStatus = rzpTransfer.status; // 'created', 'pending', 'processed', 'failed', 'reversed', 'partially_reversed'

    if (rzpStatus === "processed") {
        if (amountReversedPaise >= actualTransferPaise && actualTransferPaise > 0) {
            mappedTransferStatus = "reversed";
        } else {
            mappedTransferStatus = "processed";
        }
    } else if (rzpStatus === "reversed" || rzpStatus === "partially_reversed") {
        mappedTransferStatus = "reversed";
    } else if (rzpStatus === "failed") {
        mappedTransferStatus = "failed";
    } else if (rzpStatus === "created" || rzpStatus === "pending") {
        mappedTransferStatus = "pending";
    }

    // 4. Reversal Extraction
    let razorpay_reversal_id = booking.razorpay_reversal_id || null;
    let reversalProcessedAt = booking.reversalProcessedAt || null;

    if (mappedTransferStatus === "reversed") {
        // Inspect reversals collection on transfer entity
        if (rzpTransfer.reversals) {
            if (Array.isArray(rzpTransfer.reversals.items) && rzpTransfer.reversals.items.length > 0) {
                razorpay_reversal_id = rzpTransfer.reversals.items[0].id;
            } else if (Array.isArray(rzpTransfer.reversals) && rzpTransfer.reversals.length > 0) {
                razorpay_reversal_id = rzpTransfer.reversals[0].id;
            }
        }
        if (rzpTransfer.reversal_id && !razorpay_reversal_id) {
            razorpay_reversal_id = rzpTransfer.reversal_id;
        }
        if (!reversalProcessedAt) {
            reversalProcessedAt = new Date();
        }
    }

    // 5. Failure Diagnostics Extraction
    let transferFailureReason = booking.transferFailureReason || null;
    let transferFailedAt = booking.transferFailedAt || null;

    if (mappedTransferStatus === "failed") {
        transferFailureReason = rzpTransfer.error?.description ||
                                rzpTransfer.error_description ||
                                rzpTransfer.failure_reason ||
                                "Transfer processing failed on Razorpay Route.";
        if (!transferFailedAt) {
            transferFailedAt = new Date();
        }
    }

    // 6. State Transition Invariant Validation
    let proposedTransferStatus = mappedTransferStatus;
    const transitionCheck = validateStateTransition(booking.transferStatus, mappedTransferStatus, "transfer");
    if (!transitionCheck.allowed) {
        flags.push("impossible_transfer_state_transition");
        proposedTransferStatus = booking.transferStatus; // Retain current safe terminal state
    }

    // 7. Success Timestamp Calculation
    let transferProcessedAt = booking.transferProcessedAt || null;
    if (proposedTransferStatus === "processed" && !transferProcessedAt) {
        transferProcessedAt = new Date();
    }

    return {
        success: true,
        hasTransferId: true,
        transferId: rzpTransfer.id,
        destinationAccount,
        razorpayStatus: rzpStatus,
        currentTransferStatus: booking.transferStatus,
        proposedTransferStatus,
        expectedPayoutPaise,
        actualTransferPaise,
        amountReversedPaise,
        amountMatched,
        accountMatched,
        razorpay_reversal_id,
        transferFailureReason,
        transferProcessedAt,
        transferFailedAt,
        reversalProcessedAt,
        flags
    };
}

/**
 * Checks whether a booking is eligible for a deferred Route payout transfer.
 * Evaluates server-side payment completion, transfer state, and host linked account onboarding.
 *
 * @param {Object} booking
 * @param {Object} [options]
 * @param {Object} [options.hostInfo] - Optional pre-resolved host account profile
 * @returns {Promise<Object>} Eligibility assessment
 */
async function checkPendingTransferEligibility(booking, options = {}) {
    const isPaymentCompleted = booking.paymentStatus === "completed";
    const isBookingActive = booking.bookingStatus === "confirmed";
    const isTransferPendingOrFailed = (!booking.razorpay_transfer_id || booking.transferStatus === "pending" || booking.transferStatus === "failed");
    const hasPositivePayout = Number(booking.hostPayout) > 0;

    if (!isPaymentCompleted) {
        return {
            eligible: false,
            action: "none",
            reason: "Payment is not in 'completed' status."
        };
    }

    if (!isBookingActive) {
        return {
            eligible: false,
            action: "none",
            reason: "Booking is cancelled; transfers cannot be initiated."
        };
    }

    if (!isTransferPendingOrFailed) {
        return {
            eligible: false,
            action: "none",
            reason: `Transfer status is already '${booking.transferStatus}' with transfer ID '${booking.razorpay_transfer_id}'.`
        };
    }

    if (!hasPositivePayout) {
        return {
            eligible: false,
            action: "none",
            reason: "Host net payout amount is zero."
        };
    }

    // Resolve host readiness server-side
    let hostInfo = options.hostInfo || null;
    if (!hostInfo && (booking.listing || booking.host)) {
        if (booking.listing && typeof booking.listing === "object" && booking.listing.owner && typeof booking.listing.owner === "object") {
            hostInfo = {
                success: true,
                hostId: booking.listing.owner._id,
                hostUsername: booking.listing.owner.username,
                razorpay_account_id: booking.listing.owner.razorpay_account_id,
                hostOnboardingStatus: booking.listing.owner.hostOnboardingStatus,
                isHostReadyForRoute: Boolean(booking.listing.owner.razorpay_account_id && booking.listing.owner.hostOnboardingStatus === "active")
            };
        } else if (require("mongoose").connection && require("mongoose").connection.readyState === 1) {
            try {
                const listingToQuery = booking.listing?._id ? booking.listing : (booking.listing || booking.host);
                hostInfo = await getHostForListing(listingToQuery);
            } catch (err) {
                // Ignore DB query errors in disconnected/mock mode
            }
        }
    }

    if (!hostInfo || !hostInfo.success || !hostInfo.isHostReadyForRoute) {
        return {
            eligible: false,
            action: "await_host_onboarding",
            hostId: hostInfo?.hostId || booking.host || null,
            razorpay_account_id: hostInfo?.razorpay_account_id || null,
            hostOnboardingStatus: hostInfo?.hostOnboardingStatus || "not_started",
            reason: "Host has not completed active Razorpay Route onboarding."
        };
    }

    return {
        eligible: true,
        action: "pending_transfer_eligible",
        hostId: hostInfo.hostId,
        hostUsername: hostInfo.hostUsername,
        razorpay_account_id: hostInfo.razorpay_account_id,
        hostPayout: booking.hostPayout,
        hostPayoutPaise: toPaise(booking.hostPayout),
        reason: "Booking payment is captured and host account is active for Route transfer."
    };
}

/**
 * Authoritative Master Reconciliation Engine for a Booking document.
 * Compares persisted MongoDB Booking fields with Razorpay's authoritative state,
 * evaluates discrepancies, detects deferred transfer eligibility, and compiles proposed updates.
 *
 * @param {string|mongoose.Types.ObjectId|Object} bookingInput - Booking document or Booking ID
 * @param {Object} [options]
 * @param {Object} [options.razorpayClient] - Optional Razorpay client instance
 * @param {Object} [options.rzpPayment] - Optional pre-fetched Razorpay payment entity
 * @param {Object} [options.rzpTransfer] - Optional pre-fetched Razorpay transfer entity
 * @param {Object} [options.hostInfo] - Optional pre-resolved host profile
 * @param {string} [options.expectedHostAccountId] - Optional pre-resolved host account ID
 * @returns {Promise<Object>} Comprehensive reconciliation payload
 */
async function reconcileBookingPayout(bookingInput, options = {}) {
    let booking = bookingInput;

    // 1. Resolve Booking Document if an ID or string was supplied
    if (!booking || typeof booking === "string" || (booking._id && !booking.totalPrice && !booking.paymentStatus)) {
        const idToFind = (bookingInput && bookingInput._id) ? bookingInput._id : bookingInput;
        if (require("mongoose").connection && require("mongoose").connection.readyState === 1) {
            booking = await Booking.findById(idToFind).populate({
                path: "listing",
                populate: { path: "owner" }
            });
        }
    }

    if (!booking) {
        return {
            success: false,
            bookingId: (bookingInput && bookingInput._id) ? bookingInput._id : bookingInput,
            action: "not_found",
            reason: "Booking record does not exist in the database."
        };
    }

    // 2. Resolve Host Info for Destination Account Verification
    let hostInfo = options.hostInfo || null;
    if (!hostInfo && (booking.listing || booking.host)) {
        if (booking.listing && typeof booking.listing === "object" && booking.listing.owner && typeof booking.listing.owner === "object") {
            hostInfo = {
                success: true,
                hostId: booking.listing.owner._id,
                hostUsername: booking.listing.owner.username,
                razorpay_account_id: booking.listing.owner.razorpay_account_id,
                hostOnboardingStatus: booking.listing.owner.hostOnboardingStatus,
                isHostReadyForRoute: Boolean(booking.listing.owner.razorpay_account_id && booking.listing.owner.hostOnboardingStatus === "active")
            };
        } else if (require("mongoose").connection && require("mongoose").connection.readyState === 1) {
            try {
                const listingObj = booking.listing?._id ? booking.listing : (booking.listing || booking.host);
                hostInfo = await getHostForListing(listingObj);
            } catch (hostResolveErr) {
                // Safe fallback; host validation will report unverified if missing
            }
        }
    }

    const expectedHostAccountId = options.expectedHostAccountId || hostInfo?.razorpay_account_id || null;


    // 3. Execute Payment Reconciliation
    const paymentResult = await reconcilePayment(booking, {
        razorpayClient: options.razorpayClient,
        rzpPayment: options.rzpPayment
    });

    // 4. Execute Transfer Reconciliation
    const transferResult = await reconcileTransfer(booking, {
        razorpayClient: options.razorpayClient,
        rzpTransfer: options.rzpTransfer,
        expectedHostAccountId
    });

    // 5. Evaluate Deferred Transfer Eligibility
    const eligibilityResult = await checkPendingTransferEligibility(booking, {
        hostInfo
    });

    // 6. Aggregate Anomaly and Discrepancy Flags
    const combinedFlags = [
        ...(paymentResult.flags || []),
        ...(transferResult.flags || [])
    ];

    // 7. Determine Final Reconciliation Status
    let payoutReconciliationStatus = "matched";

    const hasCriticalFlag = combinedFlags.some((f) =>
        f.includes("mismatch") ||
        f.includes("impossible") ||
        f.includes("error") ||
        f.includes("invalid") ||
        f.includes("cancelled_booking")
    );

    if (hasCriticalFlag) {
        payoutReconciliationStatus = "flagged";
    } else if (
        eligibilityResult.eligible ||
        (paymentResult.success && paymentResult.proposedPaymentStatus !== booking.paymentStatus) ||
        (transferResult.success && transferResult.hasTransferId && transferResult.proposedTransferStatus !== booking.transferStatus)
    ) {
        payoutReconciliationStatus = "pending_sync";
    } else {
        payoutReconciliationStatus = "matched";
    }

    // 8. Assemble Proposed Database Updates (Ready for atomic persistence by controllers/routes)
    const proposedUpdates = {
        paymentStatus: paymentResult.success ? paymentResult.proposedPaymentStatus : booking.paymentStatus,
        transferStatus: transferResult.success ? transferResult.proposedTransferStatus : booking.transferStatus,
        razorpay_reversal_id: transferResult.razorpay_reversal_id || booking.razorpay_reversal_id || null,
        transferFailureReason: transferResult.transferFailureReason || booking.transferFailureReason || null,
        transferProcessedAt: transferResult.transferProcessedAt || booking.transferProcessedAt || null,
        transferFailedAt: transferResult.transferFailedAt || booking.transferFailedAt || null,
        refundedAt: paymentResult.refundedAt || booking.refundedAt || null,
        reversalProcessedAt: transferResult.reversalProcessedAt || booking.reversalProcessedAt || null,
        payoutReconciliationStatus
    };

    return {
        success: true,
        bookingId: booking._id,
        payoutReconciliationStatus,
        isConsistent: payoutReconciliationStatus === "matched",
        payment: paymentResult,
        transfer: transferResult,
        pendingTransferEligibility: eligibilityResult,
        proposedUpdates,
        flags: combinedFlags,
        reconciledAt: new Date()
    };
}

module.exports = {
    toPaise,
    validateStateTransition,
    reconcilePayment,
    reconcileTransfer,
    checkPendingTransferEligibility,
    reconcileBookingPayout
};
