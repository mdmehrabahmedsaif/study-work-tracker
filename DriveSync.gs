/**
 * Google Drive v3 recursive scanner for multi-account Cornell QR Google Docs.
 * - Traverses strictly inside ROOT_FOLDER_ID using batched BFS.
 * - Matches multiple "Organized Notes" folders across subjects (EN/BN, case-insensitive).
 * - Resolves Google Drive Shortcuts so files from secondary accounts work seamlessly.
 * - Filters out blank / "Untitled" docs.
 * - Prevents duplicates by canonical target fileId.
 * - Syncs file renames & flags trashed/missing files.
 */

function isOrganizedFolderName_(name, configuredNames) {
  const n = normalizeText_(name);
  if (!n) return false;
  return configuredNames.some((target) => n === target || n.includes(target));
}

function listDriveFilesPaginated_(query, fields) {
  const results = [];
  let pageToken = null;
  do {
    const resp = Drive.Files.list({
      q: query,
      fields: fields,
      pageSize: 200,
      pageToken: pageToken || undefined,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    if (resp && resp.files && resp.files.length > 0) {
      Array.prototype.push.apply(results, resp.files);
    }
    pageToken = resp && resp.nextPageToken ? resp.nextPageToken : null;
  } while (pageToken);
  return results;
}

/**
 * Traverses ROOT_FOLDER_ID tree using chunked BFS to find all "Organized Notes" folders
 * along with their inferred Subject name and full readable path.
 */
function findOrganizedFoldersUnderRoot_(rootFolderId, settings) {
  const matchedFolders = [];
  const visited = new Set([rootFolderId]);

  let rootName = 'Root';
  try {
    const rootMeta = Drive.Files.get(rootFolderId, {
      fields: 'id,name,mimeType,trashed',
      supportsAllDrives: true,
    });
    if (rootMeta && rootMeta.name) rootName = rootMeta.name;
  } catch (e) {
    throw new Error(
      'Cannot access ROOT_FOLDER_ID (' + rootFolderId + '). Check the folder ID and sharing permissions. Details: ' + e.message
    );
  }

  // BFS queue: { id, name, pathSegments, insideOrganized, subject }
  let frontier = [
    {
      id: rootFolderId,
      name: rootName,
      pathSegments: [],
      insideOrganized: false,
      subject: '',
    },
  ];

  const folderFields = 'nextPageToken,files(id,name,parents,mimeType,trashed)';
  const chunkSize = 20;

  while (frontier.length > 0) {
    const byId = {};
    frontier.forEach((f) => {
      byId[f.id] = f;
    });

    const nextFrontier = [];
    for (let i = 0; i < frontier.length; i += chunkSize) {
      const chunk = frontier.slice(i, i + chunkSize);
      const parentsClause = chunk.map((f) => "'" + f.id.replace(/'/g, "\\'") + "' in parents").join(' or ');
      const q =
        "mimeType = 'application/vnd.google-apps.folder' and trashed = false and (" + parentsClause + ')';
      const children = listDriveFilesPaginated_(q, folderFields);

      children.forEach((child) => {
        if (!child || !child.id || visited.has(child.id)) return;
        visited.add(child.id);

        // Pick known parent from current frontier
        const parentId = (child.parents || []).find((pid) => byId[pid]);
        const parent = parentId ? byId[parentId] : chunk[0];
        const pathSegments = parent.pathSegments.concat([child.name]);

        const isMatch = isOrganizedFolderName_(child.name, settings.organizedFolderNames);
        if (parent.insideOrganized) {
          if (settings.scanNestedSubfolders) {
            const node = {
              id: child.id,
              name: child.name,
              pathSegments: pathSegments,
              insideOrganized: true,
              subject: parent.subject,
            };
            matchedFolders.push(node);
            nextFrontier.push(node);
          }
        } else if (isMatch) {
          // Subject = immediate parent folder above "Organized Notes" (fallback to rootName)
          const subject = parent.pathSegments.length > 0
            ? parent.pathSegments[parent.pathSegments.length - 1]
            : rootName;
          const node = {
            id: child.id,
            name: child.name,
            pathSegments: pathSegments,
            insideOrganized: true,
            subject: subject,
          };
          matchedFolders.push(node);
          if (settings.scanNestedSubfolders) {
            nextFrontier.push(node);
          }
        } else {
          nextFrontier.push({
            id: child.id,
            name: child.name,
            pathSegments: pathSegments,
            insideOrganized: false,
            subject: '',
          });
        }
      });
    }

    frontier = nextFrontier;
  }

  return matchedFolders;
}

/**
 * Scans all matched Organized Notes folders for Google Docs & Shortcuts.
 * Resolves shortcuts to canonical target fileId (crucial for multi-account Drive!).
 */
function discoverDocsInFolders_(organizedFolders) {
  const docsMap = {}; // canonical fileId -> metadata
  const warnings = [];
  const docFields =
    'nextPageToken,files(id,name,mimeType,parents,webViewLink,modifiedTime,trashed,shortcutDetails(targetId,targetMimeType))';
  const chunkSize = 20;

  for (let i = 0; i < organizedFolders.length; i += chunkSize) {
    const chunk = organizedFolders.slice(i, i + chunkSize);
    const folderById = {};
    chunk.forEach((f) => {
      folderById[f.id] = f;
    });

    const parentsClause = chunk.map((f) => "'" + f.id.replace(/'/g, "\\'") + "' in parents").join(' or ');
    const q =
      "trashed = false and (mimeType = 'application/vnd.google-apps.document' or mimeType = 'application/vnd.google-apps.shortcut') and (" +
      parentsClause +
      ')';

    const files = listDriveFilesPaginated_(q, docFields);

    files.forEach((item) => {
      const parentId = (item.parents || []).find((pid) => folderById[pid]);
      const folder = parentId ? folderById[parentId] : chunk[0];
      const folderPath = folder.pathSegments.join(' / ');

      let canonicalId = item.id;
      let shortcutId = '';
      let title = item.name || '';
      let docUrl = item.webViewLink || 'https://docs.google.com/document/d/' + item.id + '/edit';
      let modifiedTime = item.modifiedTime || '';

      if (item.mimeType === 'application/vnd.google-apps.shortcut') {
        const sd = item.shortcutDetails || {};
        if (!sd.targetId) return;
        // Only track Google Docs shortcuts
        if (sd.targetMimeType && sd.targetMimeType !== 'application/vnd.google-apps.document') {
          return;
        }
        shortcutId = item.id;
        canonicalId = sd.targetId;
        try {
          const target = Drive.Files.get(sd.targetId, {
            fields: 'id,name,mimeType,webViewLink,modifiedTime,trashed',
            supportsAllDrives: true,
          });
          if (!target || target.trashed) return;
          if (target.mimeType !== 'application/vnd.google-apps.document') return;

          // Smart naming for multi-account shortcuts:
          // Prefer target's name unless target is untitled and shortcut itself was renamed!
          if (!isUntitledFile_(target.name)) {
            title = target.name;
          } else if (!isUntitledFile_(item.name)) {
            title = item.name;
          } else {
            title = target.name || item.name || '';
          }
          docUrl = target.webViewLink || 'https://docs.google.com/document/d/' + target.id + '/edit';
          modifiedTime = target.modifiedTime || modifiedTime;
        } catch (e) {
          warnings.push(
            'Shortcut target access issue (' + item.name + '): ' + e.message + ' — make sure the file is shared from the secondary account.'
          );
          return;
        }
      }

      // Skip blank / "Untitled" Google Docs!
      if (isUntitledFile_(title)) {
        return;
      }

      // Avoid duplicating if the same file is shortcutted in two places
      if (!docsMap[canonicalId]) {
        docsMap[canonicalId] = {
          fileId: canonicalId,
          shortcutId: shortcutId,
          title: String(title).trim(),
          subject: folder.subject || 'General',
          folderPath: folderPath,
          docUrl: docUrl,
          pageTag: extractPageTag_(title),
          sourceModifiedAt: modifiedTime,
        };
      }
    });
  }

  return {
    docs: Object.keys(docsMap).map((k) => docsMap[k]),
    warnings: warnings,
  };
}

/**
 * Syncs newly discovered docs, title renames, and missing docs against Topics sheet.
 */
function scanOrganizedNotesFolders_(existingTopics, settings, dryRun) {
  const result = {
    organizedFoldersFound: 0,
    eligibleDocsFound: 0,
    newTopics: [],
    renamedTopics: [],
    missingTopics: [],
    warnings: [],
  };

  if (!settings.rootFolderId) {
    result.warnings.push('ROOT_FOLDER_ID is not set. Enter your root Google Drive folder ID in the Settings tab.');
    return result;
  }

  const folders = findOrganizedFoldersUnderRoot_(settings.rootFolderId, settings);
  result.organizedFoldersFound = folders.length;
  if (folders.length === 0) {
    result.warnings.push(
      'No matching "Organized Notes" folder found inside Root Folder. Check your configured folder names.'
    );
    return result;
  }

  const discovery = discoverDocsInFolders_(folders);
  result.eligibleDocsFound = discovery.docs.length;
  Array.prototype.push.apply(result.warnings, discovery.warnings);

  const byFileId = {};
  existingTopics.forEach((t) => {
    byFileId[t.fileId] = t;
  });

  const loadMap = buildDateLoadMap_(existingTopics);
  const today = todayDateKey_();
  const discoveredIds = new Set();
  const nowIso = new Date().toISOString();

  discovery.docs.forEach((doc) => {
    discoveredIds.add(doc.fileId);
    const existing = byFileId[doc.fileId];

    if (!existing) {
      // Compute initial spaced repetition schedule (Step 0 = 1 day by default)
      const calc = computeNextRevision_(0, 2.5, 'initial', settings, today);
      const balancedDueDate = pickBalancedDate_(
        calc.targetDate,
        loadMap,
        settings.dailyMaxRevisions,
        settings.semesterEndDate
      );
      loadMap[balancedDueDate] = (loadMap[balancedDueDate] || 0) + 1;

      const newTopic = {
        fileId: doc.fileId,
        shortcutId: doc.shortcutId,
        title: doc.title,
        subject: doc.subject,
        folderPath: doc.folderPath,
        docUrl: doc.docUrl,
        pageTag: doc.pageTag,
        status: 'Active',
        step: 0,
        easeFactor: 2.5,
        intervalDays: Math.max(1, diffDays_(balancedDueDate, today)),
        nextDueDate: balancedDueDate,
        lastReviewedAt: '',
        totalReviews: 0,
        lastRating: 'initial',
        taskId: '',
        calendarEventId: '',
        sourceModifiedAt: doc.sourceModifiedAt,
        createdAt: nowIso,
        updatedAt: nowIso,
        notes: '',
      };

      if (!dryRun) {
        // Schedule Google Task + Google Calendar Event
        const dayCount = (loadMap[balancedDueDate] || 1) - 1;
        if (settings.syncGoogleTasks) {
          newTopic.taskId = createOrUpdateRevisionTask_(newTopic, settings) || '';
        }
        if (settings.syncCalendarEvents) {
          newTopic.calendarEventId =
            createOrUpdateCalendarEvent_(newTopic, settings, dayCount) || '';
        }
        newTopic._row = writeRowObject_(
          APP_CONSTANTS.SHEET_NAMES.TOPICS,
          SHEET_HEADERS.TOPICS,
          null,
          newTopic
        );
        existingTopics.push(newTopic);
        byFileId[doc.fileId] = newTopic;
      }

      result.newTopics.push({
        fileId: doc.fileId,
        title: doc.title,
        subject: doc.subject,
        nextDueDate: balancedDueDate,
        docUrl: doc.docUrl,
      });
    } else {
      // Existing topic: check rename / path change / restored from Missing
      let changed = false;
      if (existing.title !== doc.title) {
        existing.title = doc.title;
        if (!existing.pageTag && doc.pageTag) existing.pageTag = doc.pageTag;
        changed = true;
        result.renamedTopics.push({ fileId: doc.fileId, title: doc.title });
      }
      if (existing.folderPath !== doc.folderPath || existing.subject !== doc.subject) {
        existing.folderPath = doc.folderPath;
        existing.subject = doc.subject;
        changed = true;
      }
      if (existing.status === 'Missing') {
        existing.status = existing.nextDueDate && existing.nextDueDate <= today ? 'Due' : 'Active';
        changed = true;
      }
      if (doc.sourceModifiedAt && existing.sourceModifiedAt !== doc.sourceModifiedAt) {
        existing.sourceModifiedAt = doc.sourceModifiedAt;
        changed = true;
      }

      if (changed && !dryRun) {
        existing.updatedAt = nowIso;
        if (existing.status !== 'Paused') {
          if (settings.syncGoogleTasks && existing.taskId) {
            createOrUpdateRevisionTask_(existing, settings);
          }
          if (settings.syncCalendarEvents && existing.calendarEventId) {
            createOrUpdateCalendarEvent_(existing, settings, 0);
          }
        }
        writeRowObject_(
          APP_CONSTANTS.SHEET_NAMES.TOPICS,
          SHEET_HEADERS.TOPICS,
          existing._row,
          existing
        );
      }
    }
  });

  // Check for previously tracked files that were trashed/removed from Organized Notes
  existingTopics.forEach((t) => {
    if (t.status === 'Missing' || t.status === 'Paused') return;
    if (!discoveredIds.has(t.fileId)) {
      result.missingTopics.push({ fileId: t.fileId, title: t.title });
      if (!dryRun) {
        t.status = 'Missing';
        t.updatedAt = nowIso;
        writeRowObject_(APP_CONSTANTS.SHEET_NAMES.TOPICS, SHEET_HEADERS.TOPICS, t._row, t);
      }
    }
  });

  return result;
}
