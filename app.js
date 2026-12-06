if(process.env.NODE_ENV !== "production"){
    require("dotenv").config();
}


const express = require("express");
const app = express();
const mongoose = require("mongoose");
const path = require("path");
const methodOverride = require("method-override");
const ejsMate = require("ejs-mate");
const ExpressError = require("./utils/ExpressError.js");
const listingRoutes = require("./routes/listing.js");
const reviewRoutes = require("./routes/review.js");
const session = require("express-session");
const {MongoStore} = require("connect-mongo");
const flash = require("connect-flash");
const passport = require("passport");
const LocalStrategy = require("passport-local");
const helmet = require("helmet");
const User = require("./models/user.js");
const userRoutes = require("./routes/user.js");
const webhookRoutes = require("./routes/webhook.js");
const hostRoutes = require("./routes/host.js");
const bookingRoutes = require("./routes/booking.js");
const adminRoutes = require("./routes/admin.js");

const dbUrl = process.env.ATLASDB_URI || "mongodb://localhost:27017/wanderlust";

main().then(() => {
    console.log("connected to DB");
})
.catch((err) => {
    console.log(err);
});
async function main(){
    await mongoose.connect(dbUrl);
}
 
app.set("view engine","ejs");
app.set("views",path.join(__dirname,"views"));

// Helmet security headers (safe configuration preserving Mapbox, Razorpay, Bootstrap, FontAwesome, Cloudinary)
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));

app.use(express.json({
    verify: (req, res, buf) => {
        req.rawBody = buf.toString();
    }
}));
app.use(express.urlencoded({ extended: true }));
app.use(methodOverride("_method"));
app.engine('ejs', ejsMate);
app.use(express.static(path.join(__dirname,"/public")));


const store = MongoStore.create({
    mongoUrl: dbUrl,
    touchAfter: 24 * 60 * 60,
    crypto: {
        secret: process.env.SESSION_SECRET,
    },
});

store.on("error", (err) => {
    console.log("Error in mongo store", err);
});


const sessionOptions = {
    store,
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: true,
    cookie: {
        expires: Date.now() + 1000 * 60 * 60 * 24 * 7, // 1 week
        maxAge: 1000 * 60 * 60 * 24 * 7, // 1 week
        httpOnly: true,
        secure: process.env.NODE_ENV === "production"
    },
}

 app.get("/",(req,res)=> {
    res.redirect("/listings");
 });


app.use(session(sessionOptions));
app.use(flash());

app.use(passport.initialize());
app.use(passport.session());
passport.use(new LocalStrategy(User.authenticate()));
passport.serializeUser(User.serializeUser());
passport.deserializeUser(User.deserializeUser());

app.use((req, res, next) => {
    res.locals.success = req.flash("success");
    res.locals.error = req.flash("error");
    res.locals.currentUser = req.user;
    next();
});




app.use("/listings", listingRoutes);
// Direct mapping to properly handle fetch from JS
app.get("/api/listings", (req, res, next) => {
    req.url = "/listings/api/listings";
    app.handle(req, res, next);
});
app.use("/listings/:id/reviews", reviewRoutes);
app.use("/webhooks", webhookRoutes);
app.use("/host", hostRoutes);
app.use("/bookings", bookingRoutes);
app.use("/admin", adminRoutes);
app.get("/privacy", (req, res) => {
    res.render("privacy");
});
app.get("/terms", (req, res) => {
    res.render("terms");
});
app.use("/", userRoutes);

app.use((req, res, next) => {
    next(new ExpressError("Page Not Found", 404));
});

 app.use((err, req, res, next) => {
     let { statusCode = 500, message = "Something went wrong" } = err;
    // res.status(statusCode).send(message);
    res.status(statusCode).render("error", { message, statusCode });
 });

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
    console.log(`Server is listening to port ${PORT}`);
});