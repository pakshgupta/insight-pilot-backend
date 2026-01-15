import { model, Schema, Types } from "mongoose";

const RefreshTokenSchema = new Schema(
  {
    userId: {
      type: Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    revokedAt: {
      type: Date,
    },
    deviceInfo: {
      type: String,
    },
    ipAddress: {
      type: String,
    },
  },
  { timestamps: true }
);

RefreshTokenSchema.index({ userId: 1, revokedAt: 1 });

export const RefreshToken = model("RefreshToken", RefreshTokenSchema);
