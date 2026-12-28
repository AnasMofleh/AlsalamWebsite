/**
 * Bank statistics for the admin portal (/admin/bank.html) + admin settings.
 *
 * The admin page reads Swedbank statement exports (Excel or CSV) in the
 * browser and sends each one here as clean rows. Rows are stored in a Google
 * Sheet ("Alsalam — Banktransaktioner", folder bank/ in the admin Drive
 * folder, ID in the script property BANK_SHEET_ID):
 *
 *   Transaktioner   one row per transaction, sorted by account, date, order
 *   Konton          account number → name (Skola, Waqf, Drift …)
 *   Uppladdningar   every import: account, period, rows, replaced rows, file
 *   Kategoriregler  ordered rules that sort transactions into categories
 *
 * OVERLAPPING FILES: an import replaces, for its account, every stored
 * transaction booked inside the file's period (from the file header, widened
 * to cover the rows it holds), so the file uploaded last wins for the days it
 * covers. A day is therefore always filled from exactly one file.
 *
 * Statistics are computed from the sheet and cached as a JSON file in the
 * same Drive folder; any import, rule change or account rename makes the next
 * request recompute them.
 *
 * Actions (POST, every one needs the admin password):
 *   bank-meta      accounts + recent uploads + link to the sheet
 *   bank-import    store one statement (meta + rows [+ original file])
 *   bank-stats     aggregated statistics (refresh=1 forces a recompute)
 *   bank-accounts  rename accounts            accounts=[{id,name}]
 *   bank-rules     replace the category rules rules=[[pattern,dir,category]]
 *   get-config / save-config   admin settings (link to the Looker report)
 *
 * FIRST TIME: this file uses Google Sheets, a new permission for the project.
 * After the deploy, open the project in the Apps Script editor, pick the
 * function setupBank and press Run once, then accept. Until then the web app
 * answers every request (receipts and certificates too) with an
 * authorization error.
 */

const BANK = {
  ROOT_FOLDER_ID: '1M2tBkJvvyZ1zol4d9TZIjXMYezlpsi8a',
  SHEET_TITLE: 'Alsalam — Banktransaktioner',
  TX: 'Transaktioner',
  ACCOUNTS: 'Konton',
  UPLOADS: 'Uppladdningar',
  RULES: 'Kategoriregler',
  TX_HEADERS: ['Konto', 'Bokföringsdag', 'Transaktionsdag', 'Valutadag', 'Typ', 'Referens',
               'Belopp', 'Saldo', 'Ordning', 'Uppladdning'],
  ACCOUNT_HEADERS: ['Kontonummer', 'Namn', 'Clearing', 'Produkt', 'Tillagd'],
  UPLOAD_HEADERS: ['Id', 'Tid', 'Konto', 'Period från', 'Period till', 'Ersatt från', 'Ersatt till',
                   'Rader', 'Ersatta rader', 'Filnamn', 'Export skapad', 'Fil i Drive'],
  RULE_HEADERS: ['Mönster', 'Riktning', 'Kategori'],
  MAX_ROWS_PER_FILE: 60000,
  TOP_MONTH: 15,
  TOP_YEAR: 40
};

// Seed rules. Pattern: words separated by | ; a word matches anywhere in
// "type reference" (so "försäkring" also finds Länsförsäkringar), ^word only
// at the very start. Direction: in (money in), ut (money out) or empty (both).
// The first matching rule wins; transactions no rule matches land in
// "Övriga intäkter / Övriga kostnader" and are listed as uncategorized on the
// admin page, where new rules can be added.
const BANK_DEFAULT_RULES = [
  ['^swish', 'in', 'Swish'],
  ['^bankgiro|^bank giro', 'in', 'Bankgiro'],
  ['^autogiro', 'in', 'Autogiro (medlemmar)'],
  ['^insättning', 'in', 'Insättningar'],
  ['^kortköp', 'in', 'Återbetalningar'],
  ['förenade islamis|fifs', '', 'FIFS'],
  ['banktjänster|nets sweden|^autogiro nets', 'ut', 'Bank & betaltjänster'],
  ['försäkring|^autogiro lf', 'ut', 'Försäkringar'],
  ['telia|hi3g|tele2|telenor|comviq|bahnhof', 'ut', 'Telefon & internet'],
  ['fordonsskatt|trängselskatt|infrastrukturavg|easypark|circle k|preem|^kortköp/uttag ingo|' +
   '^kortköp/uttag st1|okq8|molslinjen|öresundsbro|oeresundsbro|storebaelt|forsea|sj app|' +
   'københavns luft|mytrip', 'ut', 'Fordon & resor'],
  ['ica kvantum|ica maxi|ica nära|ica supermarket|willys|coop|lidl|hemköp|gross|aldo supermarket|' +
   'livs|mejeri|bait almouni|direkten|pressbyr', 'ut', 'Mat & förbrukning'],
  ['grill|falafel|restaurang|pizz|radisson|motell|hotel|hmshost', 'ut', 'Restaurang & logi'],
  ['biltema|jula sverige|ikea|jysk|^kortköp/uttag power|elgiganten|kjell & co|kontorsgiganten|' +
   'teknikdelar|anylamp|megashop|dollarstore|swesafe|bauhaus|byggmax|clas ohlson|postnord', 'ut', 'Inköp & material'],
  ['google|godaddy|microsoft|adobe|fakturan.nu|adexanordic|loopia', 'ut', 'IT & programvara'],
  ['intrum|coeo|visma amili|inkasso|kronofogden', 'ut', 'Inkasso'],
  ['polismyndigheten|helsingborgs sta|skatteverket|transportstyrelsen|bolagsverket', 'ut', 'Myndigheter & kommun'],
  ['nordic media|tryck|reklam', 'ut', 'Marknadsföring']
];

const BANK_OTHER_IN = 'Övriga intäkter';
const BANK_OTHER_OUT = 'Övriga kostnader';

// ── Entry points (called from doPost in Code.gs) ──────────────

function handleBank(e, action) {
  if (!isAdminRequest_(e)) {
    return jsonResponse({ success: false, error: 'Fel lösenord. Logga in på nytt i /admin/.' });
  }
  if (action === 'bank-meta') return jsonResponse(bankMeta_());
  if (action === 'bank-import') return jsonResponse(bankImport_(e));
  if (action === 'bank-stats') return jsonResponse(bankStats_(e.parameter.refresh === '1'));
  if (action === 'bank-accounts') return jsonResponse(bankSaveAccounts_(e));
  if (action === 'bank-rules') return jsonResponse(bankSaveRules_(e));
  return jsonResponse({ success: false, error: 'Unknown action: ' + action });
}

function handleConfig(e, action) {
  if (!isAdminRequest_(e)) {
    return jsonResponse({ success: false, error: 'Fel lösenord. Logga in på nytt i /admin/.' });
  }
  const props = PropertiesService.getScriptProperties();
  if (action === 'save-config') {
    const raw = String(e.parameter.lookerUrl || '').trim();
    if (!raw) {
      props.deleteProperty('LOOKER_REPORT_URL');
    } else {
      const url = canonicalLookerUrl_(raw);
      if (!url) {
        return jsonResponse({ success: false, error: 'Det där ser inte ut som en länk till en Looker Studio-rapport.' });
      }
      props.setProperty('LOOKER_REPORT_URL', url);
    }
  }
  return jsonResponse({ success: true, lookerUrl: props.getProperty('LOOKER_REPORT_URL') || '' });
}

/** Run once from the Apps Script editor: approves the Sheets permission and creates the sheet. */
function setupBank() {
  const ss = bankSpreadsheet_(true);
  Logger.log('Bankarket: ' + ss.getUrl());
}

function isAdminRequest_(e) {
  const password = String(e.parameter.password || '').trim();
  const adminPassword = PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD');
  return !!adminPassword && password === adminPassword;
}

/** Looker Studio report link → https://lookerstudio.google.com/reporting/<id>[/page/<page>], or '' */
function canonicalLookerUrl_(raw) {
  const m = /^https:\/\/(?:lookerstudio|datastudio)\.google\.com\/(?:u\/\d+\/)?(?:embed\/)?reporting\/([\w-]{10,})(?:\/page\/([\w-]+))?/i.exec(raw);
  if (!m) return '';
  return 'https://lookerstudio.google.com/reporting/' + m[1] + (m[2] ? '/page/' + m[2] : '');
}

// ── Sheet setup ───────────────────────────────────────────────

function bankFolder_() {
  return getOrCreateFolder(DriveApp.getFolderById(BANK.ROOT_FOLDER_ID), 'bank');
}

function bankSpreadsheet_(create) {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('BANK_SHEET_ID');
  if (id) {
    // Never silently make a new sheet when the old one can't be opened: the data would look lost.
    try {
      return SpreadsheetApp.openById(id);
    } catch (err) {
      throw new Error('Bankarket (BANK_SHEET_ID) kunde inte öppnas: ' + err.message);
    }
  }
  if (!create) return null;

  const ss = SpreadsheetApp.create(BANK.SHEET_TITLE);
  DriveApp.getFileById(ss.getId()).moveTo(bankFolder_());

  const tx = ss.getSheets()[0].setName(BANK.TX);
  setupSheet_(tx, BANK.TX_HEADERS);
  // Text columns stay text: dates as yyyy-mm-dd, references with leading zeros
  tx.getRange('A:F').setNumberFormat('@');
  tx.getRange('J:J').setNumberFormat('@');
  tx.getRange('G:H').setNumberFormat('#,##0.00');

  setupSheet_(ss.insertSheet(BANK.ACCOUNTS), BANK.ACCOUNT_HEADERS).getRange('A:A').setNumberFormat('@');
  const up = setupSheet_(ss.insertSheet(BANK.UPLOADS), BANK.UPLOAD_HEADERS);
  up.getRange('C:G').setNumberFormat('@');
  const rules = setupSheet_(ss.insertSheet(BANK.RULES), BANK.RULE_HEADERS);
  rules.getRange(2, 1, BANK_DEFAULT_RULES.length, 3).setValues(BANK_DEFAULT_RULES);

  props.setProperty('BANK_SHEET_ID', ss.getId());
  return ss;
}

function setupSheet_(sheet, headers) {
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  return sheet;
}

function bankSheet_(ss, name) {
  const sheet = ss.getSheetByName(name);
  if (!sheet) throw new Error('Fliken "' + name + '" saknas i bankarket.');
  return sheet;
}

function bumpBankVersion_() {
  PropertiesService.getScriptProperties().setProperty('BANK_DATA_VERSION', String(Date.now()));
}

// ── Action: bank-meta ─────────────────────────────────────────

function bankMeta_() {
  const ss = bankSpreadsheet_(false);
  if (!ss) return { success: true, accounts: [], uploads: [], sheetUrl: '' };
  return {
    success: true,
    accounts: readAccounts_(ss),
    uploads: readUploads_(ss).slice(-20).reverse(),
    sheetUrl: ss.getUrl()
  };
}

// ── Action: bank-import ───────────────────────────────────────

function bankImport_(e) {
  let meta, rows;
  try {
    meta = JSON.parse(e.parameter.meta || '{}');
    rows = JSON.parse(e.parameter.rows || '[]');
  } catch (err) {
    return { success: false, error: 'Ogiltig data från sidan.' };
  }

  const account = String(meta.account || '').replace(/\D/g, '');
  if (account.length < 5 || account.length > 20) {
    return { success: false, error: 'Kontonumret saknas i filen.' };
  }
  if (!Array.isArray(rows) || rows.length > BANK.MAX_ROWS_PER_FILE) {
    return { success: false, error: 'För många rader i en fil (max ' + BANK.MAX_ROWS_PER_FILE + ').' };
  }

  // Validate rows: [booked, trans, value, type, ref, amount, balance]
  let minBooked = '', maxBooked = '';
  const clean = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!Array.isArray(r) || !isIsoDate_(r[0]) || typeof r[5] !== 'number' || !isFinite(r[5])) {
      return { success: false, error: 'Rad ' + (i + 1) + ' i filen kunde inte läsas.' };
    }
    if (!minBooked || r[0] < minBooked) minBooked = r[0];
    if (!maxBooked || r[0] > maxBooked) maxBooked = r[0];
    clean.push([
      r[0],
      isIsoDate_(r[1]) ? r[1] : '',
      isIsoDate_(r[2]) ? r[2] : '',
      cellText_(r[3]),
      cellText_(r[4]),
      Math.round(r[5] * 100) / 100,
      (typeof r[6] === 'number' && isFinite(r[6])) ? Math.round(r[6] * 100) / 100 : '',
      i + 1
    ]);
  }

  const periodStart = isIsoDate_(meta.periodStart) ? meta.periodStart : minBooked;
  const periodEnd = isIsoDate_(meta.periodEnd) ? meta.periodEnd : maxBooked;
  if (!periodStart || !periodEnd || periodStart > periodEnd) {
    return { success: false, error: 'Filen saknar period och transaktioner.' };
  }
  // Pending payments can be booked after the period end: widen the window so they replace too
  const winStart = minBooked && minBooked < periodStart ? minBooked : periodStart;
  const winEnd = maxBooked && maxBooked > periodEnd ? maxBooked : periodEnd;

  // Archive the original file first (outside the lock); a failure is only a warning
  let fileUrl = '', driveWarning = '';
  const fileB64 = String(e.parameter.file || '').replace(/^data:[^,]*,/, '');
  if (fileB64) {
    try {
      const bytes = Utilities.base64Decode(fileB64);
      if (bytes.length > 20 * 1024 * 1024) throw new Error('filen är för stor');
      const safe = String(meta.filename || 'kontoutdrag').replace(/[^a-zA-Z0-9åäöÅÄÖ_.\- ]/g, '').substring(0, 80);
      const name = periodStart + '_' + periodEnd + '_' + account.slice(-4) + '_' + safe;
      const folder = getOrCreateFolder(getOrCreateFolder(bankFolder_(), 'kontoutdrag'), periodEnd.slice(0, 4));
      const file = folder.createFile(Utilities.newBlob(bytes, String(e.parameter.mime || 'application/octet-stream'), name));
      file.setDescription('Konto …' + account.slice(-4) + ', ' + periodStart + ' – ' + periodEnd +
        ', export skapad ' + (meta.created || 'okänt') + ', uppladdad ' + new Date().toISOString());
      fileUrl = file.getUrl();
    } catch (err) {
      driveWarning = 'Originalfilen kunde inte sparas i Drive: ' + err.message;
    }
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    return { success: false, error: 'En annan uppladdning pågår. Försök igen om en stund.' };
  }
  try {
    const ss = bankSpreadsheet_(true);

    // Account: known, or new with the name the admin gave
    const accSheet = bankSheet_(ss, BANK.ACCOUNTS);
    const accounts = readAccounts_(ss);
    const known = accounts.some(function (a) { return a.id === account; });
    const givenName = String(meta.accountName || '').trim().substring(0, 40);
    if (!known) {
      if (!givenName) return { success: false, needName: true, error: 'Nytt konto: ge det ett namn först.' };
      accSheet.appendRow([account, givenName, String(meta.clearing || '').replace(/[^\d-]/g, ''),
        cellText_(meta.product), today_()]);
    }

    // Remove the stored rows of this account inside the window
    const tx = bankSheet_(ss, BANK.TX);
    let last = tx.getLastRow();
    let replaced = 0;
    if (last > 1) {
      const keys = tx.getRange(2, 1, last - 1, 2).getValues();
      const hit = [];
      for (let i = 0; i < keys.length; i++) {
        const d = toIso_(keys[i][1]);
        if (String(keys[i][0]) === account && d >= winStart && d <= winEnd) hit.push(i);
      }
      replaced = hit.length;
      // Delete contiguous runs from the bottom up (the sheet is sorted, so usually one run)
      let end = hit.length - 1;
      while (end >= 0) {
        let start = end;
        while (start > 0 && hit[start - 1] === hit[start] - 1) start--;
        tx.deleteRows(hit[start] + 2, end - start + 1);
        end = start - 1;
      }
    }

    // Append the new rows, then keep the sheet sorted by account, booked date, order
    const uploadId = 'U' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss') +
      '-' + Math.random().toString(36).slice(2, 5);
    if (clean.length) {
      const out = clean.map(function (r) { return [account].concat(r, [uploadId]); });
      const startRow = tx.getLastRow() + 1;
      const needed = startRow + out.length - 1 - tx.getMaxRows();
      if (needed > 0) tx.insertRowsAfter(tx.getMaxRows(), needed);
      tx.getRange(startRow, 1, out.length, 6).setNumberFormat('@');
      tx.getRange(startRow, 10, out.length, 1).setNumberFormat('@');
      tx.getRange(startRow, 1, out.length, BANK.TX_HEADERS.length).setValues(out);
      last = tx.getLastRow();
      tx.getRange(2, 1, last - 1, BANK.TX_HEADERS.length)
        .sort([{ column: 1, ascending: true }, { column: 2, ascending: true }, { column: 9, ascending: true }]);
    }

    bankSheet_(ss, BANK.UPLOADS).appendRow([
      uploadId, new Date(), account, periodStart, periodEnd, winStart, winEnd,
      clean.length, replaced, cellText_(meta.filename), cellText_(meta.created), fileUrl
    ]);
    bumpBankVersion_();

    return {
      success: true,
      uploadId: uploadId,
      account: account,
      periodStart: periodStart,
      periodEnd: periodEnd,
      windowStart: winStart,
      windowEnd: winEnd,
      inserted: clean.length,
      replaced: replaced,
      fileUrl: fileUrl,
      driveWarning: driveWarning
    };
  } finally {
    lock.releaseLock();
  }
}

// ── Action: bank-accounts / bank-rules ────────────────────────

function bankSaveAccounts_(e) {
  let list;
  try { list = JSON.parse(e.parameter.accounts || '[]'); } catch (err) { list = null; }
  if (!Array.isArray(list)) return { success: false, error: 'Ogiltig data.' };
  const ss = bankSpreadsheet_(false);
  if (!ss) return { success: false, error: 'Inga konton än.' };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { success: false, error: 'Försök igen om en stund.' };
  try {
    const sheet = bankSheet_(ss, BANK.ACCOUNTS);
    const last = sheet.getLastRow();
    if (last < 2) return { success: true, accounts: [] };
    const ids = sheet.getRange(2, 1, last - 1, 1).getValues();
    list.forEach(function (a) {
      const name = String(a && a.name || '').trim().substring(0, 40);
      if (!name) return;
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === String(a.id)) sheet.getRange(i + 2, 2).setValue(cellText_(name));
      }
    });
    bumpBankVersion_();
    return { success: true, accounts: readAccounts_(ss) };
  } finally {
    lock.releaseLock();
  }
}

function bankSaveRules_(e) {
  let list;
  try { list = JSON.parse(e.parameter.rules || '[]'); } catch (err) { list = null; }
  if (!Array.isArray(list) || list.length > 500) return { success: false, error: 'Ogiltiga regler.' };
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i] || [];
    const pattern = String(r[0] || '').trim().substring(0, 500);
    const dir = String(r[1] || '').trim().toLowerCase();
    const cat = String(r[2] || '').trim().substring(0, 60);
    if (!pattern || !cat) continue;
    rows.push([cellText_(pattern), dir === 'in' || dir === 'ut' ? dir : '', cellText_(cat)]);
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { success: false, error: 'Försök igen om en stund.' };
  try {
    const ss = bankSpreadsheet_(true);
    const sheet = bankSheet_(ss, BANK.RULES);
    const last = sheet.getLastRow();
    if (last > 1) sheet.getRange(2, 1, last - 1, 3).clearContent();
    if (rows.length) sheet.getRange(2, 1, rows.length, 3).setValues(rows);
    bumpBankVersion_();
    return { success: true, rules: readRules_(ss) };
  } finally {
    lock.releaseLock();
  }
}

// ── Action: bank-stats ────────────────────────────────────────

function bankStats_(forceRefresh) {
  const ss = bankSpreadsheet_(false);
  if (!ss) return { success: true, empty: true, accounts: [], rules: BANK_DEFAULT_RULES };
  const props = PropertiesService.getScriptProperties();
  const version = props.getProperty('BANK_DATA_VERSION') || '0';
  const cacheId = props.getProperty('BANK_STATS_FILE_ID');

  if (cacheId && !forceRefresh) {
    try {
      const cached = JSON.parse(DriveApp.getFileById(cacheId).getBlob().getDataAsString());
      if (cached.version === version) return cached;
    } catch (err) { /* recompute */ }
  }

  const stats = computeBankStats_(ss);
  stats.version = version;
  stats.success = true;
  const json = JSON.stringify(stats);
  try {
    if (cacheId) {
      DriveApp.getFileById(cacheId).setContent(json);
    } else {
      const f = bankFolder_().createFile('bankstatistik-cache.json', json, 'application/json');
      props.setProperty('BANK_STATS_FILE_ID', f.getId());
    }
  } catch (err) {
    // A broken cache file must not block the statistics: make a new one next time
    props.deleteProperty('BANK_STATS_FILE_ID');
  }
  return stats;
}

function computeBankStats_(ss) {
  const accounts = readAccounts_(ss);
  const rules = readRules_(ss);
  const compiled = compileRules_(rules);
  const uploads = readUploads_(ss);

  const tx = bankSheet_(ss, BANK.TX);
  const last = tx.getLastRow();
  const values = last > 1 ? tx.getRange(2, 1, last - 1, 9).getValues() : [];

  const months = {};   // acc → ym → [in, out, nIn, nOut]
  const cats = {};     // acc → ym → { in: {cat: [sum, n]}, ut: {...} }
  const cpM = {};      // acc → ym → { in: {key: [name, sum, n]}, ut: {...} }
  const cpY = {};      // acc → yyyy → same
  const balDay = {};   // acc → date → [order, balance]
  const unc = {};      // dir|key → [dir, name, sum, n, example type]
  const seen = {};     // acc → {first, last, rows}

  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    const acc = String(r[0]);
    const booked = toIso_(r[1]);
    if (!acc || !booked) continue;
    const amount = Number(r[6]) || 0;
    const type = String(r[4] || '');
    const ref = String(r[5] || '');
    const ym = booked.slice(0, 7);
    const yyyy = booked.slice(0, 4);
    const dir = amount >= 0 ? 'in' : 'ut';

    const s = seen[acc] || (seen[acc] = { first: booked, last: booked, rows: 0 });
    if (booked < s.first) s.first = booked;
    if (booked > s.last) s.last = booked;
    s.rows++;

    const m = obj_(months, acc);
    const mv = m[ym] || (m[ym] = [0, 0, 0, 0]);
    if (dir === 'in') { mv[0] += amount; mv[2]++; } else { mv[1] += amount; mv[3]++; }

    const match = categorize_(compiled, type, ref, dir);
    const c = obj_(obj_(cats, acc), ym);
    const cd = c[dir] || (c[dir] = {});
    const cv = cd[match.cat] || (cd[match.cat] = [0, 0]);
    cv[0] += amount; cv[1]++;

    const cp = counterparty_(type, ref);
    addCp_(obj_(obj_(cpM, acc), ym), dir, cp, amount);
    addCp_(obj_(obj_(cpY, acc), yyyy), dir, cp, amount);

    if (!match.matched) {
      const k = dir + '|' + cp.key;
      const u = unc[k] || (unc[k] = [dir, cp.name, 0, 0, type.replace(/\s*\+?\d[\d\s]*$/, '')]);
      u[2] += amount; u[3]++;
    }

    if (r[7] !== '' && r[7] !== null) {
      const b = obj_(balDay, acc);
      const order = Number(r[8]) || 0;
      if (!b[booked] || order >= b[booked][0]) b[booked] = [order, Number(r[7])];
    }
  }

  // Round sums, keep the biggest counterparties only
  Object.keys(months).forEach(function (acc) {
    Object.keys(months[acc]).forEach(function (ym) {
      const v = months[acc][ym]; v[0] = round2_(v[0]); v[1] = round2_(v[1]);
    });
  });
  Object.keys(cats).forEach(function (acc) {
    Object.keys(cats[acc]).forEach(function (ym) {
      ['in', 'ut'].forEach(function (d) {
        const o = cats[acc][ym][d]; if (!o) return;
        Object.keys(o).forEach(function (k) { o[k][0] = round2_(o[k][0]); });
      });
    });
  });
  const trimCp = function (tree, top) {
    Object.keys(tree).forEach(function (acc) {
      Object.keys(tree[acc]).forEach(function (p) {
        ['in', 'ut'].forEach(function (d) {
          const o = tree[acc][p][d] || {};
          tree[acc][p][d] = Object.keys(o).map(function (k) { return [o[k][0], round2_(o[k][1]), o[k][2]]; })
            .sort(function (a, b) { return Math.abs(b[1]) - Math.abs(a[1]); })
            .slice(0, top);
        });
      });
    });
  };
  trimCp(cpM, BANK.TOP_MONTH);
  trimCp(cpY, BANK.TOP_YEAR);

  const balance = {};
  Object.keys(balDay).forEach(function (acc) {
    balance[acc] = Object.keys(balDay[acc]).sort().map(function (d) { return [d, round2_(balDay[acc][d][1])]; });
  });

  // Accounts: the Konton sheet plus any account only seen in the data
  const accList = accounts.slice();
  Object.keys(seen).forEach(function (id) {
    if (!accList.some(function (a) { return a.id === id; })) {
      accList.push({ id: id, name: '…' + id.slice(-4), clearing: '', product: '' });
    }
  });
  accList.forEach(function (a) {
    const s = seen[a.id] || {};
    a.first = s.first || '';
    a.last = s.last || '';
    a.rows = s.rows || 0;
    a.coverage = coverage_(uploads.filter(function (u) { return u.account === a.id; }));
  });

  const uncategorized = Object.keys(unc).map(function (k) {
    const u = unc[k]; return { dir: u[0], name: u[1], sum: round2_(u[2]), n: u[3], type: u[4] };
  }).sort(function (a, b) { return Math.abs(b.sum) - Math.abs(a.sum); }).slice(0, 40);

  return {
    generated: new Date().toISOString(),
    accounts: accList,
    months: months,
    cats: cats,
    cpMonth: cpM,
    cpYear: cpY,
    balance: balance,
    uncategorized: uncategorized,
    rules: rules,
    uploads: uploads.slice(-30).reverse(),
    sheetUrl: ss.getUrl()
  };
}

// ── Categories and counterparties ─────────────────────────────

function compileRules_(rules) {
  const esc = function (s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  return rules.map(function (r) {
    const alts = String(r[0]).split('|').map(function (a) { return a.trim().toLowerCase(); }).filter(String);
    if (!alts.length) return null;
    const src = alts.map(function (a) {
      return a.charAt(0) === '^' ? '^' + esc(a.slice(1).trim()) : esc(a);
    }).join('|');
    return { re: new RegExp(src), dir: r[1], cat: r[2] };
  }).filter(Boolean);
}

function categorize_(compiled, type, ref, dir) {
  const text = (type + ' ' + ref + ' ').replace(/\s+/g, ' ').toLowerCase();
  for (let i = 0; i < compiled.length; i++) {
    const r = compiled[i];
    if (r.dir && r.dir !== dir) continue;
    if (r.re.test(text)) return { cat: r.cat, matched: true };
  }
  return { cat: dir === 'in' ? BANK_OTHER_IN : BANK_OTHER_OUT, matched: false };
}

/** Who paid or got paid: the Swish number, the merchant or recipient, or the payment type. */
function counterparty_(type, ref) {
  let name;
  const sw = /^swish\s*\+?(\d[\d\s-]{6,})/i.exec(type);
  if (sw) {
    name = 'Swish ' + formatPhone_(sw[1].replace(/\D/g, ''));
  } else if (/^swish/i.test(type)) {
    name = 'Swish (nummer saknas)';
  } else if (/^insättning/i.test(type)) {
    name = 'Insättning';
  } else if (/[a-zåäöéü]{2,}/i.test(ref)) {
    name = String(ref).replace(/\s+K\d{4}$/, '').replace(/\s+\d{4,}$/, '').replace(/\s{2,}/g, ' ').trim();
  } else {
    name = String(type).replace(/\s+\d[\d\s-]*$/, '').trim() || 'Okänd';
  }
  return { key: name.toUpperCase(), name: name };
}

function addCp_(byPeriod, dir, cp, amount) {
  const d = byPeriod[dir] || (byPeriod[dir] = {});
  const v = d[cp.key] || (d[cp.key] = [cp.name, 0, 0]);
  v[1] += amount; v[2]++;
}

function formatPhone_(d) {
  // +46 7X XXX XX XX → 07X-XXX XX XX
  if (/^467\d{8}$/.test(d)) return '0' + d.slice(2, 4) + '-' + d.slice(4, 7) + ' ' + d.slice(7, 9) + ' ' + d.slice(9);
  return '+' + d;
}

// ── Readers ───────────────────────────────────────────────────

function readAccounts_(ss) {
  const sheet = bankSheet_(ss, BANK.ACCOUNTS);
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, 4).getValues()
    .filter(function (r) { return String(r[0]).trim(); })
    .map(function (r) {
      return { id: String(r[0]).replace(/\D/g, ''), name: String(r[1] || ''), clearing: String(r[2] || ''), product: String(r[3] || '') };
    });
}

function readRules_(ss) {
  const sheet = bankSheet_(ss, BANK.RULES);
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, 3).getValues()
    .filter(function (r) { return String(r[0]).trim() && String(r[2]).trim(); })
    .map(function (r) {
      const dir = String(r[1] || '').trim().toLowerCase();
      return [String(r[0]).trim(), dir === 'in' || dir === 'ut' ? dir : '', String(r[2]).trim()];
    });
}

function readUploads_(ss) {
  const sheet = bankSheet_(ss, BANK.UPLOADS);
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, BANK.UPLOAD_HEADERS.length).getValues().map(function (r) {
    return {
      id: String(r[0]),
      time: r[1] instanceof Date ? r[1].toISOString() : String(r[1]),
      account: String(r[2]).replace(/\D/g, ''),
      periodStart: toIso_(r[3]), periodEnd: toIso_(r[4]),
      windowStart: toIso_(r[5]), windowEnd: toIso_(r[6]),
      rows: Number(r[7]) || 0, replaced: Number(r[8]) || 0,
      filename: String(r[9] || ''), created: String(r[10] || ''), fileUrl: String(r[11] || '')
    };
  });
}

/** Union of the upload windows: [[from, to], ...] with touching ranges merged. */
function coverage_(uploads) {
  const ranges = uploads
    .filter(function (u) { return u.windowStart && u.windowEnd; })
    .map(function (u) { return [u.windowStart, u.windowEnd]; })
    .sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
  const out = [];
  ranges.forEach(function (r) {
    const prev = out[out.length - 1];
    if (prev && r[0] <= nextDay_(prev[1])) {
      if (r[1] > prev[1]) prev[1] = r[1];
    } else {
      out.push([r[0], r[1]]);
    }
  });
  return out;
}

// ── Small helpers ─────────────────────────────────────────────

function obj_(o, k) { return o[k] || (o[k] = {}); }

function round2_(n) { return Math.round(n * 100) / 100; }

function isIsoDate_(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }

function toIso_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const s = String(v == null ? '' : v).trim().slice(0, 10);
  return isIsoDate_(s) ? s : '';
}

function nextDay_(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function today_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/** Text for a cell: never a formula (a leading apostrophe keeps "=…" as text). */
function cellText_(v) {
  const s = String(v == null ? '' : v).substring(0, 300);
  return s.charAt(0) === '=' ? "'" + s : s;
}
