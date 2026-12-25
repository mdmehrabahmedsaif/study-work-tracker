/**
 * Work Tracker & Spaced Repetition Study Automation
 * Centralized defaults & Sheet-backed Settings management.
 */

const APP_CONSTANTS = {
  TIMEZONE: 'Asia/Dhaka',
  SHEET_NAMES: {
    TOPICS: 'Topics',
    WORK_TASKS: 'WorkTasks',
    REVIEW_LOGS: 'ReviewLogs',
    SETTINGS: 'Settings',
    SYNC_LOGS: 'SyncLogs',
  },
  DEFAULT_TASK_LIST_TITLE: 'Study Revisions',
  DEFAULT_CALENDAR_TITLE: 'Study Revisions',
  PROP_KEYS: {
    SPREADSHEET_ID: 'SPREADSHEET_ID',
    TASK_LIST_ID: 'TASK_LIST_ID',
    CALENDAR_ID: 'CALENDAR_ID',
    LAST_SYNC_ISO: 'LAST_SYNC_ISO',
    LAST_SYNC_SUMMARY: 'LAST_SYNC_SUMMARY',
    WEBAPP_URL: 'WEBAPP_URL',
  },
  DEFAULT_INTERVALS_DAYS: [1, 3, 7, 15, 30, 60, 120],
  // Matches Google Calendar API colorId values (1-11)
  SUBJECT_COLOR_IDS: ['9', '2', '5', '6', '7', '10', '3', '4', '1', '11'],
};

const DEFAULT_SETTINGS = [
  {
    key: 'ROOT_FOLDER_ID',
    value: '',
    description: 'Root Google Drive folder ID (the part after folders/ in URL)',
  },
  {
    key: 'ORGANIZED_FOLDER_NAMES',
    value: 'Organized Notes,Organize Note,Organized Note,Organize Notes,অরগানাইজ নোট,অরগানাইজড নোট',
    description: 'Comma-separated target folder names (case-insensitive)',
  },
  {
    key: 'SEMESTER_END_DATE',
    value: '2027-06-30',
    description: 'Semester end date (YYYY-MM-DD)',
  },
  {
    key: 'INTERVALS_DAYS',
    value: '1,3,7,15,30,60,120',
    description: 'Spaced Repetition intervals in days (comma-separated)',
  },
  {
    key: 'DAILY_MAX_REVISIONS',
    value: '4',
    description: 'Max revisions scheduled per day (load balancing)',
  },
  {
    key: 'DEFAULT_STUDY_HOUR',
    value: '20',
    description: 'Calendar event start hour (24h format, e.g. 20 = 8 PM)',
  },
  {
    key: 'DEFAULT_STUDY_MINUTE',
    value: '0',
    description: 'Calendar event start minute (0-59)',
  },
  {
    key: 'EVENT_DURATION_MINUTES',
    value: '30',
    description: 'Duration of each revision event in minutes',
  },
  {
    key: 'REMINDER_MINUTES',
    value: '10',
    description: 'Reminder popup minutes before event starts',
  },
  {
    key: 'SYNC_GOOGLE_TASKS',
    value: 'true',
    description: 'Auto-sync revisions to Google Tasks? (true/false)',
  },
  {
    key: 'SYNC_CALENDAR_EVENTS',
    value: 'true',
    description: 'Create timed Google Calendar events? (true/false)',
  },
  {
    key: 'SCAN_NESTED_SUBFOLDERS',
    value: 'true',
    description: 'Scan nested subfolders inside Organized Notes? (true/false)',
  },
  {
    key: 'DRY_RUN',
    value: 'false',
    description: 'If true, previews matches without creating Tasks/Events',
  },
  {
    key: 'SYNC_INTERVAL_MINUTES',
    value: '15',
    description: 'Auto-sync interval in minutes (5, 10, 15, or 30)',
  },
];

const SHEET_HEADERS = {
  TOPICS: [
    'fileId',
    'shortcutId',
    'title',
    'subject',
    'folderPath',
    'docUrl',
    'pageTag',
    'status',          // Active | Due | Mastered | Paused | Missing
    'step',            // 0-based index into intervals
    'easeFactor',      // SM-2 ease factor (default 2.5)
    'intervalDays',    // last scheduled interval in days
    'nextDueDate',     // YYYY-MM-DD
    'lastReviewedAt',  // ISO string
    'totalReviews',    // integer count
    'lastRating',      // again | hard | good | easy
    'taskId',          // Google Tasks ID for current pending revision
    'calendarEventId', // Google Calendar Event ID for current pending revision
    'sourceModifiedAt',// Drive modifiedTime ISO
    'createdAt',       // ISO string
    'updatedAt',       // ISO string
    'notes',           // custom user note
  ],
  WORK_TASKS: [
    'id',
    'title',
    'category',
    'priority',     // High | Medium | Low
    'dueDate',      // YYYY-MM-DD or ''
    'status',       // Pending | Completed
    'createdAt',
    'completedAt',
  ],
  REVIEW_LOGS: [
    'logId',
    'fileId',
    'topicTitle',
    'subject',
    'stepBefore',
    'stepAfter',
    'rating',
    'intervalDays',
    'reviewedAt',
    'scheduledNextDate',
    'source',       // WebApp | GoogleTasks
  ],
  SETTINGS: ['key', 'value', 'description'],
  SYNC_LOGS: [
    'timestamp',
    'mode',         // Auto | Manual | DryRun
    'status',       // OK | Warning | Error
    'newTopics',
    'renamedTopics',
    'completedTasks',
    'errors',
    'details',
  ],
};

/**
 * Loads settings merged with defaults.
 */
function getSettings_() {
  const map = {};
  DEFAULT_SETTINGS.forEach((s) => {
    map[s.key] = s.value;
  });

  const ss = getSpreadsheet_();
  const sheet = ss.getSheetByName(APP_CONSTANTS.SHEET_NAMES.SETTINGS);
  if (sheet && sheet.getLastRow() >= 2) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
    rows.forEach((r) => {
      const k = String(r[0] || '').trim();
      if (k) map[k] = String(r[1] !== undefined && r[1] !== null ? r[1] : '').trim();
    });
  }

  const parsedIntervals = String(map.INTERVALS_DAYS || '')
    .split(',')
    .map((x) => parseInt(x.trim(), 10))
    .filter((n) => !isNaN(n) && n > 0);

  return {
    raw: map,
    rootFolderId: extractFolderId_(map.ROOT_FOLDER_ID),
    organizedFolderNames: String(map.ORGANIZED_FOLDER_NAMES || '')
      .split(',')
      .map((s) => normalizeText_(s))
      .filter(Boolean),
    semesterEndDate: isValidDateKey_(map.SEMESTER_END_DATE)
      ? map.SEMESTER_END_DATE
      : DEFAULT_SETTINGS[2].value,
    intervalsDays: parsedIntervals.length > 0 ? parsedIntervals : APP_CONSTANTS.DEFAULT_INTERVALS_DAYS,
    dailyMaxRevisions: clampInt_(map.DAILY_MAX_REVISIONS, 1, 30, 4),
    defaultStudyHour: clampInt_(map.DEFAULT_STUDY_HOUR, 0, 23, 20),
    defaultStudyMinute: clampInt_(map.DEFAULT_STUDY_MINUTE, 0, 59, 0),
    eventDurationMinutes: clampInt_(map.EVENT_DURATION_MINUTES, 10, 240, 30),
    reminderMinutes: clampInt_(map.REMINDER_MINUTES, 0, 1440, 10),
    syncGoogleTasks: toBool_(map.SYNC_GOOGLE_TASKS, true),
    syncCalendarEvents: toBool_(map.SYNC_CALENDAR_EVENTS, true),
    scanNestedSubfolders: toBool_(map.SCAN_NESTED_SUBFOLDERS, true),
    dryRun: toBool_(map.DRY_RUN, false),
    syncIntervalMinutes: [5, 10, 15, 30].includes(parseInt(map.SYNC_INTERVAL_MINUTES, 10))
      ? parseInt(map.SYNC_INTERVAL_MINUTES, 10)
      : 15,
  };
}

/**
 * Persists a partial settings map into the Settings tab.
 */
function updateSettingsMap_(updates) {
  const ss = getSpreadsheet_();
  const sheet = ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.SETTINGS, SHEET_HEADERS.SETTINGS);
  const existing = {};
  if (sheet.getLastRow() >= 2) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
    rows.forEach((r, idx) => {
      const k = String(r[0] || '').trim();
      if (k) existing[k] = { row: idx + 2, desc: String(r[2] || '') };
    });
  }

  Object.keys(updates).forEach((key) => {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return;
    let val = updates[key];
    if (cleanKey === 'ROOT_FOLDER_ID') {
      val = extractFolderId_(String(val || ''));
    }
    const strVal = String(val !== undefined && val !== null ? val : '').trim();
    if (existing[cleanKey]) {
      sheet.getRange(existing[cleanKey].row, 2).setValue(strVal);
    } else {
      const def = DEFAULT_SETTINGS.find((d) => d.key === cleanKey);
      sheet.appendRow([cleanKey, strVal, def ? def.description : '']);
    }
  });
}
