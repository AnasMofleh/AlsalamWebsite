// ═══════════════════════════════════════════════════════════════════
// Mosque campaigns — "insamling i moské X"
//
// While the donation team collects in another mosque, every Swish payment
// from the campaign's start time counts for that mosque, until the team
// ends it or it ends by itself at 02:00. One campaign at a time.
//
// Storage:
//   - tab "Kampanjer": one row per campaign (the history and the ranking).
//     Start/end can be corrected there by hand; then run
//     recalculateCampaigns() from the editor.
//   - Script Property campaign:active: the running campaign, so the
//     5-second poll of the stats page never reads the tab.
//   - Script Property campaign:ranking: the ranking, rebuilt when a
//     campaign ends.
//   - Script Property CAMPAIGN_PIN: the team's PIN (set by hand).
//
// The stats page reads the campaign through doGet (get.gs): every summary
// carries a `campaign` object. Changes go through doGet with ?action=…
// ═══════════════════════════════════════════════════════════════════

var CAMPAIGN_SHEET_NAME_ = 'Kampanjer';
var CAMPAIGN_HEADER_ = ['id', 'mosque', 'start', 'end', 'goal', 'total', 'count', 'highest', 'status', 'created_at'];
var CAMPAIGN_PROP_ACTIVE_ = 'campaign:active';
var CAMPAIGN_PROP_RANKING_ = 'campaign:ranking';
var CAMPAIGN_PROP_PIN_ = 'CAMPAIGN_PIN';
var CAMPAIGN_AUTO_END_HOUR_ = 2;                 // ends by itself at 02:00
var CAMPAIGN_MAX_MINUTES_AGO_ = 24 * 60;
var CAMPAIGN_MAX_TIMER_MINUTES_ = 180;
var CAMPAIGN_MAX_NAME_LENGTH_ = 80;
var CAMPAIGN_SCAN_BUFFER_MS_ = 2 * 3600 * 1000;  // keep reading this far before the start
var CAMPAIGN_SCAN_OLD_STREAK_ = 50;              // …and stop after this many older rows in a row
var CAMPAIGN_MAX_SCAN_ROWS_ = 20000;
var CAMPAIGN_CACHE_KEY_ = 'campaign:display';
var CAMPAIGN_CACHE_SECONDS_ = 4;
var CAMPAIGN_RANKING_SIZE_ = 10;
var CAMPAIGN_PIN_FAILS_KEY_ = 'campaign:pinfails';
var CAMPAIGN_PIN_MAX_FAILS_ = 10;
var CAMPAIGN_PIN_LOCK_SECONDS_ = 600;

// ── Read side: what the stats page shows ────────────────────────────

// { state: 'active' | 'ended' | 'none', serverNowMs, … } — see
// buildCampaignDisplay_ for the fields of each state.
function getCampaignForDisplay_(paymentsSheet) {
  var cache = CacheService.getScriptCache();
  var cached = cache.get(CAMPAIGN_CACHE_KEY_);
  var display = null;
  if (cached) {
    try { display = JSON.parse(cached); } catch (ignore) { display = null; }
  }
  if (!display) {
    display = buildCampaignDisplay_(paymentsSheet);
    try { cache.put(CAMPAIGN_CACHE_KEY_, JSON.stringify(display), CAMPAIGN_CACHE_SECONDS_); } catch (ignore) { }
  }
  display.serverNowMs = Date.now();
  return display;
}

function buildCampaignDisplay_(paymentsSheet) {
  var props = PropertiesService.getScriptProperties();
  var active = readActiveCampaign_(props);
  var now = Date.now();

  if (active && now >= active.autoEndMs) {
    finalizeCampaign_(active.id, active.autoEndMs);
    active = readActiveCampaign_(props);
  }

  if (active) {
    var stats = sumSwishInWindow_(paymentsSheet, active.startMs, now);
    return {
      state: 'active',
      id: active.id,
      mosque: active.mosque,
      startMs: active.startMs,
      autoEndMs: active.autoEndMs,
      goal: active.goal || 0,
      timerEndMs: active.timerEndMs || 0,
      total: round2_(stats.total),
      count: stats.count,
      highest: round2_(stats.highest)
    };
  }

  var ranking = readRanking_(props);
  if (!ranking || !ranking.last) return { state: 'none' };
  return {
    state: 'ended',
    last: ranking.last,
    ranking: ranking.top,
    campaignCount: ranking.campaignCount
  };
}

// Sums the Swish rows whose time is in [startMs, endMs]. Rows are newest
// first (inserted at row 2), so this reads from the top and stops once it
// is well past the start.
function sumSwishInWindow_(sheet, startMs, endMs) {
  var result = { total: 0, count: 0, highest: 0 };
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return result;

  var tz = Session.getScriptTimeZone();
  var stopBefore = startMs - CAMPAIGN_SCAN_BUFFER_MS_;
  var oldStreak = 0;
  var row = 2;
  var chunk = 300;

  while (row <= lastRow && row - 2 < CAMPAIGN_MAX_SCAN_ROWS_) {
    var n = Math.min(chunk, lastRow - row + 1);
    var values = sheet.getRange(row, 1, n, DATA_SOURCE_TS_COLUMN_).getValues();

    for (var i = 0; i < values.length; i++) {
      var t = paymentRowTimeMs_(values[i], tz);
      if (t === null) continue;

      if (t < stopBefore) {
        oldStreak += 1;
        if (oldStreak >= CAMPAIGN_SCAN_OLD_STREAK_) return result;
        continue;
      }
      oldStreak = 0;

      if (t >= startMs && t <= endMs) {
        var amount = parseAmountValue_(values[i][3]);
        if (amount > 0) {
          result.total += amount;
          result.count += 1;
          if (amount > result.highest) result.highest = amount;
        }
      }
    }

    row += n;
    chunk = Math.min(chunk * 2, 2000);
  }
  return result;
}

// The payment's time: the phone's source timestamp (column G), else the
// date and time columns read in the script's time zone.
function paymentRowTimeMs_(r, tz) {
  var ts = r[DATA_SOURCE_TS_COLUMN_ - 1];
  if (ts) {
    var tsMs = (ts instanceof Date) ? ts.getTime() : new Date(String(ts).trim()).getTime();
    if (!isNaN(tsMs)) return tsMs;
  }

  var dateText = formatDateValue_(r[0], tz);
  var timeValue = r[1];
  var timeText = (timeValue instanceof Date)
    ? Utilities.formatDate(timeValue, tz, 'HH:mm:ss')
    : String(timeValue == null ? '' : timeValue).trim();

  var dm = String(dateText).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  var tm = timeText.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!dm || !tm) return null;

  var local = dm[1] + '-' + dm[2] + '-' + dm[3] + ' ' +
    ('0' + tm[1]).slice(-2) + ':' + tm[2] + ':' + (tm[3] || '00');
  try {
    return Utilities.parseDate(local, tz, 'yyyy-MM-dd HH:mm:ss').getTime();
  } catch (ignore) {
    return null;
  }
}

// ── Write side: ?action=… from the stats page ───────────────────────

function handleCampaignAction_(action, params) {
  params = params || {};

  // Public: the names of earlier mosques, for the start form's list.
  if (action === 'campaign-mosques') {
    return { ok: true, mosques: listCampaignMosques_() };
  }

  var pinError = checkCampaignPin_(params.pin);
  if (pinError) return pinError;

  if (action === 'campaign-unlock') {
    return { ok: true };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { ok: false, code: 'BUSY', error: 'Servern är upptagen, försök igen.' };
  }
  var result;
  try {
    if (action === 'campaign-start') result = startCampaign_(params);
    else if (action === 'campaign-update') result = updateCampaign_(params);
    else if (action === 'campaign-end') result = endCampaign_();
    else if (action === 'campaign-timer') result = setCampaignTimer_(params);
    else result = { ok: false, code: 'BAD_ACTION', error: 'Okänd åtgärd.' };
  } finally {
    lock.releaseLock();
  }

  if (result.ok) {
    CacheService.getScriptCache().remove(CAMPAIGN_CACHE_KEY_);
    result.campaign = getCampaignForDisplay_(getOrCreateSheet_(DATA_SHEET_NAME_));
  }
  return result;
}

function checkCampaignPin_(pin) {
  var expected = String(PropertiesService.getScriptProperties().getProperty(CAMPAIGN_PROP_PIN_) || '').trim();
  if (!expected) {
    return { ok: false, code: 'NO_PIN', error: 'CAMPAIGN_PIN är inte inställd i skriptets egenskaper.' };
  }

  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get(CAMPAIGN_PIN_FAILS_KEY_) || 0);
  if (fails >= CAMPAIGN_PIN_MAX_FAILS_) {
    return { ok: false, code: 'TOO_MANY_ATTEMPTS', error: 'För många försök.' };
  }
  if (String(pin == null ? '' : pin).trim() !== expected) {
    cache.put(CAMPAIGN_PIN_FAILS_KEY_, String(fails + 1), CAMPAIGN_PIN_LOCK_SECONDS_);
    return { ok: false, code: 'WRONG_PIN', error: 'Fel PIN.' };
  }
  return null;
}

function startCampaign_(params) {
  var props = PropertiesService.getScriptProperties();
  var active = readActiveCampaign_(props);
  var now = Date.now();

  if (active && now >= active.autoEndMs) {
    finalizeCampaignLocked_(active, active.autoEndMs);
    active = null;
  }
  if (active) {
    return { ok: false, code: 'ACTIVE_EXISTS', error: 'En kampanj pågår redan.' };
  }

  var mosque = cleanMosqueName_(params.mosque);
  if (!mosque) return { ok: false, code: 'BAD_INPUT', field: 'mosque', error: 'Skriv moskéns namn.' };

  var minutesAgo = parseWholeNumber_(params.minutesAgo, 0);
  if (minutesAgo === null || minutesAgo < 0 || minutesAgo > CAMPAIGN_MAX_MINUTES_AGO_) {
    return { ok: false, code: 'BAD_INPUT', field: 'minutesAgo', error: 'Ogiltigt antal minuter.' };
  }

  var goal = parseGoal_(params.goal);
  if (goal === null) return { ok: false, code: 'BAD_INPUT', field: 'goal', error: 'Ogiltigt mål.' };

  var campaign = {
    id: Utilities.getUuid(),
    mosque: mosque,
    startMs: now - minutesAgo * 60000,
    autoEndMs: nextAutoEndMs_(now),
    goal: goal,
    timerEndMs: 0
  };

  appendCampaignRow_(campaign);
  props.setProperty(CAMPAIGN_PROP_ACTIVE_, JSON.stringify(campaign));
  return { ok: true };
}

function updateCampaign_(params) {
  var props = PropertiesService.getScriptProperties();
  var active = readActiveCampaign_(props);
  if (!active) return { ok: false, code: 'NO_ACTIVE', error: 'Ingen kampanj pågår.' };

  if (params.mosque !== undefined) {
    var mosque = cleanMosqueName_(params.mosque);
    if (!mosque) return { ok: false, code: 'BAD_INPUT', field: 'mosque', error: 'Skriv moskéns namn.' };
    active.mosque = mosque;
  }

  if (params.start !== undefined && String(params.start).trim() !== '') {
    var startMs = resolveClockTimeMs_(String(params.start).trim());
    if (startMs === null) return { ok: false, code: 'BAD_INPUT', field: 'start', error: 'Ogiltig starttid.' };
    active.startMs = startMs;
  }

  if (params.goal !== undefined) {
    var goal = parseGoal_(params.goal);
    if (goal === null) return { ok: false, code: 'BAD_INPUT', field: 'goal', error: 'Ogiltigt mål.' };
    active.goal = goal;
  }

  props.setProperty(CAMPAIGN_PROP_ACTIVE_, JSON.stringify(active));
  writeCampaignRow_(active, null, null, 'active');
  return { ok: true };
}

function endCampaign_() {
  var active = readActiveCampaign_(PropertiesService.getScriptProperties());
  if (!active) return { ok: false, code: 'NO_ACTIVE', error: 'Ingen kampanj pågår.' };
  finalizeCampaignLocked_(active, Math.min(Date.now(), active.autoEndMs));
  return { ok: true };
}

function setCampaignTimer_(params) {
  var props = PropertiesService.getScriptProperties();
  var active = readActiveCampaign_(props);
  if (!active) return { ok: false, code: 'NO_ACTIVE', error: 'Ingen kampanj pågår.' };

  var minutes = parseWholeNumber_(params.minutes, 0);
  if (minutes === null || minutes < 0 || minutes > CAMPAIGN_MAX_TIMER_MINUTES_) {
    return { ok: false, code: 'BAD_INPUT', field: 'minutes', error: 'Ogiltigt antal minuter.' };
  }
  active.timerEndMs = minutes > 0 ? Date.now() + minutes * 60000 : 0;
  props.setProperty(CAMPAIGN_PROP_ACTIVE_, JSON.stringify(active));
  return { ok: true };
}

// ── Ending a campaign ───────────────────────────────────────────────

// Takes the lock itself; used from the read side when 02:00 has passed.
function finalizeCampaign_(campaignId, endMs) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var active = readActiveCampaign_(PropertiesService.getScriptProperties());
    if (!active || active.id !== campaignId) return; // already ended by someone else
    finalizeCampaignLocked_(active, endMs);
  } finally {
    lock.releaseLock();
  }
}

// The caller holds the script lock.
function finalizeCampaignLocked_(active, endMs) {
  var props = PropertiesService.getScriptProperties();
  var stats = sumSwishInWindow_(getOrCreateSheet_(DATA_SHEET_NAME_), active.startMs, endMs);
  writeCampaignRow_(active, endMs, stats, 'ended');
  props.deleteProperty(CAMPAIGN_PROP_ACTIVE_);
  rebuildRanking_(active.id);
  CacheService.getScriptCache().remove(CAMPAIGN_CACHE_KEY_);
}

// Recomputes every ended campaign from its start and end in the tab, then
// the ranking. Run it from the editor after correcting times by hand.
function recalculateCampaigns() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var tab = getCampaignSheet_();
    var payments = getOrCreateSheet_(DATA_SHEET_NAME_);
    var rows = readCampaignRows_(tab);
    var lastEnded = null;
    rows.forEach(function (c) {
      if (c.status !== 'ended' || !c.startMs || !c.endMs) return;
      var stats = sumSwishInWindow_(payments, c.startMs, c.endMs);
      tab.getRange(c.rowNumber, 6, 1, 3).setValues([[round2_(stats.total), stats.count, round2_(stats.highest)]]);
      if (!lastEnded || c.endMs > lastEnded.endMs) lastEnded = c;
    });
    var props = PropertiesService.getScriptProperties();
    var previous = readRanking_(props);
    rebuildRanking_(previous && previous.last ? previous.last.id : (lastEnded ? lastEnded.id : ''));
    CacheService.getScriptCache().remove(CAMPAIGN_CACHE_KEY_);
    Logger.log('Recalculated ' + rows.length + ' campaigns.');
  } finally {
    lock.releaseLock();
  }
}

// Ranking of all ended campaigns by total; `last` is the one that just
// ended, with its place even when it is not in the top list.
function rebuildRanking_(lastId) {
  var rows = readCampaignRows_(getCampaignSheet_()).filter(function (c) {
    return c.status === 'ended';
  });
  rows.sort(function (a, b) { return b.total - a.total || a.startMs - b.startMs; });

  var toEntry = function (c, index) {
    return {
      id: c.id,
      rank: index + 1,
      mosque: c.mosque,
      startMs: c.startMs,
      endMs: c.endMs,
      goal: c.goal,
      total: round2_(c.total),
      count: c.count,
      highest: round2_(c.highest)
    };
  };

  var last = null;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].id === lastId) { last = toEntry(rows[i], i); break; }
  }

  var ranking = {
    top: rows.slice(0, CAMPAIGN_RANKING_SIZE_).map(toEntry),
    last: last,
    campaignCount: rows.length
  };
  PropertiesService.getScriptProperties().setProperty(CAMPAIGN_PROP_RANKING_, JSON.stringify(ranking));
  return ranking;
}

// ── The "Kampanjer" tab ─────────────────────────────────────────────

function getCampaignSheet_() {
  var sheet = getOrCreateSheet_(CAMPAIGN_SHEET_NAME_);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, CAMPAIGN_HEADER_.length).setValues([CAMPAIGN_HEADER_]);
    sheet.setFrozenRows(1);
    sheet.getRange('C:D').setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange('J:J').setNumberFormat('yyyy-mm-dd hh:mm');
  }
  return sheet;
}

function appendCampaignRow_(c) {
  var sheet = getCampaignSheet_();
  sheet.appendRow([
    c.id, c.mosque, new Date(c.startMs), '', c.goal || '', '', '', '', 'active', new Date()
  ]);
}

// Updates the row of campaign c. endMs/stats null = leave those cells.
function writeCampaignRow_(c, endMs, stats, status) {
  var sheet = getCampaignSheet_();
  var rowNumber = findCampaignRowNumber_(sheet, c.id);
  if (!rowNumber) {
    appendCampaignRow_(c);
    rowNumber = sheet.getLastRow();
  }
  sheet.getRange(rowNumber, 2, 1, 2).setValues([[c.mosque, new Date(c.startMs)]]);
  sheet.getRange(rowNumber, 5).setValue(c.goal || '');
  if (endMs) sheet.getRange(rowNumber, 4).setValue(new Date(endMs));
  if (stats) {
    sheet.getRange(rowNumber, 6, 1, 3).setValues([[round2_(stats.total), stats.count, round2_(stats.highest)]]);
  }
  sheet.getRange(rowNumber, 9).setValue(status);
}

function findCampaignRowNumber_(sheet, id) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return 0;
  var ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === id) return i + 2;
  }
  return 0;
}

function readCampaignRows_(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, CAMPAIGN_HEADER_.length).getValues();
  var rows = [];
  values.forEach(function (r, i) {
    if (!r[0]) return;
    rows.push({
      rowNumber: i + 2,
      id: String(r[0]),
      mosque: String(r[1] || '').trim(),
      startMs: toMs_(r[2]),
      endMs: toMs_(r[3]),
      goal: parseAmountValue_(r[4]),
      total: parseAmountValue_(r[5]),
      count: Number(r[6]) || 0,
      highest: parseAmountValue_(r[7]),
      status: String(r[8] || '').trim().toLowerCase()
    });
  });
  return rows;
}

function listCampaignMosques_() {
  var seen = {};
  var names = [];
  readCampaignRows_(getCampaignSheet_()).forEach(function (c) {
    var key = c.mosque.toLowerCase();
    if (!c.mosque || seen[key]) return;
    seen[key] = true;
    names.push(c.mosque);
  });
  return names.sort(function (a, b) { return a.localeCompare(b, 'sv'); });
}

// ── Small helpers ───────────────────────────────────────────────────

function readActiveCampaign_(props) {
  var raw = props.getProperty(CAMPAIGN_PROP_ACTIVE_);
  if (!raw) return null;
  try {
    var c = JSON.parse(raw);
    return (c && c.id && c.startMs && c.autoEndMs) ? c : null;
  } catch (ignore) {
    return null;
  }
}

function readRanking_(props) {
  var raw = props.getProperty(CAMPAIGN_PROP_RANKING_);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (ignore) { return null; }
}

// The first 02:00 (script time zone) after `fromMs`.
function nextAutoEndMs_(fromMs) {
  var tz = Session.getScriptTimeZone();
  var hh = ('0' + CAMPAIGN_AUTO_END_HOUR_).slice(-2);
  for (var dayOffset = 0; dayOffset <= 2; dayOffset++) {
    var day = Utilities.formatDate(new Date(fromMs + dayOffset * 86400000), tz, 'yyyy-MM-dd');
    var candidate = Utilities.parseDate(day + ' ' + hh + ':00:00', tz, 'yyyy-MM-dd HH:mm:ss').getTime();
    if (candidate > fromMs) return candidate;
  }
  return fromMs + 86400000;
}

// "18:40" → the most recent 18:40 that is not in the future.
function resolveClockTimeMs_(text) {
  var m = String(text).match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  var tz = Session.getScriptTimeZone();
  var now = Date.now();
  var clock = ('0' + m[1]).slice(-2) + ':' + m[2] + ':00';
  for (var dayOffset = 0; dayOffset <= 1; dayOffset++) {
    var day = Utilities.formatDate(new Date(now - dayOffset * 86400000), tz, 'yyyy-MM-dd');
    var ms = Utilities.parseDate(day + ' ' + clock, tz, 'yyyy-MM-dd HH:mm:ss').getTime();
    if (ms <= now) return ms;
  }
  return null;
}

function cleanMosqueName_(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, CAMPAIGN_MAX_NAME_LENGTH_);
}

// '' or missing → fallback; not a whole number → null.
function parseWholeNumber_(value, fallback) {
  var s = String(value == null ? '' : value).trim();
  if (s === '') return fallback;
  if (!/^\d+$/.test(s)) return null;
  return parseInt(s, 10);
}

// Optional goal in kronor: '' → 0 (no goal); invalid → null.
function parseGoal_(value) {
  var s = String(value == null ? '' : value).replace(/[\s ]/g, '');
  if (s === '') return 0;
  if (!/^\d+$/.test(s)) return null;
  var n = parseInt(s, 10);
  return n <= 100000000 ? n : null;
}

function toMs_(value) {
  if (value instanceof Date) return isNaN(value.getTime()) ? 0 : value.getTime();
  if (!value) return 0;
  var ms = new Date(String(value)).getTime();
  return isNaN(ms) ? 0 : ms;
}
