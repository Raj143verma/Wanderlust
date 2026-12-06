const mongoose = require("mongoose");
const Schema = mongoose.Schema;
const passportLocalMongooseModule = require("passport-local-mongoose");
const passportLocalMongoose = passportLocalMongooseModule.default || passportLocalMongooseModule;

const UserSchema = new Schema({
    email: {
        type: String,
        required: true,
        unique: true,
    },
    razorpay_account_id: {
        type: String,
        default: null
    },
    isHost: {
        type: Boolean,
        default: false
    },
    hostOnboardingStatus: {
        type: String,
        enum: ["not_started", "pending", "active", "rejected"],
        default: "not_started"
    },
    isAdmin: {
        type: Boolean,
        default: false
    }
});
UserSchema.plugin(passportLocalMongoose);

module.exports = mongoose.model("User", UserSchema);