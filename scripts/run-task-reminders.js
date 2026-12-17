import "dotenv/config";
import mongoose from "mongoose";
import { setTimeout as delay } from "node:timers/promises";

import connectDB from "../src/config/db.js";
import ReminderDelivery from "../src/models/reminder-delivery.model.js";
import { runTaskReminders } from "../src/services/task-reminder.service.js";

const watch = process.argv.includes("--watch");
let stopping = false;

process.on("SIGINT", () => {
  stopping = true;
});

process.on("SIGTERM", () => {
  stopping = true;
});

try {
  await connectDB();

  // Đợi unique index sẵn sàng trước khi gửi.
  await ReminderDelivery.init();

  do {
    const result = await runTaskReminders();
    console.log("REMINDER_RUN:", result);

    if (!watch || stopping) break;
    await delay(15_000);
  } while (!stopping);
} catch (error) {
  console.error("REMINDER_RUN_FAILED:", {
    name: error.name,
    code: error.code,
  });
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}