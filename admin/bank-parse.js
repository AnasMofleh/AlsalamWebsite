/*
 * Reads a Swedbank statement export into clean rows (used by admin/bank.html,
 * and by Node for testing). Two formats are known:
 *
 *  - Excel export "Transaktioner <produkt>" / "Transactions <product>" (Swedish
 *    or English headers): header rows with period, created time, clearing and
 *    account number, then Radnummer | Bokföringsdatum | Transaktionsdatum |
 *    Valutadatum | Transaktionstyp | Referens | Belopp | Bokfört saldo.
 *  - CSV "* Transaktionsrapport Period A – B Skapad …" with the columns
 *    Radnr | Clnr | Kontonr | Produkt | Valuta | Bokfdag | Transdag |
 *    Valutadag | Referens | Text | Belopp | Saldo.
 *
 * Other banks' exports work too when their headers use the same words.
 *
 * parseStatement(grid, fileName) takes the sheet as an array of rows (arrays
 * of cell values) and returns
 *   { account, clearing, product, periodStart, periodEnd, created, fileName,
 *     rows: [[booked, trans, value, type, ref, amount, balance], ...]  (oldest first),
 *     minBooked, maxBooked, sumIn, sumOut, warnings: [] }
 * or throws an Error with a Swedish message.
 */
(function (root) {
    'use strict';

    var COLS = {
        booked: ['bokföringsdatum', 'bokföringsdag', 'bokfdag', 'bokförd', 'booked date', 'booking date'],
        trans: ['transaktionsdatum', 'transaktionsdag', 'transdag', 'transaction date'],
        value: ['valutadatum', 'valutadag', 'value date'],
        type: ['transaktionstyp', 'transaction type', 'text', 'beskrivning', 'description'],
        ref: ['referens', 'reference'],
        amount: ['belopp', 'amount'],
        balance: ['bokfört saldo', 'booked balance', 'saldo', 'balance'],
        account: ['kontonr', 'kontonummer', 'account number'],
        clearing: ['clnr', 'clearingnummer', 'clearing number'],
        product: ['produkt', 'product']
    };

    // The English export names the same transaction types in English: store them in Swedish
    var TYPE_SV = [
        [/^bank giro payment by internet$/i, 'Bg-bet. via internet'],
        [/^postal giro payment by internet$/i, 'Pg-bet. via internet'],
        [/^bank giro$/i, 'Bankgiro inbetalning'],
        [/^direct debit payment$/i, 'Autogiro inbetalning'],
        [/^direct debit$/i, 'Autogiro'],
        [/^card purchase\/withdrawal$/i, 'Kortköp/uttag'],
        [/^fee bank services acc to invoice$/i, 'Pris banktjänster enligt faktura'],
        [/^invoice per advice$/i, 'Faktura enligt avisering'],
        [/^deposit$/i, 'Insättning'],
        [/^transfer$/i, 'Överföring']
    ];

    // Card purchases come through in 7-bit Swedish (St1 R{nnarbanan = Rönnarbanan)
    var SEVEN_BIT = { '{': 'ä', '}': 'å', '|': 'ö', '[': 'Ä', ']': 'Å', '\\': 'Ö', '`': 'é' };

    function norm(s) {
        return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function findHeader(grid) {
        for (var i = 0; i < Math.min(grid.length, 40); i++) {
            var cells = (grid[i] || []).map(norm);
            var has = function (names) { return cells.some(function (c) { return names.indexOf(c) !== -1; }); };
            if (has(COLS.booked) && has(COLS.amount)) {
                var idx = {};
                Object.keys(COLS).forEach(function (key) {
                    for (var c = 0; c < cells.length; c++) {
                        if (COLS[key].indexOf(cells[c]) !== -1) { idx[key] = c; break; }
                    }
                });
                return { row: i, idx: idx };
            }
        }
        return null;
    }

    function pad(n) { return (n < 10 ? '0' : '') + n; }

    function toIsoDate(v) {
        if (v == null || v === '') return '';
        if (v instanceof Date && !isNaN(v)) {
            return v.getFullYear() + '-' + pad(v.getMonth() + 1) + '-' + pad(v.getDate());
        }
        if (typeof v === 'number' && v > 20000 && v < 80000) {
            // Excel serial date
            var d = new Date(Math.round((v - 25569) * 86400000));
            return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
        }
        var s = String(v).trim();
        var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
        if (m) return m[1] + '-' + m[2] + '-' + m[3];
        m = /^(\d{2})(\d{2})(\d{2})$/.exec(s);          // 260105
        if (m) return '20' + m[1] + '-' + m[2] + '-' + m[3];
        return '';
    }

    function toNumber(v) {
        if (typeof v === 'number') return isFinite(v) ? v : NaN;
        var s = String(v == null ? '' : v).replace(/[\s\u00a0]/g, '').replace(/\u2212/g, '-');
        if (!s) return NaN;
        if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');   // 1.234,56
        else s = s.replace(/,/g, '');                                          // 1,234.56
        return /^-?\d+(\.\d+)?$/.test(s) ? parseFloat(s) : NaN;
    }

    function typeSv(t) {
        var s = String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
        for (var i = 0; i < TYPE_SV.length; i++) {
            if (TYPE_SV[i][0].test(s)) return TYPE_SV[i][1];
        }
        return s;
    }

    function fixRef(r) {
        var s = String(r == null ? '' : r).replace(/\s+/g, ' ').trim();
        if (/[{}|\[\]\\`]/.test(s) && !/[åäöÅÄÖ]/.test(s)) {
            s = s.replace(/[{}|\[\]\\`]/g, function (c) { return SEVEN_BIT[c]; });
        }
        return s;
    }

    function digits(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

    /** Chronological order: decide from the running balance, else from the dates. */
    function isNewestFirst(rows) {
        var fwd = 0, back = 0;
        for (var i = 0; i + 1 < rows.length; i++) {
            var a = rows[i], b = rows[i + 1];
            if (a[6] === null || b[6] === null) continue;
            if (Math.abs(b[6] - b[5] - a[6]) < 0.005) fwd++;        // b comes after a
            if (Math.abs(a[6] - a[5] - b[6]) < 0.005) back++;       // a comes after b
        }
        if (fwd !== back) return back > fwd;
        return rows.length > 1 && rows[0][0] > rows[rows.length - 1][0];
    }

    function parseStatement(grid, fileName) {
        var header = findHeader(grid);
        if (!header) {
            throw new Error('Hittar inga kolumner för bokföringsdag och belopp. Är det ett kontoutdrag?');
        }
        var idx = header.idx;
        var meta = grid.slice(0, header.row).map(function (r) {
            return (r || []).filter(function (c) { return c != null && c !== ''; }).join(' ');
        }).join(' \n ');

        var out = {
            fileName: fileName || '',
            account: '', clearing: '', product: '',
            periodStart: '', periodEnd: '', created: '',
            rows: [], minBooked: '', maxBooked: '', sumIn: 0, sumOut: 0, warnings: []
        };

        // "2026-01-01 till 2026-04-05", "… to …", "Period 2026-04-01 – 2026-07-01" (any dash)
        var m = /(\d{4}-\d{2}-\d{2})\s*(?:till|to|[^\w\s]{1,3})\s*(\d{4}-\d{2}-\d{2})/i.exec(meta);
        if (m && m[1] <= m[2]) { out.periodStart = m[1]; out.periodEnd = m[2]; }
        m = /(?:skapad|created)\s+(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?/i.exec(meta);
        if (m) out.created = m[1] + (m[2] ? ' ' + (m[2].length === 4 ? '0' + m[2] : m[2]) : '');
        m = /(?:kontonummer|account number)\s*:?\s*([\d][\d\s-]{4,})/i.exec(meta);
        if (m) out.account = digits(m[1]);
        m = /(?:clearingnummer|clearing number)\s*:?\s*([\d][\d\s-]{2,})/i.exec(meta);
        if (m) out.clearing = m[1].replace(/[^\d-]/g, '');
        m = /^\s*(?:transaktioner|transactions)\s+(.+?)\s*$/im.exec(meta.split(' \n ')[0] || '');
        if (m) out.product = m[1];

        var rows = [];
        var skipped = 0;
        for (var i = header.row + 1; i < grid.length; i++) {
            var r = grid[i] || [];
            if (!r.some(function (c) { return c != null && String(c).trim() !== ''; })) continue;
            var booked = toIsoDate(r[idx.booked]);
            var amount = toNumber(r[idx.amount]);
            if (!booked || isNaN(amount)) { skipped++; continue; }
            var bal = idx.balance != null ? toNumber(r[idx.balance]) : NaN;
            rows.push([
                booked,
                idx.trans != null ? toIsoDate(r[idx.trans]) : '',
                idx.value != null ? toIsoDate(r[idx.value]) : '',
                idx.type != null ? typeSv(r[idx.type]) : '',
                idx.ref != null ? fixRef(r[idx.ref]) : '',
                Math.round(amount * 100) / 100,
                isNaN(bal) ? null : Math.round(bal * 100) / 100
            ]);
            if (!out.account && idx.account != null) out.account = digits(r[idx.account]);
            if (!out.clearing && idx.clearing != null) out.clearing = String(r[idx.clearing] || '').replace(/[^\d-]/g, '');
            if (!out.product && idx.product != null) out.product = String(r[idx.product] || '').trim();
        }
        if (skipped) out.warnings.push(skipped + ' rader utan datum eller belopp hoppades över.');
        if (!rows.length && !out.periodStart) throw new Error('Filen innehåller inga transaktioner.');
        if (!out.account) throw new Error('Kontonumret hittades inte i filen.');

        if (isNewestFirst(rows)) rows.reverse();
        rows.forEach(function (r) {
            if (!out.minBooked || r[0] < out.minBooked) out.minBooked = r[0];
            if (!out.maxBooked || r[0] > out.maxBooked) out.maxBooked = r[0];
            if (r[5] >= 0) out.sumIn += r[5]; else out.sumOut += r[5];
        });
        out.sumIn = Math.round(out.sumIn * 100) / 100;
        out.sumOut = Math.round(out.sumOut * 100) / 100;
        out.rows = rows;
        if (!out.periodStart) {
            out.periodStart = out.minBooked;
            out.periodEnd = out.maxBooked;
            out.warnings.push('Filen anger ingen period: första och sista bokföringsdag används.');
        }
        return out;
    }

    /** Minimal CSV reader: quotes, and the delimiter that appears most in the first lines. */
    function parseCsv(text) {
        var head = text.split(/\r?\n/).slice(0, 5).join('\n');
        var delim = [';', ',', '\t'].sort(function (a, b) {
            return head.split(b).length - head.split(a).length;
        })[0];
        var rows = [], row = [], cell = '', q = false;
        for (var i = 0; i < text.length; i++) {
            var ch = text[i];
            if (q) {
                if (ch === '"') {
                    if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
                } else cell += ch;
            } else if (ch === '"') {
                q = true;
            } else if (ch === delim) {
                row.push(cell); cell = '';
            } else if (ch === '\n' || ch === '\r') {
                if (ch === '\r' && text[i + 1] === '\n') i++;
                row.push(cell); rows.push(row); row = []; cell = '';
            } else cell += ch;
        }
        if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
        return rows;
    }

    /** Bytes of a CSV → text: UTF-8 when valid, else Windows-1252 (what Swedbank uses). */
    function decodeCsv(bytes) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\ufeff/, '');
        } catch (e) {
            return new TextDecoder('windows-1252').decode(bytes);
        }
    }

    /**
     * SheetJS worksheet → array of rows. Swedbank's Excel files declare a
     * sheet size of only the first 9 rows (A1:L9), so the range is
     * recomputed from the cells that are really there.
     */
    function gridFromSheet(XLSX, ws) {
        var maxR = 0, maxC = 0, any = false;
        Object.keys(ws).forEach(function (k) {
            if (k.charAt(0) === '!') return;
            var a = XLSX.utils.decode_cell(k);
            if (a.r > maxR) maxR = a.r;
            if (a.c > maxC) maxC = a.c;
            any = true;
        });
        if (any) ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
        return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true });
    }

    var api = {
        parseStatement: parseStatement, parseCsv: parseCsv, decodeCsv: decodeCsv,
        gridFromSheet: gridFromSheet, toIsoDate: toIsoDate, toNumber: toNumber
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.BankParse = api;
})(this);
