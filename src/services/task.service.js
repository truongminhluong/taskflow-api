import mongoose from "mongoose";
import { publicHttpError as taskError } from "../utils/http-error.js";
import Task from "../models/task.model.js";
import {
  getTaskAssetPublicIds,
  syncTaskAssetReferences,
  withAssetTransaction,
} from "./task-asset.service.js";
import {
  calculateNextDueDate,
  formatLocalDate,
  validateRepeatConfig,
} from "../utils/recurring-task.js";

const searchableFieldVariants = {
  a: "aáàảãạăắằẳẵặâấầẩẫậ",
  e: "eéèẻẽẹêếềểễệ",
  i: "iíìỉĩị",
  o: "oóòỏõọôốồổỗộơớờởỡợ",
  u: "uúùủũụưứừửữự",
  y: "yýỳỷỹỵ",
  d: "dđ",
};

function createAccentInsensitiveSearch(search) {
  const normalized = search
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/đ/g, "d");
  const pattern = Array.from(normalized, (character) => {
    const variants = searchableFieldVariants[character];
    if (variants) return `[${variants}]`;
    return character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");

  return new RegExp(pattern, "i");
}

function addFilter(baseFilter, additionalFilter) {
  return { $and: [baseFilter, additionalFilter] };
}

function createTaskFilter(userId, { isCompleted, priority, dueFrom, dueBefore }) {
  const filters = [{ userId }];

  if (isCompleted !== undefined) {
    filters.push({ isCompleted });
  }

  if (priority !== undefined) {
    filters.push({ priority });
  }

  if (dueFrom || dueBefore) {
    const dueDate = {};
    if (dueFrom) dueDate.$gte = dueFrom;
    if (dueBefore) dueDate.$lt = dueBefore;
    filters.push({ dueDate });
  }

  return filters.length === 1 ? filters[0] : { $and: filters };
}

function createNonMatchingRegex(expression) {
  return new RegExp(
    `^(?![\\s\\S]*${expression.source})[\\s\\S]*$`,
    expression.flags,
  );
}

function createWordPrefixSearch(expression) {
  return new RegExp(
    `(^|[^a-zA-Z0-9À-ỹ])${expression.source}`,
    expression.flags,
  );
}

function createSearchFilters(baseFilter, expression) {
  const wordPrefixExpression = createWordPrefixSearch(expression);
  const notMatchingExpression = createNonMatchingRegex(expression);
  const notWordPrefixExpression = createNonMatchingRegex(wordPrefixExpression);

  return [
    addFilter(baseFilter, { title: { $regex: wordPrefixExpression } }),
    addFilter(baseFilter, {
      $and: [
        { title: { $regex: expression } },
        { title: { $regex: notWordPrefixExpression } },
      ],
    }),
    addFilter(baseFilter, {
      $and: [
        { description: { $regex: wordPrefixExpression } },
        { title: { $regex: notMatchingExpression } },
      ],
    }),
    addFilter(baseFilter, {
      $and: [
        { description: { $regex: expression } },
        { title: { $regex: notMatchingExpression } },
        { description: { $regex: notWordPrefixExpression } },
      ],
    }),
    addFilter(baseFilter, {
      $and: [
        { category: { $regex: wordPrefixExpression } },
        { title: { $regex: notMatchingExpression } },
        { description: { $regex: notMatchingExpression } },
      ],
    }),
    addFilter(baseFilter, {
      $and: [
        { category: { $regex: expression } },
        { title: { $regex: notMatchingExpression } },
        { description: { $regex: notMatchingExpression } },
        { category: { $regex: notWordPrefixExpression } },
      ],
    }),
  ];
}

function createPagination(page, limit, totalItems, items) {
  const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / limit);
  return {
    items,
    pagination: {
      page,
      limit,
      totalItems,
      totalPages,
      hasNextPage: page < totalPages,
    },
  };
}

async function getDueDateSortedPage(
  filter,
  skip,
  limit,
  sort,
  tieBreakers = { _id: 1 },
) {
  const nonNullFilter = addFilter(filter, { dueDate: { $ne: null } });
  const nullFilter = addFilter(filter, { dueDate: null });
  const sortDirection = sort === "dueDateAsc" ? 1 : -1;
  const nonNullTotal = await Task.countDocuments(nonNullFilter);
  const nonNullSkip = Math.min(skip, nonNullTotal);
  const nonNullLimit = Math.max(0, Math.min(limit, nonNullTotal - skip));
  let items = [];

  if (nonNullLimit > 0) {
    items = await Task.find(nonNullFilter)
      .sort({ dueDate: sortDirection, ...tieBreakers })
      .skip(nonNullSkip)
      .limit(nonNullLimit);
  }

  const nullLimit = limit - items.length;
  if (nullLimit > 0) {
    const nullSkip = Math.max(0, skip - nonNullTotal);
    const nullItems = await Task.find(nullFilter)
      .sort(tieBreakers)
      .skip(nullSkip)
      .limit(nullLimit);
    items = [...items, ...nullItems];
  }

  return items;
}

async function getPriorityDueDateSortedPage(filter, skip, limit) {
  const priorities = ["high", "medium", "low"];
  const counts = await Promise.all(
    priorities.map((priority) =>
      Task.countDocuments(addFilter(filter, { priority })),
    ),
  );
  let remainingSkip = skip;
  const items = [];

  for (let index = 0; index < priorities.length && items.length < limit; index++) {
    const count = counts[index];
    if (remainingSkip >= count) {
      remainingSkip -= count;
      continue;
    }

    const bucketLimit = Math.min(limit - items.length, count - remainingSkip);
    const priorityFilter = addFilter(filter, { priority: priorities[index] });
    const priorityItems = await getDueDateSortedPage(
      priorityFilter,
      remainingSkip,
      bucketLimit,
      "dueDateAsc",
      { updatedAt: -1, createdAt: -1, _id: -1 },
    );
    items.push(...priorityItems);
    remainingSkip = 0;
  }

  return items;
}

async function getRankedSearchPage({ baseFilter, expression, page, limit, sort }) {
  const filtersByRank = createSearchFilters(baseFilter, expression);
  const countsByRank = await Promise.all(
    filtersByRank.map((filter) => Task.countDocuments(filter)),
  );
  const totalItems = countsByRank.reduce((total, count) => total + count, 0);
  let remainingSkip = (page - 1) * limit;
  const items = [];

  for (
    let index = 0;
    index < filtersByRank.length && items.length < limit;
    index++
  ) {
    const count = countsByRank[index];
    if (remainingSkip >= count) {
      remainingSkip -= count;
      continue;
    }

    const bucketLimit = Math.min(limit - items.length, count - remainingSkip);
    const filter = filtersByRank[index];
    const sortBy = {
      completedAtDesc: { completedAt: -1, updatedAt: -1, _id: -1 },
      priorityDueDateAsc: null,
      createdAtAsc: { createdAt: 1, _id: 1 },
      createdAtDesc: { createdAt: -1, _id: -1 },
    }[sort];
    const bucketItems =
      sort === "priorityDueDateAsc"
        ? await getPriorityDueDateSortedPage(filter, remainingSkip, bucketLimit)
        : sort === "dueDateAsc" || sort === "dueDateDesc"
        ? await getDueDateSortedPage(filter, remainingSkip, bucketLimit, sort)
        : await Task.find(filter)
            .sort(sortBy)
            .skip(remainingSkip)
            .limit(bucketLimit);

    items.push(...bucketItems);
    remainingSkip = 0;
  }

  return createPagination(page, limit, totalItems, items);
}

// Lấy task theo user, áp dụng cùng bộ lọc cho danh sách và tổng số.
const getAllTasks = async (userId, options) => {
  const {
    page,
    limit,
    search,
    isCompleted,
    priority,
    dueFrom,
    dueBefore,
    sort,
  } = options;
  const skip = (page - 1) * limit;
  const filter = createTaskFilter(userId, {
    isCompleted,
    priority,
    dueFrom,
    dueBefore,
  });

  if (search) {
    return getRankedSearchPage({
      baseFilter: filter,
      expression: createAccentInsensitiveSearch(search),
      page,
      limit,
      sort,
    });
  }

  if (sort === "priorityDueDateAsc") {
    const [items, totalItems] = await Promise.all([
      getPriorityDueDateSortedPage(filter, skip, limit),
      Task.countDocuments(filter),
    ]);
    return createPagination(page, limit, totalItems, items);
  }

  if (sort === "dueDateAsc" || sort === "dueDateDesc") {
    const nonNullFilter = addFilter(filter, { dueDate: { $ne: null } });
    const nullFilter = addFilter(filter, { dueDate: null });
    const sortDirection = sort === "dueDateAsc" ? 1 : -1;
    const [totalItems, nonNullTotal] = await Promise.all([
      Task.countDocuments(filter),
      Task.countDocuments(nonNullFilter),
    ]);
    const nonNullSkip = Math.min(skip, nonNullTotal);
    const nonNullLimit = Math.max(0, Math.min(limit, nonNullTotal - skip));
    let items = [];

    if (nonNullLimit > 0) {
      items = await Task.find(nonNullFilter)
        .sort({ dueDate: sortDirection, _id: 1 })
        .skip(nonNullSkip)
        .limit(nonNullLimit);
    }

    const nullLimit = limit - items.length;
    if (nullLimit > 0) {
      const nullSkip = Math.max(0, skip - nonNullTotal);
      const nullItems = await Task.find(nullFilter)
        .sort({ _id: 1 })
        .skip(nullSkip)
        .limit(nullLimit);
      items = [...items, ...nullItems];
    }

    return createPagination(page, limit, totalItems, items);
  }

  const sortBy = {
    completedAtDesc: { completedAt: -1, updatedAt: -1, _id: -1 },
    createdAtDesc: { createdAt: -1, _id: -1 },
    createdAtAsc: { createdAt: 1, _id: 1 },
  }[sort];
  const [items, totalItems] = await Promise.all([
    Task.find(filter).sort(sortBy).skip(skip).limit(limit),
    Task.countDocuments(filter),
  ]);

  return createPagination(page, limit, totalItems, items);
};

// Lấy chi tiết công việc của user
const getTaskById = async (id, userId) => {
  return Task.findOne({
    _id: id,
    userId,
  });
};

function zonedMidnightUtc(date, timeZone) {
  const [year, month, day] = date.split("-").map(Number);
  let candidate = new Date(Date.UTC(year, month - 1, day));

  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(candidate);
    const values = Object.fromEntries(
      parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]),
    );
    const localAsUtc = Date.UTC(
      values.year,
      values.month - 1,
      values.day,
      values.hour,
      values.minute,
      values.second,
    );
    const desiredAsUtc = Date.UTC(year, month - 1, day);
    candidate = new Date(candidate.getTime() + desiredAsUtc - localAsUtc);
  }

  return candidate;
}

const getTaskOverview = async (userId, { date, timeZone }) => {
  const startOfDay = zonedMidnightUtc(date, timeZone);
  const [year, month, day] = date.split("-").map(Number);
  const nextLocalDate = new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString()
    .slice(0, 10);
  const nextDate = zonedMidnightUtc(nextLocalDate, timeZone);
  const dayFilter = {
    userId,
    $or: [
      { dueDateDate: date },
      { dueDate: { $gte: startOfDay, $lt: nextDate } },
    ],
  };
  const projection = {
    _id: 1,
    title: 1,
    description: 1,
    dueDate: 1,
    priority: 1,
    category: 1,
    isCompleted: 1,
    isUrgent: 1,
    reminderMinutesBefore: 1,
    attachments: 1,
    createdAt: 1,
    updatedAt: 1,
    dueDateType: 1,
    dueDateDate: 1,
    timeZoneId: 1,
    recurrenceId: 1,
    occurrenceIndex: 1,
    recurrenceRevision: 1,
    repeat: 1,
  };

  const [todayTasks, upcomingTasks] = await Promise.all([
    Task.find(dayFilter).select(projection).sort({ dueDate: 1, _id: 1 }),
    Task.find({
      userId,
      isCompleted: false,
      $or: [
        { dueDateDate: { $gt: date } },
        { dueDate: { $gte: nextDate } },
      ],
    })
      .select(projection)
      .sort({ dueDate: 1, _id: 1 })
      .limit(3),
  ]);

  const completed = todayTasks.filter((task) => task.isCompleted === true).length;
  const pending = todayTasks.filter((task) => task.isCompleted === false).length;

  return {
    date,
    summary: { total: completed + pending, completed, pending },
    todayTasks,
    upcomingTasks,
  };
};

// Tạo công việc
const createTask = async (data) => {
  const taskData = { ...data };
  if (taskData.isCompleted) taskData.completedAt = new Date();

  if (taskData.repeat?.enabled) {
    taskData.recurrenceId = new mongoose.Types.ObjectId();
    taskData.occurrenceIndex = 1;
    if (taskData.dueDate) {
      const dueDate = new Date(taskData.dueDate);
      taskData.repeat.anchorDate = formatLocalDate(
        dueDate,
        taskData.repeat.timeZone || "Asia/Ho_Chi_Minh"
      );
      taskData.repeat.anchorDay = Number(taskData.repeat.anchorDate.slice(-2));
    }
  } else {
    taskData.recurrenceId = null;
    taskData.occurrenceIndex = null;
  }

  if (taskData.attachments?.length > 0) {
    return withAssetTransaction(async (session) => {
      await syncTaskAssetReferences({
        ownerId: taskData.userId,
        nextAttachments: taskData.attachments,
        session,
      });
      const task = new Task(taskData);
      return task.save({ session });
    });
  }

  return Task.create(taskData);
};

const recurrenceConflict = () => taskError(409, "Công việc lặp đã thay đổi. Vui lòng tải lại rồi thử lại.");

const withRemovedOccurrence = (task, removedOccurrenceId) => {
  if (removedOccurrenceId) task.$locals.removedOccurrenceId = removedOccurrenceId.toString();
  return task;
};

async function removeUndoSuccessor(task, userId, session) {
  const index = task.occurrenceIndex || 1;
  const later = await Task.find({
    userId,
    recurrenceId: task.recurrenceId,
    $or: [
      { occurrenceIndex: { $gt: index } },
      { occurrenceIndex: null, _id: { $ne: task._id } },
    ],
  })
    .sort({ occurrenceIndex: 1 })
    .limit(2)
    .session(session)
    .lean();
  if (later.length === 0) return null;

  const [next] = later;
  if (
    later.length !== 1 ||
    next.occurrenceIndex !== index + 1 ||
    !(next.generatedFromTaskId instanceof mongoose.Types.ObjectId) ||
    !next.generatedFromTaskId.equals(task._id) ||
    next.recurrenceRevision !== 0 ||
    next.isCompleted !== false ||
    next.completedAt ||
    next.recurrenceAdvancedAt ||
    next.recurrenceStoppedAt
  ) {
    throw taskError(
      409,
      "Không thể hoàn tác: lần lặp tiếp theo đã thay đổi hoặc chưa thể xác nhận xóa an toàn."
    );
  }

  if (getTaskAssetPublicIds(next.attachments).length > 0) {
    await syncTaskAssetReferences({
      ownerId: userId,
      previousAttachments: next.attachments,
      nextAttachments: [],
      session,
    });
  }
  await Task.deleteOne({ _id: next._id, userId }, { session });
  return next._id;
}

// Cập nhật công việc của user
const updateTask = async (id, userId, request, session = null) => {
  const { seriesRepeat, ifRecurrenceRevision, ...data } = request;
  const updateInTransaction = () =>
    withAssetTransaction((transactionSession) =>
      updateTask(id, userId, request, transactionSession)
    );
  if ("attachments" in data && !session) return updateInTransaction();

  const filter = { _id: id, userId };
  let currentTaskQuery = Task.findOne(filter);
  if (session) currentTaskQuery = currentTaskQuery.session(session);
  const currentTask = await currentTaskQuery;
  if (!currentTask) return null;

  const completing = data.isCompleted === true;
  const recurring = currentTask.recurrenceId != null;
  if (!session && (recurring || (completing && data.repeat?.enabled))) {
    return updateInTransaction();
  }

  const revision = currentTask.recurrenceRevision ?? 0;
  const completionOnly =
    completing && Object.keys(data).length === 1 && seriesRepeat === undefined;
  const undoOnly = data.isCompleted === false && Object.keys(data).length === 1 && seriesRepeat === undefined;
  if (recurring && undoOnly && !currentTask.isCompleted) {
    const isUndoRetry = currentTask.lastUndoRevision === revision - 1 &&
      (ifRecurrenceRevision === undefined || ifRecurrenceRevision === currentTask.lastUndoRevision);
    if (isUndoRetry) return withRemovedOccurrence(currentTask, currentTask.lastRemovedOccurrenceId);
    if (ifRecurrenceRevision === undefined || ifRecurrenceRevision === revision) return currentTask;
  }

  if (ifRecurrenceRevision !== undefined && ifRecurrenceRevision !== revision) {
    if (completionOnly && currentTask.isCompleted && currentTask.lastCompletionRevision === ifRecurrenceRevision) {
      return currentTask;
    }
    throw recurrenceConflict();
  }

  if (seriesRepeat !== undefined && !recurring) {
    throw taskError(400, "Chỉ có thể cập nhật quy tắc chuỗi cho công việc lặp.");
  }
  if (seriesRepeat !== undefined && (currentTask.isCompleted || completing)) {
    throw recurrenceConflict();
  }

  if (data.repeat && currentTask.recurrenceId) {
    throw taskError(400, "Hãy cập nhật repeat qua API recurring-series.");
  }

  const currentDueDateType =
    currentTask.dueDateType ?? (currentTask.dueDate == null ? "none" : "dateTime");
  const effectiveDueDateType = data.dueDateType ?? currentDueDateType;

  if (
    seriesRepeat?.enabled &&
    (effectiveDueDateType !== "dateTime" || !(data.dueDate ?? currentTask.dueDate))
  ) {
    throw taskError(400, "Công việc lặp phải có ngày và giờ hợp lệ.");
  }

  if (data.repeat?.enabled && effectiveDueDateType !== "dateTime") {
    throw taskError(400, "Task lặp chỉ hỗ trợ dueDateType dateTime.");
  }

  if (
    currentTask.recurrenceId &&
    "dueDateType" in data &&
    data.dueDateType !== "dateTime"
  ) {
    throw taskError(400, "Không thể chuyển task đang lặp sang date hoặc none trong phase này.");
  }

  if (
    data.repeat?.enabled &&
    data.repeat.endType === "onDate" &&
    (data.dueDate || currentTask.dueDate) &&
    formatLocalDate(
      new Date(data.dueDate || currentTask.dueDate),
      data.repeat.timeZone
    ) > data.repeat.endDate
  ) {
    throw taskError(400, "dueDate không được nằm sau repeat.endDate.");
  }

  if (completionOnly && currentTask.isCompleted) {
    if (currentTask.recurrenceId) {
      return createFollowingOccurrence(currentTask, userId, session);
    }
    return currentTask;
  }

  if (
    (completing || recurring) &&
    ("reminderMinutesBefore" in data || "reminderMonthsBefore" in data)
  ) {
    const minutesBefore = "reminderMinutesBefore" in data
      ? data.reminderMinutesBefore
      : currentTask.reminderMinutesBefore;
    const monthsBefore = "reminderMonthsBefore" in data
      ? data.reminderMonthsBefore
      : currentTask.reminderMonthsBefore;
    if (minutesBefore != null && monthsBefore != null) {
      throw taskError(400, "Chỉ được chọn một kiểu thời gian nhắc.");
    }
  }

  if (
    recurring &&
    !currentTask.isCompleted &&
    seriesRepeat === undefined &&
    "dueDate" in data &&
    data.dueDate &&
    currentTask.repeat?.enabled &&
    currentTask.repeat.endType === "onDate" &&
    formatLocalDate(new Date(data.dueDate), currentTask.repeat.timeZone) > currentTask.repeat.endDate
  ) {
    throw taskError(400, "dueDate không được nằm sau repeat.endDate.");
  }

  const updateData = { ...data };
  let removedOccurrenceId;
  if (recurring && currentTask.isCompleted && data.isCompleted === false) {
    removedOccurrenceId = await removeUndoSuccessor(currentTask, userId, session);
    updateData.recurrenceAdvancedAt = null;
    updateData.lastUndoRevision = revision;
    updateData.lastRemovedOccurrenceId = removedOccurrenceId;
  }
  if (recurring && completing && !currentTask.isCompleted) {
    updateData.lastCompletionRevision = revision;
  }

  if (updateData.isCompleted === true && !currentTask.isCompleted) {
    updateData.completedAt = new Date();
  } else if (updateData.isCompleted === false) {
    updateData.completedAt = null;
  } else {
    delete updateData.completedAt;
  }

  if (updateData.repeat) {
    if (!updateData.repeat.enabled) {
      updateData.recurrenceId = null;
      updateData.occurrenceIndex = null;
    } else if (!currentTask.recurrenceId) {
      if (!currentTask.dueDate && !updateData.dueDate) {
        throw taskError(400, "Task lặp phải có dueDate.");
      }
      updateData.recurrenceId = new mongoose.Types.ObjectId();
      updateData.occurrenceIndex = 1;
      const dueDate = new Date(updateData.dueDate || currentTask.dueDate);
      updateData.repeat.anchorDate = formatLocalDate(
        dueDate,
        updateData.repeat.timeZone || "Asia/Ho_Chi_Minh"
      );
      updateData.repeat.anchorDay = Number(
        updateData.repeat.anchorDate.slice(-2)
      );
    }
  }

  if ("attachments" in updateData) {
    await syncTaskAssetReferences({
      ownerId: userId,
      previousAttachments: currentTask.attachments || [],
      nextAttachments: updateData.attachments,
      session,
    });
  }

  if (recurring && (
    seriesRepeat === undefined ||
    (!seriesRepeat.enabled && !currentTask.repeat?.enabled)
  )) {
    updateData.$inc = { recurrenceRevision: 1 };
  }
  // Guard the non-transactional path if the task just joined a series.
  const updateFilter = session ? filter : { ...filter, recurrenceId: null };
  if (completing && !session) updateFilter.isCompleted = currentTask.isCompleted;
  const savedTask = await Task.findOneAndUpdate(updateFilter, updateData, {
    returnDocument: "after",
    runValidators: true,
    ...(session ? { session } : {}),
  });

  if (!savedTask && !session) return updateInTransaction();
  if (savedTask && seriesRepeat !== undefined) {
    const updated = await updateRecurringSeries(
      savedTask.recurrenceId, userId, seriesRepeat, session, savedTask.occurrenceIndex || 1
    );
    return updated.occurrences.find((occurrence) => occurrence._id.equals(savedTask._id));
  }
  if (removedOccurrenceId) return withRemovedOccurrence(savedTask, removedOccurrenceId);
  if (completing && savedTask?.recurrenceId) {
    return createFollowingOccurrence(savedTask, userId, session);
  }
  return savedTask;
};

const createFollowingOccurrence = async (sourceTask, userId, session) => {
  const repeat = sourceTask.repeat?.toObject
    ? sourceTask.repeat.toObject()
    : { ...sourceTask.repeat };
  if (
    !sourceTask.recurrenceId ||
    !repeat?.enabled ||
    sourceTask.recurrenceAdvancedAt ||
    sourceTask.recurrenceStoppedAt
  ) {
    return sourceTask;
  }

  if (
    (repeat.frequency === "weekly" && !repeat.anchorDate) ||
    (repeat.frequency === "monthly" && !repeat.anchorDay)
  ) {
    const firstOccurrence = await Task.findOne({
      recurrenceId: sourceTask.recurrenceId,
      userId,
    })
      .sort({ occurrenceIndex: 1 })
      .session(session);
    const anchorSource = firstOccurrence?.dueDate || sourceTask.dueDate;
    if (anchorSource) {
      repeat.anchorDate = formatLocalDate(anchorSource, repeat.timeZone);
      repeat.anchorDay = Number(repeat.anchorDate.slice(-2));
    }
  }

  // Claim advancement on the source before touching the successor or assets.
  // A concurrent transaction then retries against the committed source state.
  const advancedTask = await Task.findOneAndUpdate(
    { _id: sourceTask._id, userId },
    { $set: { recurrenceAdvancedAt: new Date() } },
    { returnDocument: "after", session }
  );

  const occurrenceIndex = sourceTask.occurrenceIndex || 1;
  if (
    repeat.endType === "afterOccurrences" &&
    occurrenceIndex >= repeat.maxOccurrences
  ) {
    return advancedTask;
  }

  const nextDueDate = calculateNextDueDate(sourceTask.dueDate, repeat);
  if (
    !nextDueDate ||
    (repeat.endType === "onDate" &&
      formatLocalDate(nextDueDate, repeat.timeZone) > repeat.endDate)
  ) {
    return advancedTask;
  }

  // Older completions could leave a successor without marking the source.
  const existing = await Task.exists({
    userId,
    recurrenceId: sourceTask.recurrenceId,
    occurrenceIndex: occurrenceIndex + 1,
  }).session(session);
  if (existing) return advancedTask;

  const occurrenceData = {
    userId,
    title: sourceTask.title,
    description: sourceTask.description,
    dueDate: nextDueDate,
    priority: sourceTask.priority,
    category: sourceTask.category,
    reminderMinutesBefore: sourceTask.reminderMinutesBefore,
    reminderMonthsBefore: sourceTask.reminderMonthsBefore,
    isUrgent: sourceTask.isUrgent,
    attachments: sourceTask.attachments,
    repeat,
    recurrenceId: sourceTask.recurrenceId,
    occurrenceIndex: occurrenceIndex + 1,
    generatedFromTaskId: sourceTask._id,
    isCompleted: false,
    completedAt: null,
  };

  try {
    const attachments = sourceTask.attachments || [];
    if (getTaskAssetPublicIds(attachments).length > 0) {
      await syncTaskAssetReferences({
        ownerId: userId,
        previousAttachments: attachments.filter((attachment) => !attachment.publicId),
        nextAttachments: attachments,
        session,
      });
    }
    await new Task(occurrenceData).save({ session });
  } catch (error) {
    error.operation = "create-next-recurring-occurrence";
    throw error;
  }
  return advancedTask;
};

const completeTask = (id, userId) =>
  updateTask(id, userId, { isCompleted: true });

const getRecurringSeries = async (userId) => {
  const occurrences = await Task.find({
    userId,
    recurrenceId: { $ne: null },
  }).sort({ recurrenceId: 1, occurrenceIndex: 1 });

  const grouped = new Map();
  for (const occurrence of occurrences) {
    const recurrenceId = occurrence.recurrenceId.toString();
    if (!grouped.has(recurrenceId)) {
      grouped.set(recurrenceId, []);
    }
    grouped.get(recurrenceId).push(occurrence);
  }

  return [...grouped.entries()].map(([id, items]) => {
    const latest = items.reduce((best, item) =>
      item.occurrenceIndex >= best.occurrenceIndex ? item : best
    );
    return {
      id,
      title: latest.title,
      repeat: latest.repeat,
      occurrenceCount: items.length,
      completedCount: items.filter((item) => item.isCompleted).length,
      active: items.some(
        (item) => !item.isCompleted && item.repeat?.enabled === true
      ),
    };
  });
};

const getRecurringSeriesById = async (id, userId, session = null) => {
  if (!mongoose.isValidObjectId(id)) return null;

  const query = Task.find({ recurrenceId: id, userId })
    .sort({ occurrenceIndex: 1, dueDate: 1, _id: 1 });
  if (session) query.session(session);
  const occurrences = await query;

  if (occurrences.length === 0) return null;

  const latest = occurrences[occurrences.length - 1];
  return {
    id,
    title: latest.title,
    repeat: latest.repeat,
    active: occurrences.some(
      (occurrence) =>
        !occurrence.isCompleted && occurrence.repeat?.enabled === true
    ),
    occurrences,
  };
};

const updateRecurringSeries = async (id, userId, repeat, session = null, fromIndex = 1) => {
  if (!mongoose.isValidObjectId(id)) return null;
  if (!session) {
    return withAssetTransaction((activeSession) =>
      updateRecurringSeries(id, userId, repeat, activeSession, fromIndex)
    );
  }

  const result = validateRepeatConfig(repeat);
  if (!result.valid || !result.value) {
    throw taskError(400, result.message || "Vui lòng cung cấp quy tắc lặp hợp lệ.");
  }

  const occurrences = await Task.find({
    recurrenceId: id,
    userId,
  }).session(session).sort({ occurrenceIndex: 1 });
  if (occurrences.length === 0) return null;

  const first = occurrences[0];
  if (result.value.enabled && first?.dueDate) {
    const storedAnchor = occurrences.find(
      (occurrence) => occurrence.repeat?.anchorDate
    )?.repeat.anchorDate;
    result.value.anchorDate =
      storedAnchor ||
      formatLocalDate(first.dueDate, result.value.timeZone);
    result.value.anchorDay =
      occurrences.find((occurrence) => occurrence.repeat?.anchorDay)
        ?.repeat.anchorDay || Number(result.value.anchorDate.slice(-2));
  }

  if (result.value.enabled) {
    const pending = occurrences.filter((occurrence) =>
      !occurrence.isCompleted && (occurrence.occurrenceIndex || 1) >= fromIndex
    );
    if (pending.length === 0) {
      throw taskError(409, "Chuỗi không còn occurrence chưa hoàn thành; hãy tạo một chuỗi mới.");
    }

    const highestOccurrence = Math.max(
      ...occurrences.map((occurrence) => occurrence.occurrenceIndex || 1)
    );
    if (
      result.value.endType === "afterOccurrences" &&
      result.value.maxOccurrences < highestOccurrence
    ) {
      throw taskError(400, "maxOccurrences không thể nhỏ hơn occurrence đã được tạo.");
    }

    if (result.value.endType === "onDate") {
      const pendingAfterEndDate = pending.some(
        (occurrence) =>
          occurrence.dueDate &&
          formatLocalDate(occurrence.dueDate, result.value.timeZone) >
            result.value.endDate
      );
      if (pendingAfterEndDate) {
        throw taskError(400, "endDate không thể sớm hơn dueDate của occurrence chưa hoàn thành.");
      }
    }
  }

  if (result.value.enabled) {
    await Task.updateMany(
      {
        recurrenceId: id,
        userId,
        isCompleted: false,
        ...(fromIndex > 1 ? { occurrenceIndex: { $gte: fromIndex } } : {}),
      },
      {
        $set: { repeat: result.value, recurrenceStoppedAt: null },
        $inc: { recurrenceRevision: 1 },
      },
      { session }
    );
  } else {
    await stopRecurringSeries(id, userId, session);
  }
  return getRecurringSeriesById(id, userId, session);
};

async function stopRecurringSeries(id, userId, session) {
  const filter = { recurrenceId: id, userId };
  await Task.updateMany(
    { ...filter, isCompleted: false, "repeat.enabled": true },
    { $set: { "repeat.enabled": false }, $inc: { recurrenceRevision: 1 } },
    { session }
  );
  await Task.updateMany(
    { ...filter, isCompleted: true, recurrenceStoppedAt: null },
    { $set: { recurrenceStoppedAt: new Date() }, $inc: { recurrenceRevision: 1 } },
    { session }
  );
}

const deleteRecurringSeries = async (id, userId) => {
  if (!mongoose.isValidObjectId(id)) return null;

  return withAssetTransaction(async (session) => {
    const occurrenceCount = await Task.countDocuments({ recurrenceId: id, userId }).session(session);
    if (occurrenceCount === 0) return null;
    await stopRecurringSeries(id, userId, session);
    return { id, stopped: true, occurrenceCount };
  });
};

// Xóa công việc của user
const deleteTask = async (id, userId) => {
  return withAssetTransaction(async (session) => {
    const query = Task.findOne({ _id: id, userId });
    const currentTask = await query.session(session);
    if (!currentTask) return null;

    if (getTaskAssetPublicIds(currentTask.attachments).length > 0) {
      await syncTaskAssetReferences({
        ownerId: userId,
        previousAttachments: currentTask.attachments || [],
        nextAttachments: [],
        session,
      });
    }
    return Task.findOneAndDelete({ _id: id, userId }, { session });
  });
};

const taskService = {
  getAllTasks,
  getTaskOverview,
  getTaskById,
  createTask,
  updateTask,
  completeTask,
  getRecurringSeries,
  getRecurringSeriesById,
  updateRecurringSeries,
  deleteRecurringSeries,
  deleteTask,
};

export default taskService;
