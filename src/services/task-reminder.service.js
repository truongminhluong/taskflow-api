import Task from "../models/task.model.js";
import PushDevice from "../models/push-device.model.js";
import ReminderDelivery from "../models/reminder-delivery.model.js";
import { getFirebaseMessaging } from "../config/firebase.js";
import { calculateReminderDate } from "../utils/recurring-task.js";

function reminderTime(task) {
  if (
    task.isCompleted ||
    !task.dueDate ||
    task.dueDateType === "date" ||
    task.dueDateType === "none"
  ) {
    return null;
  }

  return calculateReminderDate(task.dueDate, {
    reminderMinutesBefore: task.reminderMinutesBefore,
    reminderMonthsBefore: task.reminderMonthsBefore,
    timeZone:
      task.timeZoneId ||
      task.repeat?.timeZone ||
      "Asia/Ho_Chi_Minh",
  });
}

export async function runTaskReminders() {
  const now = new Date();

  // Cho phép gửi bù tối đa 15 phút khi tiến trình chạy chậm.
  const oldestAllowed = new Date(
    now.getTime() - 15 * 60_000,
  );

  const messaging = getFirebaseMessaging();
  const result = { accepted: 0, unknown: 0 };

  const tasks = Task.find({
    isCompleted: false,
    dueDate: { $type: "date" },
    $or: [
      { reminderMinutesBefore: { $gte: 0 } },
      { reminderMonthsBefore: 1 },
    ],
  })
    .lean()
    .cursor();

  for await (const task of tasks) {
    const scheduledAt = reminderTime(task);

    if (
      !scheduledAt ||
      scheduledAt > now ||
      scheduledAt < oldestAllowed
    ) {
      continue;
    }

    const devices = await PushDevice.find({
      userId: task.userId,
      platform: "android",
    }).lean();

    for (const device of devices) {
      const key = [
        String(task._id),
        scheduledAt.toISOString(),
        device.fid,
      ].join(":");

      let delivery;

      try {
        // Ghi nhận quyền gửi trước khi gọi Firebase.
        delivery = await ReminderDelivery.create({
          key,
          taskId: task._id,
          userId: task.userId,
          fid: device.fid,
          scheduledAt,
          status: "sending",
        });
      } catch (error) {
        if (error.code === 11000) continue;
        throw error;
      }

      // Đọc lại để kiểm tra task vừa bị sửa hoặc hoàn thành.
      const currentTask = await Task.findOne({
        _id: task._id,
        userId: task.userId,
      }).lean();

      const currentTime = currentTask
        ? reminderTime(currentTask)
        : null;

      const stillLinked = await PushDevice.exists({
        _id: device._id,
        userId: task.userId,
        fid: device.fid,
      });

      if (
        !stillLinked ||
        !currentTime ||
        currentTime.getTime() !== scheduledAt.getTime()
      ) {
        await ReminderDelivery.updateOne(
          { _id: delivery._id },
          { $set: { status: "cancelled" } },
        );
        continue;
      }

      try {
        await messaging.send({
          fid: device.fid,
          notification: {
            title: "Nhắc việc TaskFlow",
            body: currentTask.title,
          },
          data: {
            task_id: String(task._id),
            user_id: String(task.userId),
            reminder_id: String(delivery._id),
          },
          android: {
            priority: "high",
            notification: {
              channelId: "firebase_foreground",
              tag: String(delivery._id),
            },
          },
        });
      } catch (error) {
        result.unknown++;

        await ReminderDelivery.updateOne(
          { _id: delivery._id },
          {
            $set: {
              status: "unknown",
              errorCode: String(error.code || "unknown"),
            },
          },
        );

        console.error("Reminder send failed", {
          deliveryId: String(delivery._id),
          code: error.code,
        });

        continue;
      }

      result.accepted++;

      await ReminderDelivery.updateOne(
        { _id: delivery._id },
        { $set: { status: "sent" } },
      );
    }
  }

  return result;
}