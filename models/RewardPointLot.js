import mongoose from "mongoose";

const RewardPointLotSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    source: { type: String, enum: ["registration", "order"], required: true },
    sourceKey: { type: String, required: true },
    pointsGranted: { type: Number, required: true, min: 1 },
    pointsRemaining: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, default: null, index: true },
  },
  { timestamps: true },
);

RewardPointLotSchema.index({ userId: 1, expiresAt: 1, createdAt: 1 });
RewardPointLotSchema.index({ source: 1, sourceKey: 1 }, { unique: true });

export default mongoose.models.RewardPointLot ||
  mongoose.model("RewardPointLot", RewardPointLotSchema);
