/**
 * One-click initialization & trigger management.
 * Run initializeProject() once after pasting the code.
 */

function initializeProject() {
  // 1. Bind Spreadsheet (use active Sheet if bound, else create a new one)
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const savedSsId = props.getProperty(APP_CONSTANTS.PROP_KEYS.SPREADSHEET_ID);
  if (savedSsId) {
    try {
      ss = SpreadsheetApp.openById(savedSsId);
    } catch (e) {
      ss = null;
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.getActiveSpreadsheet();
  }
  if (!ss) {
    ss = SpreadsheetApp.create('Work Tracker & Study Revisions DB');
  }
  props.setProperty(APP_CONSTANTS.PROP_KEYS.SPREADSHEET_ID, ss.getId());

  // 2. Ensure all required sheets exist with headers
  ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS);
  ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.WORK_TASKS, SHEET_HEADERS.WORK_TASKS);
  ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.REVIEW_LOGS, SHEET_HEADERS.REVIEW_LOGS);
  ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.SYNC_LOGS, SHEET_HEADERS.SYNC_LOGS);
  const settingsSheet = ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.SETTINGS, SHEET_HEADERS.SETTINGS);

  // Seed default settings without overwriting existing values
  const existingKeys = new Set();
  if (settingsSheet.getLastRow() >= 2) {
    settingsSheet
      .getRange(2, 1, settingsSheet.getLastRow() - 1, 1)
      .getValues()
      .forEach((r) => existingKeys.add(String(r[0] || '').trim()));
  }
  DEFAULT_SETTINGS.forEach((def) => {
    if (!existingKeys.has(def.key)) {
      settingsSheet.appendRow([def.key, def.value, def.description]);
    }
  });

  // 3. Ensure Google Task List ("Study Revisions")
  const taskListId = ensureTaskList_();
  // 4. Ensure Google Calendar ("Study Revisions")
  const calendarId = ensureStudyCalendar_();

  // Save deployed web app URL if available
  try {
    const url = ScriptApp.getService().getUrl();
    if (url) props.setProperty(APP_CONSTANTS.PROP_KEYS.WEBAPP_URL, url);
  } catch (e) {
    // Ignore before deployment
  }

  const summary = {
    spreadsheetId: ss.getId(),
    spreadsheetUrl: ss.getUrl(),
    taskListId: taskListId,
    calendarId: calendarId,
    timezone: getTimezone_(),
  };

  Logger.log('initializeProject() complete:\n' + JSON.stringify(summary, null, 2));
  return summary;
}

function ensureTaskList_() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty(APP_CONSTANTS.PROP_KEYS.TASK_LIST_ID);
  if (savedId) {
    try {
      const existing = Tasks.Tasklists.get(savedId);
      if (existing && existing.id) return existing.id;
    } catch (e) {
      // Fall through to search/create
    }
  }

  const listResp = Tasks.Tasklists.list({ maxResults: 100 });
  const items = listResp.items || [];
  const found = items.find(
    (item) => normalizeText_(item.title) === normalizeText_(APP_CONSTANTS.DEFAULT_TASK_LIST_TITLE)
  );
  if (found && found.id) {
    props.setProperty(APP_CONSTANTS.PROP_KEYS.TASK_LIST_ID, found.id);
    return found.id;
  }

  const created = Tasks.Tasklists.insert({ title: APP_CONSTANTS.DEFAULT_TASK_LIST_TITLE });
  props.setProperty(APP_CONSTANTS.PROP_KEYS.TASK_LIST_ID, created.id);
  return created.id;
}

function ensureStudyCalendar_() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty(APP_CONSTANTS.PROP_KEYS.CALENDAR_ID);
  if (savedId) {
    try {
      const existing = Calendar.Calendars.get(savedId);
      if (existing && existing.id) return existing.id;
    } catch (e) {
      // Fall through
    }
  }

  const listResp = Calendar.CalendarList.list({ maxResults: 250 });
  const items = listResp.items || [];
  const found = items.find(
    (c) => normalizeText_(c.summary) === normalizeText_(APP_CONSTANTS.DEFAULT_CALENDAR_TITLE)
  );
  if (found && found.id) {
    props.setProperty(APP_CONSTANTS.PROP_KEYS.CALENDAR_ID, found.id);
    return found.id;
  }

  const created = Calendar.Calendars.insert({
    summary: APP_CONSTANTS.DEFAULT_CALENDAR_TITLE,
    description: 'Auto-scheduled Spaced Repetition study revisions from Cornell QR Google Docs.',
    timeZone: getTimezone_(),
  });
  props.setProperty(APP_CONSTANTS.PROP_KEYS.CALENDAR_ID, created.id);
  return created.id;
}

/**
 * Installs (or refreshes) the automatic background sync triggers:
 * 1) runFastTaskSync every 1 minute (lightweight Google Tasks complete/undo sync)
 * 2) runAutoSync every N minutes (full Google Drive Organized Notes scanner)
 */
function installTriggers() {
  const settings = getSettings_();
  const interval = settings.syncIntervalMinutes || 15;

  // Remove old triggers first to prevent duplicates
  ScriptApp.getProjectTriggers().forEach((tr) => {
    const fn = tr.getHandlerFunction();
    if (fn === 'runAutoSync' || fn === 'runFastTaskSync') {
      ScriptApp.deleteTrigger(tr);
    }
  });

  // 1-minute ultra-fast Tasks check (complete + un-complete/undo)
  ScriptApp.newTrigger('runFastTaskSync')
    .timeBased()
    .everyMinutes(1)
    .create();

  // Periodic Drive folder scan
  ScriptApp.newTrigger('runAutoSync')
    .timeBased()
    .everyMinutes(interval)
    .create();

  Logger.log(
    'Installed runFastTaskSync (every 1 min) and runAutoSync (every ' + interval + ' min).'
  );
  return { ok: true, intervalMinutes: interval, fastTaskIntervalMinutes: 1 };
}

function removeTriggers() {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach((tr) => {
    const fn = tr.getHandlerFunction();
    if (fn === 'runAutoSync' || fn === 'runFastTaskSync') {
      ScriptApp.deleteTrigger(tr);
      removed++;
    }
  });
  return { ok: true, removed: removed };
}

function getSetupHealth_() {
  const props = PropertiesService.getScriptProperties();
  const settings = getSettings_();
  const triggers = ScriptApp.getProjectTriggers().filter(
    (tr) => tr.getHandlerFunction() === 'runAutoSync'
  );

  let spreadsheetOk = false;
  let spreadsheetUrl = '';
  try {
    const ss = getSpreadsheet_();
    spreadsheetOk = !!ss;
    spreadsheetUrl = ss.getUrl();
  } catch (e) {}

  return {
    spreadsheetOk: spreadsheetOk,
    spreadsheetUrl: spreadsheetUrl,
    rootFolderConfigured: !!settings.rootFolderId,
    rootFolderId: settings.rootFolderId,
    taskListOk: !!props.getProperty(APP_CONSTANTS.PROP_KEYS.TASK_LIST_ID),
    calendarOk: !!props.getProperty(APP_CONSTANTS.PROP_KEYS.CALENDAR_ID),
    triggerInstalled: triggers.length > 0,
    triggerCount: triggers.length,
    syncIntervalMinutes: settings.syncIntervalMinutes,
    lastSyncIso: props.getProperty(APP_CONSTANTS.PROP_KEYS.LAST_SYNC_ISO) || '',
    lastSyncSummary: props.getProperty(APP_CONSTANTS.PROP_KEYS.LAST_SYNC_SUMMARY) || '',
    dryRun: settings.dryRun,
  };
}
