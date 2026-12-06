const mongoose = require("mongoose");
const Schema = mongoose.Schema;

const bookingSchema = new Schema({
    user: {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    listing: {
        type: Schema.Types.ObjectId,
        ref: "Listing",
        required: true
    },
    host: {
        type: Schema.Types.ObjectId,
        ref: "User"
    },
    platformCommission: {
        type: Number,
        default: 0,
        min: 0
    },
    hostPayout: {
        type: Number,
        default: 0,
        min: 0
    },
    razorpay_transfer_id: {
        type: String,
        default: null
    },
    razorpay_reversal_id: {
        type: String,
        default: null
    },
    transferStatus: {
        type: String,
        enum: ["pending", "processed", "failed", "reversed"],
        default: "pending"
    },
    transferFailureReason: {
        type: String,
        default: null
    },
    transferProcessedAt: {
        type: Date,
        default: null
    },
    transferFailedAt: {
        type: Date,
        default: null
    },
    refundedAt: {
        type: Date,
        default: null
    },
    reversalProcessedAt: {
        type: Date,
        default: null
    },
    payoutReconciliationStatus: {
        type: String,
        enum: ["matched", "pending_sync", "flagged"],
        default: "matched"
    },
    checkIn: {
        type: Date,
        required: true
    },
    checkOut: {
        type: Date,
        required: true
    },
    guests: {
        type: Number,
        default: 1,
        min: 1
    },
    totalPrice: {
        type: Number,
        min: 0
    },
    razorpay_order_id: {
        type: String
    },
    razorpay_payment_id: {
        type: String
    },
    paymentStatus: {
        type: String,
        enum: ["pending", "completed", "failed", "refunded"],
        default: "pending"
    },
    bookingStatus: {
        type: String,
        enum: ["confirmed", "cancelled"],
        default: "confirmed"
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
});

bookingSchema.index({ razorpay_payment_id: 1 }, { unique: true, sparse: true });
bookingSchema.index({ razorpay_order_id: 1 }, { unique: true, sparse: true });
bookingSchema.index({ razorpay_transfer_id: 1 }, { sparse: true });
bookingSchema.index({ razorpay_reversal_id: 1 }, { sparse: true });
bookingSchema.index({ host: 1, createdAt: -1 });
bookingSchema.index({ host: 1, transferStatus: 1 });

module.exports = mongoose.model("Booking", bookingSchema);

