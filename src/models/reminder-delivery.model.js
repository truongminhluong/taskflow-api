import mongoose from "mongoose";

const schema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
    },
    taskId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    fid: {
      type: String,
      required: true,
    },
    scheduledAt: {
      type: Date,
      required: true,
    },
    status: {
      type: String,
      enum: ["sending", "sent", "cancelled", "unknown"],
      required: true,
    },
    errorCode: String,
  },
  { timestamps: true },
);

schema.index({ key: 1 }, { unique: true });

export default mongoose.models.ReminderDelivery ||
  mongoose.model("ReminderDelivery", schema);