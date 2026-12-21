// IndexedDB layer (browser only). Uses window.StoreCore for splitting and verification.
//
// Database: same name as v1 ("FieldVerificationDB_v1"), upgraded from version 1 to 2.
// The v1 store "projects" is never written to or deleted by the app. It stays as a
// read-only backup until the user removes it, so a failed migration cannot lose data.
(function (root) {
  'use strict';
  const Core = root.StoreCore;

  const DB_NAME = 'FieldVerificationDB_v1';
  const DB_VERSION = 2;
  const S = {
    LEGACY: 'projects',   // v1 single-record store (backup, read-only after migration)
    META: 'meta',
    ORIGINALS: 'originals',
    ROWS: 'rows',
    UPDATES: 'updates',
    SYSTEM: 'system'      // migration log: one record per legacy project
  };

  let db = null;

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
    });
  }

  function open() {
    if (db) return Promise.resolve(db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(S.LEGACY)) d.createObjectStore(S.LEGACY, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(S.META)) d.createObjectStore(S.META, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(S.ORIGINALS)) d.createObjectStore(S.ORIGINALS, { keyPath: 'projectId' });
        if (!d.objectStoreNames.contains(S.ROWS)) {
          d.createObjectStore(S.ROWS, { keyPath: 'key' }).createIndex('byProject', 'projectId');
        }
        if (!d.objectStoreNames.contains(S.UPDATES)) {
          d.createObjectStore(S.UPDATES, { keyPath: 'key' }).createIndex('byProject', 'projectId');
        }
        if (!d.objectStoreNames.contains(S.SYSTEM)) d.createObjectStore(S.SYSTEM, { keyPath: 'k' });
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('قاعدة البيانات مفتوحة في تبويب آخر. أغلقه ثم أعد تحميل الصفحة.'));
    });
  }

  // Load every project with its rows and updates (original file is NOT loaded).
  async function loadAllProjects() {
    const d = await open();
    const tx = d.transaction([S.META, S.ROWS, S.UPDATES], 'readonly');
    const [metas, rows, updates] = await Promise.all([
      reqToPromise(tx.objectStore(S.META).getAll()),
      reqToPromise(tx.objectStore(S.ROWS).getAll()),
      reqToPromise(tx.objectStore(S.UPDATES).getAll())
    ]);
    const rowsBy = new Map();
    rows.forEach((r) => {
      if (!rowsBy.has(r.projectId)) rowsBy.set(r.projectId, []);
      rowsBy.get(r.projectId).push(r);
    });
    const updBy = new Map();
    updates.forEach((u) => {
      if (!updBy.has(u.projectId)) updBy.set(u.projectId, []);
      updBy.get(u.projectId).push(u);
    });
    return metas.map((m) => Core.assembleProject(m, null, rowsBy.get(m.id) || [], updBy.get(m.id) || []));
  }

  // Write a complete new project in one atomic transaction.
  async function createProject(proj) {
    const d = await open();
    const parts = Core.splitProject(proj);
    const tx = d.transaction([S.META, S.ORIGINALS, S.ROWS, S.UPDATES], 'readwrite');
    tx.objectStore(S.META).put(parts.meta);
    if (parts.original) tx.objectStore(S.ORIGINALS).put({ projectId: proj.id, buffer: parts.original });
    const rowSt = tx.objectStore(S.ROWS);
    parts.rows.forEach((r) => rowSt.put(r));
    const updSt = tx.objectStore(S.UPDATES);
    parts.updates.forEach((u) => updSt.put(u));
    await txDone(tx);
  }

  // Save project settings (name, statuses, columns, employee name ...) only.
  async function saveMeta(proj) {
    const d = await open();
    const tx = d.transaction(S.META, 'readwrite');
    tx.objectStore(S.META).put(Core.metaOf(proj));
    await txDone(tx);
  }

  // Save one row's update. Pass null to remove it. Touches only that one record.
  async function saveUpdate(projectId, excelRow, data) {
    const d = await open();
    const key = Core.rowKey(projectId, excelRow);
    const tx = d.transaction(S.UPDATES, 'readwrite');
    const st = tx.objectStore(S.UPDATES);
    if (data === null || data === undefined) st.delete(key);
    else st.put({ key: key, projectId: projectId, excelRow: Number(excelRow), data: data });
    await txDone(tx);
  }

  async function getOriginal(projectId) {
    const d = await open();
    const rec = await reqToPromise(d.transaction(S.ORIGINALS, 'readonly').objectStore(S.ORIGINALS).get(projectId));
    return rec ? rec.buffer : null;
  }

  async function loadProjectById(projectId) {
    const d = await open();
    const tx = d.transaction([S.META, S.ROWS, S.UPDATES, S.ORIGINALS], 'readonly');
    const [meta, rows, updates, orig] = await Promise.all([
      reqToPromise(tx.objectStore(S.META).get(projectId)),
      reqToPromise(tx.objectStore(S.ROWS).index('byProject').getAll(projectId)),
      reqToPromise(tx.objectStore(S.UPDATES).index('byProject').getAll(projectId)),
      reqToPromise(tx.objectStore(S.ORIGINALS).get(projectId))
    ]);
    if (!meta) return null;
    return {
      project: Core.assembleProject(meta, null, rows, updates),
      original: orig ? orig.buffer : null
    };
  }

  async function deleteProject(projectId) {
    const d = await open();
    const readTx = d.transaction([S.ROWS, S.UPDATES], 'readonly');
    const [rowKeys, updKeys] = await Promise.all([
      reqToPromise(readTx.objectStore(S.ROWS).index('byProject').getAllKeys(projectId)),
      reqToPromise(readTx.objectStore(S.UPDATES).index('byProject').getAllKeys(projectId))
    ]);
    const tx = d.transaction([S.META, S.ORIGINALS, S.ROWS, S.UPDATES], 'readwrite');
    tx.objectStore(S.META).delete(projectId);
    tx.objectStore(S.ORIGINALS).delete(projectId);
    rowKeys.forEach((k) => tx.objectStore(S.ROWS).delete(k));
    updKeys.forEach((k) => tx.objectStore(S.UPDATES).delete(k));
    await txDone(tx);
  }

  // Full wipe, requested by the user. Clears the legacy backup as well.
  async function clearAll() {
    const d = await open();
    const tx = d.transaction([S.LEGACY, S.META, S.ORIGINALS, S.ROWS, S.UPDATES, S.SYSTEM], 'readwrite');
    [S.LEGACY, S.META, S.ORIGINALS, S.ROWS, S.UPDATES, S.SYSTEM].forEach((n) => tx.objectStore(n).clear());
    await txDone(tx);
  }

  async function loadLegacyProjects() {
    const d = await open();
    return reqToPromise(d.transaction(S.LEGACY, 'readonly').objectStore(S.LEGACY).getAll());
  }

  async function getSystemRecord(k) {
    const d = await open();
    return reqToPromise(d.transaction(S.SYSTEM, 'readonly').objectStore(S.SYSTEM).get(k));
  }

  async function putSystemRecord(rec) {
    const d = await open();
    const tx = d.transaction(S.SYSTEM, 'readwrite');
    tx.objectStore(S.SYSTEM).put(rec);
    await txDone(tx);
  }

  // Copy each v1 project into v2, read it back, and compare everything with the original.
  // A project is copied only if it has no "verified" record yet, so a project the user
  // deletes later is never resurrected from the legacy store.
  // On a failed check the new copy is removed; the legacy record is never touched.
  async function migrateLegacy() {
    const legacy = await loadLegacyProjects();
    const report = { total: legacy.length, migrated: 0, alreadyDone: 0, failed: [] };

    for (const src of legacy) {
      const marker = await getSystemRecord('migrated:' + src.id);
      if (marker && marker.status === 'verified') { report.alreadyDone++; continue; }
      try {
        await createProject(src);
        const stored = await loadProjectById(src.id);
        if (!stored) throw new Error('copy not found after write');
        const check = await Core.verifyRoundTrip(src, stored);
        if (!check.ok) {
          await deleteProject(src.id);
          await putSystemRecord({ k: 'migrated:' + src.id, status: 'failed', at: Date.now(), problems: check.problems });
          report.failed.push({ id: src.id, name: src.name, problems: check.problems });
          continue;
        }
        await putSystemRecord({ k: 'migrated:' + src.id, status: 'verified', at: Date.now(), counts: check.counts });
        report.migrated++;
      } catch (err) {
        try { await deleteProject(src.id); } catch (_) { /* nothing more we can do safely */ }
        const msg = String((err && err.message) || err);
        await putSystemRecord({ k: 'migrated:' + src.id, status: 'failed', at: Date.now(), problems: [msg] }).catch(() => {});
        report.failed.push({ id: src.id, name: src.name, problems: [msg] });
      }
    }
    return report;
  }

  root.StoreIDB = {
    open: open,
    loadAllProjects: loadAllProjects,
    createProject: createProject,
    saveMeta: saveMeta,
    saveUpdate: saveUpdate,
    getOriginal: getOriginal,
    deleteProject: deleteProject,
    clearAll: clearAll,
    loadLegacyProjects: loadLegacyProjects,
    migrateLegacy: migrateLegacy
  };
})(window);
