import express from "express";
import PushDevice from "../models/push-device.model.js";
import { sendTaskPushToUser } from "../services/push-notification.service.js";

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

router.post("/test", async (req, res) => {
  const taskId = req.body?.task_id;

  if (
    typeof taskId !== "string" ||
    !/^[a-fA-F0-9]{24}$/.test(taskId)
  ) {
    return res.status(400).json({
      message: "ID công việc không hợp lệ.",
    });
  }

  const result = await sendTaskPushToUser({
    userId: req.user.userId,
    taskId,
  });

  return res.status(200).json({
    message: "Đã xử lý yêu cầu gửi thông báo.",
    data: result,
  });
});

export default router;