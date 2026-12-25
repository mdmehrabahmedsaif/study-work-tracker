import { FIREBASE_CONFIG } from './firebase-config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  signInWithCredential,
  getRedirectResult,
  linkWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  signOut,
  onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  writeBatch,
  onSnapshot,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const DEFAULT_CONFIG = {
  ownerEmail: '',
  allowedEmails: [],
  semesterEndDate: '2027-06-30',
  intervalsDays: [1, 3, 7, 15, 30, 60, 120],
  googleTaskListId: '',
  googleCalendarId: '',
  googleTaskLists: {},
  googleCalendars: {},
  studyHour: 20,
  syncTasks: true,
  syncCalendar: true,
};

const TZ = 'Asia/Dhaka';
const TASK_LIST_TITLE = 'Study Revisions';
const CALENDAR_TITLE = 'Study Revisions';
const AUTO_SYNC_INTERVAL_MS = 2000;

const state = {
  user: null,
  googleEmail: localStorage.getItem('st_google_email') || '',
  googleToken: localStorage.getItem('st_google_token') || '',
  tokenExpiry: Number(localStorage.getItem('st_google_expiry') || 0),
  taskListId: '',
  calendarId: '',
  taskListPromise: null,
  lastListDedupeAt: 0,
  config: { ...DEFAULT_CONFIG },
  revisions: [],
  revisionsLoaded: false,
  deletions: [],
  countdownTimer: null,
  autoSyncTimer: null,
  autoSyncWorker: null,
  isSyncing: false,
  rateLimitUntil: 0,
  syncQueued: false,
  syncDebounceTimer: null,
  inFlightIds: new Set(),
  creatingKeys: new Set(),
  knownTaskIds: new Map(), // `${revId}:${acctKey}` -> taskId (guards against snapshot lag)
  knownEventIds: new Map(), // `${revId}:${acctKey}` -> eventId
  seenTaskStatus: new Map(), // `${taskId}` -> last observed status ('needsAction' | 'completed')
  mirroredAt: new Map(), // `${revId}:${acctKey}` -> ms when task was mirrored to this account
  toastTimer: null,
  unsubs: [],
};

const $ = (id) => document.getElementById(id);

function emailToKey(email) {
  return String(email || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
}

function activeGoogleEmail() {
  return (state.googleEmail || state.user?.email || '').trim().toLowerCase();
}

function activeAccountKey() {
  return emailToKey(activeGoogleEmail());
}

function isOwnerGoogleAccount() {
  const owner = String(state.config.ownerEmail || '').trim().toLowerCase();
  const current = activeGoogleEmail();
  return !!owner && !!current && owner === current;
}

// Per-account Google Task/Event ID getters (with local snapshot-lag cache + legacy fallback)
function getRevTaskId(rev) {
  const key = activeAccountKey();
  if (key) {
    const cached = state.knownTaskIds.get(`${rev.id}:${key}`);
    if (cached) return cached;
    if (rev.googleTasks && rev.googleTasks[key]) return rev.googleTasks[key];
  }
  if (isOwnerGoogleAccount()) return rev.googleTaskId || '';
  return '';
}

function getRevEventId(rev) {
  const key = activeAccountKey();
  if (key) {
    const cached = state.knownEventIds.get(`${rev.id}:${key}`);
    if (cached) return cached;
    if (rev.googleEvents && rev.googleEvents[key]) return rev.googleEvents[key];
  }
  if (isOwnerGoogleAccount()) return rev.googleEventId || '';
  return '';
}

function rememberRevIds(revId, taskId, eventId) {
  const key = activeAccountKey();
  if (!key || !revId) return;
  if (taskId) state.knownTaskIds.set(`${revId}:${key}`, taskId);
  if (eventId) state.knownEventIds.set(`${revId}:${key}`, eventId);
}

function forgetRevIds(revId) {
  const key = activeAccountKey();
  if (!key || !revId) return;
  state.knownTaskIds.delete(`${revId}:${key}`);
  state.knownEventIds.delete(`${revId}:${key}`);
}

function buildIdPatch(taskId, eventId) {
  const key = activeAccountKey();
  const patch = {};
  if (key) {
    if (taskId !== undefined) patch[`googleTasks.${key}`] = taskId;
    if (eventId !== undefined) patch[`googleEvents.${key}`] = eventId;
  }
  if (isOwnerGoogleAccount()) {
    if (taskId !== undefined) patch.googleTaskId = taskId;
    if (eventId !== undefined) patch.googleEventId = eventId;
  }
  return patch;
}

function applyLocalIdsToObj(obj, taskId, eventId) {
  const key = activeAccountKey();
  if (key) {
    obj.googleTasks = { ...(obj.googleTasks || {}), [key]: taskId || '' };
    obj.googleEvents = { ...(obj.googleEvents || {}), [key]: eventId || '' };
  }
  if (isOwnerGoogleAccount()) {
    obj.googleTaskId = taskId || '';
    obj.googleEventId = eventId || '';
  }
  return obj;
}

const ICONS = {
  sun: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  calendar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="12" y1="14" x2="12" y2="18"/><line x1="10" y1="16" x2="14" y2="16"/></svg>`,
  close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  external: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
};

function initTheme() {
  const saved = localStorage.getItem('st_theme') || 'dark';
  document.documentElement.classList.toggle('dark', saved === 'dark');
  const isDark = saved === 'dark';
  $('theme-btn').innerHTML = `${isDark ? ICONS.sun : ICONS.moon}<span>${isDark ? 'Light mode' : 'Dark mode'}</span>`;
}

function toggleTheme() {
  const isDark = document.documentElement.classList.toggle('dark');
  localStorage.setItem('st_theme', isDark ? 'dark' : 'light');
  $('theme-btn').innerHTML = `${isDark ? ICONS.sun : ICONS.moon}<span>${isDark ? 'Light mode' : 'Dark mode'}</span>`;
}

function closeHeaderMenu() {
  const menu = $('header-menu');
  const btn = $('menu-btn');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function toggleHeaderMenu(e) {
  if (e) e.stopPropagation();
  const menu = $('header-menu');
  const btn = $('menu-btn');
  if (!menu || !btn) return;
  const open = menu.classList.toggle('hidden') === false;
  btn.setAttribute('aria-expanded', String(open));
}

function showView(viewId) {
  ['auth-view', 'config-view', 'reset-view', 'verify-view', 'denied-view', 'app-view'].forEach((id) => {
    $(id).classList.toggle('hidden', id !== viewId);
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ==================== Date & Spaced Repetition ==================== */

function todayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function parseDateKey(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

function formatDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(dateKey, days) {
  const dt = parseDateKey(dateKey);
  dt.setDate(dt.getDate() + days);
  return formatDateKey(dt);
}

function diffDays(a, b) {
  return Math.round((parseDateKey(a).getTime() - parseDateKey(b).getTime()) / 86400000);
}

function computeNextDueDate(nextStep) {
  const intervals =
    Array.isArray(state.config.intervalsDays) && state.config.intervalsDays.length > 0
      ? state.config.intervalsDays
      : DEFAULT_CONFIG.intervalsDays;
  const idx = Math.min(Math.max(0, nextStep), intervals.length - 1);
  const today = todayKey();
  let target = addDays(today, intervals[idx]);

  const end = state.config.semesterEndDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    const remaining = diffDays(end, today);
    if (remaining >= 1) {
      const cap = remaining > 3 ? addDays(end, -2) : end;
      if (target > cap) target = cap;
    }
  }
  return target;
}

function formatCountdown(dateKey) {
  const hour = Number(state.config.studyHour ?? 20);
  const [y, m, d] = String(dateKey || todayKey()).split('-').map(Number);
  const targetMs = Date.UTC(y, m - 1, d, hour - 6, 0, 0);
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) {
    const overH = Math.floor(Math.abs(diffMs) / 3600000);
    if (overH < 24) return { text: 'Due today', urgent: true };
    return { text: `${Math.floor(overH / 24)}d overdue`, urgent: true };
  }
  const sec = Math.floor(diffMs / 1000);
  const days = Math.floor(sec / 86400);
  const hrs = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (days > 0) return { text: `${days}d ${hrs}h left`, urgent: false };
  return { text: `${hrs}h ${mins}m ${s}s left`, urgent: true };
}

/* ==================== Google Doc Helpers ==================== */

function extractDocId(url) {
  const s = String(url || '').trim();
  const m1 = s.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (m1) return m1[1];
  const m2 = s.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (m2) return m2[1];
  const m3 = s.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m3) return m3[1];
  return '';
}

function safeHttpUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '#';
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {}
  return '#';
}

function cleanDocUrl(url, docId) {
  if (docId) return `https://docs.google.com/document/d/${docId}/edit`;
  const safe = safeHttpUrl(url);
  return safe === '#' ? '' : safe;
}

function calendarQuickAddUrl(rev) {
  const d = String(rev.dueDate || todayKey()).replace(/-/g, '');
  const title = `[Rev #${(Number(rev.step) || 0) + 1}] ${rev.title}`;
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: title,
    dates: `${d}T200000/${d}T203000`,
    ctz: TZ,
    details: `Google Doc: ${rev.docUrl}`,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

/* ==================== Direct Google API Helpers ==================== */

function saveGoogleSession(token, email) {
  state.googleToken = token || '';
  state.googleEmail = (email || '').trim().toLowerCase();
  state.tokenExpiry = token ? Date.now() + 55 * 60 * 1000 : 0;
  state.taskListId = '';
  state.calendarId = '';
  state.taskListPromise = null;
  state.lastListDedupeAt = 0;

  if (token) {
    localStorage.setItem('st_google_token', token);
    localStorage.setItem('st_google_email', state.googleEmail);
    localStorage.setItem('st_google_expiry', String(state.tokenExpiry));
  } else {
    localStorage.removeItem('st_google_token');
    localStorage.removeItem('st_google_email');
    localStorage.removeItem('st_google_expiry');
  }
  updateConnectButton();
}

function hasValidGoogleToken() {
  return !!state.googleToken && Date.now() < state.tokenExpiry;
}

function updateConnectButton() {
  const btn = $('google-connect-btn');
  if (!btn) return;
  btn.classList.toggle('hidden', hasValidGoogleToken());
}

async function gFetch(url, options = {}) {
  if (!hasValidGoogleToken()) {
    throw new Error('GOOGLE_TOKEN_EXPIRED');
  }
  const headers = {
    Authorization: `Bearer ${state.googleToken}`,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    const expiredToken = state.googleToken;
    saveGoogleSession('', '');
    if (window.StudyTrackerAndroid?.invalidateToken && expiredToken) {
      window.StudyTrackerAndroid.invalidateToken(expiredToken);
    }
    if (window.StudyTrackerAndroid?.refreshTokenSilently && state.user?.email) {
      window.StudyTrackerAndroid.refreshTokenSilently(state.user.email);
    }
    const err = new Error('GOOGLE_TOKEN_EXPIRED');
    err.status = 401;
    throw err;
  }
  if (res.status === 429) {
    state.rateLimitUntil = Date.now() + 60 * 1000;
    const err = new Error('RATE_LIMITED');
    err.status = 429;
    throw err;
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const err = new Error(`Google API ${res.status}: ${txt.slice(0, 180)}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  return res.json();
}

async function fetchDocTitle(docId) {
  if (!docId) return { title: '', err: '' };
  if (!hasValidGoogleToken()) return { title: '', err: 'Connect Google' };
  try {
    const data = await gFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(docId)}?fields=name&supportsAllDrives=true`
    );
    return { title: data?.name ? String(data.name).trim() : '', err: '' };
  } catch (err) {
    return { title: '', err: err.message || 'Drive blocked' };
  }
}

function findMatchingTaskLists(items) {
  return (items || [])
    .filter((l) => String(l.title || '').trim().toLowerCase() === TASK_LIST_TITLE.toLowerCase())
    .sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
}

async function isStudyTrackerOnlyList(listId) {
  try {
    const data = await gFetch(
      `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks?showCompleted=true&showHidden=true&showDeleted=false&maxResults=100`
    );
    const items = data?.items || [];
    if (items.length === 0) return true;
    return items.every(
      (t) =>
        String(t.title || '').startsWith('[Rev #') &&
        String(t.notes || '').includes('Doc: ')
    );
  } catch (err) {
    if (err && (err.status === 404 || err.status === 410)) return false;
    return false;
  }
}

async function cleanupDuplicateTaskLists(matchingLists, keepListId) {
  if (!matchingLists || matchingLists.length <= 1) return 0;
  let removed = 0;
  for (const extra of matchingLists) {
    if (!extra.id || extra.id === keepListId) continue;
    const safeToDelete = await isStudyTrackerOnlyList(extra.id);
    if (!safeToDelete) continue;
    try {
      await gFetch(
        `https://tasks.googleapis.com/tasks/v1/users/@me/lists/${encodeURIComponent(extra.id)}`,
        { method: 'DELETE' }
      );
      removed++;
    } catch {
      // Ignore if Google refuses to delete (e.g. default list or already gone)
    }
  }
  return removed;
}

async function ensureTaskList(forceRefresh = false) {
  const key = activeAccountKey();
  const cacheKey = `st_tasklist_${key}`;
  if (!forceRefresh) {
    if (state.taskListId) return state.taskListId;
    const cached = localStorage.getItem(cacheKey);
    if (cached) {
      state.taskListId = cached;
      return state.taskListId;
    }
    const stored =
      (state.config.googleTaskLists && state.config.googleTaskLists[key]) ||
      (isOwnerGoogleAccount() ? state.config.googleTaskListId : '');
    if (stored) {
      state.taskListId = stored;
      localStorage.setItem(cacheKey, stored);
      return stored;
    }
  } else {
    state.taskListId = '';
    localStorage.removeItem(cacheKey);
  }

  // Single-flight lock prevents parallel calls inside the same tab from creating 2 lists!
  if (state.taskListPromise) return state.taskListPromise;

  state.taskListPromise = (async () => {
    const data = await gFetch('https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=100');
    const matches = findMatchingTaskLists(data?.items);
    let keepId = '';
    if (matches.length > 0) {
      keepId = matches[0].id;
      if (matches.length > 1) {
        await cleanupDuplicateTaskLists(matches, keepId);
      }
    } else {
      const created = await gFetch('https://tasks.googleapis.com/tasks/v1/users/@me/lists', {
        method: 'POST',
        body: JSON.stringify({ title: TASK_LIST_TITLE }),
      });
      keepId = created.id;
    }
    state.taskListId = keepId;
    localStorage.setItem(cacheKey, keepId);
    state.lastListDedupeAt = Date.now();
    return keepId;
  })();

  try {
    return await state.taskListPromise;
  } finally {
    state.taskListPromise = null;
  }
}

async function clearStaleTaskIdsForAccount(db, key, isOwner) {
  const toClear = state.revisions.filter((r) => !!getRevTaskId(r));
  for (let i = 0; i < toClear.length; i += 200) {
    const batch = writeBatch(db);
    for (const rev of toClear.slice(i, i + 200)) {
      const oldTid = getRevTaskId(rev);
      if (oldTid) state.seenTaskStatus.delete(oldTid);
      state.knownTaskIds.delete(`${rev.id}:${key}`);
      state.mirroredAt.delete(`${rev.id}:${key}`);
      if (rev.googleTasks && key) delete rev.googleTasks[key];
      if (rev.taskMirroredAt && key) delete rev.taskMirroredAt[key];
      if (isOwner) rev.googleTaskId = '';
      const patch = {};
      if (key) {
        patch[`googleTasks.${key}`] = deleteField();
        patch[`taskMirroredAt.${key}`] = deleteField();
      }
      if (isOwner) patch.googleTaskId = '';
      if (Object.keys(patch).length > 0) {
        batch.update(doc(db, 'revisions', rev.id), patch);
      }
    }
    await batch.commit();
  }
}

async function dedupeAndVerifyTaskList(db, forceCheck = false) {
  if (!forceCheck && Date.now() - state.lastListDedupeAt < 30000) {
    return ensureTaskList(false);
  }
  const key = activeAccountKey();
  const isOwner = isOwnerGoogleAccount();
  const prevListId =
    state.taskListId ||
    (state.config.googleTaskLists && state.config.googleTaskLists[key]) ||
    (isOwner ? state.config.googleTaskListId : '');

  const newListId = await ensureTaskList(true);
  if (prevListId && prevListId !== newListId) {
    await clearStaleTaskIdsForAccount(db, key, isOwner);
    const cfgPatch = {};
    if (key) cfgPatch[`googleTaskLists.${key}`] = newListId;
    if (isOwner) cfgPatch.googleTaskListId = newListId;
    await updateDoc(doc(db, 'config', 'app'), cfgPatch).catch(() => {});
    state.syncQueued = true;
  }
  return newListId;
}

async function ensureCalendar(forceRefresh = false) {
  const key = activeAccountKey();
  const cacheKey = `st_calendar_${key}`;
  if (!forceRefresh) {
    if (state.calendarId) return state.calendarId;
    const cached = localStorage.getItem(cacheKey);
    if (cached) {
      state.calendarId = cached;
      return state.calendarId;
    }
    const stored =
      (state.config.googleCalendars && state.config.googleCalendars[key]) ||
      (isOwnerGoogleAccount() ? state.config.googleCalendarId : '');
    if (stored) {
      state.calendarId = stored;
      localStorage.setItem(cacheKey, stored);
      return stored;
    }
  } else {
    state.calendarId = '';
    localStorage.removeItem(cacheKey);
  }

  const data = await gFetch('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250');
  const existing = (data?.items || []).find(
    (c) => String(c.summary || '').trim().toLowerCase() === CALENDAR_TITLE.toLowerCase()
  );
  if (existing) {
    state.calendarId = existing.id;
  } else {
    const created = await gFetch('https://www.googleapis.com/calendar/v3/calendars', {
      method: 'POST',
      body: JSON.stringify({ summary: CALENDAR_TITLE, timeZone: TZ }),
    });
    state.calendarId = created.id;
  }
  localStorage.setItem(cacheKey, state.calendarId);
  return state.calendarId;
}

/**
 * Self-heals when a user deletes the "Study Revisions" Google Task List (or Calendar).
 * Clears stale cached IDs for THIS Gmail account, recreates the list/calendar, and clears
 * stale task/event references on all revisions so Step 6 restores every task automatically.
 */
async function recoverDeletedTaskList(db) {
  const key = activeAccountKey();
  const isOwner = isOwnerGoogleAccount();
  const oldListId =
    state.taskListId ||
    (state.config.googleTaskLists && state.config.googleTaskLists[key]) ||
    (isOwner ? state.config.googleTaskListId : '');

  const newListId = await ensureTaskList(true);

  if (oldListId && oldListId !== newListId) {
    await clearStaleTaskIdsForAccount(db, key, isOwner);

    const cfgPatch = {};
    if (key) cfgPatch[`googleTaskLists.${key}`] = newListId;
    if (isOwner) cfgPatch.googleTaskListId = newListId;
    await updateDoc(doc(db, 'config', 'app'), cfgPatch).catch(() => {});

    state.syncQueued = true;
    showToast('Restored "Study Revisions" list — re-syncing tasks…', null, 4500);
  }
  return { listId: newListId, changed: !!(oldListId && oldListId !== newListId) };
}

async function recoverDeletedCalendar(db) {
  const key = activeAccountKey();
  const isOwner = isOwnerGoogleAccount();
  const oldCalId =
    state.calendarId ||
    (state.config.googleCalendars && state.config.googleCalendars[key]) ||
    (isOwner ? state.config.googleCalendarId : '');

  const newCalId = await ensureCalendar(true);

  if (oldCalId && oldCalId !== newCalId) {
    const toClear = state.revisions.filter((r) => !!getRevEventId(r));
    for (let i = 0; i < toClear.length; i += 200) {
      const batch = writeBatch(db);
      for (const rev of toClear.slice(i, i + 200)) {
        state.knownEventIds.delete(`${rev.id}:${key}`);
        if (rev.googleEvents && key) delete rev.googleEvents[key];
        if (isOwner) rev.googleEventId = '';
        const patch = {};
        if (key) patch[`googleEvents.${key}`] = deleteField();
        if (isOwner) patch.googleEventId = '';
        if (Object.keys(patch).length > 0) {
          batch.update(doc(db, 'revisions', rev.id), patch);
        }
      }
      await batch.commit();
    }

    const cfgPatch = {};
    if (key) cfgPatch[`googleCalendars.${key}`] = newCalId;
    if (isOwner) cfgPatch.googleCalendarId = newCalId;
    await updateDoc(doc(db, 'config', 'app'), cfgPatch).catch(() => {});

    state.syncQueued = true;
    showToast('Restored "Study Revisions" calendar — re-syncing events…', null, 4500);
  }
  return newCalId;
}

function buildRevTitle(rev) {
  return `[Rev #${(Number(rev.step) || 0) + 1}] ${rev.title}`;
}

function buildRevNotes(rev) {
  const total = (state.config.intervalsDays || DEFAULT_CONFIG.intervalsDays).length;
  const refLine = rev.id ? `\nRef: ${rev.id}` : '';
  return `Doc: ${rev.docUrl}\nRevision #${(Number(rev.step) || 0) + 1} / ${total}${refLine}`;
}

function findMatchingExistingTask(taskMap, rev) {
  if (!taskMap || !rev) return null;
  const refMarker = rev.id ? `Ref: ${rev.id}` : '';
  const wantTitle = buildRevTitle(rev);
  const wantDue = rev.dueDate || '';
  const wantStatus = rev.done ? 'completed' : 'needsAction';
  for (const t of taskMap.values()) {
    if (isTaskDeletedForRev(t, rev)) continue;
    const notesStr = String(t.notes || '');
    // Strong match: exact Ref: <rev.id> marker in notes
    if (refMarker && notesStr.includes(refMarker)) return t;
    // Never soft-adopt a task that explicitly belongs to a DIFFERENT revision!
    const otherRef = notesStr.match(/^Ref:\s*(\S+)\s*$/m);
    if (otherRef && otherRef[1] && otherRef[1] !== rev.id) continue;
    // Soft match: exact title + due date + matching status (avoids dupes on legacy tasks)
    if (
      t.status === wantStatus &&
      t.title === wantTitle &&
      String(t.due || '').slice(0, 10) === wantDue
    ) {
      return t;
    }
  }
  return null;
}

function buildEventTimes(dateKey) {
  const hour = Number(state.config.studyHour ?? 20);
  const startH = String(hour).padStart(2, '0');
  const endH = String(Math.min(23, hour)).padStart(2, '0');
  const endM = hour >= 23 ? '55' : '30';
  return {
    start: { dateTime: `${dateKey}T${startH}:00:00+06:00`, timeZone: TZ },
    end: { dateTime: `${dateKey}T${endH}:${endM}:00+06:00`, timeZone: TZ },
  };
}

async function createGoogleTaskAndEvent(rev, existingTaskMap = null, options = {}) {
  const acctKey = activeAccountKey();
  const lockKey = `${rev.id || rev.title}:${acctKey}`;
  if (state.creatingKeys.has(lockKey)) {
    return { taskId: getRevTaskId(rev), eventId: getRevEventId(rev) };
  }
  state.creatingKeys.add(lockKey);

  try {
    let taskId = getRevTaskId(rev);
    let eventId = getRevEventId(rev);
    if (!hasValidGoogleToken()) return { taskId, eventId };

    const title = buildRevTitle(rev);
    const notes = buildRevNotes(rev);
    const isCompletedMirror = !!options.completedOnly || !!rev.done;
    const taskStatus = isCompletedMirror ? 'completed' : 'needsAction';

    if (state.config.syncTasks !== false && !taskId) {
      // Adopt existing Google Task if one already matches (prevents duplicates!)
      const existing = findMatchingExistingTask(existingTaskMap, rev);
      if (existing && existing.id) {
        taskId = existing.id;
        // If adopted task status differs from Firestore, sync it immediately
        if (existing.status !== taskStatus) {
          await patchGoogleTask(taskId, { status: taskStatus, title, notes });
        }
      } else {
        let listId = await ensureTaskList();
        const body = {
          title,
          notes,
          due: `${rev.dueDate}T00:00:00.000Z`,
          status: taskStatus,
        };
        if (isCompletedMirror) {
          body.completed = new Date(Number(rev.completedAt || Date.now())).toISOString();
        }
        let created;
        try {
          created = await gFetch(
            `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,
            { method: 'POST', body: JSON.stringify(body) }
          );
        } catch (err) {
          if (err && (err.status === 404 || err.status === 410)) {
            listId = await ensureTaskList(true);
            created = await gFetch(
              `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,
              { method: 'POST', body: JSON.stringify(body) }
            );
          } else {
            throw err;
          }
        }
        taskId = created?.id || '';
        // Some Google Tasks endpoints drop status:'completed' on POST — enforce it via PATCH immediately!
        if (taskId && isCompletedMirror && created?.status !== 'completed') {
          await patchGoogleTask(taskId, {
            status: 'completed',
            completed: body.completed,
          });
        }
      }
      if (taskId && rev.id) {
        rememberRevIds(rev.id, taskId, '');
        state.seenTaskStatus.set(taskId, taskStatus);
        if (acctKey) state.mirroredAt.set(`${rev.id}:${acctKey}`, Date.now());
      }
    }

    // Only create Calendar events for active (upcoming) revisions — don't spam past history.
    if (!isCompletedMirror && state.config.syncCalendar !== false && !eventId) {
      let calId = await ensureCalendar();
      const times = buildEventTimes(rev.dueDate);
      const evBody = JSON.stringify({
        summary: title,
        description: notes,
        start: times.start,
        end: times.end,
        reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] },
      });
      let created;
      try {
        created = await gFetch(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`,
          { method: 'POST', body: evBody }
        );
      } catch (err) {
        if (err && (err.status === 404 || err.status === 410)) {
          calId = await ensureCalendar(true);
          created = await gFetch(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`,
            { method: 'POST', body: evBody }
          );
        } else {
          throw err;
        }
      }
      eventId = created?.id || '';
      if (eventId && rev.id) rememberRevIds(rev.id, '', eventId);
    }

    return { taskId, eventId };
  } finally {
    state.creatingKeys.delete(lockKey);
  }
}

async function patchGoogleTask(taskId, patch) {
  if (!taskId || !hasValidGoogleToken()) return;
  const listId = await ensureTaskList();
  await gFetch(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) }
  ).catch(() => {});
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTaskDeletedForRev(gt) {
  // ONLY treat explicit Google deletion (deleted === true) as a delete!
  // Never treat hidden === true as deleted: Google Tasks clients can set hidden=true
  // on normally completed tasks, which caused completed tasks to auto-delete across Gmails.
  return !!(gt && gt.deleted === true);
}

function isTaskDeletedOrCleared(gt) {
  return !!(gt && gt.deleted === true);
}

async function runWithConcurrency(items, limit, worker) {
  if (!items || items.length === 0) return;
  let idx = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i], i);
      if (idx < items.length) await sleep(90);
    }
  });
  await Promise.all(runners);
}

async function deleteGoogleTask(taskId, retries = 2) {
  if (!taskId || !hasValidGoogleToken()) return true;
  const listId = await ensureTaskList();
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await gFetch(
        `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
        { method: 'DELETE' }
      );
      return true;
    } catch (err) {
      const st = err && err.status;
      // Already deleted/gone on Google side -> treat as success
      if (st === 404 || st === 410) return true;
      if (st === 401 || st === 429) return false;
      if (attempt < retries) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}

async function patchGoogleEvent(eventId, patch) {
  if (!eventId || !hasValidGoogleToken()) return;
  const calId = await ensureCalendar();
  await gFetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) }
  ).catch(() => {});
}

async function patchGoogleEventDone(rev, isDone) {
  const eventId = getRevEventId(rev);
  if (!eventId) return;
  const baseTitle = buildRevTitle(rev);
  await patchGoogleEvent(eventId, {
    summary: isDone ? `✅ ${baseTitle}` : baseTitle,
    colorId: isDone ? '2' : '9',
  });
}

async function deleteGoogleEvent(eventId, retries = 2) {
  if (!eventId || !hasValidGoogleToken()) return true;
  const calId = await ensureCalendar();
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await gFetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`,
        { method: 'DELETE' }
      );
      return true;
    } catch (err) {
      const st = err && err.status;
      if (st === 404 || st === 410) return true;
      if (st === 401 || st === 429) return false;
      if (attempt < retries) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}

function handleGoogleSyncError(err, silent = false) {
  if (err && err.message === 'RATE_LIMITED') {
    if (!silent) showToast('Google API cooling down for 1 minute…', null, 3500);
    return;
  }
  if (err && err.message === 'GOOGLE_TOKEN_EXPIRED') {
    if (!silent) showToast('Click "Connect Google" to sync Tasks & Calendar.', null, 5000);
  } else if (!silent) {
    showToast(`Google sync issue: ${err.message || err}`, null, 6000);
  }
}

/* ==================== Toast ==================== */

function showToast(msg, undoFn = null, durationMs = 5500) {
  clearTimeout(state.toastTimer);
  $('toast-msg').textContent = msg;
  const box = $('toast-actions');
  box.innerHTML = '';
  if (undoFn) {
    const btn = document.createElement('button');
    btn.className = 'toast-btn';
    btn.textContent = 'Undo';
    btn.onclick = () => {
      undoFn();
      hideToast();
    };
    box.appendChild(btn);
  }
  $('toast').classList.remove('hidden');
  state.toastTimer = setTimeout(hideToast, durationMs);
}

function hideToast() {
  $('toast').classList.add('hidden');
}

/* ==================== Firebase Init ==================== */

initTheme();
$('theme-btn').onclick = () => {
  toggleTheme();
  closeHeaderMenu();
};
$('menu-btn').onclick = toggleHeaderMenu;
document.addEventListener('click', (e) => {
  const wrap = e.target.closest('.menu-wrap');
  if (!wrap) closeHeaderMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeHeaderMenu();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('/sw.js', { updateViaCache: 'none' })
    .then((reg) => reg.update().catch(() => {}))
    .catch(() => {});
}

const isConfigured =
  FIREBASE_CONFIG &&
  FIREBASE_CONFIG.apiKey &&
  !FIREBASE_CONFIG.apiKey.startsWith('PASTE_');

if (!isConfigured) {
  showView('config-view');
} else {
  const app = initializeApp(FIREBASE_CONFIG);
  const auth = getAuth(app);
  // Keep user signed in across tab closes & browser restarts until explicit Sign Out
  setPersistence(auth, browserLocalPersistence).catch(() => {});
  // Instant 0ms startup from multi-tab IndexedDB cache; falls back cleanly if unavailable
  let db;
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch {
    db = getFirestore(app);
  }
  // 1) Basic identity provider for "Continue with Google" Sign-In (NO extra scopes —
  //    avoids Family Link "Choose a parent" challenge on web, matching the Android app!).
  const signInProvider = new GoogleAuthProvider();
  signInProvider.setCustomParameters({ prompt: 'select_account' });

  // 2) Extended sync provider used only when the user explicitly clicks "Connect Google"
  //    inside the app to sync Google Tasks, Calendar & Drive titles.
  const syncProvider = new GoogleAuthProvider();
  syncProvider.addScope('https://www.googleapis.com/auth/drive.metadata.readonly');
  syncProvider.addScope('https://www.googleapis.com/auth/tasks');
  syncProvider.addScope('https://www.googleapis.com/auth/calendar');
  syncProvider.setCustomParameters({ prompt: 'select_account' });

  const saveGoogleResult = (result, hasSyncScopes = false) => {
    const cred = GoogleAuthProvider.credentialFromResult(result);
    const googleEmail =
      result?.user?.providerData?.find((p) => p.providerId === 'google.com')?.email ||
      result?.user?.email ||
      '';
    if (hasSyncScopes && cred && cred.accessToken) {
      saveGoogleSession(cred.accessToken, googleEmail);
      return true;
    }
    if (!hasSyncScopes && googleEmail) {
      // Do NOT save identity-only tokens as Tasks/Calendar API tokens (would cause 403).
      saveGoogleSession('', googleEmail);
      return true;
    }
    return false;
  };

  // Complete any redirect-based Google sign-in (fallback when browser blocks popups)
  getRedirectResult(auth)
    .then((result) => {
      if (!result) return;
      const wasSync = sessionStorage.getItem('st_redirect_sync') === '1';
      sessionStorage.removeItem('st_redirect_sync');
      if (saveGoogleResult(result, wasSync) && wasSync && !$('app-view').classList.contains('hidden')) {
        syncTwoWayWithGoogle(db, false);
        startAutoSyncLoop(db);
      }
    })
    .catch((err) => {
      sessionStorage.removeItem('st_redirect_sync');
      if (err && err.code && err.code !== 'auth/no-auth-event') {
        if ($('app-view').classList.contains('hidden')) showAuthError(err);
        else showToast(`Google connect failed: ${err.message}`, null, 6000);
      }
    });

  const formatAuthError = (err) => {
    const code = err && err.code;
    if (code === 'auth/email-already-in-use') {
      return 'This email is already registered. Try Sign In, Forgot password, or Continue with Google.';
    }
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      return 'Incorrect email or password. If you signed up with Google, use "Continue with Google".';
    }
    if (code === 'auth/weak-password') {
      return 'Password must be at least 6 characters.';
    }
    if (code === 'auth/invalid-email') {
      return 'Please enter a valid email address.';
    }
    if (code === 'auth/too-many-requests') {
      return 'Too many attempts. Please wait a minute and try again.';
    }
    if (code === 'auth/expired-action-code' || code === 'auth/invalid-action-code') {
      return 'This reset code is invalid or expired. Please request a new one.';
    }
    if (code === 'auth/network-request-failed') {
      return 'Network error. Check your internet connection and try again.';
    }
    return (err && err.message) || 'Sign-in failed.';
  };

  const showAuthError = (err) => {
    $('auth-error').textContent = formatAuthError(err);
    $('auth-error').classList.remove('hidden');
  };

  // Native Android phone Google account bridge callbacks (no password typing!)
  window.__onNativeGoogleAuth = async (accessToken, email, hasSyncScopes = true) => {
    $('auth-error').classList.add('hidden');
    try {
      // Only save as API sync token if it actually carries Tasks/Calendar/Drive scopes!
      if (hasSyncScopes) {
        saveGoogleSession(accessToken, email);
      } else {
        saveGoogleSession('', email);
      }
      const alreadySignedInSame =
        auth.currentUser &&
        (auth.currentUser.email || '').toLowerCase() === (email || '').toLowerCase();
      if (!alreadySignedInSame) {
        const cred = GoogleAuthProvider.credential(null, accessToken);
        await signInWithCredential(auth, cred);
      } else if (hasSyncScopes) {
        if (state.user) {
          startAutoSyncLoop(db);
          if (!$('app-view').classList.contains('hidden')) {
            await syncTwoWayWithGoogle(db, false);
          }
        }
      }
    } catch (err) {
      if ($('app-view').classList.contains('hidden')) showAuthError(err);
      else showToast(`Google connect failed: ${err.message}`, null, 6000);
    }
  };

  window.__onNativeGoogleError = (msg) => {
    if ($('app-view').classList.contains('hidden')) {
      showAuthError({ message: msg || 'Google sign-in failed.' });
    } else {
      showToast(msg || 'Google connect cancelled.', null, 5500);
    }
  };

  window.__onNativeResume = () => {
    if ($('app-view').classList.contains('hidden') || !state.user) return;
    if (hasValidGoogleToken()) {
      syncTwoWayWithGoogle(db, true);
    } else if (window.StudyTrackerAndroid?.refreshTokenSilently && state.user.email) {
      window.StudyTrackerAndroid.refreshTokenSilently(state.user.email);
    }
  };

  async function connectGooglePopup(useLink = false) {
    // Inside StudyTracker Android APK:
    // - Sign-In uses basic identity scopes (skips Family Link parent prompt!).
    // - "Connect Google" button explicitly requests Tasks/Calendar/Drive sync scopes.
    if (window.StudyTrackerAndroid) {
      if (useLink && auth.currentUser?.email && window.StudyTrackerAndroid.requestSyncScopes) {
        window.StudyTrackerAndroid.requestSyncScopes(auth.currentUser.email);
        return;
      }
      if (window.StudyTrackerAndroid.signInWithPhoneGoogle) {
        window.StudyTrackerAndroid.signInWithPhoneGoogle();
        return;
      }
    }
    const activeProvider = useLink ? syncProvider : signInProvider;
    if (useLink && auth.currentUser?.email) {
      syncProvider.setCustomParameters({
        prompt: 'select_account',
        login_hint: auth.currentUser.email,
      });
    }
    try {
      const hasGoogleLinked = !!auth.currentUser?.providerData?.some(
        (p) => p.providerId === 'google.com'
      );
      // Decide synchronously BEFORE awaiting so Chrome preserves the user-click gesture
      // and never blocks the popup (fixes auth/popup-blocked on already-linked accounts!).
      const shouldLink = useLink && auth.currentUser && !hasGoogleLinked;
      const result = shouldLink
        ? await linkWithPopup(auth.currentUser, activeProvider)
        : await signInWithPopup(auth, activeProvider);

      if (saveGoogleResult(result, useLink) && useLink && !$('app-view').classList.contains('hidden')) {
        await syncTwoWayWithGoogle(db, false);
        startAutoSyncLoop(db);
      }
    } catch (err) {
      // Seamless fallback to full-page redirect if popup is blocked by browser/profile settings
      if (err && (err.code === 'auth/popup-blocked' || err.code === 'auth/operation-not-supported-in-this-environment')) {
        showToast('Popup blocked — redirecting to Google sign-in…', null, 3000);
        try {
          sessionStorage.setItem('st_redirect_sync', useLink ? '1' : '0');
          await signInWithRedirect(auth, activeProvider);
          return;
        } catch (redirectErr) {
          sessionStorage.removeItem('st_redirect_sync');
          err = redirectErr;
        }
      }
      if ($('app-view').classList.contains('hidden')) showAuthError(err);
      else showToast(`Google connect failed: ${err.message}`, null, 6000);
    }
  }

  $('google-signin-btn').onclick = () => {
    $('auth-error').classList.add('hidden');
    connectGooglePopup(false);
  };

  $('google-connect-btn').onclick = () => connectGooglePopup(true);

  $('email-auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('auth-error').classList.add('hidden');
    const btn = $('email-signin-btn');
    btn.disabled = true;
    try {
      await signInWithEmailAndPassword(
        auth,
        $('auth-email').value.trim(),
        $('auth-password').value
      );
    } catch (err) {
      showAuthError(err);
    } finally {
      btn.disabled = false;
    }
  });

  $('email-signup-btn').onclick = async () => {
    $('auth-error').classList.add('hidden');
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    if (!email || password.length < 6) {
      showAuthError({ message: 'Enter a valid email and at least 6-character password.' });
      return;
    }
    const btn = $('email-signup-btn');
    btn.disabled = true;
    try {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      await sendEmailVerification(cred.user).catch(() => {});
      showToast('Account created! Verification link sent to your email.', null, 6000);
    } catch (err) {
      showAuthError(err);
    } finally {
      btn.disabled = false;
    }
  };

  // Public OTP relay URL (no secret stored in browser!)
  const OTP_ENDPOINT =
    'https://script.google.com/macros/s/AKfycbyA9gRH6UovkuNaF02GTWSfOp5jQmeZWHhrXuVMYE_IiQcR6azU9liAFtc4AlwZR4YCDQ/exec';

  const callOtpApi = async (payload) => {
    const res = await fetch(OTP_ENDPOINT, {
      method: 'POST',
      // Use text/plain to avoid CORS OPTIONS preflight (Apps Script Web Apps do not serve OPTIONS)
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('OTP service is not updated yet. Please try again after deploying the script.');
    }
    if (!data || !data.ok) {
      throw new Error((data && data.error) || 'Request failed. Please try again.');
    }
    return data;
  };

  let resetEmail = '';
  let resetSessionToken = '';
  let resendTimer = null;
  const otpBoxes = Array.from(document.querySelectorAll('.otp-box'));

  const clearOtpBoxes = () => {
    otpBoxes.forEach((b) => {
      b.value = '';
    });
  };

  const getOtpValue = () => otpBoxes.map((b) => b.value.replace(/\D/g, '')).join('');

  const startResendCooldown = (seconds = 60) => {
    clearInterval(resendTimer);
    const btn = $('reset-resend-btn');
    let left = seconds;
    btn.disabled = true;
    btn.textContent = `Resend OTP (${left}s)`;
    resendTimer = setInterval(() => {
      left--;
      if (left <= 0) {
        clearInterval(resendTimer);
        btn.disabled = false;
        btn.textContent = 'Resend OTP';
      } else {
        btn.textContent = `Resend OTP (${left}s)`;
      }
    }, 1000);
  };

  otpBoxes.forEach((box, idx) => {
    box.addEventListener('input', () => {
      const digits = box.value.replace(/\D/g, '');
      if (digits.length > 1) {
        digits.slice(0, 6).split('').forEach((d, i) => {
          if (otpBoxes[i]) otpBoxes[i].value = d;
        });
        const focusIdx = Math.min(digits.length, 5);
        otpBoxes[focusIdx].focus();
        return;
      }
      box.value = digits.slice(0, 1);
      if (box.value && idx < otpBoxes.length - 1) {
        otpBoxes[idx + 1].focus();
      }
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !box.value && idx > 0) {
        otpBoxes[idx - 1].value = '';
        otpBoxes[idx - 1].focus();
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        otpBoxes[idx - 1].focus();
      } else if (e.key === 'ArrowRight' && idx < otpBoxes.length - 1) {
        otpBoxes[idx + 1].focus();
      }
    });
    box.addEventListener('paste', (e) => {
      const pasted = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      const digits = pasted.replace(/\D/g, '').slice(0, 6);
      if (!digits) return;
      e.preventDefault();
      digits.split('').forEach((d, i) => {
        if (otpBoxes[i]) otpBoxes[i].value = d;
      });
      otpBoxes[Math.min(digits.length, 5)].focus();
    });
  });

  const openResetPage = (step = 1, emailLabel = '') => {
    $('auth-error').classList.add('hidden');
    $('reset-error').classList.add('hidden');
    $('reset-email-form').classList.toggle('hidden', step !== 1);
    $('reset-otp-form').classList.toggle('hidden', step !== 2);
    $('reset-confirm-form').classList.toggle('hidden', step !== 3);
    $('reset-done-box').classList.toggle('hidden', step !== 4);
    $('reset-back-btn').classList.toggle('hidden', step === 4);

    if (step === 1) {
      resetSessionToken = '';
      clearInterval(resendTimer);
      const typed = $('auth-email').value.trim();
      if (typed) $('reset-email-input').value = typed;
    }
    if (step === 2) {
      clearOtpBoxes();
      const target = emailLabel || resetEmail;
      $('reset-otp-msg').textContent = target
        ? `Enter the 6-digit OTP sent to ${target} (check Spam too).`
        : 'Enter the 6-digit OTP sent to your email.';
      setTimeout(() => otpBoxes[0]?.focus(), 40);
    }
    if (step === 3) {
      clearInterval(resendTimer);
      $('reset-new-pw').value = '';
      $('reset-confirm-pw').value = '';
      $('reset-step3-msg').textContent = resetEmail
        ? `Code verified for ${resetEmail}. Set your new password.`
        : 'Code verified! Set your new password.';
      setTimeout(() => $('reset-new-pw')?.focus(), 40);
    }
    showView('reset-view');
  };

  const showResetError = (err) => {
    $('reset-error').textContent = formatAuthError(err);
    $('reset-error').classList.remove('hidden');
  };

  let handlingResetLink = false;

  $('forgot-password-btn').onclick = () => openResetPage(1);
  $('reset-back-btn').onclick = () => {
    clearInterval(resendTimer);
    resetSessionToken = '';
    showView('auth-view');
  };
  $('reset-done-signin-btn').onclick = () => {
    clearInterval(resendTimer);
    resetSessionToken = '';
    if (resetEmail) $('auth-email').value = resetEmail;
    $('auth-password').value = '';
    showView('auth-view');
  };

  // Step 1: Send 6-digit OTP email (NO link in email!)
  $('reset-email-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('reset-error').classList.add('hidden');
    const email = $('reset-email-input').value.trim().toLowerCase();
    if (!email) {
      showResetError({ message: 'Please enter your email address.' });
      return;
    }
    const btn = $('reset-send-btn');
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      await callOtpApi({ op: 'sendOtp', email });
      resetEmail = email;
      showToast(`6-digit OTP sent to ${email} (check Spam too).`, null, 5500);
      openResetPage(2, email);
      startResendCooldown(60);
    } catch (err) {
      showResetError(err);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send OTP Code';
    }
  });

  // Resend OTP
  $('reset-resend-btn').onclick = async () => {
    $('reset-error').classList.add('hidden');
    if (!resetEmail) {
      openResetPage(1);
      return;
    }
    const btn = $('reset-resend-btn');
    btn.disabled = true;
    try {
      await callOtpApi({ op: 'sendOtp', email: resetEmail });
      clearOtpBoxes();
      otpBoxes[0]?.focus();
      showToast(`New 6-digit OTP sent to ${resetEmail}.`, null, 5000);
      startResendCooldown(60);
    } catch (err) {
      btn.disabled = false;
      showResetError(err);
    }
  };

  // Step 2: Verify 6-digit OTP -> move to separate New Password page
  $('reset-otp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('reset-error').classList.add('hidden');
    const code = getOtpValue();
    if (code.length !== 6) {
      showResetError({ message: 'Please enter all 6 digits of the OTP.' });
      return;
    }
    const btn = $('reset-verify-btn');
    btn.disabled = true;
    btn.textContent = 'Verifying…';
    try {
      const data = await callOtpApi({ op: 'verifyOtp', email: resetEmail, code });
      resetSessionToken = data.resetToken;
      openResetPage(3);
    } catch (err) {
      showResetError(err);
      clearOtpBoxes();
      otpBoxes[0]?.focus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify Code';
    }
  });

  // Step 3: Set New Password + Confirm Password -> Step 4 confirmation
  $('reset-confirm-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('reset-error').classList.add('hidden');
    const newPw = $('reset-new-pw').value;
    const confirmPw = $('reset-confirm-pw').value;
    if (!resetSessionToken) {
      showResetError({ message: 'Reset session expired. Please request a new OTP.' });
      openResetPage(1);
      return;
    }
    if (newPw.length < 6) {
      showResetError({ message: 'New password must be at least 6 characters.' });
      return;
    }
    if (newPw !== confirmPw) {
      showResetError({ message: 'Passwords do not match. Please re-enter both fields.' });
      return;
    }
    const btn = $('reset-confirm-btn');
    btn.disabled = true;
    btn.textContent = 'Updating…';
    try {
      await callOtpApi({
        op: 'resetPasswordWithOtp',
        email: resetEmail,
        resetToken: resetSessionToken,
        newPassword: newPw,
      });
      resetSessionToken = '';
      $('reset-done-msg').textContent = `Password updated for ${resetEmail}. You can now sign in with your new password.`;
      openResetPage(4);
      showToast('Password changed successfully!', null, 4500);
    } catch (err) {
      showResetError(err);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Change Password';
    }
  });

  const enterVerifiedApp = async (user) => {
    state.user = user;
    if (hasValidGoogleToken() && !state.googleEmail) {
      state.googleEmail = (user.email || '').toLowerCase();
    }
    try {
      const cfgRef = doc(db, 'config', 'app');
      const snap = await getDoc(cfgRef);
      if (!snap.exists()) {
        const initCfg = {
          ...DEFAULT_CONFIG,
          ownerEmail: user.email,
          allowedEmails: [user.email],
        };
        await setDoc(cfgRef, initCfg);
        state.config = initCfg;
      } else {
        state.config = { ...DEFAULT_CONFIG, ...snap.data() };
        const allowed = (state.config.allowedEmails || []).map((e) => e.toLowerCase());
        const isOwner = (state.config.ownerEmail || '').toLowerCase() === user.email.toLowerCase();
        if (!isOwner && !allowed.includes(user.email.toLowerCase())) {
          $('denied-msg').textContent = `${user.email} is not in the allowed list. Ask the owner to add it in Settings.`;
          showView('denied-view');
          return;
        }
      }

      updateConnectButton();
      // Inside Android APK, silently refresh the native phone Gmail token if missing/expired
      if (!hasValidGoogleToken() && window.StudyTrackerAndroid?.refreshTokenSilently && user.email) {
        window.StudyTrackerAndroid.refreshTokenSilently(user.email);
      }
      showView('app-view');
      attachListeners(db);
      bindHandlers(db);
      startAutoSyncLoop(db);
    } catch (err) {
      $('denied-msg').textContent = `Signed in as ${user.email || 'unknown'}: ${err.message || 'Could not access Firestore.'}`;
      showView('denied-view');
    }
  };

  $('verify-check-btn').onclick = async () => {
    const errEl = $('verify-error');
    errEl.classList.add('hidden');
    if (!auth.currentUser) {
      showView('auth-view');
      return;
    }
    const btn = $('verify-check-btn');
    btn.disabled = true;
    try {
      await auth.currentUser.reload();
      await auth.currentUser.getIdToken(true);
      if (auth.currentUser.emailVerified) {
        showToast('Email verified! Opening tracker…', null, 3000);
        await enterVerifiedApp(auth.currentUser);
      } else {
        errEl.textContent = 'Not verified yet. Open the link in your email (check Spam/Junk too), then tap again.';
        errEl.classList.remove('hidden');
      }
    } catch (err) {
      errEl.textContent = formatAuthError(err);
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  };

  $('verify-resend-btn').onclick = async () => {
    const errEl = $('verify-error');
    errEl.classList.add('hidden');
    if (!auth.currentUser) return;
    const btn = $('verify-resend-btn');
    btn.disabled = true;
    try {
      await sendEmailVerification(auth.currentUser);
      showToast(`Verification email sent to ${auth.currentUser.email} (check Spam too).`, null, 5500);
    } catch (err) {
      errEl.textContent = formatAuthError(err);
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  };

  const stopAutoSync = () => {
    clearInterval(state.autoSyncTimer);
    if (state.autoSyncWorker) {
      state.autoSyncWorker.terminate();
      state.autoSyncWorker = null;
    }
    if (state.autoSyncWorkerUrl) {
      URL.revokeObjectURL(state.autoSyncWorkerUrl);
      state.autoSyncWorkerUrl = null;
    }
  };

  const doSignOut = () => {
    state.unsubs.forEach((fn) => fn());
    state.unsubs = [];
    stopAutoSync();
    saveGoogleSession('', '');
    Object.keys(localStorage).forEach((k) => {
      if (k.startsWith('st_tasklist_') || k.startsWith('st_calendar_')) localStorage.removeItem(k);
    });
    signOut(auth);
  };
  $('signout-btn').onclick = () => {
    closeHeaderMenu();
    doSignOut();
  };
  $('denied-signout-btn').onclick = doSignOut;
  $('verify-signout-btn').onclick = doSignOut;

  onAuthStateChanged(auth, async (user) => {
    state.unsubs.forEach((fn) => fn());
    state.unsubs = [];
    stopAutoSync();

    if (handlingResetLink) {
      return;
    }

    if (!user) {
      state.user = null;
      state.revisions = [];
      state.revisionsLoaded = false;
      showView('auth-view');
      return;
    }

    if (!user.emailVerified) {
      state.user = user;
      $('verify-error').classList.add('hidden');
      $('verify-msg').textContent = `We sent a verification link to ${user.email}. Open it (check Spam too), then tap below.`;
      showView('verify-view');
      return;
    }

    await enterVerifiedApp(user);
  });
}

/* ==================== Real-time Firestore Listeners ==================== */

function attachListeners(db) {
  let lastCfgSig = '';
  let lastRevHtmlSig = '';

  const cfgUnsub = onSnapshot(doc(db, 'config', 'app'), (snap) => {
    if (!snap.exists()) return;
    const prev = state.config;
    const next = { ...DEFAULT_CONFIG, ...snap.data() };
    state.config = next;

    // Keep cached taskListId/calendarId aligned if another tab recreated the list/calendar
    const key = activeAccountKey();
    if (key) {
      const remoteList = next.googleTaskLists?.[key] || (isOwnerGoogleAccount() ? next.googleTaskListId : '');
      if (remoteList && state.taskListId && state.taskListId !== remoteList) {
        state.taskListId = remoteList;
        localStorage.setItem(`st_tasklist_${key}`, remoteList);
      }
      const remoteCal = next.googleCalendars?.[key] || (isOwnerGoogleAccount() ? next.googleCalendarId : '');
      if (remoteCal && state.calendarId && state.calendarId !== remoteCal) {
        state.calendarId = remoteCal;
        localStorage.setItem(`st_calendar_${key}`, remoteCal);
      }
    }

    const cfgSig = JSON.stringify([
      next.semesterEndDate,
      next.intervalsDays,
      next.studyHour,
      next.ownerEmail,
    ]);
    if (cfgSig !== lastCfgSig) {
      lastCfgSig = cfgSig;
      renderHeader();
      renderRevisions();
    } else if (prev.ownerEmail !== next.ownerEmail) {
      renderRevisions();
    }
  });

  const revUnsub = onSnapshot(collection(db, 'revisions'), (snap) => {
    state.revisions = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    state.revisionsLoaded = true;
    const revSig = state.revisions
      .map((r) => `${r.id}|${r.title}|${r.dueDate}|${r.step}|${r.done ? 1 : 0}|${r.docUrl}|${getRevTaskId(r) || getRevEventId(r) ? 1 : 0}`)
      .sort()
      .join('~');
    if (revSig !== lastRevHtmlSig) {
      lastRevHtmlSig = revSig;
      renderRevisions();
      startCountdowns();
    }
    scheduleImmediateSync(db);
  });

  const delUnsub = onSnapshot(collection(db, 'deletions'), (snap) => {
    state.deletions = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (state.deletions.length > 0) scheduleImmediateSync(db);
  });

  state.unsubs.push(cfgUnsub, revUnsub, delUnsub);
}

/* ==================== Multi-Account Two-Way Google Sync ==================== */

function scheduleImmediateSync(db) {
  if (!hasValidGoogleToken() || Date.now() < state.rateLimitUntil) return;
  clearTimeout(state.syncDebounceTimer);
  state.syncDebounceTimer = setTimeout(() => {
    if (state.isSyncing) {
      state.syncQueued = true;
      return;
    }
    syncTwoWayWithGoogle(db, true);
  }, 180);
}

function startAutoSyncLoop(db) {
  clearInterval(state.autoSyncTimer);
  if (state.autoSyncWorker) {
    state.autoSyncWorker.terminate();
    state.autoSyncWorker = null;
  }

  const runTick = () => {
    if (hasValidGoogleToken() && Date.now() >= state.rateLimitUntil) {
      syncTwoWayWithGoogle(db, true);
    }
  };

  setTimeout(runTick, 1500);

  try {
    const workerCode = `setInterval(() => postMessage('tick'), ${AUTO_SYNC_INTERVAL_MS});`;
    const blob = new Blob([workerCode], { type: 'application/javascript' });
    const workerUrl = URL.createObjectURL(blob);
    const worker = new Worker(workerUrl);
    worker.onmessage = runTick;
    state.autoSyncWorker = worker;
    state.autoSyncWorkerUrl = workerUrl;
  } catch {
    state.autoSyncTimer = setInterval(runTick, AUTO_SYNC_INTERVAL_MS);
  }
}

async function syncTwoWayWithGoogle(db, silent = false) {
  if (!hasValidGoogleToken()) {
    if (!silent) {
      if (window.StudyTrackerAndroid?.refreshTokenSilently && state.user?.email) {
        window.StudyTrackerAndroid.refreshTokenSilently(state.user.email);
        showToast('Refreshing Google connection… if prompted, tap "Connect Google".', null, 4500);
      } else {
        showToast('Click "Connect Google" first to sync Tasks & Calendar.');
      }
    }
    return;
  }
  if (state.isSyncing) {
    state.syncQueued = true;
    return;
  }
  state.isSyncing = true;
  state.syncQueued = false;

  try {
    let pushed = 0;
    let completedPulled = 0;
    let undonePulled = 0;
    let deletedPulled = 0;

    // 1. Fetch all tasks from THIS Gmail's "Study Revisions" list (incl. completed & deleted)
    //    If the user deleted the "Study Revisions" list in Google Tasks (404), auto-recreate it
    //    and clear stale task IDs so Step 6 immediately restores EVERY task back!
    let taskMap = null;
    if (state.config.syncTasks !== false) {
      const fetchAllTasks = async (listId) => {
        const map = new Map();
        let pageToken = '';
        do {
          const qp =
            `showCompleted=true&showHidden=true&showDeleted=true&maxResults=100` +
            (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
          const data = await gFetch(
            `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks?${qp}`
          );
          (data?.items || []).forEach((t) => map.set(t.id, t));
          pageToken = data?.nextPageToken || '';
        } while (pageToken);
        return map;
      };

      let listId = await dedupeAndVerifyTaskList(db, !silent);
      try {
        taskMap = await fetchAllTasks(listId);
      } catch (err) {
        if (err && (err.status === 404 || err.status === 410)) {
          const rec = await recoverDeletedTaskList(db);
          listId = rec.listId;
          if (rec.changed) {
            // Re-run on next queued cycle so we read the freshest Firestore revisions & deletions
            state.syncQueued = true;
            return;
          }
          try {
            taskMap = await fetchAllTasks(listId);
          } catch (retryErr) {
            if (retryErr && (retryErr.status === 404 || retryErr.status === 410)) {
              await sleep(800);
              const rec2 = await recoverDeletedTaskList(db);
              listId = rec2.listId;
              if (rec2.changed) {
                state.syncQueued = true;
                return;
              }
              taskMap = await fetchAllTasks(listId);
            } else {
              throw retryErr;
            }
          }
        } else {
          throw err;
        }
      }
    }

    // 1b. Also auto-verify & recreate "Study Revisions" Calendar if it was deleted
    if (state.config.syncCalendar !== false) {
      const calId = await ensureCalendar();
      if (calId) {
        try {
          await gFetch(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}?fields=id`
          );
        } catch (err) {
          if (err && (err.status === 404 || err.status === 410)) {
            await recoverDeletedCalendar(db);
          }
        }
      }
    }

    const snapshot = [...state.revisions];

    // 1.5 Clean up Google Tasks & Events deleted from OTHER Gmail accounts (tombstones)
    // Throttled (concurrency 2 + retry) AND only clears a tombstone entry when BOTH
    // Google Tasks & Calendar confirm deletion (2xx or 404/410) — so bulk deletes never leave stragglers!
    const key = activeAccountKey();
    const tombstones = Array.isArray(state.deletions) ? [...state.deletions] : [];
    const liveById = new Map(snapshot.map((r) => [r.id, r]));
    let pendingTombstoneRetry = false;
    await runWithConcurrency(tombstones, 2, async (del) => {
      const otherTaskId =
        (key && del.googleTasks && del.googleTasks[key]) ||
        (isOwnerGoogleAccount() ? del.googleTaskId : '');
      const otherEventId =
        (key && del.googleEvents && del.googleEvents[key]) ||
        (isOwnerGoogleAccount() ? del.googleEventId : '');
      if (!otherTaskId && !otherEventId) {
        const remTasks = del.googleTasks || {};
        const remEvents = del.googleEvents || {};
        const anyOther =
          Object.values(remTasks).some(Boolean) ||
          Object.values(remEvents).some(Boolean) ||
          !!del.googleTaskId ||
          !!del.googleEventId;
        if (!anyOther) {
          await deleteDoc(doc(db, 'deletions', del.id)).catch(() => {});
        }
        return;
      }

      // Safety: never delete a task/event belonging to a NEW live re-created revision
      const liveRev = liveById.get(del.id);
      const isLiveTask = liveRev && otherTaskId && getRevTaskId(liveRev) === otherTaskId;
      const isLiveEvent = liveRev && otherEventId && getRevEventId(liveRev) === otherEventId;

      const taskOk = otherTaskId && !isLiveTask ? await deleteGoogleTask(otherTaskId) : true;
      const eventOk = otherEventId && !isLiveEvent ? await deleteGoogleEvent(otherEventId) : true;

      if (!taskOk || !eventOk) {
        pendingTombstoneRetry = true;
      }

      if (taskOk && !liveRev && !isLiveTask) {
        state.knownTaskIds.delete(`${del.id}:${key}`);
      }
      if (eventOk && !liveRev && !isLiveEvent) {
        state.knownEventIds.delete(`${del.id}:${key}`);
      }
      if (taskOk && !isLiveTask && otherTaskId) {
        state.seenTaskStatus.delete(otherTaskId);
      }

      // Only remove the fields that ACTUALLY succeeded (failed ones stay queued for retry!)
      const clearPatch = {};
      if (taskOk && key && del.googleTasks?.[key]) clearPatch[`googleTasks.${key}`] = deleteField();
      if (eventOk && key && del.googleEvents?.[key]) clearPatch[`googleEvents.${key}`] = deleteField();
      if (taskOk && isOwnerGoogleAccount() && del.googleTaskId) clearPatch.googleTaskId = deleteField();
      if (eventOk && isOwnerGoogleAccount() && del.googleEventId) clearPatch.googleEventId = deleteField();

      const remTasks = { ...(del.googleTasks || {}) };
      const remEvents = { ...(del.googleEvents || {}) };
      if (taskOk && key) delete remTasks[key];
      if (eventOk && key) delete remEvents[key];
      const remOwnerTask = taskOk && isOwnerGoogleAccount() ? '' : del.googleTaskId || '';
      const remOwnerEvent = eventOk && isOwnerGoogleAccount() ? '' : del.googleEventId || '';
      const anyLeft =
        Object.values(remTasks).some(Boolean) ||
        Object.values(remEvents).some(Boolean) ||
        !!remOwnerTask ||
        !!remOwnerEvent;

      if (!anyLeft) {
        await deleteDoc(doc(db, 'deletions', del.id)).catch(() => {});
      } else if (Object.keys(clearPatch).length > 0) {
        await updateDoc(doc(db, 'deletions', del.id), clearPatch).catch(() => {});
      }
      if ((taskOk || eventOk) && !isLiveTask && !isLiveEvent) deletedPulled++;
    });
    if (pendingTombstoneRetry) {
      state.syncQueued = true;
    }

    // 2. Check DELETED OR CLEARED inside THIS Gmail's Google Tasks (atomic batch for bulk clears!)
    // Use rev-aware check so completing an active task in Google Tasks (which can set hidden=true)
    // ALWAYS advances to the next revision instead of deleting it!
    const clearedFromGoogle = [];
    if (taskMap) {
      for (const rev of snapshot) {
        const tid = getRevTaskId(rev);
        if (!tid || state.inFlightIds.has(rev.id)) continue;
        const gt = taskMap.get(tid);
        if (isTaskDeletedForRev(gt, rev)) {
          // Guard: ignore stale tombstoned tasks older than this revision's creation/mirror time
          const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
          const bornMs = Number(rev.createdAt || 0);
          if (gtUpdatedMs && bornMs && gtUpdatedMs + 1000 < bornMs) continue;
          clearedFromGoogle.push(rev);
        }
      }
    }
    if (clearedFromGoogle.length > 0) {
      await deleteRevisionsBatch(db, clearedFromGoogle, true);
      deletedPulled += clearedFromGoogle.length;
    }

    const clearedIds = new Set(clearedFromGoogle.map((r) => r.id));
    const remaining = snapshot.filter((r) => !clearedIds.has(r.id));

    // 3 & 4. Conflict-free 2-way state sync (prevents 3+ account ping-pong AND never drops completions!)
    const mirrorJobs = [];
    if (taskMap) {
      for (const rev of remaining) {
        if (state.inFlightIds.has(rev.id)) continue;
        const tid = getRevTaskId(rev);
        if (!tid) continue;
        const gt = taskMap.get(tid);
        if (!gt || gt.deleted === true) continue;

        const wantStatus = rev.done ? 'completed' : 'needsAction';
        const wantTitle = buildRevTitle(rev);
        const gtStatus = gt.status;
        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const prevSeen = state.seenTaskStatus.get(tid);
        state.seenTaskStatus.set(tid, gtStatus);

        const localUserFlipped = prevSeen !== undefined && prevSeen !== gtStatus;

        if (gtStatus !== wantStatus) {
          if (gtStatus === 'completed' && !rev.done) {
            // Only push back to needsAction if ANOTHER account explicitly undid this revision AFTER Google's update!
            const lastUndoneMs = Number(rev.lastUndoneAt || 0);
            const undoneAfterGoogle = lastUndoneMs > 0 && !localUserFlipped && gtUpdatedMs <= lastUndoneMs + 1500;
            if (undoneAfterGoogle) {
              mirrorJobs.push(
                Promise.allSettled([
                  patchGoogleTask(tid, { status: 'needsAction', title: wantTitle }),
                  patchGoogleEventDone(rev, false),
                ]).then(() => state.seenTaskStatus.set(tid, 'needsAction'))
              );
            } else {
              // Advance revision cycle & spawn the next revision immediately!
              await completeRevision(db, rev.id, true, taskMap);
              completedPulled++;
            }
          } else if (gtStatus === 'needsAction' && rev.done) {
            // Only pull undo if the user actually flipped it here OR Google's update is strictly newer
            // than BOTH Firestore's completion timestamp AND when this task was mirrored to this account.
            // (Prevents recreated/newly mirrored completed tasks from falsely triggering undoRevision!)
            const lastCompletedMs = Number(rev.stateChangedAt || rev.completedAt || 0);
            const mirroredMs = Math.max(
              Number(rev.taskMirroredAt?.[key] || 0),
              Number(state.mirroredAt.get(`${rev.id}:${key}`) || 0)
            );
            const floorMs = Math.max(lastCompletedMs, mirroredMs);
            const googleIsNewer = floorMs > 0 && gtUpdatedMs > floorMs + 3000;
            if (localUserFlipped || googleIsNewer) {
              await undoRevision(db, rev.id, true);
              undonePulled++;
            } else {
              mirrorJobs.push(
                Promise.allSettled([
                  patchGoogleTask(tid, { status: 'completed', title: wantTitle }),
                  patchGoogleEventDone(rev, true),
                ]).then(() => state.seenTaskStatus.set(tid, 'completed'))
              );
            }
          }
        } else if (gt.title && gt.title !== wantTitle) {
          // Propagate renames from other accounts automatically
          const eid = getRevEventId(rev);
          mirrorJobs.push(
            Promise.allSettled([
              patchGoogleTask(tid, { title: wantTitle }),
              eid
                ? patchGoogleEvent(eid, { summary: rev.done ? `✅ ${wantTitle}` : wantTitle })
                : Promise.resolve(),
            ])
          );
        }
      }
    }
    if (mirrorJobs.length > 0) await Promise.allSettled(mirrorJobs);

    // 4.5 Self-healing duplicate cleaner:
    // If Google Tasks ever ends up with 2+ active tasks for the same revision (title + due + doc),
    // keep the canonical tracked task ID and delete any orphan duplicate immediately.
    if (taskMap && state.config.syncTasks !== false && completedPulled === 0 && undonePulled === 0) {
      const canonicalIds = new Set();
      state.revisions.forEach((r) => {
        const tid = getRevTaskId(r);
        if (tid) canonicalIds.add(tid);
      });
      const seenActiveByKey = new Map(); // `${title}|${due}` -> keptTaskId
      for (const gt of taskMap.values()) {
        if (gt.deleted === true || gt.status !== 'needsAction') continue;
        // Only deduplicate tasks created by Study Tracker (match "[Rev #" + "Doc: ")
        if (!String(gt.title || '').startsWith('[Rev #')) continue;
        if (!String(gt.notes || '').includes('Doc: ')) continue;
        const sig = `${gt.title}|${String(gt.due || '').slice(0, 10)}`;
        if (!seenActiveByKey.has(sig)) {
          seenActiveByKey.set(sig, gt.id);
          continue;
        }
        const firstId = seenActiveByKey.get(sig);
        const firstIsCanonical = canonicalIds.has(firstId);
        const curIsCanonical = canonicalIds.has(gt.id);
        if (firstIsCanonical && !curIsCanonical) {
          await deleteGoogleTask(gt.id);
          taskMap.delete(gt.id);
        } else if (!firstIsCanonical && curIsCanonical) {
          await deleteGoogleTask(firstId);
          taskMap.delete(firstId);
          seenActiveByKey.set(sig, gt.id);
        } else if (!firstIsCanonical && !curIsCanonical) {
          await deleteGoogleTask(gt.id);
          taskMap.delete(gt.id);
        }
      }
    }

    // 4.6 Orphan Task Sweeper (Firestore = single source of truth):
    // STRICTLY only removes Study Tracker tasks that carry an explicit "Ref: <id>" marker
    // whose revision document no longer exists in Firestore (i.e. genuinely deleted or undone
    // by the user). Never auto-deletes legacy tasks without Ref: or freshly created tasks.
    if (
      state.revisionsLoaded &&
      taskMap &&
      state.config.syncTasks !== false &&
      completedPulled === 0 &&
      undonePulled === 0
    ) {
      const liveRevIds = new Set(state.revisions.map((r) => r.id));
      const liveTaskIds = new Set();
      state.revisions.forEach((r) => {
        const tid = getRevTaskId(r);
        if (tid) liveTaskIds.add(tid);
      });

      const tombstoneById = new Map((state.deletions || []).map((d) => [d.id, d]));
      const graceCutoffMs = Date.now() - 60000;
      const orphans = [];
      for (const gt of taskMap.values()) {
        if (gt.deleted === true) continue;
        if (!String(gt.title || '').startsWith('[Rev #')) continue;
        if (!String(gt.notes || '').includes('Doc: ')) continue;
        if (liveTaskIds.has(gt.id)) continue;

        const refMatch = String(gt.notes || '').match(/^Ref:\s*(\S+)\s*$/m);
        const refId = refMatch ? refMatch[1] : '';
        if (!refId) continue; // never auto-delete legacy tasks lacking an explicit Ref ID
        if (liveRevIds.has(refId) || state.inFlightIds.has(refId)) continue;

        const hasTombstone = tombstoneById.has(refId);
        const updatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        if (!hasTombstone && updatedMs && updatedMs > graceCutoffMs) continue; // skip recent/in-flight tasks

        orphans.push(gt);
      }

      if (orphans.length > 0) {
        await runWithConcurrency(orphans, 2, async (gt) => {
          const ok = await deleteGoogleTask(gt.id);
          if (ok) {
            taskMap.delete(gt.id);
            state.seenTaskStatus.delete(gt.id);
            deletedPulled++;
          } else {
            state.syncQueued = true;
          }
        });
      }
    }

    // 5. (Handled inside Step 3 & 4 mirrorJobs in parallel above!)

    // 6. Mirror missing revisions into THIS Gmail account (throttled & deduplicated):
    //    - Active revisions -> Google Task (needsAction) + Calendar Event
    //    - Completed revisions -> Google Task (completed, with Ref:<id>) so ALL Gmail accounts
    //      show the exact same Completed list AND deleting from ANY Gmail deletes from ALL!
    if (completedPulled === 0 && undonePulled === 0 && deletedPulled === 0) {
      const tombstoneById = new Map((state.deletions || []).map((d) => [d.id, d]));
      const shouldPush = (r) => {
        if (state.inFlightIds.has(r.id)) return false;
        const tb = tombstoneById.get(r.id);
        if (tb && Number(tb.deletedAt || 0) >= Number(r.createdAt || 0)) {
          return false;
        }
        if (r.done) {
          return state.config.syncTasks !== false && !getRevTaskId(r);
        }
        const needTask = state.config.syncTasks !== false && !getRevTaskId(r);
        const needEvent = state.config.syncCalendar !== false && !getRevEventId(r);
        return needTask || needEvent;
      };

      const toPush = state.revisions.filter(shouldPush);
      if (toPush.length > 0) {
        await runWithConcurrency(toPush, 2, async (rev) => {
          const ids = await createGoogleTaskAndEvent(rev, taskMap, { completedOnly: !!rev.done });
          const patch = rev.done
            ? buildIdPatch(ids.taskId, undefined)
            : buildIdPatch(ids.taskId, ids.eventId);
          if (ids.taskId && key) {
            patch[`taskMirroredAt.${key}`] = Date.now();
            state.mirroredAt.set(`${rev.id}:${key}`, patch[`taskMirroredAt.${key}`]);
          }
          if (Object.keys(patch).length > 0) {
            await updateDoc(doc(db, 'revisions', rev.id), patch);
            if (ids.taskId) {
              state.seenTaskStatus.set(ids.taskId, rev.done ? 'completed' : 'needsAction');
            }
            pushed++;
          }
        });
      }
    }

    // Persist THIS Gmail's list/calendar IDs in config/app
    const cfgPatch = {};
    if (state.taskListId && key) {
      if (state.config.googleTaskLists?.[key] !== state.taskListId) {
        cfgPatch[`googleTaskLists.${key}`] = state.taskListId;
      }
      if (isOwnerGoogleAccount() && state.config.googleTaskListId !== state.taskListId) {
        cfgPatch.googleTaskListId = state.taskListId;
      }
    }
    if (state.calendarId && key) {
      if (state.config.googleCalendars?.[key] !== state.calendarId) {
        cfgPatch[`googleCalendars.${key}`] = state.calendarId;
      }
      if (isOwnerGoogleAccount() && state.config.googleCalendarId !== state.calendarId) {
        cfgPatch.googleCalendarId = state.calendarId;
      }
    }
    if (Object.keys(cfgPatch).length > 0) {
      await updateDoc(doc(db, 'config', 'app'), cfgPatch);
    }

    if (!silent) {
      showToast(
        `Synced (${activeGoogleEmail()})! +${pushed} • ${completedPulled} done • ${undonePulled} undone • ${deletedPulled} del`,
        null,
        3500
      );
    } else if (completedPulled > 0 || undonePulled > 0 || deletedPulled > 0) {
      const parts = [];
      if (completedPulled > 0) parts.push(`${completedPulled} completed → next revision added`);
      if (undonePulled > 0) parts.push(`${undonePulled} undone → next revision deleted`);
      if (deletedPulled > 0) parts.push(`${deletedPulled} deleted from Google Tasks`);
      showToast(parts.join(' • '), null, 4000);
    }
  } catch (err) {
    handleGoogleSyncError(err, silent);
  } finally {
    state.isSyncing = false;
    if (state.syncQueued && hasValidGoogleToken() && Date.now() >= state.rateLimitUntil) {
      state.syncQueued = false;
      setTimeout(() => syncTwoWayWithGoogle(db, true), 120);
    }
  }
}

/* ==================== Atomic Instant Actions ==================== */

async function completeRevision(db, revId, fromGoogle = false, existingTaskMap = null) {
  const rev = state.revisions.find((r) => r.id === revId);
  if (!rev || rev.done) return;

  const now = Date.now();
  const topicKey = rev.topicKey || rev.id;

  // Deterministic child ID tied to THIS exact parent revision (<parentId>__c):
  // - Guarantees 2 accounts ticking the SAME Rev #1 never create duplicate Rev #2s.
  // - Guarantees re-adding the same Google Doc later gets a brand-new chain that NEVER
  //   collides with old tombstones or deleted Google Tasks carrying old Ref: markers!
  const nextStep = (Number(rev.step) || 0) + 1;
  const safeParent = String(rev.id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const nextId = `${safeParent}__c`;
  const existingNext = state.revisions.find((r) => r.id === nextId);

  const nextDue = computeNextDueDate(nextStep);
  const nextRef = doc(db, 'revisions', nextId);

  state.inFlightIds.add(nextId);
  const nextData = {
    topicKey,
    title: rev.title,
    docUrl: rev.docUrl,
    step: nextStep,
    dueDate: nextDue,
    done: false,
    parentId: rev.id,
    childId: null,
    googleTaskId: '',
    googleEventId: '',
    googleTasks: {},
    googleEvents: {},
    completedAt: null,
    createdAt: now,
  };

  try {
    // 1. Atomic Firestore update (spawns next revision immediately at 0ms!)
    const batch = writeBatch(db);
    const staleTombstone = (state.deletions || []).find((d) => d.id === nextId);
    if (staleTombstone) {
      batch.delete(doc(db, 'deletions', nextId));
    }
    if (!existingNext) {
      batch.set(nextRef, nextData);
    }
    batch.update(doc(db, 'revisions', rev.id), {
      done: true,
      completedAt: now,
      stateChangedAt: now,
      childId: nextId,
    });
    await batch.commit();
  } catch (err) {
    state.inFlightIds.delete(nextId);
    showToast(`Could not advance revision: ${err.message || err}`, null, 6000);
    return;
  }

  if (!fromGoogle) {
    showToast(`Next revision: ${nextDue}`, () => undoRevision(db, rev.id));
  }

  // 2. Immediately mirror into THIS Gmail's Google Tasks & Calendar
  try {
    if (hasValidGoogleToken()) {
      const tid = getRevTaskId(rev);
      if (tid) state.seenTaskStatus.set(tid, 'completed');
      if (!fromGoogle && tid) {
        await patchGoogleTask(tid, { status: 'completed' });
      }
      await patchGoogleEventDone(rev, true);
      const targetRev = existingNext ? existingNext : { id: nextId, ...nextData };
      const ids = await createGoogleTaskAndEvent(targetRev, existingTaskMap);
      rememberRevIds(nextId, ids.taskId, ids.eventId);
      if (ids.taskId) state.seenTaskStatus.set(ids.taskId, 'needsAction');
      const patch = buildIdPatch(ids.taskId, ids.eventId);
      if (Object.keys(patch).length > 0) {
        await updateDoc(nextRef, patch);
      }
    } else if (!fromGoogle) {
      showToast('Click "Connect Google" to sync Tasks & Calendar.', () => undoRevision(db, rev.id), 6000);
    }
  } catch (err) {
    handleGoogleSyncError(err);
  } finally {
    state.inFlightIds.delete(nextId);
  }
}

function collectDescendants(startId) {
  const byId = new Map(state.revisions.map((r) => [r.id, r]));
  const items = [];
  const seen = new Set();
  let curId = byId.get(startId)?.childId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const node = byId.get(curId);
    if (node) items.push(node);
    curId = node?.childId;
  }
  return items;
}

function writeDeleteTombstones(db, batch, items) {
  const key = activeAccountKey();
  const isOwner = isOwnerGoogleAccount();
  const now = Date.now();
  for (const rev of items) {
    const tasksMap = { ...(rev.googleTasks || {}) };
    const eventsMap = { ...(rev.googleEvents || {}) };
    // Remove current account's IDs since we delete them directly here
    if (key) {
      delete tasksMap[key];
      delete eventsMap[key];
    }
    const ownerTaskId = isOwner ? '' : rev.googleTaskId || '';
    const ownerEventId = isOwner ? '' : rev.googleEventId || '';
    const hasRemaining =
      Object.values(tasksMap).some(Boolean) ||
      Object.values(eventsMap).some(Boolean) ||
      !!ownerTaskId ||
      !!ownerEventId;
    if (hasRemaining) {
      batch.set(doc(db, 'deletions', rev.id), {
        googleTaskId: ownerTaskId,
        googleEventId: ownerEventId,
        googleTasks: tasksMap,
        googleEvents: eventsMap,
        deletedAt: now,
      });
    }
  }
}

async function undoRevision(db, revId, fromGoogle = false) {
  const rev = state.revisions.find((r) => r.id === revId);
  if (!rev || !rev.done) return;

  const descendants = collectDescendants(rev.id);

  const batch = writeBatch(db);
  writeDeleteTombstones(db, batch, descendants);
  descendants.forEach((child) => {
    batch.delete(doc(db, 'revisions', child.id));
  });
  batch.update(doc(db, 'revisions', rev.id), {
    done: false,
    completedAt: null,
    lastUndoneAt: Date.now(),
    stateChangedAt: Date.now(),
    childId: null,
  });
  await batch.commit();

  if (!fromGoogle) {
    showToast('Undone! Next revision deleted.', null, 3000);
  }

  if (hasValidGoogleToken()) {
    try {
      for (const child of descendants) {
        await deleteGoogleTask(getRevTaskId(child));
        await deleteGoogleEvent(getRevEventId(child));
        forgetRevIds(child.id);
      }
      const tid = getRevTaskId(rev);
      if (tid) state.seenTaskStatus.set(tid, 'needsAction');
      if (!fromGoogle && tid) {
        await patchGoogleTask(tid, { status: 'needsAction' });
      }
      await patchGoogleEventDone(rev, false);
    } catch (err) {
      handleGoogleSyncError(err);
    }
  }
}

async function renameRevision(db, revId) {
  const rev = state.revisions.find((r) => r.id === revId);
  if (!rev) return;
  const newTitle = prompt('Rename revision title:', rev.title);
  if (!newTitle || !newTitle.trim() || newTitle.trim() === rev.title) return;

  const clean = newTitle.trim();
  const sameTopic = state.revisions.filter(
    (r) => r.topicKey && rev.topicKey && r.topicKey === rev.topicKey
  );
  const targets = sameTopic.length > 0 ? sameTopic : [rev];

  const batch = writeBatch(db);
  targets.forEach((t) => batch.update(doc(db, 'revisions', t.id), { title: clean }));
  await batch.commit();

  if (hasValidGoogleToken()) {
    for (const t of targets) {
      const updated = { ...t, title: clean };
      const tid = getRevTaskId(t);
      const eid = getRevEventId(t);
      if (tid) {
        patchGoogleTask(tid, { title: buildRevTitle(updated) }).catch(() => {});
      }
      if (eid) {
        patchGoogleEvent(eid, {
          summary: t.done ? `✅ ${buildRevTitle(updated)}` : buildRevTitle(updated),
        }).catch(() => {});
      }
    }
  }
  showToast('Renamed!', null, 2500);
}

async function deleteRevisionsBatch(db, revs, fromGoogle = false) {
  if (!revs || revs.length === 0) return;
  const deletingIds = new Set(revs.map((r) => r.id));

  // Commit in chunks of 200 (safe under Firestore 500-op batch limit)
  for (let i = 0; i < revs.length; i += 200) {
    const chunk = revs.slice(i, i + 200);
    const batch = writeBatch(db);
    writeDeleteTombstones(db, batch, chunk);
    for (const rev of chunk) {
      if (rev.parentId && !deletingIds.has(rev.parentId)) {
        const parent = state.revisions.find((r) => r.id === rev.parentId);
        if (parent && parent.childId === rev.id) {
          batch.update(doc(db, 'revisions', parent.id), { childId: null });
        }
      }
      batch.delete(doc(db, 'revisions', rev.id));
    }
    await batch.commit();
  }

  if (hasValidGoogleToken()) {
    await runWithConcurrency(revs, 2, async (rev) => {
      const tid = getRevTaskId(rev);
      const eid = getRevEventId(rev);
      const taskOk = !fromGoogle && tid ? await deleteGoogleTask(tid) : true;
      const eventOk = eid ? await deleteGoogleEvent(eid) : true;
      if (taskOk && eventOk) {
        forgetRevIds(rev.id);
      } else {
        // Re-record THIS account's failed IDs in deletions tombstone so next sync retries them!
        const key = activeAccountKey();
        const isOwner = isOwnerGoogleAccount();
        const retryPatch = { deletedAt: Date.now() };
        if (!taskOk && tid) {
          if (key) retryPatch[`googleTasks.${key}`] = tid;
          if (isOwner) retryPatch.googleTaskId = tid;
        }
        if (!eventOk && eid) {
          if (key) retryPatch[`googleEvents.${key}`] = eid;
          if (isOwner) retryPatch.googleEventId = eid;
        }
        await setDoc(doc(db, 'deletions', rev.id), retryPatch, { merge: true }).catch(() => {});
        state.syncQueued = true;
      }
    });
  }
}

async function deleteRevision(db, revId, fromGoogle = false) {
  const rev = state.revisions.find((r) => r.id === revId);
  if (!rev) return;
  await deleteRevisionsBatch(db, [rev], fromGoogle);
}

/* ==================== UI Rendering ==================== */

function renderHeader() {
  const today = todayKey();
  const end = state.config.semesterEndDate;
  const left = /^\d{4}-\d{2}-\d{2}$/.test(end) ? Math.max(0, diffDays(end, today)) : 0;
  $('semester-badge').textContent = `${left}d left`;
}

function renderRevisions() {
  const today = todayKey();
  const active = state.revisions
    .filter((r) => !r.done)
    .sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')));
  const completed = state.revisions
    .filter((r) => r.done)
    .sort((a, b) => (Number(b.completedAt) || 0) - (Number(a.completedAt) || 0));

  $('active-count').textContent = active.length;
  $('completed-count').textContent = completed.length;
  $('empty-state').classList.toggle('hidden', active.length > 0);
  $('completed-section').classList.toggle('hidden', completed.length === 0);

  $('active-list').innerHTML = active.map((r) => rowHtml(r, today)).join('');
  $('completed-list').innerHTML = completed.map((r) => rowHtml(r, today)).join('');
}

function rowHtml(r, today) {
  const isDue = !r.done && (r.dueDate || today) <= today;
  const revNum = (Number(r.step) || 0) + 1;
  const totalSteps = (state.config.intervalsDays || DEFAULT_CONFIG.intervalsDays).length;
  const syncedIcon = getRevTaskId(r) || getRevEventId(r) ? 'Synced' : '';
  const dueInfo = !r.done && r.dueDate ? formatCountdown(r.dueDate) : null;
  const dueLabel = dueInfo ? `${dueInfo.text} (${r.dueDate})` : '';

  return `
    <div class="task-row ${isDue ? 'is-due' : ''} ${r.done ? 'is-done' : ''}">
      <input
        type="checkbox"
        class="task-check"
        ${r.done ? 'checked' : ''}
        data-check="${escapeHtml(r.id)}"
        aria-label="${r.done ? 'Undo completion' : 'Mark complete'}"
      />
      <div class="task-body">
        <div class="task-title">${escapeHtml(r.title)}</div>
        <div class="task-meta">
          <span class="rev-badge">Rev #${revNum}/${totalSteps}</span>
          ${
            r.done
              ? `<span>Done · ${escapeHtml(r.dueDate || '')}</span>`
              : `<span class="due-text ${dueInfo?.urgent ? 'urgent' : ''}" data-due="${escapeHtml(r.dueDate || '')}">${escapeHtml(dueLabel)}</span>`
          }
          <a class="doc-chip" href="${escapeHtml(safeHttpUrl(r.docUrl))}" target="_blank" rel="noopener noreferrer">Open Doc ${ICONS.external}</a>
          ${syncedIcon ? `<span class="sync-dot">${syncedIcon}</span>` : ''}
        </div>
      </div>
      <div class="task-actions">
        <button class="mini-btn" data-edit="${escapeHtml(r.id)}" title="Rename" aria-label="Rename">${ICONS.edit}</button>
        ${
          !r.done && !getRevEventId(r)
            ? `<a class="mini-btn" href="${escapeHtml(safeHttpUrl(calendarQuickAddUrl(r)))}" target="_blank" rel="noopener noreferrer" title="Add to Google Calendar" aria-label="Add to Google Calendar">${ICONS.calendar}</a>`
            : ''
        }
        <button class="mini-btn del" data-del="${escapeHtml(r.id)}" title="Delete" aria-label="Delete">${ICONS.close}</button>
      </div>
    </div>
  `;
}

function startCountdowns() {
  clearInterval(state.countdownTimer);
  const tick = () => {
    if (document.hidden) return;
    document.querySelectorAll('[data-due]').forEach((el) => {
      const due = el.dataset.due;
      if (!due) return;
      const info = formatCountdown(due);
      const nextText = `${info.text} (${due})`;
      if (el.textContent !== nextText) el.textContent = nextText;
      el.classList.toggle('urgent', info.urgent);
    });
  };
  tick();
  state.countdownTimer = setInterval(tick, 1000);
}

/* ==================== Event Binding ==================== */

let bound = false;
function bindHandlers(db) {
  if (bound) return;
  bound = true;

  $('sync-btn').onclick = async () => {
    closeHeaderMenu();
    const btn = $('sync-btn');
    btn.classList.add('is-spinning');
    try {
      await syncTwoWayWithGoogle(db, false);
    } finally {
      btn.classList.remove('is-spinning');
    }
  };

  const clearBtn = $('clear-completed-btn');
  if (clearBtn) {
    clearBtn.onclick = async () => {
      const doneList = state.revisions.filter((r) => r.done);
      if (doneList.length === 0) return;
      clearBtn.disabled = true;
      try {
        await deleteRevisionsBatch(db, doneList, false);
        showToast(`Cleared ${doneList.length} completed task(s) across all accounts.`, null, 3500);
      } finally {
        clearBtn.disabled = false;
      }
    };
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && hasValidGoogleToken()) {
      syncTwoWayWithGoogle(db, true);
    }
  });
  window.addEventListener('focus', () => {
    if (hasValidGoogleToken()) syncTwoWayWithGoogle(db, true);
  });

  // Auto-fetch Google Doc title on paste/input
  let fetchSeq = 0;
  $('doc-url-input').addEventListener('input', async (e) => {
    const id = extractDocId(e.target.value);
    const status = $('fetch-status');
    if (!id) {
      status.textContent = '';
      return;
    }
    const seq = ++fetchSeq;
    status.textContent = 'Reading title…';
    const { title } = await fetchDocTitle(id);
    if (seq !== fetchSeq) return;
    if (title) {
      if (!$('doc-title-input').value.trim()) {
        $('doc-title-input').value = title;
      }
      status.textContent = 'Found';
    } else {
      status.textContent = 'Enter title';
    }
  });

  // Add new Google Doc revision task -> instantly sync to THIS Gmail's Tasks & Calendar
  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const rawUrl = $('doc-url-input').value.trim();
    const docId = extractDocId(rawUrl);
    if (!rawUrl) return;

    let title = $('doc-title-input').value.trim();
    if (!title && docId) {
      $('fetch-status').textContent = 'Reading title…';
      const fetched = await fetchDocTitle(docId);
      title = fetched.title;
    }
    if (!title) {
      title = docId ? `Doc ${docId.slice(0, 6)}` : 'Untitled Note';
    }

    const safeUrl = cleanDocUrl(rawUrl, docId);
    if (!safeUrl) {
      showToast('Please enter a valid https:// Google Doc link.', null, 4000);
      return;
    }

    const dueDate = computeNextDueDate(0);
    const ref = doc(collection(db, 'revisions'));
    state.inFlightIds.add(ref.id);
    const revData = {
      topicKey: docId || ref.id,
      title,
      docUrl: safeUrl,
      step: 0,
      dueDate,
      done: false,
      parentId: null,
      childId: null,
      googleTaskId: '',
      googleEventId: '',
      googleTasks: {},
      googleEvents: {},
      completedAt: null,
      createdAt: Date.now(),
    };

    const batch = writeBatch(db);
    batch.set(ref, revData);
    await batch.commit();

    $('doc-url-input').value = '';
    $('doc-title-input').value = '';
    $('fetch-status').textContent = '';

    try {
      if (hasValidGoogleToken()) {
        const ids = await createGoogleTaskAndEvent({ id: ref.id, ...revData });
        rememberRevIds(ref.id, ids.taskId, ids.eventId);
        const patch = buildIdPatch(ids.taskId, ids.eventId);
        if (Object.keys(patch).length > 0) {
          await updateDoc(ref, patch);
        }
        showToast(`Added to Tasks & Calendar! (${dueDate})`, null, 3500);
      } else {
        showToast('Added! Click "Connect Google" to sync Tasks & Calendar.', null, 5000);
      }
    } catch (err) {
      handleGoogleSyncError(err);
    } finally {
      state.inFlightIds.delete(ref.id);
    }
  });

  document.addEventListener('change', (e) => {
    const cb = e.target.closest('[data-check]');
    if (!cb) return;
    const id = cb.dataset.check;
    if (cb.checked) completeRevision(db, id);
    else undoRevision(db, id);
  });

  document.addEventListener('click', (e) => {
    const edit = e.target.closest('[data-edit]');
    if (edit) renameRevision(db, edit.dataset.edit);

    const del = e.target.closest('[data-del]');
    if (del) deleteRevision(db, del.dataset.del);
  });

  // Settings modal
  const openSettings = () => {
    $('set-semester').value = state.config.semesterEndDate || DEFAULT_CONFIG.semesterEndDate;
    $('set-intervals').value = (state.config.intervalsDays || DEFAULT_CONFIG.intervalsDays).join(',');
    $('set-emails').value = (state.config.allowedEmails || [state.user?.email]).filter(Boolean).join(', ');
    $('settings-modal').classList.remove('hidden');
  };
  const closeSettings = () => $('settings-modal').classList.add('hidden');

  $('settings-btn').onclick = () => {
    closeHeaderMenu();
    openSettings();
  };
  $('close-settings-btn').onclick = closeSettings;
  $('cancel-settings-btn').onclick = closeSettings;

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const intervals = $('set-intervals')
      .value.split(',')
      .map((x) => parseInt(x.trim(), 10))
      .filter((n) => !Number.isNaN(n) && n > 0 && n <= 3650);
    const emails = Array.from(
      new Set(
        [state.config.ownerEmail, state.user?.email]
          .concat(
            $('set-emails')
              .value.split(',')
              .map((x) => x.trim().toLowerCase())
          )
          .filter((e) => emailRe.test(e))
      )
    ).slice(0, 50);

    const cfgPatch = {
      semesterEndDate: $('set-semester').value || DEFAULT_CONFIG.semesterEndDate,
      intervalsDays: intervals.length ? intervals : DEFAULT_CONFIG.intervalsDays,
    };
    const isOwnerAccount =
      (state.config.ownerEmail || '').toLowerCase() === (state.user?.email || '').toLowerCase();
    if (isOwnerAccount) cfgPatch.allowedEmails = emails;

    try {
      await updateDoc(doc(db, 'config', 'app'), cfgPatch);
      closeSettings();
      showToast(
        isOwnerAccount ? 'Settings saved!' : 'Settings saved (only owner can edit allowed emails).',
        null,
        3000
      );
    } catch (err) {
      showToast(`Could not save settings: ${err.message || err}`, null, 5000);
    }
    showToast('Settings saved!', null, 2500);
  });
}
