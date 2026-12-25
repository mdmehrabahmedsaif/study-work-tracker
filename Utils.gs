/**
 * Utility helpers: dates, normalization, Spaced Repetition (SM-2 hybrid),
 * daily load balancing, Sheet CRUD helpers, and safe escaping.
 */

function normalizeText_(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function extractFolderId_(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (m && m[1]) return m[1];
  const m2 = s.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m2 && m2[1]) return m2[1];
  return s;
}

function clampInt_(val, min, max, fallback) {
  const n = parseInt(String(val), 10);
  if (isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function toBool_(val, fallback) {
  if (typeof val === 'boolean') return val;
  const s = String(val || '').trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return fallback;
}

/**
 * Detects blank or default "Untitled" Google Docs names in English/Bengali.
 */
function isUntitledFile_(name) {
  const n = normalizeText_(name);
  if (!n) return true;
  const untitledPatterns = [
    /^untitled(\s+document)?(\s*\(\d+\))?$/,
    /^copy\s+of\s+untitled(\s+document)?(\s*\(\d+\))?$/,
    /^new\s+document(\s*\(\d+\))?$/,
    /^doc\s*\d*$/,
    /^blank(\s+document)?$/,
    /^অনামক(\s+দস্তাবেজ|\s+নথি|\s+ডকুমেন্ট)?(\s*\(\d+\))?$/,
    /^শিরোনামহীন(\s+নথি|\s+ডকুমেন্ট)?(\s*\(\d+\))?$/,
  ];
  return untitledPatterns.some((re) => re.test(n));
}

/**
 * Extracts optional Cornell page tag from filename, e.g., "P12 - Newton Law" -> "P12".
 */
function extractPageTag_(title) {
  const s = String(title || '').trim();
  const m = s.match(/^(?:p|pg|page|পেইজ|পৃষ্ঠা)\s*\.?\s*(\d{1,4})\b/i);
  if (m && m[1]) return 'P' + m[1];
  return '';
}

function getTimezone_() {
  return APP_CONSTANTS.TIMEZONE || Session.getScriptTimeZone() || 'Asia/Dhaka';
}

function todayDateKey_() {
  return Utilities.formatDate(new Date(), getTimezone_(), 'yyyy-MM-dd');
}

function formatDateKey_(date) {
  return Utilities.formatDate(date, getTimezone_(), 'yyyy-MM-dd');
}

function isValidDateKey_(str) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(str || '').trim());
}

/**
 * Parses YYYY-MM-DD into a Date anchored at local noon to avoid DST/TZ shifts.
 */
function parseDateKey_(key) {
  const parts = String(key).split('-').map((x) => parseInt(x, 10));
  return new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0, 0);
}

function addDaysToDateKey_(dateKey, days) {
  const d = parseDateKey_(dateKey);
  d.setDate(d.getDate() + days);
  return formatDateKey_(d);
}

function diffDays_(dateKeyA, dateKeyB) {
  const a = parseDateKey_(dateKeyA).getTime();
  const b = parseDateKey_(dateKeyB).getTime();
  return Math.round((a - b) / 86400000);
}

/**
 * RFC 3339 date-only timestamp accepted by Google Tasks API v1.
 */
function toTaskDueRfc3339_(dateKey) {
  return dateKey + 'T00:00:00.000Z';
}

/**
 * Parses Google Tasks RFC 3339 due string into YYYY-MM-DD.
 */
function fromTaskDueRfc3339_(dueStr) {
  if (!dueStr) return '';
  return String(dueStr).slice(0, 10);
}

/**
 * Formats a local dateKey + hour + minute into RFC 3339 string with Asia/Dhaka offset.
 */
function toCalendarDateTime_(dateKey, hour, minute) {
  const tz = getTimezone_();
  const p = dateKey.split('-').map((x) => parseInt(x, 10));
  const dt = new Date(p[0], p[1] - 1, p[2], hour, minute, 0, 0);
  const rawOffset = Utilities.formatDate(dt, tz, 'Z'); // e.g. +0600
  const formattedOffset = rawOffset.slice(0, 3) + ':' + rawOffset.slice(3, 5);
  return Utilities.formatDate(dt, tz, "yyyy-MM-dd'T'HH:mm:ss") + formattedOffset;
}

/**
 * Deterministic Google Calendar colorId from subject name.
 */
function subjectToColorId_(subject) {
  const s = normalizeText_(subject);
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) % 100000;
  }
  const palette = APP_CONSTANTS.SUBJECT_COLOR_IDS;
  return palette[Math.abs(hash) % palette.length];
}

/**
 * Hybrid Semester-Aware Spaced Repetition (SM-2 + Fixed Interval Ladder).
 * Default ladder: [1, 3, 7, 15, 30, 60, 120] days.
 * Rating: 'again' | 'hard' | 'good' | 'easy'
 */
function computeNextRevision_(currentStep, easeFactor, rating, settings, baseDateKey) {
  const intervals = settings.intervalsDays || APP_CONSTANTS.DEFAULT_INTERVALS_DAYS;
  const maxStep = intervals.length - 1;
  const today = baseDateKey || todayDateKey_();
  let ease = Number(easeFactor);
  if (isNaN(ease) || ease < 1.3) ease = 2.5;

  let nextStep = Math.max(0, Number(currentStep) || 0);
  let intervalDays = intervals[Math.min(nextStep, maxStep)];
  let status = 'Active';

  if (rating === 'initial') {
    nextStep = 0;
    intervalDays = intervals[0];
  } else if (rating === 'again') {
    nextStep = 0;
    intervalDays = 1;
    ease = Math.max(1.3, round2_(ease - 0.25));
  } else if (rating === 'hard') {
    // Repeat or slightly advance with shorter interval
    intervalDays = Math.max(1, Math.round(intervals[Math.min(nextStep, maxStep)] * 0.7));
    ease = Math.max(1.3, round2_(ease - 0.15));
  } else if (rating === 'easy') {
    nextStep = Math.min(nextStep + 2, maxStep + 1);
    ease = Math.min(3.5, round2_(ease + 0.15));
    if (nextStep > maxStep) {
      intervalDays = Math.round(intervals[maxStep] * (ease / 2.2));
      status = 'Mastered';
    } else {
      intervalDays = Math.max(1, Math.round(intervals[nextStep] * 1.2));
    }
  } else {
    // 'good' (default)
    nextStep = Math.min(nextStep + 1, maxStep + 1);
    if (nextStep > maxStep) {
      intervalDays = Math.round(intervals[maxStep] * (ease / 2.5));
      status = 'Mastered';
    } else {
      // Scale gently by ease relative to baseline 2.5
      intervalDays = Math.max(1, Math.round(intervals[nextStep] * (ease / 2.5)));
    }
  }

  let candidateDate = addDaysToDateKey_(today, intervalDays);

  // Semester cap: never schedule past semester end date (keep a 2-day exam buffer when possible)
  const endDate = settings.semesterEndDate;
  if (isValidDateKey_(endDate)) {
    const daysUntilEnd = diffDays_(endDate, today);
    if (daysUntilEnd >= 1) {
      const capDate = daysUntilEnd > 3 ? addDaysToDateKey_(endDate, -2) : endDate;
      if (candidateDate > capDate) {
        candidateDate = capDate;
        intervalDays = Math.max(1, diffDays_(candidateDate, today));
      }
    } else {
      // Semester already passed; keep light 14-day retention
      candidateDate = addDaysToDateKey_(today, Math.min(intervalDays, 30));
    }
  }

  return {
    nextStep: Math.min(nextStep, maxStep),
    easeFactor: ease,
    intervalDays: intervalDays,
    targetDate: candidateDate,
    status: status,
  };
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Balances revisions across nearby days so a single day never exceeds dailyMaxRevisions.
 */
function pickBalancedDate_(targetDate, countsByDate, maxPerDay, semesterEndDate) {
  const limit = Math.max(1, maxPerDay || 4);
  if ((countsByDate[targetDate] || 0) < limit) {
    return targetDate;
  }

  const today = todayDateKey_();
  const capDate = isValidDateKey_(semesterEndDate) && semesterEndDate > today
    ? semesterEndDate
    : addDaysToDateKey_(targetDate, 30);

  // Search forward up to 14 days first
  for (let offset = 1; offset <= 14; offset++) {
    const d = addDaysToDateKey_(targetDate, offset);
    if (d <= capDate && (countsByDate[d] || 0) < limit) {
      return d;
    }
  }
  // Then search backward down to tomorrow/today
  for (let offset = 1; offset <= 7; offset++) {
    const d = addDaysToDateKey_(targetDate, -offset);
    if (d >= today && (countsByDate[d] || 0) < limit) {
      return d;
    }
  }
  // Fallback: pick the day with minimum load in the next 7 days
  let best = targetDate;
  let bestCount = countsByDate[targetDate] || 0;
  for (let offset = 1; offset <= 7; offset++) {
    const d = addDaysToDateKey_(targetDate, offset);
    if (d > capDate) break;
    const c = countsByDate[d] || 0;
    if (c < bestCount) {
      best = d;
      bestCount = c;
    }
  }
  return best;
}

/**
 * Builds map of dateKey -> count of active/due scheduled revisions.
 */
function buildDateLoadMap_(topics) {
  const counts = {};
  (topics || []).forEach((t) => {
    if (t.status === 'Paused' || t.status === 'Missing') return;
    if (isValidDateKey_(t.nextDueDate)) {
      counts[t.nextDueDate] = (counts[t.nextDueDate] || 0) + 1;
    }
  });
  return counts;
}

/* ==================== Spreadsheet Helpers ==================== */

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty(APP_CONSTANTS.PROP_KEYS.SPREADSHEET_ID);
  if (savedId) {
    try {
      return SpreadsheetApp.openById(savedId);
    } catch (e) {
      // Fall through if deleted/moved
    }
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) {
    props.setProperty(APP_CONSTANTS.PROP_KEYS.SPREADSHEET_ID, active.getId());
    return active;
  }
  throw new Error(
    'Spreadsheet not found. Please open Extensions > Apps Script from a Google Sheet or run initializeProject() in Setup.gs.'
  );
}

function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#1e293b')
      .setFontColor('#f8fafc');
  }
  return sheet;
}

function readTableObjects_(sheetName, headers) {
  const ss = getSpreadsheet_();
  const sheet = ensureSheet_(ss, sheetName, headers);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const data = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const tz = getTimezone_();

  return data
    .map((row, idx) => {
      const obj = { _row: idx + 2 };
      headers.forEach((h, i) => {
        const v = row[i];
        if (v instanceof Date) {
          if (h === 'nextDueDate' || h === 'dueDate') {
            obj[h] = Utilities.formatDate(v, tz, 'yyyy-MM-dd');
          } else {
            obj[h] = v.toISOString();
          }
        } else {
          obj[h] = v !== undefined && v !== null ? v : '';
        }
      });
      return obj;
    })
    .filter((o) => {
      // Skip completely blank rows
      const firstKey = headers[0];
      return String(o[firstKey] || '').trim() !== '';
    });
}

function writeRowObject_(sheetName, headers, rowNumber, obj) {
  const ss = getSpreadsheet_();
  const sheet = ensureSheet_(ss, sheetName, headers);
  const values = headers.map((h) => (obj[h] !== undefined && obj[h] !== null ? obj[h] : ''));
  if (rowNumber && rowNumber >= 2) {
    sheet.getRange(rowNumber, 1, 1, headers.length).setValues([values]);
    return rowNumber;
  }
  sheet.appendRow(values);
  return sheet.getLastRow();
}

function generateId_(prefix) {
  return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

function appendSyncLog_(mode, status, newTopics, renamedTopics, completedTasks, errors, details) {
  try {
    const ss = getSpreadsheet_();
    const sheet = ensureSheet_(ss, APP_CONSTANTS.SHEET_NAMES.SYNC_LOGS, SHEET_HEADERS.SYNC_LOGS);
    sheet.appendRow([
      new Date().toISOString(),
      mode,
      status,
      newTopics || 0,
      renamedTopics || 0,
      completedTasks || 0,
      errors || 0,
      String(details || '').slice(0, 1500),
    ]);
    // Keep only latest 150 log rows to keep Sheet fast
    const maxRows = 151;
    const total = sheet.getLastRow();
    if (total > maxRows) {
      sheet.deleteRows(2, total - maxRows);
    }
  } catch (e) {
    Logger.log('appendSyncLog_ error: ' + e.message);
  }
}
