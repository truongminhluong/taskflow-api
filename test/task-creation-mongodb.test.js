import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import app from "../src/app.js";
import Task from "../src/models/task.model.js";
import TaskAsset from "../src/models/task-asset.model.js";
import User from "../src/models/user.model.js";

const mongodBinary = process.env.TASKFLOW_TEST_MONGOD;
const timeZone = "Asia/Ho_Chi_Minh";
const timedDate = {
  dueDateType: "dateTime",
  dueDate: "2030-01-31T00:30:00+07:00",
  timeZoneId: timeZone,
};

async function startMongoReplicaSet(t) {
  const directory = await mkdtemp(join(tmpdir(), "taskflow-mongo-test-"));
  let mongod;
  let stopped;
  t.after(async () => {
    try {
      await mongoose.disconnect();
    } finally {
      if (mongod) {
        mongod.kill("SIGTERM");
        await stopped;
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  const address = `127.0.0.1:${port}`;
  const logPath = join(directory, "mongod.log");
  await new Promise((resolve, reject) => {
    reservation.close((error) => error ? reject(error) : resolve());
  });

  mongod = spawn(mongodBinary, [
    "--bind_ip", "127.0.0.1",
    "--port", String(port),
    "--dbpath", directory,
    "--logpath", logPath,
    "--replSet", "taskflowTest",
  ], { stdio: "ignore" });
  stopped = new Promise((resolve) => mongod.once("close", resolve));
  await once(mongod, "spawn");

  const client = new mongoose.mongo.MongoClient(
    `mongodb://${address}/?directConnection=true`,
    { serverSelectionTimeoutMS: 10_000 },
  );
  try {
    const admin = client.db("admin");
    const { pid } = await admin.command({ serverStatus: 1 });
    assert.equal(pid, mongod.pid, "MongoDB must be the process started by this test");
    await admin.command({
      replSetInitiate: { _id: "taskflowTest", members: [{ _id: 0, host: address }] },
    });
  } finally {
    await client.close();
  }

  await mongoose.connect(
    `mongodb://${address}/taskflow_test?replicaSet=taskflowTest`,
    { serverSelectionTimeoutMS: 10_000 },
  );
  await Promise.all([Task.init(), TaskAsset.init(), User.init()]);
}

// TASKFLOW_TEST_MONGOD=mongod npm test
test("task creation over HTTP with a temporary MongoDB replica set", {
  skip: mongodBinary ? false : "Set TASKFLOW_TEST_MONGOD to a local mongod executable.",
  timeout: 40_000,
}, async (t) => {
  await startMongoReplicaSet(t);

  const secret = "taskflow-throwaway-integration-test-secret";
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  t.after(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/tasks`;
  const ownerId = new mongoose.Types.ObjectId();
  await User.create({
    _id: ownerId,
    name: "Test task owner",
    email: "task-owner@example.test",
    password: "unused task owner credential",
  });
  const token = jwt.sign({ userId: ownerId.toString() }, secret, { algorithm: "HS256" });
  const taskFields = { title: "Lập kế hoạch", category: "Công việc" };

  async function request(path, method, body) {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, payload: await response.json() };
  }

  async function createTask(fields) {
    const created = await request("", "POST", { ...taskFields, ...fields });
    assert.equal(created.status, 201, created.payload.message);
    const task = created.payload.data;
    const stored = await Task.findById(task._id);
    assert.equal(stored.userId.toString(), ownerId.toString());
    const fetched = await request(`/${task._id}`, "GET");
    assert.equal(fetched.status, 200, fetched.payload.message);
    assert.deepEqual(fetched.payload.data, task);
    return { task, stored };
  }

  await t.test("persists JWT revocation when resetting a password", async () => {
    const base = new URL(baseUrl).origin;
    const email = "reset-session@example.test";
    const password = "Initial-test-password!";
    const newPassword = "Replacement-test-password!";
    const post = (path, body) => fetch(`${base}/api/auth/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const authenticated = (path, sessionToken) => fetch(`${base}/api/${path}`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });

    const registered = await post("register", { name: "Reset test", email, password });
    assert.equal(registered.status, 201);
    const { data: { user } } = await registered.json();
    // Simulate an existing account created before the server tracked JWT versions.
    await User.updateOne({ _id: user.id }, { $unset: { sessionVersion: 1 } });
    const legacyToken = jwt.sign({ userId: user.id }, secret, { expiresIn: "7d" });
    const login = await post("login", { email, password });
    assert.equal(login.status, 200);
    assert.equal(login.headers.get("cache-control"), "no-store");
    const { data: { token: oldToken } } = await login.json();
    assert.equal((await authenticated("auth/me", legacyToken)).status, 200);
    assert.equal((await authenticated("auth/me", oldToken)).status, 200);

    const resetToken = randomBytes(32).toString("hex");
    await User.updateOne({ _id: user.id }, { $set: {
      resetTokenHash: createHash("sha256").update(resetToken).digest("hex"),
      resetTokenExpires: new Date(Date.now() + 60_000),
    } });
    const resets = await Promise.all([
      post("reset-password", { email, resetToken, newPassword }),
      post("reset-password", { email, resetToken, newPassword }),
    ]);
    assert.deepEqual(resets.map(({ status }) => status).sort(), [200, 400]);

    const stored = await User.collection.findOne({ email });
    assert.equal(stored?.sessionVersion, 1);
    assert.equal(stored?.resetTokenHash, undefined);
    const revoked = await Promise.all([
      authenticated("auth/me", legacyToken),
      authenticated("auth/me", oldToken),
      authenticated("tasks", oldToken),
    ]);
    assert.deepEqual(revoked.map(({ status }) => status), [401, 401, 401]);
    assert.equal((await authenticated("tasks", token)).status, 200);
    assert.equal((await post("login", { email, password })).status, 401);

    const nextLogin = await post("login", { email, password: newPassword });
    assert.equal(nextLogin.status, 200);
    const { data: { token: newToken } } = await nextLogin.json();
    assert.equal((await authenticated("auth/me", newToken)).status, 200);
    assert.equal((await authenticated("tasks", newToken)).status, 200);
    assert.equal((await post("reset-password", { email, resetToken, newPassword })).status, 400);
    assert.equal((await authenticated("auth/me", newToken)).status, 200);
  });

  const dateCases = [
    {
      name: "without a date",
      input: { dueDateType: "none" },
      expected: { dueDateType: "none", dueDate: null, dueDateDate: null, timeZoneId: null },
    },
    {
      name: "with a calendar date only",
      input: { dueDateType: "date", dueDateDate: "2030-01-31" },
      expected: { dueDateType: "date", dueDate: null, dueDateDate: "2030-01-31", timeZoneId: null },
    },
    {
      name: "with a timestamp across the Vietnam-to-UTC date boundary",
      input: { ...timedDate, reminderMinutesBefore: 0 },
      expected: {
        dueDateType: "dateTime",
        dueDate: "2030-01-30T17:30:00.000Z",
        dueDateDate: null,
        timeZoneId: timeZone,
        reminderMinutesBefore: 0,
      },
    },
  ];
  for (const { name, input, expected } of dateCases) {
    await t.test(`creates a task ${name}`, async () => {
      const { task, stored } = await createTask(input);
      for (const [field, value] of Object.entries(expected)) {
        assert.deepEqual(task[field], value, `HTTP field ${field}`);
        const persisted = stored[field];
        assert.deepEqual(
          persisted instanceof Date ? persisted.toISOString() : persisted,
          value,
          `MongoDB field ${field}`,
        );
      }
    });
  }

  const attachment = {
    publicId: "taskflow/test/task-creation",
    name: "photo.png",
    url: "https://res.cloudinary.com/example/image/upload/photo.png",
    mimeType: "image/png",
    sizeBytes: 100,
  };
  const asset = await TaskAsset.create({ ...attachment, ownerId, uploadState: "complete" });

  await t.test("creates a task and attaches an uploaded asset in one transaction", async () => {
    const { task } = await createTask({ attachments: [attachment] });
    assert.deepEqual(task.attachments, [attachment]);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, 1);
  });

  await t.test("rolls back the asset reference when document validation fails", async () => {
    const title = "x".repeat(201);
    const before = await TaskAsset.findById(asset._id);
    const result = await request("", "POST", { ...taskFields, title, attachments: [attachment] });
    assert.equal(result.status, 400, result.payload.message);
    assert.equal(await Task.exists({ userId: ownerId, title }), null);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before.referenceCount);
  });

  await t.test("creates a recurring task and persists the next monthly occurrence", async () => {
    const { task } = await createTask({
      ...timedDate,
      attachments: [attachment],
      repeat: {
        enabled: true,
        frequency: "monthly",
        timeZone,
        endType: "afterOccurrences",
        maxOccurrences: 2,
      },
    });
    assert.ok(task.recurrenceId);
    assert.equal(task.occurrenceIndex, 1);
    assert.equal(task.repeat.anchorDate, "2030-01-31");
    const completed = await request(`/${task._id}/complete`, "PATCH");
    assert.equal(completed.status, 200, completed.payload.message);
    const next = await Task.findOne({ recurrenceId: task.recurrenceId, occurrenceIndex: 2 });
    assert.ok(next);
    assert.equal(next.dueDate.toISOString(), "2030-02-27T17:30:00.000Z");
    assert.deepEqual(next.toJSON().attachments, [attachment]);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, 3);
  });

  await t.test("rejects incompatible reminder options in both HTTP and model validation", async () => {
    const options = { ...timedDate, reminderMinutesBefore: 0, reminderMonthsBefore: 1 };
    const title = "Lời nhắc không hợp lệ";
    const result = await request("", "POST", { ...taskFields, ...options, title });
    assert.equal(result.status, 400, result.payload.message);
    assert.equal(await Task.exists({ userId: ownerId, title }), null);
    await assert.rejects(
      new Task({ ...taskFields, ...options, userId: ownerId }).validate(),
      (error) => error.name === "ValidationError" && !!error.errors.reminderMonthsBefore,
    );
  });

  function createRecurring(fields = {}, repeat = {}) {
    return createTask({
      ...timedDate,
      ...fields,
      repeat: { enabled: true, frequency: "daily", timeZone, ...repeat },
    });
  }

  function complete(task) {
    return request(`/${task._id}/complete`, "PATCH");
  }

  function occurrences(task) {
    return Task.find({ userId: ownerId, recurrenceId: task.recurrenceId })
      .sort({ occurrenceIndex: 1 });
  }

  async function withCollectionValidator(model, validator, run) {
    const collection = model.collection.name;
    const db = mongoose.connection.db;
    await db.command({ collMod: collection, validator });
    try {
      await run();
    } finally {
      await db.command({ collMod: collection, validator: {} });
    }
  }

  async function assertCompleted(task, result) {
    assert.equal(result.status, 200, result.payload.message);
    assert.equal(result.payload.data._id, task._id);
    assert.equal(result.payload.data.isCompleted, true);
    assert.ok(Number.isFinite(Date.parse(result.payload.data.completedAt)));
    const stored = await Task.findById(task._id);
    assert.equal(stored.isCompleted, true);
    assert.equal(stored.completedAt.toISOString(), result.payload.data.completedAt);
    return stored;
  }

  await t.test("completes a regular task and preserves completedAt on retry", async () => {
    const { task } = await createTask({});
    const result = await complete(task);
    const stored = await assertCompleted(task, result);
    assert.equal(stored.recurrenceId, null);
    assert.equal((await complete(task)).payload.data.completedAt, result.payload.data.completedAt);
  });

  for (const [repeat, nextDate] of [
    [{ frequency: "daily" }, "2030-01-31T17:30:00.000Z"],
    [{ frequency: "weekly", weekdays: [4] }, "2030-02-06T17:30:00.000Z"],
  ]) {
    await t.test(`completes a ${repeat.frequency} task in Vietnam time`, async () => {
      const { task } = await createRecurring({}, repeat);
      const stored = await assertCompleted(task, await complete(task));
      assert.ok(stored.recurrenceAdvancedAt);
      const series = await occurrences(task);
      assert.equal(series.length, 2);
      assert.equal(series[1].occurrenceIndex, 2);
      assert.equal(series[1].isCompleted, false);
      assert.equal(series[1].dueDate.toISOString(), nextDate);
      assert.equal(series[1].repeat.timeZone, timeZone);
    });
  }

  for (const repeat of [
    { endType: "afterOccurrences", maxOccurrences: 1 },
    { endType: "onDate", endDate: "2030-01-31" },
  ]) {
    await t.test(`completes the final task for ${repeat.endType} without creating another task`, async () => {
      const { task } = await createRecurring({ attachments: [attachment] }, repeat);
      const before = (await TaskAsset.findById(asset._id)).referenceCount;
      const stored = await assertCompleted(task, await complete(task));
      assert.ok(stored.recurrenceAdvancedAt);
      await assertCompleted(task, await complete(task));
      assert.equal((await occurrences(task)).length, 1);
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
    });
  }

  await t.test("completes a stopped series without creating another occurrence", async () => {
    const { task } = await createRecurring();
    const stopped = await request(`/recurring-series/${task.recurrenceId}`, "DELETE");
    assert.equal(stopped.status, 200, stopped.payload.message);
    await assertCompleted(task, await complete(task));
    assert.equal((await occurrences(task)).length, 1);
  });

  await t.test("rolls back task completion and asset increment when MongoDB rejects the successor insert", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    await withCollectionValidator(Task, {
      $or: [{ recurrenceId: { $ne: new mongoose.Types.ObjectId(task.recurrenceId) } }, { occurrenceIndex: 1 }],
    }, async () => {
      const failed = await complete(task);
      assert.equal(failed.status, 500);
      const series = await occurrences(task);
      assert.equal(series.length, 1);
      assert.equal(series[0].isCompleted, false);
      assert.equal(series[0].completedAt, null);
      assert.equal(series[0].recurrenceAdvancedAt, null);
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
    });

    await assertCompleted(task, await complete(task));
    assert.equal((await occurrences(task)).length, 2);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before + 1);
  });

  await t.test("rolls back prior writes when MongoDB rejects the second attachment reference increment", async () => {
    const otherAttachment = { ...attachment, publicId: "taskflow/test/second-reference" };
    const otherAsset = await TaskAsset.create({ ...otherAttachment, ownerId, uploadState: "complete" });
    const { task } = await createRecurring({ attachments: [attachment, otherAttachment] });
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    await withCollectionValidator(TaskAsset, {
      $or: [{ _id: { $ne: otherAsset._id } }, { referenceCount: { $lte: 1 } }],
    }, async () => {
      const failed = await request(`/${task._id}`, "PATCH", { isCompleted: true, title: "Chưa được ghi" });
      assert.equal(failed.status, 500);
      const series = await occurrences(task);
      assert.equal(series.length, 1);
      assert.equal(series[0].title, task.title);
      assert.equal(series[0].isCompleted, false);
      assert.equal(series[0].completedAt, null);
      assert.equal(series[0].recurrenceAdvancedAt, null);
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
      assert.equal((await TaskAsset.findById(otherAsset._id)).referenceCount, 1);
    });

    await assertCompleted(task, await complete(task));
    assert.equal((await occurrences(task)).length, 2);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before + 1);
    assert.equal((await TaskAsset.findById(otherAsset._id)).referenceCount, 2);
  });

  await t.test("concurrent completion and sequential retry add one successor and one asset reference", async () => {
    const { task } = await createRecurring({
      attachments: [attachment],
      reminderMonthsBefore: 1,
    });
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    const results = await Promise.all(Array.from({ length: 6 }, () => complete(task)));
    for (const result of results) {
      await assertCompleted(task, result);
    }
    const retried = await complete(task);
    assert.equal(retried.payload.data.completedAt, results[0].payload.data.completedAt);
    const series = await occurrences(task);
    assert.deepEqual(series.map((item) => item.occurrenceIndex), [1, 2]);
    assert.deepEqual(series[1].toJSON().attachments, [attachment]);
    assert.equal(series[1].reminderMinutesBefore, null);
    assert.equal(series[1].reminderMonthsBefore, 1);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before + 1);
  });

  await t.test("reuses an existing successor when retrying a legacy task without its advancement marker", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    await assertCompleted(task, await complete(task));
    const [, successor] = await occurrences(task);
    await Task.updateOne({ _id: task._id }, { $set: { recurrenceAdvancedAt: null } });
    const before = (await TaskAsset.findById(asset._id)).referenceCount;

    const stored = await assertCompleted(task, await complete(task));
    const series = await occurrences(task);
    assert.ok(stored.recurrenceAdvancedAt);
    assert.equal(series.length, 2);
    assert.equal(series[1]._id.toString(), successor._id.toString());
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
  });

  await t.test("applies other fields when completing a regular task via PATCH", async () => {
    const { task } = await createTask({});
    const edits = { title: "Tên đã sửa", description: "Mô tả mới", priority: "high" };
    const result = await request(`/${task._id}`, "PATCH", { ...edits, isCompleted: true });
    const stored = await assertCompleted(task, result);
    for (const [field, value] of Object.entries(edits)) {
      assert.equal(result.payload.data[field], value);
      assert.equal(stored[field], value);
    }
  });

  await t.test("rejects a combined PATCH whose reminder conflicts with the stored reminder", async () => {
    const { task } = await createTask({ ...timedDate, reminderMonthsBefore: 1 });
    const result = await request(`/${task._id}`, "PATCH", {
      isCompleted: true,
      reminderMinutesBefore: 30,
    });
    assert.equal(result.status, 400);
    const stored = await Task.findById(task._id);
    assert.equal(stored.isCompleted, false);
    assert.equal(stored.completedAt, null);
    assert.equal(stored.reminderMinutesBefore, null);
    assert.equal(stored.reminderMonthsBefore, 1);
  });

  await t.test("validates the combined PATCH and creates the successor from the edited task", async () => {
    const { task } = await createRecurring();
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    const invalid = await request(`/${task._id}`, "PATCH", {
      isCompleted: true, title: "x".repeat(201), attachments: [attachment],
    });
    assert.equal(invalid.status, 400);
    const notCompleted = await Task.findById(task._id);
    assert.equal(notCompleted.isCompleted, false);
    assert.equal(notCompleted.completedAt, null);
    assert.equal((await occurrences(task)).length, 1);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);

    const edits = {
      ...timedDate,
      dueDate: "2030-02-02T00:30:00+07:00",
      title: "Việc định kỳ mới",
      description: "Mô tả mới",
      priority: "high",
      reminderMinutesBefore: 30,
      attachments: [attachment],
    };
    const result = await request(`/${task._id}`, "PATCH", { ...edits, isCompleted: true });
    const stored = await assertCompleted(task, result);
    const series = await occurrences(task);
    assert.equal(series.length, 2);
    assert.equal(result.payload.data.dueDate, "2030-02-01T17:30:00.000Z");
    assert.equal(stored.dueDate.toISOString(), result.payload.data.dueDate);
    assert.equal(series[1].dueDate.toISOString(), "2030-02-02T17:30:00.000Z");
    for (const [field, value] of Object.entries(edits)) {
      if (field === "dueDate") continue;
      assert.deepEqual(result.payload.data[field], value, field);
      assert.deepEqual(series[1].toJSON()[field], value, field);
    }
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before + 2);
  });

  const boundedRule = {
    enabled: true, frequency: "daily", timeZone, endType: "onDate", endDate: "2030-01-30",
  };

  function undo(task, revision) {
    return request(`/${task._id}`, "PATCH", {
      isCompleted: false,
      ...(revision !== undefined && { ifRecurrenceRevision: revision }),
    });
  }

  async function assertReopened(task, result) {
    assert.equal(result.status, 200, result.payload.message);
    assert.equal(result.payload.data._id, task._id);
    assert.equal(result.payload.data.isCompleted, false);
    const stored = await Task.findById(task._id);
    assert.equal(stored.isCompleted, false);
    assert.equal(stored.completedAt, null);
    assert.equal(stored.recurrenceAdvancedAt, null);
    return stored;
  }

  await t.test("undo reopens a final occurrence with no successor and clears advancement", async () => {
    const { task } = await createRecurring({}, { endType: "afterOccurrences", maxOccurrences: 1 });
    const done = await complete(task);
    await assertCompleted(task, done);
    await assertReopened(task, await undo(task, done.payload.data.recurrenceRevision));
    assert.equal((await occurrences(task)).length, 1);
    await assertCompleted(task, await complete(task));
    assert.equal((await occurrences(task)).length, 1);
  });

  await t.test("undo deletes a pristine successor once, reconciles photo references, and allows completing again", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    const originalCompletion = { isCompleted: true, ifRecurrenceRevision: task.recurrenceRevision };
    const done = await request(`/${task._id}`, "PATCH", originalCompletion);
    await assertCompleted(task, done);
    const repeated = await request(`/${task._id}`, "PATCH", originalCompletion);
    assert.equal(repeated.status, 200, repeated.payload.message);
    assert.equal(repeated.payload.data.recurrenceRevision, done.payload.data.recurrenceRevision);
    const [, successor] = await occurrences(task);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before + 1);

    const revision = done.payload.data.recurrenceRevision;
    const results = await Promise.all(Array.from({ length: 4 }, () => undo(task, revision)));
    for (const result of results) {
      assert.equal(result.status, 200, result.payload.message);
      assert.equal(result.payload.removedOccurrenceId, successor._id.toString());
      assert.equal(result.payload.data.recurrenceRevision, results[0].payload.data.recurrenceRevision);
    }
    await assertReopened(task, results[0]);
    assert.equal(await Task.findById(successor._id), null);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
    await assertReopened(task, await undo(task));
    const staleCompletion = await request(`/${task._id}`, "PATCH", originalCompletion);
    assert.equal(staleCompletion.status, 409, staleCompletion.payload.message);
    assert.equal((await occurrences(task)).length, 1);

    await assertCompleted(task, await complete(task));
    const regenerated = await occurrences(task);
    assert.equal(regenerated.length, 2);
    assert.notEqual(regenerated[1]._id.toString(), successor._id.toString());
    assert.deepEqual(regenerated[1].toJSON().attachments, [attachment]);
    const stale = await undo(task, revision);
    assert.equal(stale.status, 409, stale.payload.message);
    assert.equal((await occurrences(task))[0].isCompleted, true);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before + 1);
  });

  await t.test("competing undo and completion retry cannot recreate a successor after undo", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    const references = (await TaskAsset.findById(asset._id)).referenceCount;
    const done = await complete(task);
    await assertCompleted(task, done);
    const revision = done.payload.data.recurrenceRevision;
    const [reopened, repeated] = await Promise.all([
      undo(task, revision),
      request(`/${task._id}`, "PATCH", { isCompleted: true, ifRecurrenceRevision: revision }),
    ]);
    await assertReopened(task, reopened);
    assert.ok(repeated.status === 200 || repeated.status === 409);
    assert.equal((await occurrences(task)).length, 1);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, references);
  });

  for (const successorState of ["edited", "completed", "legacy", "legacy without an index"]) {
    await t.test(`undo returns 409 for a ${successorState} successor and preserves history`, async () => {
      const { task } = await createRecurring({ attachments: [attachment] });
      await assertCompleted(task, await complete(task));
      const [, successor] = await occurrences(task);
      if (successorState === "edited") {
        const edited = await request(`/${successor._id}`, "PATCH", { title: "Nội dung đã chỉnh" });
        assert.equal(edited.status, 200, edited.payload.message);
        await Task.collection.updateOne({ _id: successor._id }, { $set: { updatedAt: successor.updatedAt } });
      } else if (successorState === "completed") {
        await assertCompleted({ _id: successor._id.toString() }, await complete(successor));
      } else {
        await Task.deleteOne({ _id: successor._id });
        // Insert old data without provenance, regardless of the field names used by the new implementation.
        const legacyFields = {
          userId: successor.userId,
          title: successor.title,
          category: successor.category,
          dueDate: successor.dueDate,
          recurrenceId: successor.recurrenceId,
          ...(successorState === "legacy" && { occurrenceIndex: successor.occurrenceIndex }),
          repeat: successor.repeat.toObject(),
          isCompleted: false,
          attachments: successor.toObject().attachments,
        };
        await Task.collection.insertOne(legacyFields);
      }
      const before = await occurrences(task).lean();
      const references = (await TaskAsset.findById(asset._id)).referenceCount;

      const result = await undo(task);
      assert.equal(result.status, 409, result.payload.message);
      assert.deepEqual(
        await occurrences(task).lean(),
        before,
      );
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, references);
    });
  }

  await t.test("undo refuses to discard a pristine successor when a later occurrence already exists", async () => {
    const { task } = await createRecurring();
    await assertCompleted(task, await complete(task));
    const [, successor] = await occurrences(task);
    await Task.create({
      userId: ownerId,
      title: "Công việc đã phát sinh ở lần sau",
      category: successor.category,
      dueDate: new Date("2030-02-02T00:30:00+07:00"),
      recurrenceId: successor.recurrenceId,
      occurrenceIndex: successor.occurrenceIndex + 1,
      repeat: successor.repeat.toObject(),
    });
    const before = await occurrences(task).lean();
    const result = await undo(task);
    assert.equal(result.status, 409, result.payload.message);
    assert.deepEqual(
      await occurrences(task).lean(),
      before,
    );
  });

  await t.test("concurrent undo and editing a successor preserve whichever edit commits", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    await assertCompleted(task, await complete(task));
    const [, successor] = await occurrences(task);
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    const [reopened, edited] = await Promise.all([
      undo(task),
      request(`/${successor._id}`, "PATCH", { title: "Nội dung vừa chỉnh" }),
    ]);
    const series = await occurrences(task);
    if (reopened.status === 200) {
      assert.ok(edited.status === 404 || edited.status === 409);
      assert.equal(series.length, 1);
      await assertReopened(task, reopened);
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before - 1);
    } else {
      assert.equal(reopened.status, 409, reopened.payload.message);
      assert.equal(edited.status, 200, edited.payload.message);
      assert.equal(series[0].isCompleted, true);
      assert.equal(series[1].title, "Nội dung vừa chỉnh");
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
    }
  });

  await t.test("undo rolls back when MongoDB rejects decrementing a shared attachment", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    await assertCompleted(task, await complete(task));
    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    const originalSeries = await occurrences(task).lean();
    await withCollectionValidator(TaskAsset, {
      $or: [{ _id: { $ne: asset._id } }, { referenceCount: { $gte: before } }],
    }, async () => {
      const rejected = await undo(task);
      assert.equal(rejected.status, 500, rejected.payload.message);
      assert.deepEqual(
        await occurrences(task).lean(),
        originalSeries,
      );
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before);
    });
    await assertReopened(task, await undo(task));
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before - 1);
  });

  await t.test("changes the occurrence date and series end together using the final date", async () => {
    const { task } = await createRecurring();
    const invalid = await request(`/${task._id}`, "PATCH", { seriesRepeat: boundedRule });
    assert.equal(invalid.status, 400, invalid.payload.message);

    const result = await request(`/${task._id}`, "PATCH", {
      ...timedDate,
      dueDate: "2030-01-29T00:30:00+07:00",
      seriesRepeat: boundedRule,
      ifRecurrenceRevision: task.recurrenceRevision,
    });
    assert.equal(result.status, 200, result.payload.message);
    const stored = await Task.findById(task._id);
    assert.equal(result.payload.data.repeat.endDate, "2030-01-30");
    assert.equal(stored.dueDate.toISOString(), "2030-01-28T17:30:00.000Z");
    await assertCompleted(task, await complete(task));
    const [, successor] = await occurrences(task);
    assert.equal(successor.dueDate.toISOString(), "2030-01-29T17:30:00.000Z");
    await assertCompleted({ _id: successor._id.toString() }, await complete(successor));
    assert.equal((await occurrences(task)).length, 2);
  });

  await t.test("edits one occurrence alone and stops its series while preserving completed history", async () => {
    const { task } = await createRecurring({ attachments: [attachment] });
    await assertCompleted(task, await complete(task));
    const [history, successor] = await occurrences(task);
    const localEdit = await request(`/${successor._id}`, "PATCH", {
      title: "Chỉ lần này",
      ifRecurrenceRevision: successor.recurrenceRevision,
    });
    assert.equal(localEdit.status, 200, localEdit.payload.message);
    assert.equal(localEdit.payload.data.repeat.enabled, true);
    assert.equal(localEdit.payload.data.repeat.frequency, "daily");

    const before = (await TaskAsset.findById(asset._id)).referenceCount;
    const stopped = await request(`/${successor._id}`, "PATCH", {
      title: "Lần cuối",
      attachments: [],
      seriesRepeat: { enabled: false },
      ifRecurrenceRevision: localEdit.payload.data.recurrenceRevision,
    });
    assert.equal(stopped.status, 200, stopped.payload.message);
    const [original, current] = await occurrences(task);
    assert.equal(current.title, "Lần cuối");
    assert.equal(current.repeat.enabled, false);
    assert.deepEqual(current.attachments.toObject(), []);
    assert.equal(original.title, history.title);
    assert.equal(original.completedAt.toISOString(), history.completedAt.toISOString());
    assert.equal(original.repeat.enabled, true);
    assert.deepEqual(original.toJSON().attachments, [attachment]);
    assert.equal((await TaskAsset.findById(asset._id)).referenceCount, before - 1);
    await assertCompleted({ _id: successor._id.toString() }, await complete(successor));
    assert.equal((await occurrences(task)).length, 2);
  });

  await t.test("re-enables a stopped series from a reopened occurrence", async () => {
    const { task } = await createRecurring({}, { endType: "afterOccurrences", maxOccurrences: 1 });
    await assertCompleted(task, await complete(task));
    const stopped = await request(`/recurring-series/${task.recurrenceId}`, "DELETE");
    assert.equal(stopped.status, 200, stopped.payload.message);
    const reopened = await undo(task);
    await assertReopened(task, reopened);
    const enabled = await request(`/${task._id}`, "PATCH", {
      seriesRepeat: { enabled: true, frequency: "daily", timeZone },
      ifRecurrenceRevision: reopened.payload.data.recurrenceRevision,
    });
    assert.equal(enabled.status, 200, enabled.payload.message);
    await assertCompleted(task, await complete(task));
    const series = await occurrences(task);
    assert.equal(series.length, 2);
    assert.equal(series[1].repeat.enabled, true);
  });

  for (const rejectedWrite of ["task", "series", "attachment"]) {
    await t.test(`combined recurring edit rolls back when MongoDB rejects the ${rejectedWrite} write`, async () => {
      const { task, stored } = await createRecurring();
      const peer = await Task.create({
        userId: ownerId,
        title: "Lần có nội dung riêng",
        category: "Riêng",
        dueDate: new Date("2030-02-03T01:00:00+07:00"),
        recurrenceId: stored.recurrenceId,
        occurrenceIndex: 2,
        attachments: [attachment],
        repeat: stored.repeat.toObject(),
      });
      // Seed the reference corresponding to the extra pending occurrence.
      await TaskAsset.updateOne({ _id: asset._id }, { $inc: { referenceCount: 1 } });
      const originalSeries = await occurrences(task).lean();
      const referenceCount = (await TaskAsset.findById(asset._id)).referenceCount;
      const edits = {
        title: "Đổi tên và thêm ảnh",
        seriesRepeat: { enabled: true, frequency: "weekly", weekdays: [4], timeZone },
        attachments: [attachment],
        ifRecurrenceRevision: task.recurrenceRevision,
      };
      const validators = {
        task: [Task, { title: { $ne: edits.title } }],
        series: [Task, { $or: [{ _id: { $ne: peer._id } }, { "repeat.frequency": "daily" }] }],
        attachment: [TaskAsset, { referenceCount: { $lte: referenceCount } }],
      };
      await withCollectionValidator(...validators[rejectedWrite], async () => {
        const failed = await request(`/${task._id}`, "PATCH", edits);
        assert.equal(failed.status, 500, failed.payload.message);
        assert.deepEqual(
          await occurrences(task).lean(),
          originalSeries,
        );
        assert.equal((await TaskAsset.findById(asset._id)).referenceCount, referenceCount);
      });

      const retried = await request(`/${task._id}`, "PATCH", edits);
      assert.equal(retried.status, 200, retried.payload.message);
      const [current, preservedPeer] = await occurrences(task);
      assert.equal(current.title, edits.title);
      assert.equal(current.repeat.frequency, "weekly");
      assert.equal(preservedPeer.title, peer.title);
      assert.equal(preservedPeer.category, peer.category);
      assert.equal(preservedPeer.repeat.frequency, "weekly");
      assert.deepEqual(preservedPeer.toJSON().attachments, [attachment]);
      assert.equal((await TaskAsset.findById(asset._id)).referenceCount, referenceCount + 1);
    });
  }

  await t.test("serializes an atomic recurrence edit against completion with a revision precondition", async () => {
    const { task } = await createRecurring();
    assert.ok(Number.isInteger(task.recurrenceRevision));
    const [edited, completed] = await Promise.all([
      request(`/${task._id}`, "PATCH", {
        title: "Chỉnh chuỗi trong lúc hoàn thành",
        seriesRepeat: { enabled: true, frequency: "weekly", weekdays: [4], timeZone },
        ifRecurrenceRevision: task.recurrenceRevision,
      }),
      complete(task),
    ]);
    await assertCompleted(task, completed);
    const series = await occurrences(task);
    assert.equal(series.length, 2);
    if (edited.status === 200) {
      assert.equal(series[0].repeat.frequency, "weekly");
      assert.equal(series[1].repeat.frequency, "weekly");
      assert.equal(series[1].title, "Chỉnh chuỗi trong lúc hoàn thành");
    } else {
      assert.equal(edited.status, 409, edited.payload.message);
      assert.equal(series[0].repeat.frequency, "daily");
      assert.equal(series[1].repeat.frequency, "daily");
      assert.equal(series[1].title, task.title);
    }
  });

  await t.test("rejects a series edit based on the revision before completion", async () => {
    const { task } = await createRecurring();
    assert.ok(Number.isInteger(task.recurrenceRevision));
    await assertCompleted(task, await complete(task));
    const before = await occurrences(task).lean();
    const stale = await request(`/${task._id}`, "PATCH", {
      title: "Chỉnh trên bản chưa hoàn thành",
      seriesRepeat: { enabled: false },
      ifRecurrenceRevision: task.recurrenceRevision,
    });
    assert.equal(stale.status, 409, stale.payload.message);
    const staleCompletionWithRule = await request(`/${task._id}`, "PATCH", {
      isCompleted: true,
      seriesRepeat: { enabled: false },
      ifRecurrenceRevision: task.recurrenceRevision,
    });
    assert.equal(staleCompletionWithRule.status, 400, staleCompletionWithRule.payload.message);
    assert.deepEqual(
      await occurrences(task).lean(),
      before,
    );
  });
});
