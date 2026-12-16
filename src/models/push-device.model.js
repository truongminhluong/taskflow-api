import mongoose from "mongoose";

const pushDeviceSchema = new mongoose.Schema(
  {
    fid: {
      type: String,
      required: true,
      maxlength: 200,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    platform: {
      type: String,
      enum: ["android"],
      required: true,
    },
    lastSeenAt: {
      type: Date,
      required: true,
    },
  },
  { timestamps: true },
);

pushDeviceSchema.index({ fid: 1 }, { unique: true });

export default mongoose.models.PushDevice ||
  mongoose.model("PushDevice", pushDeviceSchema);