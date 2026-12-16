import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import Task from "../src/models/task.model.js";
import taskService from "../src/services/task.service.js";
import {
  calculateNextDueDate,
  formatLocalDate,
  validateRepeatConfig,
} from "../src/utils/recurring-task.js";

test("validates recurring task configuration", () => {
  assert.equal(
    validateRepeatConfig({
      enabled: true,
      frequency: "weekly",
      interval: 1,
      weekdays: [1, 3, 5],
      endType: "never",
      timeZone: "Asia/Ho_Chi_Minh",
    }).valid,
    true
  );

  assert.equal(validateRepeatConfig({ enabled: false }).valid, true);
  assert.equal(
    validateRepeatConfig({
      enabled: true,
      frequency: "weekly",
      interval: 1,
      weekdays: [],
      endType: "never",
    }).valid,
    false
  );
  assert.equal(
    validateRepeatConfig({
      enabled: true,
      frequency: "monthly",
      interval: 1,
      weekdays: [],
      endType: "onDate",
      endDate: "2026-02-30",
    }).valid,
    false
  );
});

test("calculates daily recurrence in Asia/Ho_Chi_Minh without DST drift", () => {
  const repeat = {
    enabled: true,
    frequency: "daily",
    interval: 2,
    weekdays: [],
    endType: "never",
    timeZone: "Asia/Ho_Chi_Minh",
  };
  const next = calculateNextDueDate(
    new Date("2026-11-01T00:30:00Z"),
    repeat
  );
  assert.equal(formatLocalDate(next, "Asia/Ho_Chi_Minh"), "2026-11-03");
});

test("calculates weekly recurrence for selected weekdays", () => {
  const repeat = {
    enabled: true,
    frequency: "weekly",
    interval: 1,
    weekdays: [1, 3, 5],
    endType: "never",
    timeZone: "Asia/Ho_Chi_Minh",
  };
  const monday = new Date("2026-11-02T01:00:00Z");
  const next = calculateNextDueDate(monday, repeat);
  assert.equal(formatLocalDate(next, "Asia/Ho_Chi_Minh"), "2026-11-04");
});

test("weekly interval is anchored to the series start week", () => {
  const repeat = {
    enabled: true,
    frequency: "weekly",
    interval: 2,
    weekdays: [3, 5],
    anchorDate: "2026-11-02",
    endType: "never",
    timeZone: "Asia/Ho_Chi_Minh",
  };
  const tuesday = new Date("2026-11-02T17:00:00Z");
  const first = calculateNextDueDate(tuesday, repeat);
  assert.equal(formatLocalDate(first, repeat.timeZone), "2026-11-04");

  const friday = new Date("2026-11-06T02:00:00Z");
  const nextActiveWeek = calculateNextDueDate(friday, repeat);
  assert.equal(formatLocalDate(nextActiveWeek, repeat.timeZone), "2026-11-18");
});

test("weekly recurrence advances when completion is not on a selected weekday", () => {
  const repeat = {
    enabled: true,
    frequency: "weekly",
    interval: 2,
    weekdays: [3, 5],
    anchorDate: "2026-11-02",
    endType: "never",
    timeZone: "Asia/Ho_Chi_Minh",
  };
  const tuesday = new Date("2026-11-03T02:00:00Z");
  const next = calculateNextDueDate(tuesday, repeat);
  assert.equal(formatLocalDate(next, repeat.timeZone), "2026-11-04");
});

test("monthly recurrence clamps 31 and preserves the anchor day", () => {
  const repeat = {
    enabled: true,
    frequency: "monthly",
    interval: 1,
    weekdays: [],
    endType: "never",
    timeZone: "Asia/Ho_Chi_Minh",
    anchorDay: 31,
  };
  const january = new Date("2026-01-30T17:00:00Z");
  const february = calculateNextDueDate(january, repeat);
  assert.equal(formatLocalDate(february, "Asia/Ho_Chi_Minh"), "2026-02-28");
  const march = calculateNextDueDate(february, repeat);
  assert.equal(formatLocalDate(march, "Asia/Ho_Chi_Minh"), "2026-03-31");
});

test("monthly recurrence preserves anchors 29 and 30 across February", () => {
  for (const anchorDay of [29, 30]) {
    const repeat = {
      enabled: true,
      frequency: "monthly",
      interval: 1,
      endType: "never",
      timeZone: "Asia/Ho_Chi_Minh",
      anchorDay,
    };
    const january = new Date(`2026-01-${anchorDay}T03:00:00Z`);
    const february = calculateNextDueDate(january, repeat);
    assert.equal(
      formatLocalDate(february, repeat.timeZone),
      "2026-02-28"
    );
    const march = calculateNextDueDate(february, repeat);
    assert.equal(
      formatLocalDate(march, repeat.timeZone),
      `2026-03-${anchorDay}`
    );
  }
});

test("daily recurrence preserves local time in a timezone west of UTC", () => {
  const repeat = {
    enabled: true,
    frequency: "daily",
    interval: 1,
    endType: "never",
    timeZone: "America/Los_Angeles",
  };
  const current = new Date("2026-01-02T03:00:00Z");
  const next = calculateNextDueDate(current, repeat);
  assert.equal(formatLocalDate(next, repeat.timeZone), "2026-01-02");
  assert.equal(next.toISOString(), "2026-01-03T03:00:00.000Z");
});

test("recurring task fields and unique compound index are declared", () => {
  assert.equal(Task.schema.path("recurrenceId").options.index, true);
  assert.equal(Task.schema.path("occurrenceIndex").options.min, 1);
  assert.equal(Task.schema.path("repeat.enabled").defaultValue, false);
  assert.equal(Task.schema.path("repeat.anchorDate").defaultValue, null);
  assert.equal(
    Task.schema.path("repeat.timeZone").defaultValue,
    "Asia/Ho_Chi_Minh"
  );

  const indexes = Task.schema.indexes();
  assert.equal(
    indexes.some(
      ([fields, options]) =>
        fields.recurrenceId === 1 &&
        fields.occurrenceIndex === 1 &&
        options.unique === true
    ),
    true
  );
});

function mockTransaction(t) {
  const session = {
    async withTransaction(operation) { await operation(); },
    async endSession() {},
  };
  t.mock.method(mongoose, "startSession", async () => session);
  return session;
}

test("series edits affect pending occurrences but preserve completed task history", async (t) => {
  const session = mockTransaction(t);
  const originalFind = Task.find;
  const originalUpdateMany = Task.updateMany;
  const recurrenceId = "507f1f77bcf86cd799439099";
  const userId = "507f1f77bcf86cd799439011";
  const completed = {
    recurrenceId,
    userId,
    occurrenceIndex: 1,
    isCompleted: true,
    dueDate: new Date("2026-11-02T03:00:00Z"),
    repeat: { enabled: true, frequency: "daily", interval: 1 },
  };
  const pending = {
    recurrenceId,
    userId,
    occurrenceIndex: 2,
    isCompleted: false,
    dueDate: new Date("2026-11-03T03:00:00Z"),
    repeat: { enabled: true, frequency: "daily", interval: 1 },
  };
  const occurrences = [completed, pending];
  Task.find = () => ({
    session(actual) { assert.equal(actual, session); return this; },
    sort() { return this; },
    then(resolve) { return Promise.resolve(occurrences).then(resolve); },
  });
  Task.updateMany = async (filter, update, options) => {
    assert.equal(options.session, session);
    const matched = occurrences.filter(
      (occurrence) =>
        occurrence.recurrenceId === filter.recurrenceId &&
        occurrence.userId === filter.userId &&
        (filter.isCompleted === undefined ||
          occurrence.isCompleted === filter.isCompleted)
    );
    for (const occurrence of matched) {
      if (update.$set.repeat) occurrence.repeat = update.$set.repeat;
      if ("repeat.enabled" in update.$set) {
        occurrence.repeat.enabled = update.$set["repeat.enabled"];
      }
    }
    return { matchedCount: matched.length };
  };

  try {
    const result = await taskService.updateRecurringSeries(
      recurrenceId,
      userId,
      {
        enabled: true,
        frequency: "weekly",
        weekdays: [1, 3],
        interval: 2,
        endType: "never",
        timeZone: "Asia/Ho_Chi_Minh",
      }
    );
    assert.equal(result.active, true);
    assert.equal(completed.repeat.frequency, "daily");
    assert.equal(pending.repeat.frequency, "weekly");
    assert.equal(pending.repeat.anchorDate, "2026-11-02");
    assert.equal(pending.dueDate.toISOString(), "2026-11-03T03:00:00.000Z");
  } finally {
    Task.find = originalFind;
    Task.updateMany = originalUpdateMany;
  }
});

test("stopping a series preserves occurrence lineage and task history", async (t) => {
  const session = mockTransaction(t);
  const originalCountDocuments = Task.countDocuments;
  const originalUpdateMany = Task.updateMany;
  const recurrenceId = "507f1f77bcf86cd799439099";
  const userId = "507f1f77bcf86cd799439011";
  const completed = {
    recurrenceId,
    userId,
    occurrenceIndex: 1,
    isCompleted: true,
    repeat: { enabled: true, frequency: "daily" },
  };
  const pending = {
    recurrenceId,
    userId,
    occurrenceIndex: 2,
    isCompleted: false,
    repeat: { enabled: true, frequency: "daily" },
  };
  const occurrences = [completed, pending];
  Task.countDocuments = () => ({
    async session(actual) {
      assert.equal(actual, session);
      return occurrences.length;
    },
  });
  Task.updateMany = async (filter, update, options) => {
    assert.equal(options.session, session);
    const matched = occurrences.filter(
      (occurrence) =>
        occurrence.recurrenceId === filter.recurrenceId &&
        occurrence.userId === filter.userId &&
        (filter.isCompleted === undefined ||
          occurrence.isCompleted === filter.isCompleted)
    );
    for (const occurrence of matched) {
      if ("repeat.enabled" in update.$set) {
        occurrence.repeat.enabled = update.$set["repeat.enabled"];
      }
      if ("recurrenceStoppedAt" in update.$set) {
        occurrence.recurrenceStoppedAt = update.$set.recurrenceStoppedAt;
      }
    }
    return { matchedCount: matched.length };
  };

  try {
    const result = await taskService.deleteRecurringSeries(recurrenceId, userId);
    assert.equal(result.stopped, true);
    assert.equal(completed.repeat.enabled, true);
    assert.ok(completed.recurrenceStoppedAt instanceof Date);
    assert.equal(pending.repeat.enabled, false);
    assert.equal(completed.recurrenceId, recurrenceId);
    assert.equal(pending.recurrenceId, recurrenceId);
  } finally {
    Task.countDocuments = originalCountDocuments;
    Task.updateMany = originalUpdateMany;
  }
});
