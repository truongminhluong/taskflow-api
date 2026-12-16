import express from "express";
import PushDevice from "../models/push-device.model.js";

const router = express.Router();

function validateFid(req, res, next) {
  const fid = req.body?.fid;

  if (
    typeof fid !== "string" ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(fid)
  ) {
    return res.status(400).json({
      message: "ID thiết bị không hợp lệ.",
    });
  }

  next();
}

// Đăng ký hoặc cập nhật tài khoản đang dùng thiết bị.
router.put("/", validateFid, async (req, res) => {
  await PushDevice.updateOne(
    { fid: req.body.fid },
    {
      $set: {
        userId: req.user.userId,
        platform: "android",
        lastSeenAt: new Date(),
      },
    },
    {
      upsert: true,
      runValidators: true,
    },
  );

  return res.status(200).json({
    message: "Đã đăng ký thiết bị nhận thông báo.",
  });
});

// Gỡ liên kết thiết bị khi đăng xuất.
router.delete("/", validateFid, async (req, res) => {
  await PushDevice.deleteOne({
    fid: req.body.fid,
    userId: req.user.userId,
  });

  return res.status(200).json({
    message: "Đã gỡ thiết bị nhận thông báo.",
  });
});

export default router;