/**
 * Study Tracker â€” Secondary Gmail 24/7 Background Sync (Single File)
 * Put this on ANY allowed Gmail account (phone Gmail, Gmail 3, Gmail 4, etc.).
 * Runs every 1 minute inside Google's servers forever (100% Free, zero card).
 * Never expires, never asks for "Connect Google", works even when phone/PC are closed!
 *
 * Setup (once per secondary Gmail):
 * 1. Make sure this Gmail is in Study Tracker -> Settings -> Allowed Gmail Accounts.
 * 2. Paste secondary-appsscript.json into appsscript.json.
 * 3. Paste this file into Code.gs and fill BRIDGE_URL below.
 * 4. Run setupBackgroundTrigger() once -> click Allow once.
 */

const BRIDGE_URL = 'REPLACE_WITH_YOUR_OWNER_APPS_SCRIPT_WEB_APP_URL';
const BRIDGE_SECRET = 'REPLACE_WITH_YOUR_RANDOM_HEX_SECRET';
const TZ = 'Asia/Dhaka';
const TASK_LIST_TITLE = 'Study Revisions';
const CALENDAR_TITLE = 'Study Revisions';
const DEFAULT_INTERVALS = [1, 3, 7, 15, 30, 60, 120];

function setupBackgroundTrigger() {
  if (!BRIDGE_URL || BRIDGE_URL.indexOf('http') !== 0) {
    throw new Error('First paste the Owner Web App URL into BRIDGE_URL!');
  }
  syncInBackground();

  ScriptApp.getProjectTriggers().forEach((tr) => {
    if (tr.getHandlerFunction() === 'syncInBackground') {
      ScriptApp.deleteTrigger(tr);
    }
  });

  ScriptApp.newTrigger('syncInBackground')
    .timeBased()
    .everyMinutes(1)
    .create();

  Logger.log('âœ… 24/7 Secondary Gmail sync trigger installed (every 1 minute).');
}

function removeBackgroundTrigger() {
  ScriptApp.getProjectTriggers().forEach((tr) => {
    if (tr.getHandlerFunction() === 'syncInBackground') {
      ScriptApp.deleteTrigger(tr);
    }
  });
  Logger.log('Background sync trigger removed.');
}

function bridgeCall_(payload) {
  const email = String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
  const body = Object.assign({ secret: BRIDGE_SECRET, email: email }, payload);
  const resp = UrlFetchApp.fetch(BRIDGE_URL, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    followRedirects: true,
    muteHttpExceptions: true,
  });
  const code = resp.getResponseCode();
  const text = resp.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error('Bridge HTTP ' + code + ': ' + text.slice(0, 260));
  }
  const data = JSON.parse(text);
  if (!data.ok) {
    throw new Error('Bridge error: ' + (data.error || 'Unknown'));
  }
  return data;
}

function patchDot_(docPath, dotMap) {
  const clean = {};
  const deleteKeys = [];
  Object.keys(dotMap).forEach((k) => {
    if (dotMap[k] === undefined) deleteKeys.push(k);
    else clean[k] = dotMap[k];
  });
  bridgeCall_({ op: 'patchDot', docPath: docPath, dotMap: clean, deleteKeys: deleteKeys });
}

function setDoc_(docPath, data) {
  bridgeCall_({ op: 'set', docPath: docPath, data: data });
}

function deleteDoc_(docPath) {
  bridgeCall_({ op: 'delete', docPath: docPath });
}

function syncInBackground() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) return;

  try {
    const myEmail = String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
    const acctKey = emailToKey_(myEmail);
    if (!acctKey) throw new Error('Could not read Gmail address.');

    const snap = bridgeCall_({ op: 'snapshot' });
    const config = snap.config || {};
    const revisions = Array.isArray(snap.revisions) ? snap.revisions : [];
    const tombstones = Array.isArray(snap.deletions) ? snap.deletions : [];

    const ownerEmail = String(config.ownerEmail || '').trim().toLowerCase();
    const isOwner = !!ownerEmail && myEmail === ownerEmail;
    const intervals =
      Array.isArray(config.intervalsDays) && config.intervalsDays.length > 0
        ? config.intervalsDays
        : DEFAULT_INTERVALS;
    const semesterEndDate = config.semesterEndDate || '2027-06-30';
    const studyHour = typeof config.studyHour === 'number' ? config.studyHour : 20;
    const syncTasks = config.syncTasks !== false;
    const syncCalendar = config.syncCalendar !== false;

    const prevListId = (config.googleTaskLists && config.googleTaskLists[acctKey]) || '';
    const prevCalId = (config.googleCalendars && config.googleCalendars[acctKey]) || '';

    const props = PropertiesService.getScriptProperties();
    const lastCheckMs = Number(props.getProperty('lastStructCheckMs') || 0);
    const shouldCheckStruct = !prevListId || !prevCalId || Date.now() - lastCheckMs > 10 * 60 * 1000;

    let listId = prevListId;
    let calId = prevCalId;
    if (shouldCheckStruct) {
      listId = syncTasks ? ensureTaskList_() : '';
      calId = syncCalendar ? ensureCalendar_(prevCalId) : '';
      props.setProperty('lastStructCheckMs', String(Date.now()));
    }

    const byId = {};
    revisions.forEach((r) => {
      byId[r.id] = r;
    });

    const fetchTaskMap = (targetListId) => {
      const map = {};
      let pageToken = null;
      do {
        const resp = Tasks.Tasks.list(targetListId, {
          showCompleted: true,
          showHidden: true,
          showDeleted: true,
          maxResults: 100,
          pageToken: pageToken || undefined,
        });
        (resp.items || []).forEach((t) => {
          map[t.id] = t;
        });
        pageToken = resp.nextPageToken || null;
      } while (pageToken);
      return map;
    };

    let taskMap = {};
    if (syncTasks) {
      if (!listId) listId = ensureTaskList_();
      try {
        taskMap = fetchTaskMap(listId);
      } catch (e) {
        const msg = String(e.message || '');
        if (msg.indexOf('404') !== -1 || msg.indexOf('410') !== -1 || msg.indexOf('notFound') !== -1) {
          listId = ensureTaskList_();
          taskMap = fetchTaskMap(listId);
          props.setProperty('lastStructCheckMs', String(Date.now()));
        } else {
          throw e;
        }
      }
    }

    const cfgDotPatch = {};
    if (listId && (!config.googleTaskLists || config.googleTaskLists[acctKey] !== listId)) {
      cfgDotPatch['googleTaskLists.' + acctKey] = listId;
    }
    if (calId && (!config.googleCalendars || config.googleCalendars[acctKey] !== calId)) {
      cfgDotPatch['googleCalendars.' + acctKey] = calId;
    }
    if (Object.keys(cfgDotPatch).length > 0) patchDot_('config/app', cfgDotPatch);

    // Auto-restore if THIS account's Study Revisions Task List or Calendar was deleted
    if (syncTasks && listId && prevListId && listId !== prevListId) {
      revisions.forEach((r) => {
        if (getRevTaskId_(r, acctKey, isOwner)) {
          const patch = {};
          patch['googleTasks.' + acctKey] = undefined;
          patch['taskMirroredAt.' + acctKey] = undefined;
          patchDot_('revisions/' + r.id, patch);
          if (r.googleTasks) delete r.googleTasks[acctKey];
          if (r.taskMirroredAt) delete r.taskMirroredAt[acctKey];
        }
      });
    }
    if (syncCalendar && calId && prevCalId && calId !== prevCalId) {
      revisions.forEach((r) => {
        if (getRevEventId_(r, acctKey, isOwner)) {
          const patch = {};
          patch['googleEvents.' + acctKey] = undefined;
          patchDot_('revisions/' + r.id, patch);
          if (r.googleEvents) delete r.googleEvents[acctKey];
        }
      });
    }

    const tombstoneById = {};
    tombstones.forEach((d) => {
      tombstoneById[d.id] = d;
    });

    let deletedCount = 0;
    let undoneCount = 0;
    let completedCount = 0;
    let pushedCount = 0;

    // 1. Apply deletions from other Gmail accounts
    tombstones.forEach((del) => {
      const tid = (del.googleTasks && del.googleTasks[acctKey]) || '';
      const eid = (del.googleEvents && del.googleEvents[acctKey]) || '';
      const remTasks = Object.assign({}, del.googleTasks || {});
      const remEvents = Object.assign({}, del.googleEvents || {});
      delete remTasks[acctKey];
      delete remEvents[acctKey];
      const anyOtherLeft =
        Object.keys(remTasks).some((k) => !!remTasks[k]) ||
        Object.keys(remEvents).some((k) => !!remEvents[k]) ||
        !!del.googleTaskId ||
        !!del.googleEventId;

      if (!tid && !eid) {
        if (!anyOtherLeft) deleteDoc_('deletions/' + del.id);
        return;
      }

      const liveRev = byId[del.id];
      const isLiveTask = liveRev && tid && getRevTaskId_(liveRev, acctKey, isOwner) === tid;
      const isLiveEvent = liveRev && eid && getRevEventId_(liveRev, acctKey, isOwner) === eid;

      const taskOk = tid && !isLiveTask && listId ? safeDeleteTask_(listId, tid) : true;
      const eventOk = eid && !isLiveEvent && calId ? safeDeleteEvent_(calId, eid) : true;
      if (!taskOk || !eventOk) return;

      if (!anyOtherLeft) {
        deleteDoc_('deletions/' + del.id);
      } else {
        const clearPatch = {};
        if (del.googleTasks && del.googleTasks[acctKey]) clearPatch['googleTasks.' + acctKey] = undefined;
        if (del.googleEvents && del.googleEvents[acctKey]) clearPatch['googleEvents.' + acctKey] = undefined;
        if (Object.keys(clearPatch).length > 0) patchDot_('deletions/' + del.id, clearPatch);
      }
      if (!isLiveTask && !isLiveEvent) deletedCount++;
    });

    // 2. Check explicit deletes inside THIS Gmail's Google Tasks
    if (syncTasks && listId) {
      revisions.forEach((rev) => {
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (!tid || !byId[rev.id]) return;
        const gt = taskMap[tid];
        if (!gt || gt.deleted !== true) return;
        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const bornMs = Number(rev.createdAt || 0);
        if (gtUpdatedMs && bornMs && gtUpdatedMs + 1000 < bornMs) return;

        const tm = Object.assign({}, rev.googleTasks || {});
        const em = Object.assign({}, rev.googleEvents || {});
        delete tm[acctKey];
        delete em[acctKey];
        if (
          Object.keys(tm).some((k) => !!tm[k]) ||
          Object.keys(em).some((k) => !!em[k]) ||
          !!rev.googleTaskId ||
          !!rev.googleEventId
        ) {
          setDoc_('deletions/' + rev.id, {
            googleTaskId: rev.googleTaskId || '',
            googleEventId: rev.googleEventId || '',
            googleTasks: tm,
            googleEvents: em,
            deletedAt: Date.now(),
          });
        }
        if (rev.parentId && byId[rev.parentId] && byId[rev.parentId].childId === rev.id) {
          patchDot_('revisions/' + rev.parentId, { childId: null });
          byId[rev.parentId].childId = null;
        }
        const eid = getRevEventId_(rev, acctKey, isOwner);
        if (calId && eid) safeDeleteEvent_(calId, eid);
        deleteDoc_('revisions/' + rev.id);
        delete byId[rev.id];
        deletedCount++;
      });
    }

    // 3. Check UNDO (guarded by taskMirroredAt so recreated completed tasks never falsely undo)
    if (syncTasks && listId) {
      revisions.forEach((rev) => {
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (!rev.done || !tid || !byId[rev.id]) return;
        const gt = taskMap[tid];
        if (!gt || gt.deleted === true || gt.status !== 'needsAction') return;

        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const floorMs = Math.max(
          Number(rev.stateChangedAt || rev.completedAt || 0),
          Number((rev.taskMirroredAt && rev.taskMirroredAt[acctKey]) || 0)
        );
        if (!(floorMs > 0 && gtUpdatedMs > floorMs + 3000)) {
          try {
            Tasks.Tasks.patch({ status: 'completed', title: buildTitle_(rev) }, listId, tid);
          } catch (e) {}
          const eid = getRevEventId_(rev, acctKey, isOwner);
          if (calId && eid) safePatchEvent_(calId, eid, { summary: 'âœ… ' + buildTitle_(rev), colorId: '2' });
          return;
        }

        const descendants = [];
        const seen = {};
        let curId = rev.childId;
        while (curId && !seen[curId]) {
          seen[curId] = true;
          const node = byId[curId];
          if (node) descendants.push(node);
          curId = node ? node.childId : null;
        }
        descendants.forEach((child) => {
          const tm = Object.assign({}, child.googleTasks || {});
          const em = Object.assign({}, child.googleEvents || {});
          delete tm[acctKey];
          delete em[acctKey];
          if (
            Object.keys(tm).some((k) => !!tm[k]) ||
            Object.keys(em).some((k) => !!em[k]) ||
            !!child.googleTaskId ||
            !!child.googleEventId
          ) {
            setDoc_('deletions/' + child.id, {
              googleTaskId: child.googleTaskId || '',
              googleEventId: child.googleEventId || '',
              googleTasks: tm,
              googleEvents: em,
              deletedAt: Date.now(),
            });
          }
          const ctid = getRevTaskId_(child, acctKey, isOwner);
          const ceid = getRevEventId_(child, acctKey, isOwner);
          if (ctid) safeDeleteTask_(listId, ctid);
          if (calId && ceid) safeDeleteEvent_(calId, ceid);
          deleteDoc_('revisions/' + child.id);
          delete byId[child.id];
        });

        const eid = getRevEventId_(rev, acctKey, isOwner);
        if (calId && eid) safePatchEvent_(calId, eid, { summary: buildTitle_(rev), colorId: '9' });

        const nowUndo = Date.now();
        patchDot_('revisions/' + rev.id, {
          done: false,
          completedAt: null,
          lastUndoneAt: nowUndo,
          stateChangedAt: nowUndo,
          childId: null,
        });
        rev.done = false;
        rev.childId = null;
        undoneCount++;
      });
    }

    // 4. Check COMPLETED (spawns next revision immediately)
    if (syncTasks && listId) {
      revisions.forEach((rev) => {
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (rev.done || !tid || !byId[rev.id]) return;
        const gt = taskMap[tid];
        if (!gt || gt.deleted === true || gt.status !== 'completed') return;

        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const lastUndoneMs = Number(rev.lastUndoneAt || 0);
        if (lastUndoneMs > 0 && gtUpdatedMs <= lastUndoneMs + 1500) {
          try {
            Tasks.Tasks.patch({ status: 'needsAction', title: buildTitle_(rev) }, listId, tid);
          } catch (e) {}
          const eid = getRevEventId_(rev, acctKey, isOwner);
          if (calId && eid) safePatchEvent_(calId, eid, { summary: buildTitle_(rev), colorId: '9' });
          return;
        }

        // Deterministic child ID tied to THIS exact parent revision (<parentId>__c)
        const nextStep = (Number(rev.step) || 0) + 1;
        const topicKey = rev.topicKey || rev.id;
        const safeParent = String(rev.id).replace(/[^a-zA-Z0-9_-]/g, '_');
        const nextId = safeParent + '__c';
        const nextDue = computeNextDueDate_(nextStep, intervals, semesterEndDate);
        const now = Date.now();

        if (byId[nextId]) {
          patchDot_('revisions/' + rev.id, {
            done: true,
            completedAt: now,
            stateChangedAt: now,
            childId: nextId,
          });
          rev.done = true;
          rev.childId = nextId;
          completedCount++;
          return;
        }

        const nextRev = {
          topicKey: topicKey,
          title: rev.title || 'Untitled Note',
          docUrl: rev.docUrl || '',
          step: nextStep,
          dueDate: nextDue,
          done: false,
          parentId: rev.id,
          childId: null,
          googleTaskId: '',
          googleEventId: '',
          googleTasks: {},
          googleEvents: {},
          taskMirroredAt: {},
          completedAt: null,
          createdAt: now,
        };
        const eid = getRevEventId_(rev, acctKey, isOwner);
        if (calId && eid) safePatchEvent_(calId, eid, { summary: 'âœ… ' + buildTitle_(rev), colorId: '2' });

        nextRev.id = nextId;
        const createdIds = createTaskAndEvent_(nextRev, listId, calId, intervals, studyHour, taskMap, acctKey, isOwner);
        if (createdIds.taskId) {
          nextRev.googleTasks[acctKey] = createdIds.taskId;
          nextRev.taskMirroredAt[acctKey] = Date.now();
        }
        if (createdIds.eventId) nextRev.googleEvents[acctKey] = createdIds.eventId;

        deleteDoc_('deletions/' + nextId);
        setDoc_('revisions/' + nextId, nextRev);
        patchDot_('revisions/' + rev.id, {
          done: true,
          completedAt: now,
          stateChangedAt: now,
          childId: nextId,
        });
        rev.done = true;
        rev.childId = nextId;
        byId[nextId] = nextRev;
        completedCount++;
      });
    }

    // 4.5 Sync renames
    if (syncTasks && listId) {
      Object.keys(byId).forEach((id) => {
        const rev = byId[id];
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (!tid) return;
        const gt = taskMap[tid];
        if (!gt || gt.deleted === true) return;
        const wantTitle = buildTitle_(rev);
        if (gt.title && gt.title !== wantTitle) {
          try {
            Tasks.Tasks.patch({ title: wantTitle }, listId, tid);
          } catch (e) {}
          const eid = getRevEventId_(rev, acctKey, isOwner);
          if (calId && eid) safePatchEvent_(calId, eid, { summary: rev.done ? 'âœ… ' + wantTitle : wantTitle });
        }
      });
    }

    // 5. Mirror missing active & completed revisions into THIS Gmail
    Object.keys(byId).forEach((id) => {
      const rev = byId[id];
      if (!rev.title || !rev.dueDate) return; // skip incomplete/ghost docs
      const tb = tombstoneById[id];
      if (tb && Number(tb.deletedAt || 0) >= Number(rev.createdAt || 0)) return;

      const curTid = getRevTaskId_(rev, acctKey, isOwner);
      const curEid = getRevEventId_(rev, acctKey, isOwner);
      const needTask = syncTasks && listId && !curTid;
      const needEvent = !rev.done && syncCalendar && calId && !curEid;
      if (!needTask && !needEvent) return;

      const createdIds = createTaskAndEvent_(rev, listId, calId, intervals, studyHour, taskMap, acctKey, isOwner);
      const patch = {};
      if (createdIds.taskId && createdIds.taskId !== curTid) {
        const ts = Date.now();
        patch['googleTasks.' + acctKey] = createdIds.taskId;
        patch['taskMirroredAt.' + acctKey] = ts;
        if (!rev.googleTasks) rev.googleTasks = {};
        rev.googleTasks[acctKey] = createdIds.taskId;
        if (!rev.taskMirroredAt) rev.taskMirroredAt = {};
        rev.taskMirroredAt[acctKey] = ts;
      }
      if (!rev.done && createdIds.eventId && createdIds.eventId !== curEid) {
        patch['googleEvents.' + acctKey] = createdIds.eventId;
        if (!rev.googleEvents) rev.googleEvents = {};
        rev.googleEvents[acctKey] = createdIds.eventId;
      }
      if (Object.keys(patch).length > 0) {
        patchDot_('revisions/' + id, patch);
        pushedCount++;
      }
    });

    // 6. Orphan sweeper (strictly only removes tasks with Ref:<id> missing from Firestore)
    if (syncTasks && listId) {
      const liveTaskIds = {};
      Object.keys(byId).forEach((id) => {
        const tid = getRevTaskId_(byId[id], acctKey, isOwner);
        if (tid) liveTaskIds[tid] = true;
      });
      const graceCutoffMs = Date.now() - 60000;
      Object.keys(taskMap).forEach((tid) => {
        const gt = taskMap[tid];
        if (!gt || gt.deleted === true) return;
        if (String(gt.title || '').indexOf('[Rev #') !== 0) return;
        if (String(gt.notes || '').indexOf('Doc: ') === -1) return;
        if (liveTaskIds[tid]) return;
        const refMatch = String(gt.notes || '').match(/^Ref:\s*(\S+)\s*$/m);
        const refId = refMatch ? refMatch[1] : '';
        if (!refId || byId[refId]) return;
        const hasTombstone = !!tombstoneById[refId];
        const updatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        if (!hasTombstone && updatedMs && updatedMs > graceCutoffMs) return;
        if (safeDeleteTask_(listId, tid)) deletedCount++;
      });
    }

    if (deletedCount || completedCount || undoneCount || pushedCount) {
      Logger.log(
        '[' + myEmail + '] OK | del:' + deletedCount + ' | done:' + completedCount + ' | undo:' + undoneCount + ' | push:' + pushedCount
      );
    }
  } finally {
    lock.releaseLock();
  }
}

function emailToKey_(email) {
  return String(email || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
}

function getRevTaskId_(rev, acctKey, isOwner) {
  if (rev.googleTasks && acctKey && rev.googleTasks[acctKey]) return rev.googleTasks[acctKey];
  if (isOwner) return rev.googleTaskId || '';
  return '';
}

function getRevEventId_(rev, acctKey, isOwner) {
  if (rev.googleEvents && acctKey && rev.googleEvents[acctKey]) return rev.googleEvents[acctKey];
  if (isOwner) return rev.googleEventId || '';
  return '';
}

function ensureTaskList_() {
  const resp = Tasks.Tasklists.list({ maxResults: 100 });
  const matches = (resp.items || [])
    .filter((l) => String(l.title || '').trim().toLowerCase() === TASK_LIST_TITLE.toLowerCase())
    .sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
  if (matches.length > 0) {
    const keepId = matches[0].id;
    if (matches.length > 1) {
      for (let i = 1; i < matches.length; i++) {
        const extraId = matches[i].id;
        if (!extraId || extraId === keepId) continue;
        try {
          const tResp = Tasks.Tasks.list(extraId, {
            showCompleted: true,
            showHidden: true,
            showDeleted: false,
            maxResults: 100,
          });
          const items = tResp.items || [];
          const safe =
            items.length === 0 ||
            items.every((t) => String(t.title || '').indexOf('[Rev #') === 0 && String(t.notes || '').indexOf('Doc: ') !== -1);
          if (safe) Tasks.Tasklists.remove(extraId);
        } catch (e) {}
      }
    }
    return keepId;
  }
  return Tasks.Tasklists.insert({ title: TASK_LIST_TITLE }).id;
}

function ensureCalendar_(savedId) {
  if (savedId) {
    try {
      const existing = Calendar.Calendars.get(savedId);
      if (existing && existing.id) return existing.id;
    } catch (e) {}
  }
  const resp = Calendar.CalendarList.list({ maxResults: 250 });
  const found = (resp.items || []).find(
    (c) => String(c.summary || '').trim().toLowerCase() === CALENDAR_TITLE.toLowerCase()
  );
  if (found) return found.id;
  return Calendar.Calendars.insert({ summary: CALENDAR_TITLE, timeZone: TZ }).id;
}

function buildTitle_(rev) {
  return '[Rev #' + ((Number(rev.step) || 0) + 1) + '] ' + (rev.title || 'Untitled Note');
}

function buildNotes_(rev, intervals) {
  const total = (intervals || DEFAULT_INTERVALS).length;
  const refLine = rev.id ? '\nRef: ' + rev.id : '';
  return 'Doc: ' + (rev.docUrl || '') + '\nRevision #' + ((Number(rev.step) || 0) + 1) + ' / ' + total + refLine;
}

function findMatchingExistingTask_(taskMap, rev) {
  if (!taskMap || !rev) return null;
  const refMarker = rev.id ? 'Ref: ' + rev.id : '';
  const wantTitle = buildTitle_(rev);
  const wantDue = rev.dueDate || '';
  const wantStatus = rev.done ? 'completed' : 'needsAction';
  const keys = Object.keys(taskMap);
  for (let i = 0; i < keys.length; i++) {
    const t = taskMap[keys[i]];
    if (!t || t.deleted === true) continue;
    const notesStr = String(t.notes || '');
    if (refMarker && notesStr.indexOf(refMarker) !== -1) return t;
    const otherRef = notesStr.match(/^Ref:\s*(\S+)\s*$/m);
    if (otherRef && otherRef[1] && otherRef[1] !== rev.id) continue;
    if (t.status === wantStatus && t.title === wantTitle && String(t.due || '').slice(0, 10) === wantDue) {
      return t;
    }
  }
  return null;
}

function createTaskAndEvent_(rev, listId, calId, intervals, studyHour, taskMap, acctKey, isOwner) {
  const out = { taskId: getRevTaskId_(rev, acctKey, isOwner), eventId: getRevEventId_(rev, acctKey, isOwner) };
  const title = buildTitle_(rev);
  const notes = buildNotes_(rev, intervals);
  const isDone = !!rev.done;
  const wantStatus = isDone ? 'completed' : 'needsAction';

  if (listId && !out.taskId && rev.dueDate) {
    const existing = findMatchingExistingTask_(taskMap, rev);
    if (existing && existing.id) {
      out.taskId = existing.id;
      if (existing.status !== wantStatus) {
        try {
          const patch = { status: wantStatus, title: title, notes: notes };
          if (isDone) patch.completed = new Date(Number(rev.completedAt || Date.now())).toISOString();
          Tasks.Tasks.patch(patch, listId, out.taskId);
        } catch (e) {}
      }
    } else {
      try {
        const body = {
          title: title,
          notes: notes,
          due: rev.dueDate + 'T00:00:00.000Z',
          status: wantStatus,
        };
        if (isDone) body.completed = new Date(Number(rev.completedAt || Date.now())).toISOString();
        const created = Tasks.Tasks.insert(body, listId);
        out.taskId = created.id || '';
        if (out.taskId && isDone && created.status !== 'completed') {
          try {
            Tasks.Tasks.patch({ status: 'completed', completed: body.completed }, listId, out.taskId);
          } catch (pe) {}
        }
      } catch (e) {
        Logger.log('Task insert error: ' + e.message);
      }
    }
  }

  if (!isDone && calId && !out.eventId && rev.dueDate) {
    const startH = String(studyHour).padStart(2, '0');
    const endH = String(Math.min(23, studyHour)).padStart(2, '0');
    const endM = studyHour >= 23 ? '55' : '30';
    try {
      const created = Calendar.Events.insert(
        {
          summary: title,
          description: notes,
          start: { dateTime: rev.dueDate + 'T' + startH + ':00:00+06:00', timeZone: TZ },
          end: { dateTime: rev.dueDate + 'T' + endH + ':' + endM + ':00+06:00', timeZone: TZ },
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] },
        },
        calId
      );
      out.eventId = created.id || '';
    } catch (e) {
      Logger.log('Event insert error: ' + e.message);
    }
  }

  return out;
}

function safeDeleteTask_(listId, taskId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      Tasks.Tasks.remove(listId, taskId);
      Utilities.sleep(80);
      return true;
    } catch (e) {
      const msg = String(e.message || '');
      if (msg.indexOf('404') !== -1 || msg.indexOf('410') !== -1 || msg.indexOf('notFound') !== -1) return true;
      Utilities.sleep(250 * (attempt + 1));
    }
  }
  return false;
}

function safeDeleteEvent_(calId, eventId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      Calendar.Events.remove(calId, eventId);
      Utilities.sleep(80);
      return true;
    } catch (e) {
      const msg = String(e.message || '');
      if (msg.indexOf('404') !== -1 || msg.indexOf('410') !== -1 || msg.indexOf('Not Found') !== -1) return true;
      Utilities.sleep(250 * (attempt + 1));
    }
  }
  return false;
}

function safePatchEvent_(calId, eventId, patch) {
  try {
    Calendar.Events.patch(patch, calId, eventId);
  } catch (e) {}
}

function todayKey_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function parseDateKey_(key) {
  const p = String(key).split('-').map(Number);
  return new Date(p[0], p[1] - 1, p[2], 12, 0, 0, 0);
}

function addDays_(key, days) {
  const d = parseDateKey_(key);
  d.setDate(d.getDate() + days);
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

function diffDays_(a, b) {
  return Math.round((parseDateKey_(a).getTime() - parseDateKey_(b).getTime()) / 86400000);
}

function computeNextDueDate_(nextStep, intervals, semesterEndDate) {
  const list = intervals && intervals.length > 0 ? intervals : DEFAULT_INTERVALS;
  const idx = Math.min(Math.max(0, nextStep), list.length - 1);
  const today = todayKey_();
  let target = addDays_(today, list[idx]);
  if (/^\d{4}-\d{2}-\d{2}$/.test(semesterEndDate)) {
    const remaining = diffDays_(semesterEndDate, today);
    if (remaining >= 1) {
      const cap = remaining > 3 ? addDays_(semesterEndDate, -2) : semesterEndDate;
      if (target > cap) target = cap;
    }
  }
  return target;
}
