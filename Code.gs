/**
 * Main entrypoints, automated trigger handler, and Web App RPC API.
 */

function doGet() {
  try {
    const url = ScriptApp.getService().getUrl();
    if (url) {
      PropertiesService.getScriptProperties().setProperty(
        APP_CONSTANTS.PROP_KEYS.WEBAPP_URL,
        url
      );
    }
  } catch (e) {}
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('Work & Study Tracker — Spaced Repetition')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * Triggered automatically every N minutes (or manually from Apps Script editor).
 */
function runAutoSync() {
  const settings = getSettings_();
  return runAutoSyncInternal_(settings.dryRun ? 'DryRun' : 'Auto', settings.dryRun);
}

/**
 * Safe preview run — never writes rows, Tasks, or Calendar events.
 */
function runDrySync() {
  const res = runAutoSyncInternal_('DryRun', true);
  Logger.log('DRY RUN RESULT:\n' + JSON.stringify(res, null, 2));
  return res;
}

function runAutoSyncInternal_(mode, dryRun) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return {
      ok: false,
      locked: true,
      message: 'Another sync is currently running. Please try again in a moment.',
    };
  }

  try {
    const settings = getSettings_();
    const topics = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);

    // 1. First detect completed tasks ticked in Google Tasks / Calendar mobile app
    const completedTasks = syncCompletedTasksFromGoogle_(topics, settings, dryRun);

    // 2. Scan all "Organized Notes" folders under ROOT_FOLDER_ID
    const driveResult = scanOrganizedNotesFolders_(topics, settings, dryRun);

    // 3. Refresh Active/Due status based on today's date (Asia/Dhaka)
    const today = todayDateKey_();
    if (!dryRun) {
      topics.forEach((t) => {
        if (t.status === 'Paused' || t.status === 'Missing' || t.status === 'Mastered') return;
        const expected = t.nextDueDate && t.nextDueDate <= today ? 'Due' : 'Active';
        if (t.status !== expected) {
          t.status = expected;
          t.updatedAt = new Date().toISOString();
          writeRowObject_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS, t._row, t);
        }
      });
    }

    const warnings = driveResult.warnings || [];
    const status = warnings.length > 0 ? 'Warning' : 'OK';
    const summaryText =
      (dryRun ? '[DRY RUN] ' : '') +
      'Folders: ' + driveResult.organizedFoldersFound +
      ' | Docs: ' + driveResult.eligibleDocsFound +
      ' | New: ' + driveResult.newTopics.length +
      ' | Renamed: ' + driveResult.renamedTopics.length +
      ' | Completed Tasks: ' + completedTasks.length;

    const props = PropertiesService.getScriptProperties();
    if (!dryRun) {
      props.setProperty(APP_CONSTANTS.PROP_KEYS.LAST_SYNC_ISO, new Date().toISOString());
      props.setProperty(APP_CONSTANTS.PROP_KEYS.LAST_SYNC_SUMMARY, summaryText);
    }

    const details = warnings.length > 0 ? summaryText + '\n' + warnings.join(' | ') : summaryText;
    appendSyncLog_(
      mode,
      status,
      driveResult.newTopics.length,
      driveResult.renamedTopics.length,
      completedTasks.length,
      warnings.length,
      details
    );

    return {
      ok: true,
      dryRun: !!dryRun,
      status: status,
      summary: summaryText,
      organizedFoldersFound: driveResult.organizedFoldersFound,
      eligibleDocsFound: driveResult.eligibleDocsFound,
      newTopics: driveResult.newTopics,
      renamedTopics: driveResult.renamedTopics,
      missingTopics: driveResult.missingTopics,
      completedTasks: completedTasks,
      warnings: warnings,
      timestamp: new Date().toISOString(),
    };
  } catch (err) {
    appendSyncLog_(mode, 'Error', 0, 0, 0, 1, err.message);
    return {
      ok: false,
      dryRun: !!dryRun,
      status: 'Error',
      message: err.message,
      timestamp: new Date().toISOString(),
    };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== Web App RPC API ==================== */

function getDashboardData() {
  const settings = getSettings_();
  const today = todayDateKey_();
  const topics = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
  const workTasks = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS);
  const reviewLogs = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.REVIEW_LOGS, SHEET_HEADERS.REVIEW_LOGS);
  const syncLogs = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.SYNC_LOGS, SHEET_HEADERS.SYNC_LOGS);

  // Clean internal _row field and compute live status
  const cleanTopics = topics.map((t) => {
    const due = isValidDateKey_(t.nextDueDate) ? t.nextDueDate : today;
    const isDue = t.status !== 'Paused' && t.status !== 'Missing' && due <= today;
    return {
      fileId: t.fileId,
      title: t.title,
      subject: t.subject || 'General',
      folderPath: t.folderPath || '',
      docUrl: t.docUrl || 'https://docs.google.com/document/d/' + t.fileId + '/edit',
      pageTag: t.pageTag || '',
      status: isDue && t.status === 'Active' ? 'Due' : t.status,
      isDue: isDue,
      step: Number(t.step) || 0,
      easeFactor: Number(t.easeFactor) || 2.5,
      intervalDays: Number(t.intervalDays) || 1,
      nextDueDate: due,
      lastReviewedAt: t.lastReviewedAt || '',
      totalReviews: Number(t.totalReviews) || 0,
      lastRating: t.lastRating || '',
      taskId: t.taskId || '',
      calendarEventId: t.calendarEventId || '',
      notes: t.notes || '',
      createdAt: t.createdAt || '',
    };
  });

  // Sort topics by nextDueDate ascending
  cleanTopics.sort((a, b) => a.nextDueDate.localeCompare(b.nextDueDate));

  // Build 14-day revision load calendar preview
  const loadPreview = [];
  const loadMap = buildDateLoadMap_(cleanTopics);
  for (let i = 0; i < 14; i++) {
    const dKey = addDaysToDateKey_(today, i);
    loadPreview.push({
      dateKey: dKey,
      count: loadMap[dKey] || 0,
      max: settings.dailyMaxRevisions,
    });
  }

  // Unique subjects
  const subjectSet = new Set();
  cleanTopics.forEach((t) => subjectSet.add(t.subject));
  const subjects = Array.from(subjectSet).sort();

  // Compute study stats
  const dueCount = cleanTopics.filter((t) => t.isDue).length;
  const activeCount = cleanTopics.filter((t) => t.status !== 'Paused' && t.status !== 'Missing').length;
  const masteredCount = cleanTopics.filter((t) => t.status === 'Mastered').length;
  const reviewedToday = reviewLogs.filter(
    (l) => String(l.reviewedAt || '').slice(0, 10) === today
  ).length;
  const daysToSemesterEnd = isValidDateKey_(settings.semesterEndDate)
    ? Math.max(0, diffDays_(settings.semesterEndDate, today))
    : 0;

  const cleanWorkTasks = workTasks
    .map((w) => ({
      id: w.id,
      title: w.title,
      category: w.category || 'General',
      priority: w.priority || 'Medium',
      dueDate: w.dueDate || '',
      status: w.status || 'Pending',
      createdAt: w.createdAt || '',
      completedAt: w.completedAt || '',
    }))
    .reverse();

  // Recent 20 review logs & 15 sync logs
  const recentReviews = reviewLogs.slice(-20).reverse();
  const recentSyncs = syncLogs.slice(-15).reverse();

  return {
    today: today,
    timezone: getTimezone_(),
    defaultStudyHour: settings.defaultStudyHour,
    defaultStudyMinute: settings.defaultStudyMinute,
    totalSteps: settings.intervalsDays.length,
    intervalsDays: settings.intervalsDays,
    semesterEndDate: settings.semesterEndDate,
    daysToSemesterEnd: daysToSemesterEnd,
    stats: {
      dueCount: dueCount,
      activeCount: activeCount,
      masteredCount: masteredCount,
      reviewedToday: reviewedToday,
      pendingWorkTasks: cleanWorkTasks.filter((w) => w.status !== 'Completed').length,
      totalReviewsAllTime: reviewLogs.length,
    },
    subjects: subjects,
    topics: cleanTopics,
    loadPreview: loadPreview,
    workTasks: cleanWorkTasks,
    recentReviews: recentReviews,
    recentSyncs: recentSyncs,
    settings: settings.raw,
    health: getSetupHealth_(),
  };
}

function reviewTopic(fileId, rating) {
  const validRatings = ['again', 'hard', 'good', 'easy'];
  if (!validRatings.includes(rating)) rating = 'good';

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const settings = getSettings_();
    const topics = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
    const topic = topics.find((t) => t.fileId === fileId);
    if (!topic) throw new Error('Topic not found.');

    advanceTopicReview_(topic, topics, rating, settings, 'WebApp');
    return {
      ok: true,
      fileId: topic.fileId,
      title: topic.title,
      nextDueDate: topic.nextDueDate,
      intervalDays: topic.intervalDays,
      step: topic.step,
      status: topic.status,
    };
  } finally {
    lock.releaseLock();
  }
}

function updateTopicMeta(fileId, patch) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const settings = getSettings_();
    const topics = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
    const topic = topics.find((t) => t.fileId === fileId);
    if (!topic) throw new Error('Topic not found.');

    if (patch.pageTag !== undefined) topic.pageTag = String(patch.pageTag || '').trim();
    if (patch.notes !== undefined) topic.notes = String(patch.notes || '').trim();
    if (patch.subject !== undefined && String(patch.subject).trim()) {
      topic.subject = String(patch.subject).trim();
    }
    if (patch.status === 'Paused' || patch.status === 'Active') {
      topic.status = patch.status === 'Active' && topic.nextDueDate <= todayDateKey_()
        ? 'Due'
        : patch.status;
    }
    if (patch.nextDueDate && isValidDateKey_(patch.nextDueDate)) {
      topic.nextDueDate = patch.nextDueDate;
      topic.status =
        topic.status === 'Paused'
          ? 'Paused'
          : patch.nextDueDate <= todayDateKey_()
          ? 'Due'
          : 'Active';
    }
    topic.updatedAt = new Date().toISOString();

    if (topic.status !== 'Paused' && topic.status !== 'Missing') {
      if (settings.syncGoogleTasks) {
        topic.taskId = createOrUpdateRevisionTask_(topic, settings) || topic.taskId;
      }
      if (settings.syncCalendarEvents) {
        const slotIndex = countTopicsOnDate_(topics, topic.nextDueDate, topic.fileId);
        topic.calendarEventId =
          createOrUpdateCalendarEvent_(topic, settings, slotIndex) || topic.calendarEventId;
      }
    }

    writeRowObject_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS, topic._row, topic);
    return { ok: true, topic: topic };
  } finally {
    lock.releaseLock();
  }
}

function deleteTopic(fileId) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = getSpreadsheet_();
    const sheet = ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
    const topics = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
    const topic = topics.find((t) => t.fileId === fileId);
    if (!topic) return { ok: false, message: 'Topic not found.' };

    deleteRevisionTask_(topic);
    deleteCalendarEvent_(topic);
    sheet.deleteRow(topic._row);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== Work Tracker CRUD ==================== */

function addWorkTask(payload) {
  const title = String(payload && payload.title ? payload.title : '').trim();
  if (!title) throw new Error('Please enter a task title.');
  const task = {
    id: generateId_('wk'),
    title: title,
    category: String(payload.category || 'Study').trim(),
    priority: ['High', 'Medium', 'Low'].includes(payload.priority) ? payload.priority : 'Medium',
    dueDate: isValidDateKey_(payload.dueDate) ? payload.dueDate : '',
    status: 'Pending',
    createdAt: new Date().toISOString(),
    completedAt: '',
  };
  writeRowObject_(APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS, null, task);
  return { ok: true, task: task };
}

function toggleWorkTask(id) {
  const tasks = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS);
  const task = tasks.find((w) => w.id === id);
  if (!task) throw new Error('Task not found.');
  const isDone = task.status === 'Completed';
  task.status = isDone ? 'Pending' : 'Completed';
  task.completedAt = isDone ? '' : new Date().toISOString();
  writeRowObject_(APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS, task._row, task);
  return { ok: true, task: task };
}

function deleteWorkTask(id) {
  const ss = getSpreadsheet_();
  const sheet = ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS);
  const tasks = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS);
  const task = tasks.find((w) => w.id === id);
  if (!task) return { ok: false };
  sheet.deleteRow(task._row);
  return { ok: true };
}

/* ==================== Settings & Setup UI Actions ==================== */

function saveSettings(settingsMap) {
  updateSettingsMap_(settingsMap || {});
  return { ok: true, settings: getSettings_().raw, health: getSetupHealth_() };
}

function manualSyncNow() {
  return runAutoSyncInternal_('Manual', false);
}

function runDrySyncFromUi() {
  return runAutoSyncInternal_('DryRun', true);
}

function installTriggersFromUi() {
  return installTriggers();
}

function initializeFromUi() {
  return initializeProject();
}
