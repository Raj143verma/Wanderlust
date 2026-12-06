const Listing = require("../models/listing.js");
const User = require("../models/user.js");
const Booking = require("../models/booking.js");
const mbxGeocoding = require("@mapbox/mapbox-sdk/services/geocoding");
const mapToken = process.env.MAPBOX_TOKEN;
const geocodingClient = mbxGeocoding({ accessToken: mapToken });

/**
 * Escapes special regex characters to prevent regex injection attacks.
 * @param {string} text 
 * @returns {string}
 */
function escapeRegex(text) {
    if (typeof text !== "string") {
        return "";
    }
    return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
}

module.exports.index = async (req, res) => {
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

    if (rawCategory.length > 0 && rawCategory !== "all") {
        conditions.push({ category: rawCategory });
    }

    const filter = conditions.length > 0 ? { $and: conditions } : {};

    const allListings = await Listing.find(filter);
    res.render("listings/index", { 
        allListings,
        searchQuery: rawQuery,
        currentCategory: rawCategory
    });
};

module.exports.renderNewForm = (req,res) => {
    res.render("listings/new.ejs");
};

module.exports.showListing = async (req,res) =>{
    let {id} = req.params;
    const listing = await Listing.findById(id)
    .populate({ path: "reviews", populate: { path: "author" } })
    .populate("owner");
    if(!listing){
        req.flash("error", "Listing you requested for does not exist!");
        return res.redirect("/listings");
    }
    
    let hasBooked = false;
    if (req.user) {
        const booking = await Booking.findOne({ user: req.user._id, listing: listing._id, bookingStatus: "confirmed" });
        if (booking) hasBooked = true;
    }
    
    console.log(listing);
    res.render("listings/show.ejs",{listing, hasBooked});
   };

   module.exports.createListing = async (req, res) => {
   if (!req.file) {
     req.flash("error", "Please upload a listing image.");
     return res.redirect("/listings/new");
   }

   let response = await geocodingClient
     .forwardGeocode({
       query: `${req.body.listing.location}, ${req.body.listing.country}`,
       limit: 1
     })
     .send();

   if (!response.body.features || response.body.features.length === 0) {
     req.flash("error", "Could not find that location on the map. Please enter a valid city/region.");
     return res.redirect("/listings/new");
   }

   let url = req.file.path;
   let filename = req.file.filename;
   const newListing = new Listing(req.body.listing);
   newListing.owner = req.user._id;
   newListing.image = { url, filename };
   newListing.geometry = response.body.features[0].geometry;
   let savedListing = await newListing.save();
   await User.findByIdAndUpdate(req.user._id, { isHost: true });
   console.log(savedListing);
   req.flash("success", "Successfully created a new listing!");
   res.redirect("/listings");
   };


module.exports.renderEditForm = async (req, res) => {
       let { id } = req.params;
       const listing = await Listing.findById(id);
       if (!listing) {
            req.flash("error", "Listing you requested for does not exist!");
           return res.redirect("/listings");
       }
       let originalImageUrl = (listing.image && listing.image.url) ? listing.image.url : "/images/placeholder.svg";
       if (originalImageUrl.includes("/upload")) {
         originalImageUrl = originalImageUrl.replace("/upload", "/upload/w_250");
       }
       res.render("listings/edit.ejs",{listing, originalImageUrl});
   };

module.exports.updateListing = async (req, res) => {
   let { id } = req.params;
   let updateData = { ...req.body.listing };

   if (updateData.location) {
     try {
       const geoQuery = updateData.country ? `${updateData.location}, ${updateData.country}` : updateData.location;
       const response = await geocodingClient
         .forwardGeocode({ query: geoQuery, limit: 1 })
         .send();
       if (response.body.features && response.body.features.length > 0) {
         updateData.geometry = response.body.features[0].geometry;
       }
     } catch (geoErr) {
       console.warn("Re-geocoding warning during updateListing:", geoErr.message || geoErr);
     }
   }

   let listing = await Listing.findByIdAndUpdate(id, updateData);
   if (typeof req.file !== "undefined") {
     let url = req.file.path;
     let filename = req.file.filename;
     listing.image = { url, filename };
     await listing.save();
   }
   req.flash("success", "Successfully updated the listing!");
   res.redirect(`/listings/${id}`);
   };

module.exports.deleteListing = async (req, res) => {
   let { id } = req.params;
   let deleteListing = await Listing.findByIdAndDelete(id);
   console.log(deleteListing);
   req.flash("success", "Successfully deleted the listing!");
   res.redirect("/listings");
   };