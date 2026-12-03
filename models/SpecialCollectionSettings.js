import mongoose from "mongoose";

const { Schema } = mongoose;
const productIds = [{ type: Schema.Types.ObjectId, ref: "Product" }];

const BannerSchema = new Schema(
  {
    id: { type: String, required: true },
    imageUrl: { type: String, default: "" },
  },
  { _id: false },
);

const LeftImageCardSchema = new Schema(
  {
    id: { type: String, required: true },
    imageUrl: { type: String, default: "" },
    buttonName: { type: String, default: "" },
    link: { type: String, default: "" },
  },
  { _id: false },
);

const SettingsSchema = new Schema(
  {
    key: { type: String, default: "special-collection", unique: true },
    sectionOrder: {
      type: [String],
      default: ["section1", "section2", "section3", "section4"],
    },
    section1Enabled: { type: Boolean, default: true },
    section2Enabled: { type: Boolean, default: true },
    section3Enabled: { type: Boolean, default: true },
    section4Enabled: { type: Boolean, default: true },
    banners: {
      items: {
        type: [BannerSchema],
        default: () => [{ id: "banner-1", imageUrl: "" }],
      },
    },
    leftFeature: {
      imageCards: {
        type: [LeftImageCardSchema],
        default: () =>
          [1, 2, 3].map((number) => ({
            id: `left-card-${number}`,
            imageUrl: "",
            buttonName: "",
            link: "",
          })),
      },
      imageUrl: { type: String, default: "" },
      buttonName: { type: String, default: "" },
      link: { type: String, default: "" },
      title: { type: String, default: "Best Seller" },
      productIds: { type: productIds, default: [] },
    },
    categories: {
      categoryIds: [
        { type: Schema.Types.ObjectId, ref: "Category" },
      ],
    },
    flashSale: {
      title: { type: String, default: "Flash Sale" },
      timerEnabled: { type: Boolean, default: false },
      endsAt: { type: Date, default: null },
      productIds: { type: productIds, default: [] },
    },
    flashSaleBanner: {
      imageUrl: { type: String, default: "" },
    },
    latestProducts: {
      title: { type: String, default: "Latest Products" },
      productIds: { type: productIds, default: [] },
    },
    finalProducts: {
      title: { type: String, default: "" },
      productIds: { type: productIds, default: [] },
    },
    additionalProductSections: [
      new Schema(
        {
          id: { type: String, required: true },
          title: { type: String, default: "" },
          enabled: { type: Boolean, default: true },
          productIds: { type: productIds, default: [] },
        },
        { _id: false },
      ),
    ],
  },
  { timestamps: true },
);

export default mongoose.models.SpecialCollectionSettings ||
  mongoose.model("SpecialCollectionSettings", SettingsSchema);
