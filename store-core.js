// Pure storage helpers (no DOM, no IndexedDB). Shared by the app and by Node tests.
//
// v1 stored one big record per project: rows + updates + photos + the whole original .xlsx.
// Every single-row save re-wrote all of it. v2 splits the project into separate records:
//   meta      : project settings (name, columns, statuses, ...)            one small record
//   originals : the original .xlsx bytes                                   one record per project
//   rows      : one record per spreadsheet row                             key = projectId|excelRow
//   updates   : one record per edited row (status, note, edits, photos)    key = projectId|excelRow
// Saving one row now writes only that row's update record.
(function (root) {
  'use strict';

  function rowKey(projectId, excelRow) {
    return projectId + '|' + excelRow;
  }

  // Project settings only: no rows, updates or original file.
  function metaOf(proj) {
    const meta = {};
    Object.keys(proj).forEach((k) => {
      if (k !== 'rows' && k !== 'updates' && k !== 'originalBuffer') meta[k] = proj[k];
    });
    return meta;
  }

  // Split a v1-shaped project object into v2 records.
  function splitProject(proj) {
    const meta = metaOf(proj);
    const rows = (proj.rows || []).map((r) => ({
      key: rowKey(proj.id, r.excelRow),
      projectId: proj.id,
      excelRow: r.excelRow,
      values: r.values
    }));
    const updates = Object.keys(proj.updates || {}).map((k) => ({
      key: rowKey(proj.id, k),
      projectId: proj.id,
      excelRow: Number(k),
      data: proj.updates[k]
    }));
    return { meta: meta, original: proj.originalBuffer || null, rows: rows, updates: updates };
  }

  // Rebuild the in-memory project shape used by the UI.
  // The original file is not included unless passed in (it is loaded lazily at export time).
  function assembleProject(meta, original, rowRecords, updateRecords) {
    const rows = rowRecords
      .slice()
      .sort((a, b) => a.excelRow - b.excelRow)
      .map((r) => ({ excelRow: r.excelRow, values: r.values }));
    const updates = {};
    updateRecords.forEach((u) => { updates[u.excelRow] = u.data; });
    const proj = Object.assign({}, meta, { rows: rows, updates: updates });
    if (original) proj.originalBuffer = original;
    return proj;
  }

  // Deterministic JSON: object keys sorted, undefined dropped.
  function canonical(v) {
    if (v === null || typeof v !== 'object') {
      return v === undefined ? 'null' : JSON.stringify(v);
    }
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    return '{' + Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonical(v[k]))
      .join(',') + '}';
  }

  async function sha256Hex(arrayBuffer) {
    const digest = await root.crypto.subtle.digest('SHA-256', arrayBuffer);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Compare a source project (v1 shape, with originalBuffer) with what was read back from v2.
  // stored = { project: <assembled without original>, original: ArrayBuffer|null }
  // Returns { ok, problems, counts }. Any mismatch means the migrated copy must not be trusted.
  async function verifyRoundTrip(source, stored) {
    const problems = [];
    const srcMeta = metaOf(source);
    const storedMeta = metaOf(stored.project);
    if (canonical(srcMeta) !== canonical(storedMeta)) problems.push('meta differs');

    const srcRows = (source.rows || []).slice().sort((a, b) => a.excelRow - b.excelRow);
    if (srcRows.length !== stored.project.rows.length) {
      problems.push('row count ' + srcRows.length + ' != ' + stored.project.rows.length);
    } else if (canonical(srcRows) !== canonical(stored.project.rows)) {
      problems.push('row content differs');
    }

    const srcUpdates = source.updates || {};
    const srcUpdateCount = Object.keys(srcUpdates).length;
    const storedUpdateCount = Object.keys(stored.project.updates).length;
    if (srcUpdateCount !== storedUpdateCount) {
      problems.push('update count ' + srcUpdateCount + ' != ' + storedUpdateCount);
    } else if (canonical(srcUpdates) !== canonical(stored.project.updates)) {
      problems.push('update content differs');
    }

    let photoCount = 0;
    Object.values(srcUpdates).forEach((u) => { photoCount += (u.photos || []).length; });

    const srcOriginal = source.originalBuffer || null;
    const srcBytes = srcOriginal ? srcOriginal.byteLength : 0;
    const storedBytes = stored.original ? stored.original.byteLength : 0;
    if (srcBytes !== storedBytes) {
      problems.push('original size ' + srcBytes + ' != ' + storedBytes);
    } else if (srcOriginal) {
      const a = await sha256Hex(srcOriginal);
      const b = await sha256Hex(stored.original);
      if (a !== b) problems.push('original file hash differs');
    }

    return {
      ok: problems.length === 0,
      problems: problems,
      counts: { rows: srcRows.length, updates: srcUpdateCount, photos: photoCount, originalBytes: srcBytes }
    };
  }

  const api = {
    rowKey: rowKey,
    metaOf: metaOf,
    splitProject: splitProject,
    assembleProject: assembleProject,
    canonical: canonical,
    sha256Hex: sha256Hex,
    verifyRoundTrip: verifyRoundTrip
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StoreCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
