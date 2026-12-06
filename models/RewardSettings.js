import mongoose from "mongoose";

const RewardSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, unique: true, default: "default" },
    enabled: { type: Boolean, default: true },
    registrationPointsEnabled: { type: Boolean, default: true },
    registrationPoints: { type: Number, default: 50, min: 0 },
    purchaseRewardPercentage: { type: Number, default: 2, min: 0 },
    minPointsForRedemption: { type: Number, default: 100, min: 1 },
    pointsPerTk: { type: Number, default: 100, min: 1 },
    maxDiscountPerOrder: { type: Number, default: 200, min: 0 },
    expiryEnabled: { type: Boolean, default: true },
    validityDays: { type: Number, default: 180, min: 1 },
  },
  { timestamps: true },
);

export default mongoose.models.RewardSettings ||
  mongoose.model("RewardSettings", RewardSettingsSchema);
