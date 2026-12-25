/**
 * Two-way sync between Work Tracker, Google Tasks, and Google Calendar.
 * - Creates revision tasks in "Study Revisions" Google Task List (auto-shown in Calendar!).
 * - Creates timed events with reminders & subject colors in "Study Revisions" Calendar.
 * - Detects tasks marked Completed in Google Tasks / Calendar mobile app and
 *   automatically schedules the next scientific Spaced Repetition step!
 * - Detects when a previously completed task is UN-COMPLETED (restored) and
 *   automatically deletes the newly created next revision Task + Calendar Event,
 *   rolling the topic cleanly back to its previous state!
 * - Includes runFastTaskSync() designed to run every 1 minute for near-instant sync
 *   without touching Drive API quota.
 */

const UNDO_PROP_PREFIX = 'UNDO_';

function saveUndoSnapshot_(fileId, snapshot) {
  try {
    PropertiesService.getScriptProperties().setProperty(
      UNDO_PROP_PREFIX + fileId,
      JSON.stringify(snapshot)
    );
  } catch (e) {
    Logger.log('saveUndoSnapshot_ warning: ' + e.message);
  }
}

function getUndoSnapshot_(fileId) {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(UNDO_PROP_PREFIX + fileId);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function clearUndoSnapshot_(fileId) {
  try {
    PropertiesService.getScriptProperties().deleteProperty(UNDO_PROP_PREFIX + fileId);
  } catch (e) {}
}

function buildRevisionTitle_(topic, settings) {
  const revNum = (Number(topic.step) || 0) + 1;
  const page = topic.pageTag ? '[' + topic.pageTag + '] ' : '';
  return '[Rev #' + revNum + ' • ' + topic.subject + '] ' + page + topic.title;
}

function buildRevisionNotes_(topic, settings) {
  const props = PropertiesService.getScriptProperties();
  const webUrl = props.getProperty(APP_CONSTANTS.PROP_KEYS.WEBAPP_URL) || '';
  const totalSteps = (settings.intervalsDays || APP_CONSTANTS.DEFAULT_INTERVALS_DAYS).length;
  const revNum = (Number(topic.step) || 0) + 1;

  const lines = [
    '📄 Google Doc (QR Note): ' + topic.docUrl,
    '📚 Subject: ' + topic.subject + (topic.pageTag ? ' | Page: ' + topic.pageTag : ''),
    '🗂️ Folder: ' + (topic.folderPath || ''),
    '🧠 Revision Step: #' + revNum + ' / ' + totalSteps + ' (Interval: ' + topic.intervalDays + ' day(s))',
  ];
  if (topic.notes) {
    lines.push('📝 Note: ' + topic.notes);
  }
  lines.push('');
  lines.push('✅ Complete (check off) this task to auto-schedule the next spaced revision!');
  if (webUrl) {
    lines.push('🔗 Work Tracker (rate Easy/Hard): ' + webUrl);
  }
  return lines.join('\n');
}

function createOrUpdateRevisionTask_(topic, settings) {
  if (!settings.syncGoogleTasks || !isValidDateKey_(topic.nextDueDate)) return topic.taskId || '';
  const taskListId = ensureTaskList_();
  const resource = {
    title: buildRevisionTitle_(topic, settings),
    notes: buildRevisionNotes_(topic, settings),
    due: toTaskDueRfc3339_(topic.nextDueDate),
    status: 'needsAction',
  };

  if (topic.taskId) {
    try {
      const updated = Tasks.Tasks.patch(resource, taskListId, topic.taskId);
      return updated.id;
    } catch (e) {
      // Deleted externally -> insert fresh below
    }
  }

  try {
    const inserted = Tasks.Tasks.insert(resource, taskListId);
    return inserted.id || '';
  } catch (e) {
    Logger.log('Task insert error for ' + topic.title + ': ' + e.message);
    return '';
  }
}

function completeRevisionTask_(topic, settings) {
  if (!topic.taskId) return;
  try {
    const taskListId = ensureTaskList_();
    Tasks.Tasks.patch({ status: 'completed' }, taskListId, topic.taskId);
  } catch (e) {
    Logger.log('Task complete warning: ' + e.message);
  }
}

function deleteRevisionTask_(topic) {
  if (!topic.taskId) return;
  try {
    const taskListId = ensureTaskList_();
    Tasks.Tasks.remove(taskListId, topic.taskId);
  } catch (e) {
    // Ignore if already removed
  }
}

/**
 * Computes non-overlapping timed event slot for a given dateKey.
 * slotIndex stacks events back-to-back (e.g. 20:00-20:30, 20:30-21:00, ...).
 */
function computeEventSlot_(dateKey, settings, slotIndex) {
  const baseMinutes = settings.defaultStudyHour * 60 + settings.defaultStudyMinute;
  const duration = settings.eventDurationMinutes || 30;
  let startTotal = baseMinutes + (slotIndex || 0) * duration;
  // Cap within same day (max 23:45)
  if (startTotal + duration > 23 * 60 + 55) {
    startTotal = Math.max(0, 23 * 60 + 55 - duration);
  }
  const endTotal = startTotal + duration;
  const sh = Math.floor(startTotal / 60);
  const sm = startTotal % 60;
  const eh = Math.floor(endTotal / 60);
  const em = endTotal % 60;
  return {
    startDateTime: toCalendarDateTime_(dateKey, sh, sm),
    endDateTime: toCalendarDateTime_(dateKey, eh, em),
  };
}

function createOrUpdateCalendarEvent_(topic, settings, slotIndex) {
  if (!settings.syncCalendarEvents || !isValidDateKey_(topic.nextDueDate)) {
    return topic.calendarEventId || '';
  }
  const calendarId = ensureStudyCalendar_();
  const tz = getTimezone_();
  const slot = computeEventSlot_(topic.nextDueDate, settings, slotIndex || 0);

  const eventResource = {
    summary: buildRevisionTitle_(topic, settings),
    description: buildRevisionNotes_(topic, settings),
    colorId: subjectToColorId_(topic.subject),
    start: { dateTime: slot.startDateTime, timeZone: tz },
    end: { dateTime: slot.endDateTime, timeZone: tz },
    reminders: {
      useDefault: false,
      overrides:
        settings.reminderMinutes > 0
          ? [{ method: 'popup', minutes: settings.reminderMinutes }]
          : [],
    },
    extendedProperties: {
      private: {
        fileId: topic.fileId,
        step: String(topic.step || 0),
      },
    },
  };

  if (topic.calendarEventId) {
    try {
      const updated = Calendar.Events.patch(eventResource, calendarId, topic.calendarEventId);
      return updated.id;
    } catch (e) {
      // Event deleted externally -> recreate
    }
  }

  try {
    const inserted = Calendar.Events.insert(eventResource, calendarId);
    return inserted.id || '';
  } catch (e) {
    Logger.log('Calendar insert error for ' + topic.title + ': ' + e.message);
    return '';
  }
}

function deleteCalendarEvent_(topic) {
  if (!topic.calendarEventId) return;
  try {
    const calendarId = ensureStudyCalendar_();
    Calendar.Events.remove(calendarId, topic.calendarEventId);
  } catch (e) {
    // Ignore if already removed
  }
}

/**
 * Counts how many active topics are scheduled on dateKey (excluding one fileId).
 */
function countTopicsOnDate_(topics, dateKey, excludeFileId) {
  let c = 0;
  topics.forEach((t) => {
    if (t.fileId === excludeFileId) return;
    if (t.status === 'Paused' || t.status === 'Missing') return;
    if (t.nextDueDate === dateKey) c++;
  });
  return c;
}

/**
 * Advances a topic by one spaced repetition review, saves an Undo snapshot,
 * logs the review, and creates the next Task + Event.
 */
function advanceTopicReview_(topic, topics, rating, settings, source) {
  const stepBefore = Number(topic.step) || 0;
  const oldEventSummary = buildRevisionTitle_(topic, settings);
  const oldEventColorId = subjectToColorId_(topic.subject);

  // Save Undo snapshot BEFORE mutating topic so un-completing restores cleanly
  if (topic.taskId) {
    saveUndoSnapshot_(topic.fileId, {
      step: stepBefore,
      easeFactor: Number(topic.easeFactor) || 2.5,
      intervalDays: Number(topic.intervalDays) || 1,
      nextDueDate: topic.nextDueDate || '',
      lastReviewedAt: topic.lastReviewedAt || '',
      totalReviews: Number(topic.totalReviews) || 0,
      lastRating: topic.lastRating || '',
      status: topic.status || 'Active',
      taskId: topic.taskId || '',
      calendarEventId: topic.calendarEventId || '',
      oldEventSummary: oldEventSummary,
      oldEventColorId: oldEventColorId,
    });
  }

  const today = todayDateKey_();
  const calc = computeNextRevision_(stepBefore, topic.easeFactor, rating, settings, today);

  // Build load map excluding this topic's previous due date
  const loadMap = {};
  topics.forEach((t) => {
    if (t.fileId === topic.fileId) return;
    if (t.status === 'Paused' || t.status === 'Missing') return;
    if (isValidDateKey_(t.nextDueDate)) {
      loadMap[t.nextDueDate] = (loadMap[t.nextDueDate] || 0) + 1;
    }
  });

  const balancedDate = pickBalancedDate_(
    calc.targetDate,
    loadMap,
    settings.dailyMaxRevisions,
    settings.semesterEndDate
  );

  // Complete old Google Task if reviewed from Web App
  if (source !== 'GoogleTasks' && topic.taskId) {
    completeRevisionTask_(topic, settings);
  }

  // Mark old Calendar Event as completed in green for clean study history
  if (topic.calendarEventId) {
    try {
      const calendarId = ensureStudyCalendar_();
      Calendar.Events.patch(
        { summary: '✅ ' + oldEventSummary, colorId: '2' },
        calendarId,
        topic.calendarEventId
      );
    } catch (e) {}
  }

  const nowIso = new Date().toISOString();
  topic.step = calc.nextStep;
  topic.easeFactor = calc.easeFactor;
  topic.intervalDays = Math.max(1, diffDays_(balancedDate, today));
  topic.nextDueDate = balancedDate;
  topic.lastReviewedAt = nowIso;
  topic.totalReviews = (Number(topic.totalReviews) || 0) + 1;
  topic.lastRating = rating;
  topic.status = calc.status;
  topic.updatedAt = nowIso;
  // Reset IDs so new Task + Event are inserted for the NEXT revision step
  topic.taskId = '';
  topic.calendarEventId = '';

  const slotIndex = countTopicsOnDate_(topics, balancedDate, topic.fileId);
  if (settings.syncGoogleTasks) {
    topic.taskId = createOrUpdateRevisionTask_(topic, settings) || '';
  }
  if (settings.syncCalendarEvents) {
    topic.calendarEventId = createOrUpdateCalendarEvent_(topic, settings, slotIndex) || '';
  }

  writeRowObject_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS, topic._row, topic);

  // Append Review Log
  writeRowObject_(APP_CONSTANTS.SHEET_NAMES.REVIEW_LOGS, SHEET_HEADERS.REVIEW_LOGS, null, {
    logId: generateId_('rev'),
    fileId: topic.fileId,
    topicTitle: topic.title,
    subject: topic.subject,
    stepBefore: stepBefore,
    stepAfter: calc.nextStep,
    rating: rating,
    intervalDays: topic.intervalDays,
    reviewedAt: nowIso,
    scheduledNextDate: balancedDate,
    source: source,
  });

  return topic;
}

/**
 * Rolls back a topic when its previously completed Google Task is restored (un-completed).
 * Deletes the newly created next revision Task & Calendar Event and restores the old Event.
 */
function rollbackTopicReview_(topic, undo, settings) {
  // 1. Delete the next revision's Google Task & Calendar Event
  deleteRevisionTask_(topic);
  deleteCalendarEvent_(topic);

  // 2. Restore old Calendar Event title & original subject color
  if (undo.calendarEventId) {
    try {
      const calendarId = ensureStudyCalendar_();
      Calendar.Events.patch(
        {
          summary: undo.oldEventSummary || buildRevisionTitle_(topic, settings),
          colorId: undo.oldEventColorId || subjectToColorId_(topic.subject),
        },
        calendarId,
        undo.calendarEventId
      );
    } catch (e) {
      Logger.log('Restore calendar event warning: ' + e.message);
    }
  }

  // 3. Restore Topic state back to the previous revision
  const today = todayDateKey_();
  topic.step = Number(undo.step) || 0;
  topic.easeFactor = Number(undo.easeFactor) || 2.5;
  topic.intervalDays = Number(undo.intervalDays) || 1;
  topic.nextDueDate = undo.nextDueDate || today;
  topic.lastReviewedAt = undo.lastReviewedAt || '';
  topic.totalReviews = Math.max(0, Number(undo.totalReviews) || 0);
  topic.lastRating = undo.lastRating || '';
  topic.taskId = undo.taskId || '';
  topic.calendarEventId = undo.calendarEventId || '';
  topic.status =
    undo.status === 'Paused'
      ? 'Paused'
      : topic.nextDueDate <= today
      ? 'Due'
      : 'Active';
  topic.updatedAt = new Date().toISOString();

  writeRowObject_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS, topic._row, topic);
  clearUndoSnapshot_(topic.fileId);

  return topic;
}

/**
 * Two-way Google Tasks state sync:
 * 1) Checks if any previously completed task (stored in Undo snapshot) was UN-COMPLETED ->
 *    deletes the next revision Task + Calendar Event and rolls back the topic!
 * 2) Checks if any current pending revision task was COMPLETED ->
 *    auto-schedules the next spaced repetition revision!
 */
function syncTaskStateFromGoogle_(topics, settings, dryRun) {
  const result = { completed: [], undone: [] };
  if (!settings.syncGoogleTasks) return result;

  const activeTopics = topics.filter((t) => t.status !== 'Paused' && t.status !== 'Missing');
  if (activeTopics.length === 0) return result;

  // Check if any topic has a taskId OR an undo snapshot to monitor
  const monitored = activeTopics
    .map((topic) => ({ topic: topic, undo: getUndoSnapshot_(topic.fileId) }))
    .filter((entry) => entry.topic.taskId || (entry.undo && entry.undo.taskId));

  if (monitored.length === 0) return result;

  const taskListId = ensureTaskList_();
  const taskMap = {};
  let pageToken = null;
  do {
    const resp = Tasks.Tasks.list(taskListId, {
      showCompleted: true,
      showHidden: true,
      maxResults: 100,
      pageToken: pageToken || undefined,
    });
    (resp.items || []).forEach((item) => {
      taskMap[item.id] = item;
    });
    pageToken = resp.nextPageToken || null;
  } while (pageToken);

  monitored.forEach((entry) => {
    const topic = entry.topic;
    const undo = entry.undo;

    // 1. Check UNDO first: did the user un-complete the PREVIOUS task?
    if (undo && undo.taskId) {
      const prevTask = taskMap[undo.taskId];
      if (prevTask && prevTask.status === 'needsAction') {
        result.undone.push({ fileId: topic.fileId, title: topic.title });
        if (!dryRun) {
          rollbackTopicReview_(topic, undo, settings);
        }
        return; // Done handling this topic for this cycle
      }
    }

    // 2. Check COMPLETED: did the user complete the CURRENT revision task?
    if (topic.taskId) {
      const currentTask = taskMap[topic.taskId];
      if (currentTask && currentTask.status === 'completed') {
        result.completed.push({ fileId: topic.fileId, title: topic.title });
        if (!dryRun) {
          advanceTopicReview_(topic, topics, 'good', settings, 'GoogleTasks');
        }
      }
    }
  });

  return result;
}

/**
 * Backwards-compatible wrapper called by Code.gs runAutoSyncInternal_().
 */
function syncCompletedTasksFromGoogle_(topics, settings, dryRun) {
  return syncTaskStateFromGoogle_(topics, settings, dryRun).completed;
}

/**
 * Ultra-lightweight 1-minute trigger entrypoint!
 * Only polls Google Tasks (skips Drive scanning) so completing or restoring
 * a task in Google Tasks / Calendar feels almost instant while using tiny quota.
 */
function runFastTaskSync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { ok: false, locked: true };

  try {
    const settings = getSettings_();
    if (!settings.syncGoogleTasks || settings.dryRun) {
      return { ok: true, skipped: true };
    }
    const topics = readTableObjects_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
    const res = syncTaskStateFromGoogle_(topics, settings, false);

    if (res.completed.length > 0 || res.undone.length > 0) {
      const details =
        'FastTask Sync | Completed: ' + res.completed.length +
        ' | Undone/Rolled back: ' + res.undone.length;
      appendSyncLog_('FastTask', 'OK', 0, 0, res.completed.length, 0, details);
      const props = PropertiesService.getScriptProperties();
      props.setProperty(APP_CONSTANTS.PROP_KEYS.LAST_SYNC_ISO, new Date().toISOString());
      props.setProperty(APP_CONSTANTS.PROP_KEYS.LAST_SYNC_SUMMARY, details);
    }

    return { ok: true, completed: res.completed, undone: res.undone };
  } catch (err) {
    appendSyncLog_('FastTask', 'Error', 0, 0, 0, 1, err.message);
    return { ok: false, message: err.message };
  } finally {
    lock.releaseLock();
  }
}
