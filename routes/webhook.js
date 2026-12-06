const express = require("express");
const router = express.Router();
const Razorpay = require("razorpay");
const Booking = require("../models/booking.js");
const Listing = require("../models/listing.js");
const User = require("../models/user.js");
const { getHostForListing } = require("../utils/hostAccountHelper.js");

const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/**
 * POST /webhooks/razorpay
 * Dedicated server-side webhook endpoint for Razorpay payment, refund, and Route transfer reconciliation.
 */
router.post("/razorpay", async (req, res) => {
    try {
        const webhookSignature = req.headers["x-razorpay-signature"];
        const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

        if (!webhookSignature || !webhookSecret) {
            console.warn("[Webhook] Rejected: Missing signature header or RAZORPAY_WEBHOOK_SECRET is not configured.");
            return res.status(400).json({ success: false, message: "Missing webhook signature or unconfigured secret." });
        }

        // Use the raw request body string captured by express.json({ verify })
        const rawPayload = req.rawBody || JSON.stringify(req.body);
        
        const isAuthentic = Razorpay.validateWebhookSignature(rawPayload, webhookSignature, webhookSecret);
        if (!isAuthentic) {
            console.warn("[Webhook] Rejected: HMAC SHA256 signature verification failed.");
            return res.status(400).json({ success: false, message: "Invalid webhook signature." });
        }

        const event = req.body.event;
        const payload = req.body.payload;

        console.log(`[Webhook] Verified event received: ${event}`);

        switch (event) {
            case "payment.captured": {
                const payment = payload.payment?.entity;
                if (payment) {
                    const paymentId = payment.id;
                    const orderId = payment.order_id;
                    
                    const booking = await Booking.findOne({
                        $or: [
                            { razorpay_payment_id: paymentId },
                            { razorpay_order_id: orderId }
                        ]
                    });

                    if (booking) {
                        // Guard: Do not overwrite terminal cancelled or refunded states
                        if (booking.bookingStatus !== "cancelled" && booking.paymentStatus !== "refunded") {
                            console.log(`[Webhook] Reconciling payment.captured for Booking ID: ${booking._id}`);
                            booking.paymentStatus = "completed";
                            booking.razorpay_payment_id = paymentId;
                            booking.bookingStatus = "confirmed";
                            booking.refundedAt = null;
                            await booking.save();
                        } else {
                            console.log(`[Webhook] Ignoring payment.captured for cancelled/refunded booking ID: ${booking._id}`);
                        }
                    } else {
                        console.log(`[Webhook] No matching booking found for payment.captured: ${paymentId}`);
                    }
                }
                break;
            }

            case "payment.failed": {
                const payment = payload.payment?.entity;
                if (payment) {
                    const paymentId = payment.id;
                    const orderId = payment.order_id;

                    const booking = await Booking.findOne({
                        $or: [
                            { razorpay_payment_id: paymentId },
                            { razorpay_order_id: orderId }
                        ]
                    });

                    // Only mark failed if booking was not already confirmed or completed by another successful attempt
                    if (booking && booking.bookingStatus !== "confirmed" && booking.paymentStatus !== "completed" && booking.paymentStatus !== "refunded") {
                        console.log(`[Webhook] Reconciling payment.failed for unconfirmed Booking ID: ${booking._id}`);
                        booking.paymentStatus = "failed";
                        await booking.save();
                    } else if (booking) {
                        console.log(`[Webhook] Ignoring payment.failed for already confirmed/completed/refunded Booking ID: ${booking._id}`);
                    }
                }
                break;
            }

            case "refund.processed": {
                const refund = payload.refund?.entity;
                if (refund) {
                    const paymentId = refund.payment_id;
                    const booking = await Booking.findOne({ razorpay_payment_id: paymentId });

                    if (booking) {
                        console.log(`[Webhook] Reconciling refund.processed for Booking ID: ${booking._id}`);
                        booking.paymentStatus = "refunded";
                        booking.bookingStatus = "cancelled";
                        if (!booking.refundedAt) {
                            booking.refundedAt = refund.created_at ? new Date(refund.created_at * 1000) : new Date();
                        }
                        await booking.save();
                    }
                }
                break;
            }

            case "refund.failed": {
                const refund = payload.refund?.entity;
                if (refund) {
                    console.error(`[Webhook] Refund failed on Razorpay for payment ID: ${refund.payment_id}`, {
                        refundId: refund.id,
                        status: refund.status
                    });
                }
                break;
            }

            case "transfer.processed": {
                const transfer = payload.transfer?.entity;
                if (transfer) {
                    const transferId = transfer.id;
                    const paymentSource = transfer.source;

                    const booking = await Booking.findOne({
                        $or: [
                            { razorpay_transfer_id: transferId },
                            { razorpay_payment_id: paymentSource }
                        ]
                    });

                    if (booking) {
                        // Guard: Do not overwrite terminal reversed transfer state
                        if (booking.transferStatus !== "reversed") {
                            console.log(`[Webhook] Reconciling transfer.processed for Booking ID: ${booking._id}`);
                            booking.transferStatus = "processed";
                            booking.razorpay_transfer_id = transferId;
                            if (!booking.transferProcessedAt) {
                                booking.transferProcessedAt = transfer.created_at ? new Date(transfer.created_at * 1000) : new Date();
                            }
                            booking.transferFailureReason = null;
                            booking.transferFailedAt = null;
                            booking.payoutReconciliationStatus = "matched";
                            await booking.save();
                        } else {
                            console.log(`[Webhook] Ignoring transfer.processed for already reversed transfer on Booking ID: ${booking._id}`);
                        }
                    }
                }
                break;
            }

            case "transfer.failed": {
                const transfer = payload.transfer?.entity;
                if (transfer) {
                    const transferId = transfer.id;
                    const paymentSource = transfer.source;

                    const booking = await Booking.findOne({
                        $or: [
                            { razorpay_transfer_id: transferId },
                            { razorpay_payment_id: paymentSource }
                        ]
                    });

                    if (booking) {
                        // Guard: Do not overwrite terminal reversed transfer state
                        if (booking.transferStatus !== "reversed") {
                            console.warn(`[Webhook] Reconciling transfer.failed for Booking ID: ${booking._id}`);
                            booking.transferStatus = "failed";
                            if (transferId && !booking.razorpay_transfer_id) {
                                booking.razorpay_transfer_id = transferId;
                            }
                            if (!booking.transferFailedAt) {
                                booking.transferFailedAt = transfer.created_at ? new Date(transfer.created_at * 1000) : new Date();
                            }
                            const failureReason = transfer.error?.description ||
                                                  transfer.error_description ||
                                                  transfer.failure_reason ||
                                                  "Transfer processing failed on Razorpay Route.";
                            booking.transferFailureReason = failureReason;
                            booking.payoutReconciliationStatus = "flagged";
                            await booking.save();
                        }
                    }
                }
                break;
            }

            case "transfer.reversed": {
                const transfer = payload.transfer?.entity || payload.reversal?.entity;
                if (transfer) {
                    const transferId = transfer.transfer_id || transfer.id;
                    const reversalId = payload.reversal?.entity?.id || transfer.reversal_id || (transfer.reversals?.items?.[0]?.id);

                    const booking = await Booking.findOne({ razorpay_transfer_id: transferId });
                    if (booking) {
                        console.log(`[Webhook] Reconciling transfer.reversed for Booking ID: ${booking._id}`);
                        booking.transferStatus = "reversed";
                        if (reversalId) {
                            booking.razorpay_reversal_id = reversalId;
                        }
                        if (!booking.reversalProcessedAt) {
                            booking.reversalProcessedAt = new Date();
                        }
                        booking.payoutReconciliationStatus = "matched";
                        await booking.save();
                    }
                }
                break;
            }

            case "account.activated": {
                const account = payload.account?.entity;
                if (account && account.id) {
                    await User.findOneAndUpdate(
                        { razorpay_account_id: account.id },
                        { hostOnboardingStatus: "active", isHost: true }
                    );
                    console.log(`[Webhook] Host Linked Account activated: ${account.id}`);
                }
                break;
            }

            case "account.rejected":
            case "account.suspended": {
                const account = payload.account?.entity;
                if (account && account.id) {
                    await User.findOneAndUpdate(
                        { razorpay_account_id: account.id },
                        { hostOnboardingStatus: "rejected" }
                    );
                    console.warn(`[Webhook] Host Linked Account ${event}: ${account.id}`);
                }
                break;
            }

            default:
                console.log(`[Webhook] Unhandled event type: ${event} (acknowledged)`);
                break;
        }

        // Acknowledge receipt to Razorpay
        return res.status(200).json({ status: "ok" });
    } catch (error) {
        console.error("[Webhook] Internal error processing webhook:", error);
        return res.status(500).json({ success: false, message: "Webhook processing error." });
    }
});

module.exports = router;
