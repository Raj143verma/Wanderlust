const Booking = require("../models/booking.js");

/**
 * Customer Trips & Bookings Controller
 * Authoritatively retrieves and categorizes reservations for the authenticated customer.
 */
module.exports.myBookings = async (req, res) => {
    // 1. Authoritative Customer Identity (Strictly from authenticated session, never client inputs)
    const customerId = req.user._id;

    // 2. Query bookings belonging strictly to this user
    const bookings = await Booking.find({ user: customerId })
        .populate({
            path: "listing",
            select: "title image price location country owner"
        })
        .sort({ checkIn: -1 });

    // 3. Normalized Date Grouping (Active, Upcoming, Past)
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const upcomingTrips = [];
    const activeTrips = [];
    const pastTrips = [];

    for (const booking of bookings) {
        const isConfirmed = booking.bookingStatus === "confirmed";
        const isCancelled = booking.bookingStatus === "cancelled";

        const checkInDate = booking.checkIn ? new Date(booking.checkIn) : null;
        const checkOutDate = booking.checkOut ? new Date(booking.checkOut) : null;

        // Cancelled bookings remain visible in history / past trips
        if (isCancelled) {
            pastTrips.push(booking);
            continue;
        }

        if (checkInDate && checkOutDate && isConfirmed) {
            const checkInNorm = new Date(checkInDate.getFullYear(), checkInDate.getMonth(), checkInDate.getDate());
            const checkOutNorm = new Date(checkOutDate.getFullYear(), checkOutDate.getMonth(), checkOutDate.getDate());

            if (checkInNorm > today) {
                // Upcoming: check-in is in the future
                upcomingTrips.push(booking);
            } else if (checkInNorm <= today && checkOutNorm > today) {
                // Active: check-in reached or ongoing, check-out has not passed yet
                activeTrips.push(booking);
            } else {
                // Past: stay has concluded
                pastTrips.push(booking);
            }
        } else {
            pastTrips.push(booking);
        }
    }

    // Sort upcoming trips chronologically (soonest check-in first)
    upcomingTrips.sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn));

    // 4. Render My Trips view
    res.render("bookings/index.ejs", {
        upcomingTrips,
        activeTrips,
        pastTrips,
        totalBookings: bookings.length
    });
};
