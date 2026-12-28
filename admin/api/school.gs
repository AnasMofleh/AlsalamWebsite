/**
 * School statistics for the admin portal (/admin/elevstatistik.html).
 *
 * Reads the school spreadsheet that the registration form (school/api/main.gs)
 * and the school admin (school-admin/api/Code.gs) write to: the tab
 * "Alsalam Skola Website" (one row per child) and the tabs Klasser, Lärare and
 * Närvaro. Nothing is ever written to that spreadsheet from here.
 *
 * The spreadsheet ID is kept in the script property SCHOOL_SHEET_ID. The admin
 * page sets it once: paste the link to the sheet under Inställningar.
 *
 * Only figures leave this file, never names, personal numbers, phone numbers
 * or addresses. Each child is sent as a short row of facts (day, class, gender
 * and age read from the personal number, payment, books, postort, a family
 * number, attendance counts) so the page can filter by day and class.
 *
 * FIFS members: the member list is a tab with the columns "FIFS" (J = member)
 * and "personnummer", as membership-check/api/membership-sheet.gs reads it.
 * The tab is looked for in the sheet in the script property MEMBERS_SHEET_ID
 * when that is set (Inställningar), otherwise in the school sheet. A family
 * counts as FIFS when one of the parents' personal numbers is on the list with
 * FIFS = J. Only a status per family number is sent, never who.
 *
 * Actions (POST, every one needs the admin password):
 *   school-stats    the figures (refresh=1 skips the 5-minute cache)
 *   school-config   read the connected sheets, or connect one: sheet=<link or ID>
 *                   (the school sheet) or members=<link or ID> (the member list;
 *                   members= empty goes back to looking in the school sheet)
 */

const SCHOOL = {
  STUDENTS: 'Alsalam Skola Website',
  CLASSES: 'Klasser',
  TEACHERS: 'Lärare',
  ATTENDANCE: 'Närvaro',
  DAYS: ['Lördag', 'Söndag'],
  MEMBERS_PROP: 'MEMBERS_SHEET_ID',
  CACHE_KEY: 'school-stats-v2',
  CACHE_SECONDS: 300
};

function handleSchool(e, action) {
  if (!isAdminRequest_(e)) {
    return jsonResponse({ success: false, error: 'Fel lösenord. Logga in på nytt i /admin/.' });
  }
  if (action === 'school-stats') return jsonResponse(schoolStats_(e.parameter.refresh === '1'));
  if (action === 'school-config') return jsonResponse(schoolConfig_(e));
  return jsonResponse({ success: false, error: 'Unknown action: ' + action });
}

// ── Action: school-config ─────────────────────────────────────

function schoolConfig_(e) {
  const props = PropertiesService.getScriptProperties();
  if (e.parameter.sheet !== undefined) {
    const id = sheetIdOf_(e.parameter.sheet);
    if (!id) return { success: false, error: 'Klistra in länken till skolans Google Sheet (docs.google.com/spreadsheets/d/…).' };
    let ss;
    try {
      ss = SpreadsheetApp.openById(id);
    } catch (err) {
      return { success: false, error: 'Arket kunde inte öppnas. Är det delat med kontot som äger admin-skriptet?' };
    }
    if (!ss.getSheetByName(SCHOOL.STUDENTS)) {
      return { success: false, error: 'Arket saknar fliken "' + SCHOOL.STUDENTS + '". Är det rätt ark?' };
    }
    props.setProperty('SCHOOL_SHEET_ID', id);
    CacheService.getScriptCache().remove(SCHOOL.CACHE_KEY);
  }
  if (e.parameter.members !== undefined) {
    const raw = String(e.parameter.members || '').trim();
    if (!raw) {
      props.deleteProperty(SCHOOL.MEMBERS_PROP);
    } else {
      const id = sheetIdOf_(raw);
      if (!id) return { success: false, error: 'Klistra in länken till medlemslistans Google Sheet (docs.google.com/spreadsheets/d/…).' };
      let ss;
      try {
        ss = SpreadsheetApp.openById(id);
      } catch (err) {
        return { success: false, error: 'Medlemsarket kunde inte öppnas. Är det delat med kontot som äger admin-skriptet?' };
      }
      if (!findMemberTab_(ss)) {
        return { success: false, error: 'Hittade ingen flik med kolumnerna FIFS och personnummer i det arket.' };
      }
      props.setProperty(SCHOOL.MEMBERS_PROP, id);
    }
    CacheService.getScriptCache().remove(SCHOOL.CACHE_KEY);
  }
  const id = props.getProperty('SCHOOL_SHEET_ID');
  let school = null, res;
  if (!id) {
    res = { success: true, connected: false };
  } else {
    try {
      school = SpreadsheetApp.openById(id);
      res = { success: true, connected: true, sheetName: school.getName(), sheetUrl: school.getUrl() };
    } catch (err) {
      res = { success: true, connected: false, error: 'Det sparade arket kunde inte öppnas: ' + err.message };
    }
  }
  res.members = memberInfo_(memberSource_(school));
  return res;
}

/** Spreadsheet ID from a link (…/spreadsheets/d/<id>/…) or a bare ID, or ''. */
function sheetIdOf_(v) {
  const raw = String(v == null ? '' : v).trim();
  const m = /\/spreadsheets\/d\/([\w-]{20,})/.exec(raw) || /^([\w-]{20,})$/.exec(raw);
  return m ? m[1] : '';
}

// ── Action: school-stats ──────────────────────────────────────

function schoolStats_(forceRefresh) {
  const id = PropertiesService.getScriptProperties().getProperty('SCHOOL_SHEET_ID');
  if (!id) return { success: true, connected: false };
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    const hit = cache.get(SCHOOL.CACHE_KEY);
    if (hit) {
      try { return JSON.parse(hit); } catch (err) { /* recompute */ }
    }
  }
  let ss;
  try {
    ss = SpreadsheetApp.openById(id);
  } catch (err) {
    return { success: false, error: 'Skolans ark kunde inte öppnas: ' + err.message };
  }
  const stats = computeSchoolStats_(ss);
  stats.success = true;
  stats.connected = true;
  const json = JSON.stringify(stats);
  try { if (json.length < 95000) cache.put(SCHOOL.CACHE_KEY, json, SCHOOL.CACHE_SECONDS); } catch (err) { /* no cache */ }
  return stats;
}

function computeSchoolStats_(ss) {
  const today = Utilities.formatDate(new Date(), 'Europe/Stockholm', 'yyyy-MM-dd');
  const sheet = ss.getSheetByName(SCHOOL.STUDENTS);
  if (!sheet) throw new Error('Fliken "' + SCHOOL.STUDENTS + '" saknas i skolans ark.');
  const lastCol = sheet.getLastColumn(), lastRow = sheet.getLastRow();
  const headers = lastCol ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); }) : [];
  const col = function (name) { return headers.indexOf(name); };
  const c = {
    ssn: col('Barnets Personnummer'), day: col('skoldag'), klass: col('klass'), pay: col('Månatligbetalning'),
    books: col('Böcker'), bookPaid: col('Böcker Betald'), father: col('Pappans Personnummer'),
    mother: col('Mammans Personnummer'), ort: col('Postort'), reg: col('RegistreringsDatum')
  };
  const rows = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];

  // Classes and teachers (teacher names only; staff, not children)
  const teacherName = {};
  readTab_(ss, SCHOOL.TEACHERS, 5).forEach(function (r) {
    const pnr = schoolPnr_(r[1]);
    if (pnr) teacherName[pnr] = String(r[0] || '').trim();
  });
  const classes = readTab_(ss, SCHOOL.CLASSES, 5).filter(function (r) { return String(r[0] || '').trim(); }).map(function (r) {
    return {
      name: String(r[0]).trim(),
      day: String(r[1] || '').trim(),
      teacher: teacherName[schoolPnr_(r[2])] || '',
      sort: parseInt(r[3], 10) || 0,
      color: String(r[4] || '').trim()
    };
  }).sort(function (a, b) { return (a.sort - b.sort) || a.name.localeCompare(b.name); });
  // A class name can exist on both days ("Nivå 2" on Saturday and Sunday) and the student
  // row only holds the name, so match on name + school day first, then on the name alone.
  const classIdx = Object.create(null);
  classes.forEach(function (k, i) {
    if (classIdx[k.name + '|' + k.day] === undefined) classIdx[k.name + '|' + k.day] = i;
    if (classIdx[k.name] === undefined) classIdx[k.name] = i;
  });
  const classOf = function (name, day) {
    if (!name) return -1;
    const i = classIdx[name + '|' + day];
    if (i !== undefined) return i;
    return classIdx[name] !== undefined ? classIdx[name] : -1;
  };

  // Families: children who share a parent's personal number belong together
  const parent = {};
  const find = function (x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = function (a, b) { if (parent[a] === undefined) parent[a] = a; if (parent[b] === undefined) parent[b] = b; parent[find(a)] = find(b); };

  const orts = [], ortIdx = {};
  const kids = [];      // [rowKey, facts, parent personal numbers]
  const kidByPnr = {};  // child pnr → index in kids
  rows.forEach(function (r, i) {
    if (r.every(function (v) { return v === '' || v === null; })) return;
    const key = 'c' + i;
    parent[key] = key;
    const parents = [];
    [c.father, c.mother].forEach(function (ci) {
      const p = ci >= 0 ? schoolPnr_(r[ci]) : '';
      if (p) { union(key, 'p' + p); parents.push(p); }
    });
    const born = birthFromPnr_(c.ssn >= 0 ? r[c.ssn] : '');
    const day = c.day >= 0 ? String(r[c.day] || '').trim() : '';
    const klass = c.klass >= 0 ? String(r[c.klass] || '').trim() : '';
    const pay = c.pay >= 0 ? String(r[c.pay] || '').trim().toUpperCase() : '';
    let ort = c.ort >= 0 ? String(r[c.ort] || '').trim().replace(/\s+/g, ' ') : '';
    ort = ort ? ort.charAt(0).toUpperCase() + ort.slice(1).toLowerCase() : '';
    if (ort && ortIdx[ort] === undefined) { ortIdx[ort] = orts.length; orts.push(ort); }
    const fact = {
      day: SCHOOL.DAYS.indexOf(day),   // -1 = not set
      klass: classOf(klass, day),      // -1 = no class, or one that is not in Klasser
      g: born ? born.gender : '',
      age: born ? ageOn_(born, today) : -1,
      pay: pay === 'J' || pay === 'S' || pay === 'K' ? pay : '',
      books: flag_(c.books >= 0 ? r[c.books] : ''),
      bookPaid: flag_(c.bookPaid >= 0 ? r[c.bookPaid] : ''),
      reg: c.reg >= 0 ? monthOf_(r[c.reg]) : '',
      ort: ort ? ortIdx[ort] : -1,
      att: {}
    };
    const pnr = c.ssn >= 0 ? schoolPnr_(r[c.ssn]) : '';
    if (pnr) kidByPnr[pnr] = kids.length;
    kids.push([key, fact, parents]);
  });

  const famOf = {}, famCount = { n: 0 };
  kids.forEach(function (k) {
    const root = find(k[0]);
    if (famOf[root] === undefined) famOf[root] = famCount.n++;
    k[1].fam = famOf[root];
  });

  // Attendance: per lesson (date + class) and per child, by term
  const terms = [], termIdx = {};
  const lessons = {};   // date|class|day → [present, total]
  readTab_(ss, SCHOOL.ATTENDANCE, 6).forEach(function (r) {
    const date = schoolIso_(r[0]);
    if (!date) return;
    const klass = String(r[2] || '').trim();
    const present = String(r[5] || '').trim().toUpperCase() === 'J' ? 1 : 0;
    const lk = date + '|' + klass + '|' + String(r[1] || '').trim();
    const l = lessons[lk] || (lessons[lk] = [0, 0]);
    l[0] += present; l[1]++;
    const t = termOf_(date);
    if (termIdx[t] === undefined) { termIdx[t] = terms.length; terms.push(t); }
    const ki = kidByPnr[schoolPnr_(r[3])];
    if (ki !== undefined) {
      const a = kids[ki][1].att;
      const v = a[termIdx[t]] || (a[termIdx[t]] = [0, 0]);
      v[0] += present; v[1]++;
    }
  });
  const lessonRows = Object.keys(lessons).sort().map(function (k) {
    const p = k.split('|');
    return [p[0], classOf(p[1], p[2]), p[1], lessons[k][0], lessons[k][1]];
  });

  // FIFS: per family, 2 = a parent is a FIFS member, 1 = a parent is on the member list, 0 = neither.
  // A problem with the member list never stops the rest of the statistics.
  let members = null;
  try {
    const src = memberSource_(ss);
    members = memberInfo_(src);
    if (src && !src.error) {
      const status = readMemberStatus_(src);
      const fam = [];
      for (let f = 0; f < famCount.n; f++) fam.push(0);
      kids.forEach(function (k) {
        k[2].forEach(function (p) { const st = status[p] || 0; if (st > fam[k[1].fam]) fam[k[1].fam] = st; });
      });
      members.fam = fam;
    }
  } catch (err) {
    members = { error: 'Medlemslistan kunde inte läsas: ' + err.message };
  }

  return {
    generated: new Date().toISOString(),
    today: today,
    sheetName: ss.getName(),
    sheetUrl: ss.getUrl(),
    missingColumns: Object.keys(c).filter(function (k) { return c[k] < 0; }),
    classes: classes,
    orts: orts,
    terms: terms,
    // [day, class, gender P/F/'', age, pay J/S/K/'', books 0/1, bookPaid 0/1, reg yyyy-MM, family, ort, attendance]
    // attendance: [[term, present, total], ...]
    students: kids.map(function (k) {
      const f = k[1];
      const att = Object.keys(f.att).map(function (t) { return [Number(t), f.att[t][0], f.att[t][1]]; });
      return [f.day, f.klass, f.g, f.age, f.pay, f.books, f.bookPaid, f.reg, f.fam, f.ort, att];
    }),
    // [date, class index (-1 = class not in Klasser), class name, present, total]
    lessons: lessonRows,
    // null = no member list found; { error } ; { tab, sheetName, sheetUrl, separate, fam: [status per family] }
    members: members
  };
}

// ── Member list (FIFS) ────────────────────────────────────────

/**
 * Where the member list is: { ss, tab, fifs, pnr (column indexes), separate },
 * { error } when the sheet in MEMBERS_SHEET_ID cannot be used, or null when
 * the school sheet has no member tab and no other sheet is set.
 */
function memberSource_(schoolSs) {
  const id = PropertiesService.getScriptProperties().getProperty(SCHOOL.MEMBERS_PROP);
  let ss = schoolSs;
  if (id) {
    try {
      ss = SpreadsheetApp.openById(id);
    } catch (err) {
      return { error: 'Medlemsarket kunde inte öppnas: ' + err.message, separate: true };
    }
  }
  if (!ss) return null;
  const found = findMemberTab_(ss);
  if (!found) return id ? { error: 'Hittade ingen flik med kolumnerna FIFS och personnummer i medlemsarket.', separate: true } : null;
  found.ss = ss;
  found.separate = !!id && (!schoolSs || id !== schoolSs.getId());
  return found;
}

/** What the page may know about the member list (no contents). */
function memberInfo_(src) {
  if (!src) return null;
  if (src.error) return { error: src.error, separate: !!src.separate };
  return {
    tab: src.tab.getName(),
    sheetName: src.ss.getName(),
    sheetUrl: src.ss.getUrl() + '#gid=' + src.tab.getSheetId(),
    separate: src.separate
  };
}

/** The first tab (school tabs skipped) whose header row has a FIFS column and a personnummer column. */
function findMemberTab_(ss) {
  const skip = [SCHOOL.STUDENTS, SCHOOL.CLASSES, SCHOOL.TEACHERS, SCHOOL.ATTENDANCE];
  const tabs = ss.getSheets();
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (skip.indexOf(tab.getName()) >= 0) continue;
    const lastCol = Math.min(tab.getLastColumn(), 60);
    if (!lastCol || tab.getLastRow() < 1) continue;
    const head = tab.getRange(1, 1, 1, lastCol).getValues()[0];
    let fifs = -1, pnr = -1;
    head.forEach(function (v, j) {
      const t = String(v == null ? '' : v).trim();
      if (fifs < 0 && /^fifs\b/i.test(t)) fifs = j;
      if (pnr < 0 && /person\s*nummer|^pnr$/i.test(t)) pnr = j;
    });
    if (fifs >= 0 && pnr >= 0) return { tab: tab, fifs: fifs, pnr: pnr };
  }
  return null;
}

/** 10-digit personal number → 2 (FIFS = J) or 1 (on the list, not FIFS). */
function readMemberStatus_(src) {
  const status = {};
  const last = src.tab.getLastRow();
  if (last < 2) return status;
  const width = Math.max(src.fifs, src.pnr) + 1;
  src.tab.getRange(2, 1, last - 1, width).getValues().forEach(function (r) {
    const p = schoolPnr_(r[src.pnr]);
    if (!p) return;
    const st = flag_(r[src.fifs]) ? 2 : 1;
    if (st > (status[p] || 0)) status[p] = st;
  });
  return status;
}

// ── Helpers ───────────────────────────────────────────────────

function readTab_(ss, name, width) {
  const tab = ss.getSheetByName(name);
  if (!tab || tab.getLastRow() < 2) return [];
  return tab.getRange(2, 1, tab.getLastRow() - 1, width).getValues();
}

/** 10-digit personal number (YYMMDDNNNN), as the school admin stores it. */
function schoolPnr_(v) {
  const d = String(v == null ? '' : v).replace(/\D/g, '');
  if (d.length === 12 && (d.indexOf('19') === 0 || d.indexOf('20') === 0)) return d.substring(2);
  return d.length === 10 ? d : '';
}

/**
 * Birth date and gender from a Swedish personal number (or coordination
 * number, day + 60): { y, m, d, gender: 'P' boy (odd) | 'F' girl (even) }, or null.
 */
function birthFromPnr_(v) {
  const raw = String(v == null ? '' : v);
  const d = raw.replace(/\D/g, '');
  let y, rest;
  if (d.length === 12) {
    y = Number(d.slice(0, 4)); rest = d.slice(4);
  } else if (d.length === 10) {
    const yy = Number(d.slice(0, 2));
    const now = Number(Utilities.formatDate(new Date(), 'Europe/Stockholm', 'yyyy'));
    y = 2000 + yy <= now ? 2000 + yy : 1900 + yy;
    if (raw.indexOf('+') >= 0) y -= 100;   // "+" marks people over 100
    rest = d.slice(2);
  } else {
    return null;
  }
  const m = Number(rest.slice(0, 2));
  let day = Number(rest.slice(2, 4));
  if (day > 60) day -= 60;
  if (m < 1 || m > 12 || day < 1 || day > 31) return null;
  return { y: y, m: m, d: day, gender: Number(rest.charAt(6)) % 2 === 1 ? 'P' : 'F' };
}

function ageOn_(born, isoToday) {
  const ty = Number(isoToday.slice(0, 4)), tm = Number(isoToday.slice(5, 7)), td = Number(isoToday.slice(8, 10));
  let age = ty - born.y;
  if (tm < born.m || (tm === born.m && td < born.d)) age--;
  return age >= 0 && age < 120 ? age : -1;
}

function flag_(v) {
  if (v === true || v === 1) return 1;
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return s === 'J' || s === 'TRUE' || s === '1' ? 1 : 0;
}

function schoolIso_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, 'Europe/Stockholm', 'yyyy-MM-dd');
  }
  const s = String(v == null ? '' : v).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function monthOf_(v) {
  const iso = schoolIso_(v);
  return iso ? iso.slice(0, 7) : '';
}

/** School term of a date: "2026-VT" (January–July) or "2026-HT" (August–December). */
function termOf_(iso) {
  return iso.slice(0, 4) + (Number(iso.slice(5, 7)) >= 8 ? '-HT' : '-VT');
}
