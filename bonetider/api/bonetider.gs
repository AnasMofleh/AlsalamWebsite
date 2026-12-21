/**
 * Google Apps Script — Bönetider (Prayer Times) Proxy
 *
 * Fetches the official monthly prayer-times table for Helsingborg from
 * https://www.islamiskaforbundet.se/bonetider/ (IFS), passes the site's
 * anti-bot proof-of-work challenge when needed, persists the parsed month
 * server-side and serves it as JSON to the homepage widget (js/bonetider.js).
 *
 * Deploy as a web app:
 *   1. Deploy > New deployment > Web app
 *   2. Execute as: Me
 *   3. Who has access: Anyone
 *   4. Copy the deployment URL and replace BT_API_URL
 *      in js/bonetider.js
 *
 * Usage:
 *   /exec                  -> { ok, city, month, year, days, next, updated_at }
 *   /exec?city=Landskrona  -> other city ("<name>, SE" appended automatically;
 *                             the widget is configured in js/bonetider.js)
 *   /exec?force=1          -> bypass storage and re-fetch from source (testing)
 *   On failure             -> { ok: false, error }
 *
 * Script properties (created automatically):
 *   BT_MONTHS        JSON payload of the stored month (persisted server-side)
 *   BT_COOKIE        persisted sc_clearance WAF cookie ("sc_clearance=...")
 *   BT_COOKIE_TS     epoch ms when the cookie was stored
 *
 * Months are plain calendar months, Ramadan included: the source's
 * "Ramadan: Feb-Mars" table has exactly the same times as its February and
 * March tables, so it is not used.
 */

var CITY = 'Helsingborg, SE';
var TIMEZONE = 'Europe/Stockholm';
var PAGE_URL = 'https://www.islamiskaforbundet.se/bonetider/';
var SOURCE_URL = 'https://www.islamiskaforbundet.se/wp-content/plugins/bonetider/Bonetider_Widget.php';
var VERIFY_URL = 'https://www.islamiskaforbundet.se/.sc-verify/';
var CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

var KEY_MONTHS = 'BT_MONTHS';
var KEY_COOKIE = 'BT_COOKIE';
var KEY_COOKIE_TS = 'BT_COOKIE_TS';

// Month names as the source's month list spells them.
var SV_MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni',
  'juli', 'augusti', 'september', 'oktober', 'november', 'december'];

var CACHE_KEY = 'bt_v1';
var CACHE_TTL_SECONDS = 600;                // hot cache on top of Properties
var FRESH_MAX_DAYS = 7;                     // re-fetch from source at most weekly
var COOKIE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // clearance cookie reuse window
var POW_MAX_ITERATIONS = 2000000;           // safety cap — difficulty can rise

function doGet(e) {
  try {
    var force = !!(e && e.parameter && e.parameter.force === '1');
    var city = normalizeCity(e && e.parameter && e.parameter.city);
    var today = todayInStockholm();

    var payload = null;
    if (!force) {
      payload = loadFromCache(city);
      if (payload && !matchesToday(payload, today)) payload = null;
      if (!payload) payload = loadFromProps(today, city);
    }

    if (!payload || !isFresh(payload)) {
      try {
        var fresh = refreshMonths(today, city);
        storeMonths(fresh);
        payload = fresh;
      } catch (err) {
        // Source down or blocking: a week-old copy of this month beats an error.
        if (!payload) throw err;
      }
    }

    cache().put(cacheKeyFor(city), JSON.stringify(payload), CACHE_TTL_SECONDS);
    return jsonResponse(payload);
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

/* --- Time and month selection ---------------------------------------- */

function todayInStockholm() {
  var dateStr = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  return {
    year: parseInt(dateStr.slice(0, 4), 10),
    month: parseInt(dateStr.slice(5, 7), 10),
    dateStr: dateStr
  };
}

/** Normalize the requested city ("<name>, SE" format, safe characters only).
 *  Defaults to Helsingborg — the location is configurable per request, so
 *  the widget can move to another city without redeploying. */
function normalizeCity(raw) {
  var city = raw ? String(raw).trim() : '';
  if (!city) return CITY;
  city = city.replace(/[^A-Za-z0-9ÅÄÖåäöÉéÜüÀàÈè\s,.-]/g, '');
  if (!/, SE$/i.test(city)) {
    city = city.split(',')[0].trim();
    if (city) city += ', SE';
  }
  return city || CITY;
}

function cityDisplayName(city) {
  return city.split(',')[0].trim();
}

function cacheKeyFor(city) {
  return CACHE_KEY + '_' + cityDisplayName(city).toLowerCase();
}

function matchesToday(payload, today) {
  return payload
    && String(payload.month) === String(today.month)
    && payload.year === today.year;
}

function isFresh(payload) {
  if (!payload || !payload.updated_at) return false;
  // updated_at is stored as epoch ms; old ISO strings parse to NaN -> refetch.
  var ageMs = Date.now() - Number(payload.updated_at);
  return ageMs < FRESH_MAX_DAYS * 24 * 60 * 60 * 1000;
}

function nextMonthOf(today) {
  var m = today.month + 1;
  var y = today.year;
  if (m > 12) { m = 1; y += 1; }
  return { month: m, year: y };
}

/* --- Storage ---------------------------------------------------------- */

function loadFromCache(city) {
  try {
    var raw = cache().get(cacheKeyFor(city));
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function loadFromProps(today, city) {
  try {
    var raw = props().getProperty(KEY_MONTHS);
    if (!raw) return null;
    var stored = JSON.parse(raw);
    if (!matchesToday(stored, today)) return null;
    if (stored.city !== cityDisplayName(city)) return null;
    if (!stored.days || !stored.days.length) return null;
    return stored;
  } catch (e) {
    return null;
  }
}

function storeMonths(payload) {
  props().setProperty(KEY_MONTHS, JSON.stringify(payload));
}

function readCookie() {
  try {
    var ts = Number(props().getProperty(KEY_COOKIE_TS) || 0);
    if (Date.now() - ts > COOKIE_MAX_AGE_MS) return '';
    return props().getProperty(KEY_COOKIE) || '';
  } catch (e) {
    return '';
  }
}

function storeCookie(cookieValue) {
  props().setProperty(KEY_COOKIE, 'sc_clearance=' + cookieValue);
  props().setProperty(KEY_COOKIE_TS, String(Date.now()));
}

/* --- Source fetching + WAF challenge ---------------------------------- */

/** Fetch the current month table + next month's table from the source.
 *  "next" is always included so the client can target tomorrow's Fajr
 *  after Isha at month end. It is empty while the source has not
 *  published next month yet. */
function refreshMonths(today, city) {
  var index = fetchMonthIndex();

  var curValue = index[today.year + '-' + today.month];
  if (!curValue) {
    throw new Error('Månad ' + today.year + '-' + today.month + ' finns inte i bönetidskällans lista');
  }
  var curDays = parseMonthTable(fetchMonthTable(curValue, city));
  if (!curDays.length) {
    throw new Error('Inga rader i bönetidstabellen för ' + today.year + '-' + today.month);
  }

  var next = nextMonthOf(today);
  var nextValue = index[next.year + '-' + next.month];
  var nextDays = nextValue ? parseMonthTable(fetchMonthTable(nextValue, city)) : [];

  return {
    ok: true,
    city: cityDisplayName(city),
    month: String(today.month),
    year: today.year,
    days: curDays,
    next: { month: String(next.month), year: next.year, days: nextDays },
    updated_at: Date.now()
  };
}

/** The source does not take a calendar month. It takes the value of an
 *  option in its month list, which spans two years, e.g.
 *    1–12 = Jan–Dec 2026, 13 = "2027" heading, 14–25 = Jan–Dec 2027,
 *    26 = "Ramadan: Feb-Mars".
 *  Read that list from the public page and return { 'YYYY-M': value }. */
function fetchMonthIndex() {
  var html = fetchFromSource(getSourcePage, function (h) {
    return /id="ifis_bonetider_page_months"/i.test(h);
  });
  var index = parseMonthIndex(html);
  if (!Object.keys(index).length) {
    throw new Error('Kunde inte läsa bönetidskällans månadslista');
  }
  return index;
}

/** Year headings ("----------2027----------") set the year for the month
 *  options that follow; anything else (the Ramadan table) is skipped. */
function parseMonthIndex(html) {
  var select = html.match(/<select[^>]*id="ifis_bonetider_page_months"[^>]*>([\s\S]*?)<\/select>/i);
  if (!select) return {};

  var index = {};
  var year = null;
  var optRe = /<option[^>]*value="(\d+)"[^>]*>([\s\S]*?)<\/option>/gi, m;
  while ((m = optRe.exec(select[1]))) {
    var label = m[2].replace(/<[^>]+>/g, '').replace(/-/g, ' ').trim().toLowerCase();
    if (/^\d{4}$/.test(label)) {
      year = parseInt(label, 10);
      continue;
    }
    var month = SV_MONTHS.indexOf(label) + 1;
    if (month && year) index[year + '-' + month] = m[1];
  }
  return index;
}

/** Fetch one month table by its month-list value. */
function fetchMonthTable(value, city) {
  var params = {
    ifis_bonetider_page_city: city,
    ifis_bonetider_page_month: String(value)
  };
  return fetchFromSource(function (cookie) { return postSource(params, cookie); }, isTable);
}

/** Run a source request, solving the Simply.com proof-of-work challenge
 *  when it comes back challenged (HTTP 454 "Checking your browser"). */
function fetchFromSource(request, isWanted) {
  var html = request(readCookie());
  if (isWanted(html)) return html;

  var challenge = extractChallenge(html);
  if (!challenge) {
    throw new Error('Bönetider-källan blockerar förfrågan (ingen lösbar utmaning)');
  }

  var nonce = solvePoW(challenge.token, challenge.difficulty);
  var cookie = verifyChallenge(challenge, nonce);
  storeCookie(cookie);

  var retryHtml = request('sc_clearance=' + cookie);
  if (!isWanted(retryHtml)) {
    throw new Error('Bönetider-källan blockerar fortfarande efter utmaningen');
  }
  return retryHtml;
}

function getSourcePage(cookie) {
  var headers = { 'User-Agent': CHROME_UA };
  if (cookie) headers['Cookie'] = cookie;
  var resp = UrlFetchApp.fetch(PAGE_URL, {
    method: 'get',
    headers: headers,
    muteHttpExceptions: true
  });
  return resp.getContentText();
}

function postSource(params, cookie) {
  var headers = { 'User-Agent': CHROME_UA };
  if (cookie) headers['Cookie'] = cookie;
  var resp = UrlFetchApp.fetch(SOURCE_URL, {
    method: 'post',
    payload: params,
    headers: headers,
    muteHttpExceptions: true,
    timeout: 20
  });
  return resp.getContentText();
}

function isTable(html) {
  return html && /<table[^>]*>[\s\S]*<tbody[^>]*>/i.test(html);
}

/** Extract the challenge parameters from the WAF page. Captured
 *  independently so the markup order does not matter. */
function extractChallenge(html) {
  var t = html.match(/var\s+T="([0-9a-f]{64})"/i);
  var ts = html.match(/\bTS="(\d+)"/i);
  var d = html.match(/\bD=(\d+)/i);
  if (t && ts && d) {
    return { token: t[1], ts: ts[1], difficulty: parseInt(d[1], 10) };
  }
  return null;
}

/** Find the nonce n where sha256(T + ":" + n) has >= D leading zero bits. */
function solvePoW(token, difficulty) {
  for (var n = 0; n < POW_MAX_ITERATIONS; n++) {
    var digest = Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256, token + ':' + n, Utilities.Charset.UTF_8);
    if (leadingZeroBits(digest) >= difficulty) return String(n);
  }
  throw new Error('Bönetider-utmaningen är för svår (D=' + difficulty + ')');
}

function leadingZeroBits(bytes) {
  var bits = 0;
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] & 0xFF; // computeDigest returns signed bytes in GAS
    for (var s = 7; s >= 0; s--) {
      if ((b >> s) & 1) return bits;
      bits++;
    }
  }
  return bits;
}

/** POST the solved nonce to /.sc-verify/ and return the clearance cookie. */
function verifyChallenge(challenge, nonce) {
  var resp = UrlFetchApp.fetch(VERIFY_URL, {
    method: 'post',
    payload: { ts: challenge.ts, nonce: nonce, token: challenge.token },
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': CHROME_UA,
      'Origin': 'https://www.islamiskaforbundet.se',
      'Referer': PAGE_URL
    },
    muteHttpExceptions: true,
    timeout: 20
  });

  try {
    var json = JSON.parse(resp.getContentText());
    if (json.ok && json.cookie) return String(json.cookie);
  } catch (e) { /* fall through to Set-Cookie header */ }

  var setCookie = resp.getHeaders()['Set-Cookie'];
  if (setCookie) {
    var m = String(setCookie).match(/sc_clearance=([^;]+)/i);
    if (m) return m[1];
  }

  throw new Error('WAF-verifieringen avvisades (status ' + resp.getResponseCode() + ')');
}

/* --- Table parsing ----------------------------------------------------- */

/** Parse the monthly table, mapping columns by thead header text (never by
 *  position, so added or reordered columns do no harm). Missing columns
 *  are simply omitted from each row. */
function parseMonthTable(html) {
  var theadM = html.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i);
  if (!theadM) return [];

  var headers = [];
  var thRe = /<th[^>]*>([\s\S]*?)<\/th>/gi, thm;
  while ((thm = thRe.exec(theadM[1]))) {
    headers.push(thm[1].replace(/<[^>]+>/g, '').trim().toLowerCase());
  }

  var idx = {};
  for (var i = 0; i < headers.length; i++) idx[headers[i]] = i;
  if (idx['dat'] == null) return [];

  var tbodyM = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  if (!tbodyM) return [];

  // The source table has UNCLOSED rows (<tr> with no </tr> between rows),
  // so split rows on the next <tr> boundary instead of a closing tag.
  // Keep only chunks that actually contain cells (robust against engines
  // that differ on leading empty chunks in regex splits).
  var splitChunks = tbodyM[1].split(/<tr[^>]*>/i);
  var rowChunks = [];
  for (var s = 0; s < splitChunks.length; s++) {
    if (/<td[^>]*>/i.test(splitChunks[s])) rowChunks.push(splitChunks[s]);
  }

  var days = [];
  for (var r = 0; r < rowChunks.length; r++) {
    var cells = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi, tdm;
    while ((tdm = tdRe.exec(rowChunks[r]))) {
      cells.push(tdm[1].replace(/<[^>]+>/g, '').trim());
    }

    var day = parseInt(cells[idx['dat']], 10);
    if (!day) continue;

    var entry = { day: day };
    var names = ['fajr', 'shuruk', 'dhohr', 'asr', 'magrib', 'isha'];
    for (var j = 0; j < names.length; j++) {
      var k = names[j];
      if (idx[k] != null && cells[idx[k]]) entry[k] = cells[idx[k]];
    }
    days.push(entry);
  }
  return days;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function props() {
  return PropertiesService.getScriptProperties();
}

function cache() {
  return CacheService.getScriptCache();
}
