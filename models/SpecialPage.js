import mongoose from "mongoose";

const ImageAssetSchema = new mongoose.Schema(
  {
    url: { type: String, default: "" },
    public_id: { type: String, default: "" },
    alt: { type: String, default: "" },
  },
  { _id: false },
);

const OfferItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    offerPrice: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const SpecialPageSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, trim: true, lowercase: true },
    description: { type: String, default: "" },
    banner: { type: ImageAssetSchema, default: () => ({}) },
    cardImage: { type: ImageAssetSchema, default: () => ({}) },
    isActive: { type: Boolean, default: true },
    hasTimer: { type: Boolean, default: false },
    offerStartAt: { type: Date, default: null },
    offerEndAt: { type: Date, default: null },
    showOnOffersPage: { type: Boolean, default: true },
    showOfferBadge: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
    offerItems: { type: [OfferItemSchema], default: [] },
  },
  { timestamps: true },
);

SpecialPageSchema.index({ isActive: 1, hasTimer: 1, offerEndAt: 1 });
SpecialPageSchema.index({ isActive: 1, showOnOffersPage: 1, sortOrder: 1 });
SpecialPageSchema.index({ "offerItems.productId": 1 });

export function slugifySpecialPageName(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

SpecialPageSchema.pre("validate", function () {
  if (!this.slug && this.name) {
    this.slug = slugifySpecialPageName(this.name);
  }
});

export default mongoose.models.SpecialPage ||
  mongoose.model("SpecialPage", SpecialPageSchema);
