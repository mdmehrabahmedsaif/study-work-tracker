/**
 * Study Tracker â€” Multi-Account 24/7 Background Sync Bridge (Single File)
 * Works on BOTH the owner Gmail AND any allowed secondary Gmail account!
 * Runs silently every 1 minute inside Google's servers (100% Free, zero card).
 * Never expires, never asks for "Connect Google" again, and syncs even when
 * your phone app, browser tab, and PC are completely closed.
 *
 * One-time setup per Gmail account:
 * 1. Make sure the Gmail is listed in Study Tracker -> Settings -> Allowed Gmail Accounts.
 * 2. Open script.google.com on that Gmail -> New Project -> replace appsscript.json & Code.gs.
 * 3. Run setupBackgroundTrigger() once -> click Allow once.
 * Done forever!
 */

const PROJECT_ID = 'study-tracker-e89f2';
const BRIDGE_SECRET = 'REPLACE_WITH_YOUR_RANDOM_HEX_SECRET';
const TZ = 'Asia/Dhaka';
const TASK_LIST_TITLE = 'Study Revisions';
const CALENDAR_TITLE = 'Study Revisions';
const DEFAULT_INTERVALS = [1, 3, 7, 15, 30, 60, 120];
const FIRESTORE_BASE =
  'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents';

function setupBackgroundTrigger() {
  // Verify auth & run one immediate sync
  syncInBackground();

  // Remove old triggers for syncInBackground
  ScriptApp.getProjectTriggers().forEach((tr) => {
    if (tr.getHandlerFunction() === 'syncInBackground') {
      ScriptApp.deleteTrigger(tr);
    }
  });

  // Runs every 1 minute 24/7 (free Google quota: 90 min/day per account; idle run ~0.7-1.2s)
  ScriptApp.newTrigger('syncInBackground')
    .timeBased()
    .everyMinutes(1)
    .create();

  Logger.log('âœ… 24/7 Multi-Account background sync trigger installed (every 1 minute).');
}

function setupBackgroundTrigger5Min() {
  syncInBackground();
  ScriptApp.getProjectTriggers().forEach((tr) => {
    if (tr.getHandlerFunction() === 'syncInBackground') {
      ScriptApp.deleteTrigger(tr);
    }
  });
  ScriptApp.newTrigger('syncInBackground')
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log('âœ… 24/7 Multi-Account background sync trigger installed (every 5 minutes).');
}

function removeBackgroundTrigger() {
  ScriptApp.getProjectTriggers().forEach((tr) => {
    if (tr.getHandlerFunction() === 'syncInBackground') {
      ScriptApp.deleteTrigger(tr);
    }
  });
  Logger.log('Background sync trigger removed.');
}

function syncInBackground() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) {
    Logger.log('Skipped: another sync is running.');
    return;
  }

  try {
    const myEmail = String(Session.getEffectiveUser().getEmail() || '')
      .trim()
      .toLowerCase();
    const acctKey = emailToKey_(myEmail);
    if (!acctKey) {
      throw new Error('Could not determine Google account email.');
    }

    const config = fsGetDoc_('config/app') || {};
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

    const prevListId =
      (config.googleTaskLists && config.googleTaskLists[acctKey]) ||
      (isOwner ? config.googleTaskListId : '') ||
      '';
    const prevCalId =
      (config.googleCalendars && config.googleCalendars[acctKey]) ||
      (isOwner ? config.googleCalendarId : '') ||
      '';

    // Run full list/calendar verification + dedupe every ~10 min (or if ID missing) to keep 1-min runs fast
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

    // 1. Load all revisions from Firestore
    const revisions = fsListCollection_('revisions');
    const byId = {};
    revisions.forEach((r) => {
      byId[r.id] = r;
    });

    // Helper: fetch all tasks; auto-recover if user deleted "Study Revisions" list (404/410)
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

    // Persist IDs back to config/app using dot-paths (never overwrites other Gmail accounts!)
    const cfgDotPatch = {};
    if (listId && (!config.googleTaskLists || config.googleTaskLists[acctKey] !== listId)) {
      cfgDotPatch['googleTaskLists.' + acctKey] = listId;
    }
    if (calId && (!config.googleCalendars || config.googleCalendars[acctKey] !== calId)) {
      cfgDotPatch['googleCalendars.' + acctKey] = calId;
    }
    if (isOwner && listId && listId !== config.googleTaskListId) {
      cfgDotPatch.googleTaskListId = listId;
    }
    if (isOwner && calId && calId !== config.googleCalendarId) {
      cfgDotPatch.googleCalendarId = calId;
    }
    if (Object.keys(cfgDotPatch).length > 0) fsPatchDotFields_('config/app', cfgDotPatch);

    // 1.5 If THIS account's "Study Revisions" Task List or Calendar was deleted & recreated,
    //     clear ONLY this account's stale IDs so Step 5 restores every task cleanly!
    if (syncTasks && listId && prevListId && listId !== prevListId) {
      Logger.log('[' + myEmail + '] Study Revisions Task List restored â€” re-syncing tasks.');
      revisions.forEach((r) => {
        if (getRevTaskId_(r, acctKey, isOwner)) {
          const patch = {};
          patch['googleTasks.' + acctKey] = undefined;
          patch['taskMirroredAt.' + acctKey] = undefined;
          if (isOwner) patch.googleTaskId = '';
          fsPatchDotFields_('revisions/' + r.id, patch);
          if (r.googleTasks) delete r.googleTasks[acctKey];
          if (r.taskMirroredAt) delete r.taskMirroredAt[acctKey];
          if (isOwner) r.googleTaskId = '';
        }
      });
    }
    if (syncCalendar && calId && prevCalId && calId !== prevCalId) {
      Logger.log('[' + myEmail + '] Study Revisions Calendar restored â€” re-syncing events.');
      revisions.forEach((r) => {
        if (getRevEventId_(r, acctKey, isOwner)) {
          const patch = {};
          patch['googleEvents.' + acctKey] = undefined;
          if (isOwner) patch.googleEventId = '';
          fsPatchDotFields_('revisions/' + r.id, patch);
          if (r.googleEvents) delete r.googleEvents[acctKey];
          if (isOwner) r.googleEventId = '';
        }
      });
    }

    let deletedCount = 0;
    let undoneCount = 0;
    let completedCount = 0;
    let pushedCount = 0;

    // 2.2 Clean up Google Tasks & Events deleted from OTHER Gmail accounts (tombstones)
    const tombstones = fsListCollection_('deletions');
    const tombstoneById = {};
    tombstones.forEach((d) => {
      tombstoneById[d.id] = d;
    });

    tombstones.forEach((del) => {
      const tid =
        (del.googleTasks && del.googleTasks[acctKey]) ||
        (isOwner ? del.googleTaskId || '' : '');
      const eid =
        (del.googleEvents && del.googleEvents[acctKey]) ||
        (isOwner ? del.googleEventId || '' : '');

      const remTasks = Object.assign({}, del.googleTasks || {});
      const remEvents = Object.assign({}, del.googleEvents || {});
      delete remTasks[acctKey];
      delete remEvents[acctKey];
      const remOwnerTask = isOwner ? '' : del.googleTaskId || '';
      const remOwnerEvent = isOwner ? '' : del.googleEventId || '';
      const anyOtherLeft =
        Object.keys(remTasks).some((k) => !!remTasks[k]) ||
        Object.keys(remEvents).some((k) => !!remEvents[k]) ||
        !!remOwnerTask ||
        !!remOwnerEvent;

      if (!tid && !eid) {
        if (!anyOtherLeft) fsDeleteDoc_('deletions/' + del.id);
        return;
      }

      // Safety: never delete an ID belonging to a newly recreated live revision
      const liveRev = byId[del.id];
      const isLiveTask = liveRev && tid && getRevTaskId_(liveRev, acctKey, isOwner) === tid;
      const isLiveEvent = liveRev && eid && getRevEventId_(liveRev, acctKey, isOwner) === eid;

      const taskOk = tid && !isLiveTask && listId ? safeDeleteTask_(listId, tid) : true;
      const eventOk = eid && !isLiveEvent && calId ? safeDeleteEvent_(calId, eid) : true;

      if (!taskOk || !eventOk) return; // keep for retry on next 1-min run

      if (!anyOtherLeft) {
        fsDeleteDoc_('deletions/' + del.id);
      } else {
        const clearPatch = {};
        if (del.googleTasks && del.googleTasks[acctKey]) clearPatch['googleTasks.' + acctKey] = undefined;
        if (del.googleEvents && del.googleEvents[acctKey]) clearPatch['googleEvents.' + acctKey] = undefined;
        if (isOwner && del.googleTaskId) clearPatch.googleTaskId = '';
        if (isOwner && del.googleEventId) clearPatch.googleEventId = '';
        if (Object.keys(clearPatch).length > 0) {
          fsPatchDotFields_('deletions/' + del.id, clearPatch);
        }
      }
      if (!isLiveTask && !isLiveEvent) deletedCount++;
    });

    // 2.5 Check DELETED inside THIS Gmail's Google Tasks (leave tombstones for other accounts)
    if (syncTasks && listId) {
      revisions.forEach((rev) => {
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (!tid || !byId[rev.id]) return;
        const gt = taskMap[tid];
        if (!gt || !isTaskDeletedOrCleared_(gt)) return;
        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const bornMs = Number(rev.createdAt || 0);
        if (gtUpdatedMs && bornMs && gtUpdatedMs + 1000 < bornMs) return;

        // Leave tombstone if other Gmail accounts have IDs on this revision
        const tm = Object.assign({}, rev.googleTasks || {});
        const em = Object.assign({}, rev.googleEvents || {});
        delete tm[acctKey];
        delete em[acctKey];
        const ownerTaskId = isOwner ? '' : rev.googleTaskId || '';
        const ownerEventId = isOwner ? '' : rev.googleEventId || '';
        const anyOther =
          Object.keys(tm).some((k) => !!tm[k]) ||
          Object.keys(em).some((k) => !!em[k]) ||
          !!ownerTaskId ||
          !!ownerEventId;
        if (anyOther) {
          fsSetDoc_('deletions/' + rev.id, {
            googleTaskId: ownerTaskId,
            googleEventId: ownerEventId,
            googleTasks: tm,
            googleEvents: em,
            deletedAt: Date.now(),
          });
        }

        if (rev.parentId && byId[rev.parentId] && byId[rev.parentId].childId === rev.id) {
          fsPatchDotFields_('revisions/' + rev.parentId, { childId: null });
          byId[rev.parentId].childId = null;
        }
        const eid = getRevEventId_(rev, acctKey, isOwner);
        if (calId && eid) safeDeleteEvent_(calId, eid);
        fsDeleteDoc_('revisions/' + rev.id);
        delete byId[rev.id];
        deletedCount++;
      });
    }

    // 3. Check UNDO: completed revision in Firestore whose Google Task is UN-CHECKED
    //    Protected by taskMirroredAt so newly mirrored completed tasks never falsely undo!
    if (syncTasks && listId) {
      revisions.forEach((rev) => {
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (!rev.done || !tid || !byId[rev.id]) return;
        const gt = taskMap[tid];
        if (!gt || isTaskDeletedOrCleared_(gt) || gt.status !== 'needsAction') return;

        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const lastCompletedMs = Number(rev.stateChangedAt || rev.completedAt || 0);
        const mirroredMs = Number((rev.taskMirroredAt && rev.taskMirroredAt[acctKey]) || 0);
        const floorMs = Math.max(lastCompletedMs, mirroredMs);
        const googleIsNewer = floorMs > 0 && gtUpdatedMs > floorMs + 3000;

        if (!googleIsNewer) {
          // Stale needsAction on THIS account â€” push completed status from Firestore!
          try {
            Tasks.Tasks.patch(
              { status: 'completed', title: buildTitle_(rev) },
              listId,
              tid
            );
          } catch (e) {}
          const eid = getRevEventId_(rev, acctKey, isOwner);
          if (calId && eid) {
            safePatchEvent_(calId, eid, { summary: 'âœ… ' + buildTitle_(rev), colorId: '2' });
          }
          return;
        }

        // Collect all descendant revisions to delete (leave tombstones for other accounts)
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
          const ownerTaskId = isOwner ? '' : child.googleTaskId || '';
          const ownerEventId = isOwner ? '' : child.googleEventId || '';
          if (
            Object.keys(tm).some((k) => !!tm[k]) ||
            Object.keys(em).some((k) => !!em[k]) ||
            !!ownerTaskId ||
            !!ownerEventId
          ) {
            fsSetDoc_('deletions/' + child.id, {
              googleTaskId: ownerTaskId,
              googleEventId: ownerEventId,
              googleTasks: tm,
              googleEvents: em,
              deletedAt: Date.now(),
            });
          }

          const ctid = getRevTaskId_(child, acctKey, isOwner);
          const ceid = getRevEventId_(child, acctKey, isOwner);
          if (ctid) safeDeleteTask_(listId, ctid);
          if (calId && ceid) safeDeleteEvent_(calId, ceid);
          fsDeleteDoc_('revisions/' + child.id);
          delete byId[child.id];
        });

        const eid = getRevEventId_(rev, acctKey, isOwner);
        if (calId && eid) {
          safePatchEvent_(calId, eid, { summary: buildTitle_(rev), colorId: '9' });
        }

        const nowUndo = Date.now();
        fsPatchDotFields_('revisions/' + rev.id, {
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

    // 4. Check COMPLETED: active revision in Firestore whose Google Task is CHECKED
    if (syncTasks && listId) {
      revisions.forEach((rev) => {
        const tid = getRevTaskId_(rev, acctKey, isOwner);
        if (rev.done || !tid || !byId[rev.id]) return;
        const gt = taskMap[tid];
        if (!gt || gt.deleted === true || gt.status !== 'completed') return;

        // If another account explicitly undid this revision AFTER Google's update, push needsAction back
        const gtUpdatedMs = gt.updated ? Date.parse(gt.updated) : 0;
        const lastUndoneMs = Number(rev.lastUndoneAt || 0);
        if (lastUndoneMs > 0 && gtUpdatedMs <= lastUndoneMs + 1500) {
          try {
            Tasks.Tasks.patch(
              { status: 'needsAction', title: buildTitle_(rev) },
              listId,
              tid
            );
          } catch (e) {}
          const eid = getRevEventId_(rev, acctKey, isOwner);
          if (calId && eid) {
            safePatchEvent_(calId, eid, { summary: buildTitle_(rev), colorId: '9' });
          }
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
          fsPatchDotFields_('revisions/' + rev.id, {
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
        if (calId && eid) {
          safePatchEvent_(calId, eid, { summary: 'âœ… ' + buildTitle_(rev), colorId: '2' });
        }

        nextRev.id = nextId;
        const createdIds = createTaskAndEvent_(nextRev, listId, calId, intervals, studyHour, taskMap, acctKey, isOwner);
        if (createdIds.taskId) {
          nextRev.googleTasks[acctKey] = createdIds.taskId;
          nextRev.taskMirroredAt[acctKey] = Date.now();
          if (isOwner) nextRev.googleTaskId = createdIds.taskId;
        }
        if (createdIds.eventId) {
          nextRev.googleEvents[acctKey] = createdIds.eventId;
          if (isOwner) nextRev.googleEventId = createdIds.eventId;
        }

        fsDeleteDoc_('deletions/' + nextId);
        fsSetDoc_('revisions/' + nextId, nextRev);
        fsPatchDotFields_('revisions/' + rev.id, {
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

    // 4.5 Sync renames on already-linked tasks/events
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
          if (calId && eid) {
            safePatchEvent_(calId, eid, { summary: rev.done ? 'âœ… ' + wantTitle : wantTitle });
          }
        }
      });
    }

    // 5. Mirror any active OR completed revision missing THIS account's Task (or Event for active)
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
        patch['googleTasks.' + acctKey] = createdIds.taskId;
        patch['taskMirroredAt.' + acctKey] = Date.now();
        if (isOwner) patch.googleTaskId = createdIds.taskId;
        if (!rev.googleTasks) rev.googleTasks = {};
        rev.googleTasks[acctKey] = createdIds.taskId;
        if (!rev.taskMirroredAt) rev.taskMirroredAt = {};
        rev.taskMirroredAt[acctKey] = patch['taskMirroredAt.' + acctKey];
        if (isOwner) rev.googleTaskId = createdIds.taskId;
      }
      if (!rev.done && createdIds.eventId && createdIds.eventId !== curEid) {
        patch['googleEvents.' + acctKey] = createdIds.eventId;
        if (isOwner) patch.googleEventId = createdIds.eventId;
        if (!rev.googleEvents) rev.googleEvents = {};
        rev.googleEvents[acctKey] = createdIds.eventId;
        if (isOwner) rev.googleEventId = createdIds.eventId;
      }
      if (Object.keys(patch).length > 0) {
        fsPatchDotFields_('revisions/' + id, patch);
        pushedCount++;
      }
    });

    // 6. Orphan Task Sweeper (strictly only removes tasks with Ref:<id> missing from Firestore)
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
        '[' +
          myEmail +
          '] Sync OK | deleted: ' +
          deletedCount +
          ' | completed: ' +
          completedCount +
          ' | undone: ' +
          undoneCount +
          ' | pushed: ' +
          pushedCount
      );
    }
  } finally {
    lock.releaseLock();
  }
}

/* ==================== Account Helpers ==================== */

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

/* ==================== Private Multi-Account Relay (Web App doPost) ==================== */

function timingSafeEqual_(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length || sa.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function doPost(e) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const op = String(req.op || '');

    // Public, strictly rate-limited 6-digit email OTP password-reset endpoints
    // (No BRIDGE_SECRET exposed to client browsers!)
    if (op === 'sendOtp') return jsonOut_(handleSendOtp_(req));
    if (op === 'verifyOtp') return jsonOut_(handleVerifyOtp_(req));
    if (op === 'resetPasswordWithOtp') return jsonOut_(handleResetPasswordWithOtp_(req));

    // Private multi-account sync relay endpoints (require BRIDGE_SECRET)
    if (!timingSafeEqual_(req.secret, BRIDGE_SECRET)) {
      return jsonOut_({ ok: false, error: 'Unauthorized' });
    }
    const callerEmail = String(req.email || '').trim().toLowerCase();
    const config = fsGetDoc_('config/app') || {};
    const ownerEmail = String(config.ownerEmail || '').trim().toLowerCase();
    const allowed = Array.isArray(config.allowedEmails)
      ? config.allowedEmails.map((x) => String(x || '').trim().toLowerCase())
      : [];
    if (!callerEmail || (callerEmail !== ownerEmail && allowed.indexOf(callerEmail) === -1)) {
      return jsonOut_({ ok: false, error: 'Email not allowed: ' + callerEmail });
    }

    if (op === 'snapshot') {
      return jsonOut_({
        ok: true,
        config: config,
        revisions: fsListCollection_('revisions'),
        deletions: fsListCollection_('deletions'),
      });
    }
    if (op === 'patchDot') {
      validateDocPath_(req.docPath);
      const map = Object.assign({}, req.dotMap || {});
      if (Array.isArray(req.deleteKeys)) {
        req.deleteKeys.forEach((k) => {
          map[k] = undefined;
        });
      }
      fsPatchDotFields_(req.docPath, map);
      return jsonOut_({ ok: true });
    }
    if (op === 'set') {
      validateDocPath_(req.docPath);
      fsSetDoc_(req.docPath, req.data || {});
      return jsonOut_({ ok: true });
    }
    if (op === 'delete') {
      validateDocPath_(req.docPath);
      fsDeleteDoc_(req.docPath);
      return jsonOut_({ ok: true });
    }
    return jsonOut_({ ok: false, error: 'Unknown op: ' + op });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/* ==================== 6-Digit Email OTP Password Reset (Zero Links!) ==================== */

function authorizeOtpScopes() {
  // Run once in Apps Script editor to grant send_mail + identitytoolkit scopes
  const quota = MailApp.getRemainingDailyQuota();
  const token = ScriptApp.getOAuthToken();
  Logger.log('âœ… OTP scopes authorized. Remaining daily email quota: ' + quota + ' | Token ok: ' + !!token);
}

function sha256Hex_(input) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(input),
    Utilities.Charset.UTF_8
  );
  return bytes
    .map((b) => ('0' + ((b + 256) % 256).toString(16)).slice(-2))
    .join('');
}

function generateSixDigitOtp_() {
  const hash = sha256Hex_(
    Utilities.getUuid() + ':' + Date.now() + ':' + Math.random() + ':' + Math.random()
  );
  const num = parseInt(hash.slice(0, 8), 16) % 1000000;
  return ('000000' + num).slice(-6);
}

function isEmailAllowedInConfig_(email, config) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return false;
  const ownerEmail = String((config && config.ownerEmail) || '').trim().toLowerCase();
  const allowed = Array.isArray(config && config.allowedEmails)
    ? config.allowedEmails.map((x) => String(x || '').trim().toLowerCase())
    : [];
  return clean === ownerEmail || allowed.indexOf(clean) !== -1;
}

function handleSendOtp_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }

  const config = fsGetDoc_('config/app') || {};
  const genericOk = { ok: true, message: 'If this email is registered, a 6-digit OTP has been sent.' };
  if (!isEmailAllowedInConfig_(email, config)) {
    return genericOk;
  }

  const docPath = 'password_resets/' + sha256Hex_('otp:' + email).slice(0, 32);
  const existing = fsGetDoc_(docPath);
  const now = Date.now();
  const hourMs = 60 * 60 * 1000;
  let windowStart = now;
  let sentCount = 0;

  if (existing) {
    if (now - Number(existing.lastSentAt || 0) < 55 * 1000) {
      return { ok: false, error: 'Please wait 60 seconds before requesting another code.' };
    }
    if (now - Number(existing.windowStart || 0) < hourMs) {
      windowStart = Number(existing.windowStart || now);
      sentCount = Number(existing.sentCount || 0);
      if (sentCount >= 5) {
        return { ok: false, error: 'Too many code requests. Please try again later.' };
      }
    }
  }

  const otp = generateSixDigitOtp_();
  const salt = Utilities.getUuid();
  const otpHash = sha256Hex_(salt + ':' + otp);

  fsSetDoc_(docPath, {
    email: email,
    salt: salt,
    otpHash: otpHash,
    expiresAt: now + 10 * 60 * 1000,
    attempts: 0,
    lastSentAt: now,
    windowStart: windowStart,
    sentCount: sentCount + 1,
    resetTokenHash: '',
    tokenExpiresAt: 0,
  });

  // Clean email with ONLY the 6-digit OTP â€” strictly NO links!
  const plainBody =
    'Study & Work Tracker Password Reset\n\n' +
    'Your 6-digit verification code is:\n\n' +
    otp +
    '\n\nThis code expires in 10 minutes.\n' +
    'If you did not request this, you can safely ignore this email.';

  const htmlBody =
    '<div style="font-family:Inter,Arial,sans-serif;max-width:420px;margin:0 auto;padding:24px;background:#0f172a;color:#f1f5f9;border-radius:16px;">' +
    '<h2 style="margin:0 0 8px;font-size:18px;color:#ffffff;">Study &amp; Work Tracker</h2>' +
    '<p style="margin:0 0 18px;font-size:14px;color:#cbd5e1;">Use the 6-digit code below to reset your password:</p>' +
    '<div style="text-align:center;padding:16px;background:#1e293b;border-radius:12px;font-size:32px;font-weight:700;letter-spacing:10px;color:#a5b4fc;font-family:monospace;">' +
    otp +
    '</div>' +
    '<p style="margin:18px 0 0;font-size:12px;color:#94a3b8;">This code expires in 10 minutes. If you did not request a password reset, you can ignore this email.</p>' +
    '</div>';

  MailApp.sendEmail({
    to: email,
    subject: 'Study & Work Tracker â€” Your 6-Digit Reset Code',
    body: plainBody,
    htmlBody: htmlBody,
    name: 'Study & Work Tracker',
  });

  return genericOk;
}

function handleVerifyOtp_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const code = String(req.code || '').replace(/\D/g, '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || code.length !== 6) {
    return { ok: false, error: 'Enter the 6-digit OTP code.' };
  }

  const docPath = 'password_resets/' + sha256Hex_('otp:' + email).slice(0, 32);
  const rec = fsGetDoc_(docPath);
  const now = Date.now();
  if (!rec || !rec.otpHash || Number(rec.expiresAt || 0) < now) {
    return { ok: false, error: 'Code expired or not found. Please request a new code.' };
  }
  const attempts = Number(rec.attempts || 0);
  if (attempts >= 5) {
    fsDeleteDoc_(docPath);
    return { ok: false, error: 'Too many wrong attempts. Please request a new code.' };
  }

  const candidateHash = sha256Hex_(String(rec.salt || '') + ':' + code);
  if (!timingSafeEqual_(candidateHash, String(rec.otpHash || ''))) {
    const nextAttempts = attempts + 1;
    if (nextAttempts >= 5) {
      fsDeleteDoc_(docPath);
      return { ok: false, error: 'Too many wrong attempts. Please request a new code.' };
    }
    fsPatchDotFields_(docPath, { attempts: nextAttempts });
    return { ok: false, error: 'Invalid code. ' + (5 - nextAttempts) + ' attempt(s) left.' };
  }

  const resetToken = Utilities.getUuid() + '-' + Utilities.getUuid();
  const resetTokenHash = sha256Hex_('tok:' + email + ':' + resetToken);
  fsPatchDotFields_(docPath, {
    otpHash: '',
    resetTokenHash: resetTokenHash,
    tokenExpiresAt: now + 5 * 60 * 1000,
  });

  return { ok: true, resetToken: resetToken };
}

function handleResetPasswordWithOtp_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const resetToken = String(req.resetToken || '').trim();
  const newPassword = String(req.newPassword || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !resetToken) {
    return { ok: false, error: 'Invalid or expired reset session. Please start over.' };
  }
  if (newPassword.length < 6 || newPassword.length > 128) {
    return { ok: false, error: 'Password must be between 6 and 128 characters.' };
  }

  const docPath = 'password_resets/' + sha256Hex_('otp:' + email).slice(0, 32);
  const rec = fsGetDoc_(docPath);
  const now = Date.now();
  if (!rec || !rec.resetTokenHash || Number(rec.tokenExpiresAt || 0) < now) {
    return { ok: false, error: 'Reset session expired. Please request a new code.' };
  }

  const candidateTokHash = sha256Hex_('tok:' + email + ':' + resetToken);
  if (!timingSafeEqual_(candidateTokHash, String(rec.resetTokenHash || ''))) {
    return { ok: false, error: 'Invalid reset session. Please start over.' };
  }

  // Update password via Firebase Identity Toolkit Admin REST API (Owner IAM token)
  const adminToken = ScriptApp.getOAuthToken();
  const adminHeaders = {
    Authorization: 'Bearer ' + adminToken,
    'X-Goog-User-Project': PROJECT_ID,
  };
  const base = 'https://identitytoolkit.googleapis.com/v1/projects/' + PROJECT_ID;
  const lookupResp = UrlFetchApp.fetch(base + '/accounts:lookup', {
    method: 'post',
    contentType: 'application/json',
    headers: adminHeaders,
    payload: JSON.stringify({ email: [email] }),
    muteHttpExceptions: true,
  });
  if (lookupResp.getResponseCode() < 200 || lookupResp.getResponseCode() >= 300) {
    throw new Error('Auth lookup failed: ' + lookupResp.getContentText().slice(0, 200));
  }
  const lookupData = JSON.parse(lookupResp.getContentText());
  const users = (lookupData && lookupData.users) || [];
  if (users.length === 0 || !users[0].localId) {
    fsDeleteDoc_(docPath);
    return { ok: false, error: 'No account found for this email. Please create an account first.' };
  }

  const updResp = UrlFetchApp.fetch(base + '/accounts:update', {
    method: 'post',
    contentType: 'application/json',
    headers: adminHeaders,
    payload: JSON.stringify({
      localId: users[0].localId,
      password: newPassword,
      emailVerified: true,
    }),
    muteHttpExceptions: true,
  });
  if (updResp.getResponseCode() < 200 || updResp.getResponseCode() >= 300) {
    throw new Error('Password update failed: ' + updResp.getContentText().slice(0, 200));
  }

  // Single-use: delete reset record immediately after password change
  fsDeleteDoc_(docPath);
  return { ok: true };
}

function validateDocPath_(docPath) {
  const p = String(docPath || '');
  if (!/^(config\/app|revisions\/[a-zA-Z0-9_-]+|deletions\/[a-zA-Z0-9_-]+)$/.test(p)) {
    throw new Error('Blocked path: ' + p);
  }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

/* ==================== Google Tasks & Calendar Helpers ==================== */

function ensureTaskList_() {
  const resp = Tasks.Tasklists.list({ maxResults: 100 });
  const matches = (resp.items || [])
    .filter((l) => String(l.title || '').trim().toLowerCase() === TASK_LIST_TITLE.toLowerCase())
    .sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));

  if (matches.length > 0) {
    const keepId = matches[0].id;
    // Deterministically remove duplicate "Study Revisions" lists if they only contain Study Tracker tasks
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
          const safeToDelete =
            items.length === 0 ||
            items.every(
              (t) =>
                String(t.title || '').indexOf('[Rev #') === 0 &&
                String(t.notes || '').indexOf('Doc: ') !== -1
            );
          if (safeToDelete) Tasks.Tasklists.remove(extraId);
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
  return (
    'Doc: ' +
    (rev.docUrl || '') +
    '\nRevision #' +
    ((Number(rev.step) || 0) + 1) +
    ' / ' +
    total +
    refLine
  );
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

function createTaskAndEvent_(rev, listId, calId, intervals, studyHour, taskMap, acctKey, isOwner) {
  const out = {
    taskId: getRevTaskId_(rev, acctKey, isOwner),
    eventId: getRevEventId_(rev, acctKey, isOwner),
  };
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
        if (isDone) {
          body.completed = new Date(Number(rev.completedAt || Date.now())).toISOString();
        }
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

function isTaskDeletedOrCleared_(gt) {
  return !!(gt && gt.deleted === true);
}

function safeDeleteTask_(listId, taskId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      Tasks.Tasks.remove(listId, taskId);
      Utilities.sleep(80);
      return true;
    } catch (e) {
      const msg = String(e.message || '');
      if (msg.indexOf('404') !== -1 || msg.indexOf('410') !== -1 || msg.indexOf('notFound') !== -1) {
        return true;
      }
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
      if (msg.indexOf('404') !== -1 || msg.indexOf('410') !== -1 || msg.indexOf('Not Found') !== -1) {
        return true;
      }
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

/* ==================== Spaced Repetition Date Math ==================== */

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

/* ==================== Firestore REST API v1 Helpers (Owner IAM OAuth) ==================== */

function fsFetch_(url, method, body) {
  const options = {
    method: method || 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
  };
  if (body !== undefined) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }
  const resp = UrlFetchApp.fetch(url, options);
  const code = resp.getResponseCode();
  if (code === 404) return null;
  if (code < 200 || code >= 300) {
    throw new Error('Firestore REST ' + code + ': ' + resp.getContentText().slice(0, 300));
  }
  const text = resp.getContentText();
  return text ? JSON.parse(text) : null;
}

function fsGetDoc_(docPath) {
  const raw = fsFetch_(FIRESTORE_BASE + '/' + docPath, 'get');
  if (!raw || !raw.fields) return null;
  const obj = decodeFields_(raw.fields);
  obj.id = raw.name.split('/').pop();
  return obj;
}

function fsListCollection_(colName) {
  const docs = [];
  let pageToken = '';
  do {
    const url =
      FIRESTORE_BASE +
      '/' +
      colName +
      '?pageSize=200' +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const raw = fsFetch_(url, 'get');
    if (!raw) break;
    (raw.documents || []).forEach((d) => {
      const obj = decodeFields_(d.fields || {});
      obj.id = d.name.split('/').pop();
      docs.push(obj);
    });
    pageToken = raw.nextPageToken || '';
  } while (pageToken);
  return docs;
}

function fsSetDoc_(docPath, obj) {
  fsFetch_(FIRESTORE_BASE + '/' + docPath, 'patch', { fields: encodeFields_(obj) });
}

/**
 * Safely updates nested dotted paths (e.g. "googleTasks.user_gmail_com") WITHOUT
 * overwriting sibling keys! Passing `undefined` as a value deletes that exact field/key.
 */
function fsPatchDotFields_(docPath, dotMap) {
  const paths = Object.keys(dotMap);
  if (paths.length === 0) return;

  const nested = {};
  paths.forEach((p) => {
    const val = dotMap[p];
    if (val === undefined) return; // omitted from body + listed in updateMask => Firestore deletes it
    const parts = p.split('.');
    let cur = nested;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  });

  const mask = paths.map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  // Never resurrect a deleted revision/tombstone doc with a partial PATCH!
  const existsGuard = docPath === 'config/app' ? '' : '&currentDocument.exists=true';
  fsFetch_(FIRESTORE_BASE + '/' + docPath + '?' + mask + existsGuard, 'patch', {
    fields: encodeFields_(nested),
  });
}

function fsDeleteDoc_(docPath) {
  fsFetch_(FIRESTORE_BASE + '/' + docPath, 'delete');
}

function encodeValue_(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeValue_) } };
  }
  if (typeof val === 'object') {
    return { mapValue: { fields: encodeFields_(val) } };
  }
  return { stringValue: String(val) };
}

function encodeFields_(obj) {
  const fields = {};
  Object.keys(obj).forEach((k) => {
    if (obj[k] !== undefined) fields[k] = encodeValue_(obj[k]);
  });
  return fields;
}

function decodeValue_(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue_);
  if ('mapValue' in v) return decodeFields_(v.mapValue.fields || {});
  return null;
}

function decodeFields_(fields) {
  const out = {};
  Object.keys(fields || {}).forEach((k) => {
    out[k] = decodeValue_(fields[k]);
  });
  return out;
}
