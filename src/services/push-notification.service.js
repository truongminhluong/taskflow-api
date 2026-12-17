import PushDevice from "../models/push-device.model.js";
import Task from "../models/task.model.js";
import { getFirebaseMessaging } from "../config/firebase.js";
import { publicHttpError } from "../utils/http-error.js";

export async function sendTaskPushToUser({ userId, taskId }) {
  // Kiểm tra công việc thuộc đúng tài khoản nhận thông báo.
  const task = await Task.findOne({
    _id: taskId,
    userId,
  })
    .select("_id title")
    .lean();

  if (!task) {
    throw publicHttpError(
      404,
      "Không tìm thấy công việc.",
    );
  }

  const devices = await PushDevice.find({
    userId,
    platform: "android",
  })
    .select("_id fid updatedAt")
    .lean();

  const result = {
    total: devices.length,
    accepted: 0,
    failed: 0,
  };

  if (devices.length === 0) return result;

  const messaging = getFirebaseMessaging();

  for (const device of devices) {
    // Bỏ qua nếu thiết bị đã đăng xuất hoặc đổi tài khoản.
    const stillLinked = await PushDevice.exists({
      _id: device._id,
      fid: device.fid,
      userId,
      updatedAt: device.updatedAt,
    });

    if (!stillLinked) {
      result.total--;
      continue;
    }

    try {
      await messaging.send({
        fid: device.fid,
        notification: {
          title: "TaskFlow",
          body: task.title,
        },
        data: {
          task_id: String(task._id),
          user_id: String(userId),
        },
        android: {
          priority: "high",
          notification: {
            channelId: "firebase_foreground",
          },
        },
      });

      result.accepted++;
    } catch (error) {
      result.failed++;

      console.error("Gửi push thất bại", {
        code: error.code,
      });

      // Chỉ xóa đăng ký mà Firebase xác nhận không còn hợp lệ.
      if (
        error.code ===
        "messaging/registration-token-not-registered"
      ) {
        await PushDevice.deleteOne({
          _id: device._id,
          userId,
          fid: device.fid,
          updatedAt: device.updatedAt,
        });
      }
    }
  }

  return result;
}