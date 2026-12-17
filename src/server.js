import "dotenv/config";
import mongoose from "mongoose";
import app from "./app.js";
import connectDB from "./config/db.js";
import { startTaskAssetCleanup } from "./services/task-asset-cleanup.service.js";
import { runTaskReminders } from "./services/task-reminder.service.js";
import ReminderDelivery from "./models/reminder-delivery.model.js";

const PORT = process.env.PORT || 3000;

const startServer = async () => {
  try {
    await connectDB();

    await ReminderDelivery.init();

let reminderRunning = false;

const executeReminders = async () => {
  if (reminderRunning) return;

  reminderRunning = true;

  try {
    const result = await runTaskReminders();
    console.log("REMINDER_RUN:", result);
  } catch (error) {
    console.error("REMINDER_RUN_FAILED:", {
      name: error.name,
      code: error.code,
    });
  } finally {
    reminderRunning = false;
  }
};

void executeReminders();

const reminderTimer = setInterval(executeReminders, 15_000);
reminderTimer.unref();

    const stopTaskAssetCleanup = startTaskAssetCleanup();

    const server = app.listen(PORT, "0.0.0.0", () => {
      console.log(`Máy chủ đang chạy tại http://localhost:${PORT}`);
      console.log("TaskFlow API đã sẵn sàng nhận yêu cầu!");
    });

    const shutdown = (signal) => {
      console.log(`\nNhận tín hiệu ${signal}. Đang tắt máy chủ...`);

      clearInterval(reminderTimer);

      server.close(async () => {
        stopTaskAssetCleanup();
        await mongoose.disconnect();
        console.log("Đã ngắt kết nối MongoDB.");
        process.exit(0);
      });
    };

    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
  } catch (error) {
    console.error("Không thể khởi động máy chủ.", {
      errorName: error.errorName,
      errorCode: error.errorCode,
    });

    process.exit(1);
  }
};

startServer();
