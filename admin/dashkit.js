/**
 * DashKit: the small chart and layout toolkit shared by the admin dashboards
 * (admin/bank.html and admin/elevstatistik.html). Plain SVG and DOM, no library.
 *
 * Text always goes in via textContent, never as HTML.
 *
 * Chart rules (dataviz method): thin columns (≤ 24 px) with a 4 px rounded
 * data end, 2 px gaps between stacked segments, 2 px lines, recessive grid,
 * a tooltip on every mark, keyboard focus on every mark, and a table view
 * next to each chart (the page adds a .table-toggle button for it).
 */
(function (root) {
    'use strict';

    var GAS_URL = 'https://script.google.com/macros/s/AKfycbwjSkxeJNx8akQSNlnkEuOm-Rd8j2KbhFJsnfjb2AQ1USq3EhlHkAJ4ASXix-qdouom/exec';
    var PASSWORD_KEY = 'alsalam_admin_password';
    var GRID = '#e7e7e7', AXIS = '#c2c2c2';

    var MONTHS = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
    var MONTHS_LONG = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];

    // ── DOM ──────────────────────────────────────────────────
    function $(id) { return document.getElementById(id); }
    function build(el, attrs, kids) {
        Object.keys(attrs || {}).forEach(function (k) {
            var v = attrs[k];
            if (v == null || v === false) return;
            if (k === 'text') el.textContent = v;
            else if (k === 'class') el.setAttribute('class', v);
            else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
            else el.setAttribute(k, v === true ? '' : v);
        });
        (kids || []).forEach(function (c) {
            if (c == null || c === false) return;
            el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        });
        return el;
    }
    function h(tag, attrs, kids) { return build(document.createElement(tag), attrs, kids); }
    function s(tag, attrs, kids) { return build(document.createElementNS('http://www.w3.org/2000/svg', tag), attrs, kids); }
    function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

    function feedback(id, msg, type) {
        var el = $(id);
        el.className = 'admin-feedback' + (msg ? ' ' + (type || 'info') : '');
        el.textContent = msg || '';
    }

    // ── Backend ──────────────────────────────────────────────
    function api(action, params) {
        var body = new URLSearchParams();
        body.append('action', action);
        body.append('password', sessionStorage.getItem(PASSWORD_KEY) || '');
        Object.keys(params || {}).forEach(function (k) { body.append(k, params[k]); });
        return fetch(GAS_URL, { method: 'POST', body: body }).then(function (r) { return r.json(); });
    }
    function hasPassword() { return !!sessionStorage.getItem(PASSWORD_KEY); }
    function logout() {
        sessionStorage.removeItem('alsalam_admin_auth');
        sessionStorage.removeItem(PASSWORD_KEY);
        location.href = '/admin/';
    }

    // ── Formatting ───────────────────────────────────────────
    var NF0 = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 });
    var NFC = new Intl.NumberFormat('sv-SE', { notation: 'compact', maximumFractionDigits: 1 });
    function num(n) { return NF0.format(n); }
    function kr(n) { return NF0.format(Math.round(n)) + '\u00a0kr'; }
    function signedKr(n) { return (n < 0 ? '−' : '') + kr(Math.abs(n)); }
    function pct(n) { return NF0.format(n) + '\u00a0%'; }
    function compact(n) { return Math.abs(n) < 10000 ? NF0.format(n) : NFC.format(n); }
    function pad2(n) { return (n < 10 ? '0' : '') + n; }
    function daysIn(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
    function dayMs(iso) { return Date.parse(iso + 'T00:00:00Z'); }
    function isoOf(ms) { return new Date(ms).toISOString().slice(0, 10); }
    function nextDay(iso) { return isoOf(dayMs(iso) + 86400000); }
    function prevDay(iso) { return isoOf(dayMs(iso) - 86400000); }
    function ymLabel(ym) { var p = ym.split('-'); return MONTHS_LONG[+p[1] - 1] + ' ' + p[0]; }
    function ymShort(ym) { var p = ym.split('-'); return MONTHS[+p[1] - 1] + ' ' + p[0].slice(2); }
    function dateLabel(iso) { var p = iso.split('-'); return (+p[2]) + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0]; }
    function capital(sv) { return sv.charAt(0).toUpperCase() + sv.slice(1); }

    // ── Small pieces ─────────────────────────────────────────
    function kpi(label, value, sub, subClass, swatch) {
        return h('div', { class: 'kpi' }, [
            h('div', { class: 'kpi-label' }, [swatch ? h('span', { class: 'swatch', style: 'background:' + swatch }) : null, label]),
            h('div', { class: 'kpi-value', text: value }),
            sub ? h('div', { class: 'kpi-sub ' + (subClass || ''), text: sub }) : null
        ]);
    }

    /** Legend for two or more series (one series needs none). */
    function legend(box, items, kind) {
        clear(box);
        if (items.length < 2) return;
        items.forEach(function (it) {
            box.appendChild(h('span', { class: 'legend-item' }, [
                h('span', { class: kind === 'line' ? 'legend-line' : 'swatch', style: 'background:' + it.color }), it.name
            ]));
        });
    }

    function table(box, head, rows) {
        clear(box);
        box.appendChild(h('table', { class: 'viz-table' }, [
            h('thead', {}, [h('tr', {}, head.map(function (c) { return h('th', { text: c }); }))]),
            h('tbody', {}, rows.map(function (r) { return h('tr', {}, r.map(function (c) { return h('td', { text: c }); })); }))
        ]));
    }

    /** Buttons with data-table="<id>" show and hide that table. */
    function wireTableToggles(scope) {
        (scope || document).querySelectorAll('.table-toggle[data-table]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var t = $(btn.getAttribute('data-table'));
                t.hidden = !t.hidden;
                btn.textContent = t.hidden ? 'Visa som tabell' : 'Dölj tabellen';
            });
        });
    }

    function niceScale(min, max, count) {
        if (max <= min) max = min + 1;
        var raw = (max - min) / count;
        var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
        var n = raw / mag;
        var step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
        if (step < 1 && max - min >= 1) step = 1;   // whole numbers for counts
        var lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
        var ticks = [];
        for (var v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
        return { lo: lo, hi: hi, ticks: ticks };
    }

    /** Column with a 4px rounded data end (top), square at the baseline. */
    function barPath(x, y, w, hgt) {
        var r = Math.min(4, w / 2, hgt);
        return 'M' + x + ',' + (y + hgt) + 'V' + (y + r) + 'Q' + x + ',' + y + ' ' + (x + r) + ',' + y +
            'H' + (x + w - r) + 'Q' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + r) + 'V' + (y + hgt) + 'Z';
    }

    function makeTip(wrap) {
        var tip = h('div', { class: 'viz-tooltip', role: 'status' });
        tip.hidden = true;
        wrap.appendChild(tip);
        return tip;
    }
    function showTip(tip, wrap, x, y, title, rows) {
        clear(tip);
        tip.appendChild(h('div', { class: 'tt-title', text: title }));
        rows.forEach(function (r) {
            tip.appendChild(h('div', { class: 'tt-row' }, [
                h('span', { class: 'tt-key' + (r.color ? '' : ' none'), style: r.color ? 'background:' + r.color : null }),
                h('strong', { text: r.value }),
                h('span', { class: 'tt-label', text: r.label })
            ]));
        });
        tip.hidden = false;
        var left = x + 14;
        if (left + tip.offsetWidth > wrap.clientWidth) left = x - 14 - tip.offsetWidth;
        tip.style.left = Math.max(0, left) + 'px';
        tip.style.top = Math.max(0, y - tip.offsetHeight / 2) + 'px';
    }

    /**
     * Column chart. cfg: {
     *   labels, series: [{ name, color, values }], stacked (bool),
     *   fmt (tooltip value), tick (axis value), max (fixed top, e.g. 100),
     *   flags (per column: show * after the label), emphasis (index or -1),
     *   title(i), extra(i) → [{ label, value }], onSelect(i) (optional), ariaLabel, height
     * }
     */
    function columnChart(wrap, cfg) {
        clear(wrap);
        var fmt = cfg.fmt || num, tick = cfg.tick || compact;
        var flags = cfg.flags || [];
        var W = Math.max(wrap.clientWidth, 280), H = cfg.height || 270, m = { t: 12, r: 6, b: 28, l: 56 };
        var pw = W - m.l - m.r, ph = H - m.t - m.b, n = cfg.labels.length;
        var max = 0;
        for (var j = 0; j < n; j++) {
            if (cfg.stacked) {
                var sum = 0;
                cfg.series.forEach(function (sr) { sum += Math.max(0, sr.values[j] || 0); });
                if (sum > max) max = sum;
            } else {
                cfg.series.forEach(function (sr) { if ((sr.values[j] || 0) > max) max = sr.values[j]; });
            }
        }
        var sc = niceScale(0, cfg.max || max || 1, 4);
        var y = function (v) { return m.t + ph - (v - sc.lo) / (sc.hi - sc.lo) * ph; };
        var svg = s('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': cfg.ariaLabel || '' });

        sc.ticks.forEach(function (t) {
            svg.appendChild(s('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), stroke: t === 0 ? AXIS : GRID, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }));
            svg.appendChild(s('text', { x: m.l - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'tick', text: tick(t) }));
        });

        var band = pw / n, ns = cfg.stacked ? 1 : cfg.series.length;
        var bw = Math.max(2, Math.min(24, (band - 10 - 2 * (ns - 1)) / ns));
        var groupW = bw * ns + 2 * (ns - 1);
        var labelEvery = Math.max(1, Math.ceil(36 / band));
        var tip;

        for (var i = 0; i < n; i++) {
            (function (i) {
                var cx = m.l + band * i + band / 2, x0 = cx - groupW / 2;
                var g = s('g', { opacity: cfg.emphasis >= 0 && cfg.emphasis !== i ? 0.3 : 1 });
                if (cfg.stacked) {
                    var base = 0, parts = [];
                    cfg.series.forEach(function (sr) { var v = Math.max(0, sr.values[i] || 0); if (v > 0) parts.push([sr, v]); });
                    parts.forEach(function (p, k) {
                        var top = base + p[1];
                        var yTop = y(top), yBase = y(base);
                        var isTop = k === parts.length - 1;
                        var hgt = yBase - yTop - (isTop ? 0 : 2);   // 2px surface gap above lower segments
                        if (!isTop) yTop += 2;
                        if (hgt > 0) {
                            g.appendChild(isTop
                                ? s('path', { d: barPath(x0, yTop, bw, hgt), fill: p[0].color })
                                : s('rect', { x: x0, y: yTop, width: bw, height: hgt, fill: p[0].color }));
                        }
                        base = top;
                    });
                } else {
                    cfg.series.forEach(function (sr, k) {
                        var v = sr.values[i] || 0;
                        if (v <= 0) return;
                        g.appendChild(s('path', { d: barPath(x0 + k * (bw + 2), y(v), bw, y(0) - y(v)), fill: sr.color }));
                    });
                }
                svg.appendChild(g);
                if (i % labelEvery === 0) {
                    svg.appendChild(s('text', { x: cx, y: H - 8, 'text-anchor': 'middle', class: 'tick', text: cfg.labels[i] + (flags[i] ? '*' : '') }));
                }
                var rows = function () {
                    return cfg.series.map(function (sr) { return { color: sr.color, value: fmt(sr.values[i] || 0), label: sr.name.toLowerCase() }; })
                        .concat(cfg.extra ? cfg.extra(i) : []);
                };
                var title = cfg.title ? cfg.title(i) : cfg.labels[i];
                var label = title + ': ' + rows().map(function (r) { return r.label + ' ' + r.value; }).join(', ');
                var hit = s('rect', { x: m.l + band * i, y: m.t, width: band, height: ph, fill: 'transparent', class: 'hit' + (cfg.onSelect ? ' selectable' : ''), tabindex: 0, 'aria-label': label });
                var show = function () { showTip(tip, wrap, Math.min(cx + band / 2, W - 10), m.t + ph / 3, title, rows()); };
                hit.addEventListener('pointerenter', show);
                hit.addEventListener('focus', show);
                hit.addEventListener('pointerleave', function () { tip.hidden = true; });
                hit.addEventListener('blur', function () { tip.hidden = true; });
                if (cfg.onSelect) {
                    hit.addEventListener('click', function () { cfg.onSelect(i); });
                    hit.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cfg.onSelect(i); } });
                }
                svg.appendChild(hit);
            })(i);
        }
        wrap.appendChild(svg);
        tip = makeTip(wrap);
    }

    /**
     * Step-line chart over dates. cfg: { series: [{ name, color, points: [[iso, value]] }],
     * start, end, fmt, ariaLabel }. The value holds until the next point.
     */
    function lineChart(wrap, cfg) {
        clear(wrap);
        var fmt = cfg.fmt || num;
        var W = Math.max(wrap.clientWidth, 280), H = 270, m = { t: 14, r: 12, b: 28, l: 64 };
        var ph = H - m.t - m.b;
        var t0 = dayMs(cfg.start), t1 = Math.max(dayMs(cfg.end), t0 + 86400000);
        var min = Infinity, max = -Infinity;
        cfg.series.forEach(function (sr) { sr.points.forEach(function (p) { if (p[1] < min) min = p[1]; if (p[1] > max) max = p[1]; }); });
        var sc = niceScale(Math.min(0, min), Math.max(max, 1), 4);
        var y = function (v) { return m.t + ph - (v - sc.lo) / (sc.hi - sc.lo) * ph; };

        // Direct labels at the line ends when there is room for each (else the legend carries the names)
        var ends = cfg.series.map(function (sr) { return { sr: sr, y: y(sr.points[sr.points.length - 1][1]) }; }).sort(function (a, b) { return a.y - b.y; });
        var endLabels = cfg.series.length > 1 && cfg.series.length <= 3 && ends.every(function (e, i) { return i === 0 || e.y - ends[i - 1].y >= 16; });
        if (endLabels) m.r = 12 + Math.min(120, 8 + Math.max.apply(null, cfg.series.map(function (sr) { return sr.name.length * 7; })));
        var pw = W - m.l - m.r;
        var x = function (ms) { return m.l + (ms - t0) / (t1 - t0) * pw; };

        var svg = s('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': cfg.ariaLabel || '' });
        sc.ticks.forEach(function (t) {
            svg.appendChild(s('line', { x1: m.l, x2: m.l + pw, y1: y(t), y2: y(t), stroke: t === 0 ? AXIS : GRID, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }));
            svg.appendChild(s('text', { x: m.l - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'tick', text: compact(t) }));
        });

        // x ticks at month starts (days in a short span)
        var spanDays = (t1 - t0) / 86400000;
        var ticks = [];
        if (spanDays <= 45) {
            var stepD = spanDays <= 16 ? 2 : 7;
            for (var d = t0; d <= t1; d += stepD * 86400000) ticks.push([d, String(new Date(d).getUTCDate())]);
        } else {
            var sd = new Date(t0), mm = sd.getUTCMonth() + (sd.getUTCDate() > 1 ? 1 : 0), yy = sd.getUTCFullYear();
            var months = [];
            for (var tms = Date.UTC(yy, mm, 1); tms <= t1; tms = Date.UTC(new Date(tms).getUTCFullYear(), new Date(tms).getUTCMonth() + 1, 1)) months.push(tms);
            var every = Math.max(1, Math.ceil(months.length / Math.max(2, Math.floor(pw / 70))));
            months.forEach(function (tm, i) {
                if (i % every) return;
                var dd = new Date(tm);
                ticks.push([tm, MONTHS[dd.getUTCMonth()] + (dd.getUTCMonth() === 0 || i === 0 ? ' ' + dd.getUTCFullYear() : '')]);
            });
        }
        ticks.forEach(function (tk) {
            svg.appendChild(s('text', { x: x(tk[0]), y: H - 8, 'text-anchor': 'middle', class: 'tick', text: tk[1] }));
        });

        cfg.series.forEach(function (sr) {
            var dPath = '';
            sr.points.forEach(function (p, i) {
                var px = x(dayMs(p[0])), py = y(p[1]);
                dPath += i === 0 ? 'M' + px + ',' + py : 'H' + px + 'V' + py;
            });
            svg.appendChild(s('path', { d: dPath, fill: 'none', stroke: sr.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
            var last = sr.points[sr.points.length - 1];
            svg.appendChild(s('circle', { cx: x(dayMs(last[0])), cy: y(last[1]), r: 4, fill: sr.color, stroke: '#fff', 'stroke-width': 2 }));
            if (endLabels) {
                svg.appendChild(s('text', { x: x(dayMs(last[0])) + 9, y: y(last[1]) + 4, class: 'end-label', text: sr.name }));
            }
        });

        // Crosshair: snaps to the nearest date with a value; arrow keys step through them
        var dates = {};
        cfg.series.forEach(function (sr) { sr.points.forEach(function (p) { dates[p[0]] = true; }); });
        dates = Object.keys(dates).sort();
        var cross = s('line', { y1: m.t, y2: m.t + ph, stroke: AXIS, 'stroke-width': 1, visibility: 'hidden' });
        svg.appendChild(cross);
        var dots = cfg.series.map(function (sr) {
            var c = s('circle', { r: 4, fill: sr.color, stroke: '#fff', 'stroke-width': 2, visibility: 'hidden' });
            svg.appendChild(c);
            return c;
        });
        var overlay = s('rect', { x: m.l, y: m.t, width: pw, height: ph, fill: 'transparent', class: 'overlay', tabindex: 0, 'aria-label': (cfg.ariaLabel || '') + '. Använd piltangenterna.' });
        svg.appendChild(overlay);
        var tip, cur = dates.length - 1;
        var valueAt = function (sr, iso) { var v = null; sr.points.forEach(function (p) { if (p[0] <= iso) v = p[1]; }); return v; };
        var show = function (i) {
            cur = Math.max(0, Math.min(dates.length - 1, i));
            var iso = dates[cur], px = x(dayMs(iso));
            cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
            var rows = [];
            cfg.series.forEach(function (sr, k) {
                var v = valueAt(sr, iso);
                if (v === null) { dots[k].setAttribute('visibility', 'hidden'); return; }
                dots[k].setAttribute('cx', px); dots[k].setAttribute('cy', y(v)); dots[k].setAttribute('visibility', 'visible');
                rows.push({ color: sr.color, value: fmt(v), label: sr.name });
            });
            showTip(tip, wrap, px, m.t + ph / 3, dateLabel(iso), rows);
        };
        var hide = function () { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dots.forEach(function (c) { c.setAttribute('visibility', 'hidden'); }); };
        overlay.addEventListener('pointermove', function (e) {
            var rect = svg.getBoundingClientRect();
            var ms = t0 + (e.clientX - rect.left - m.l) / pw * (t1 - t0);
            var best = 0, bestD = Infinity;
            for (var i = 0; i < dates.length; i++) {
                var dd = Math.abs(dayMs(dates[i]) - ms);
                if (dd < bestD) { bestD = dd; best = i; }
            }
            show(best);
        });
        overlay.addEventListener('pointerleave', hide);
        overlay.addEventListener('focus', function () { show(cur); });
        overlay.addEventListener('blur', hide);
        overlay.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowLeft') { e.preventDefault(); show(cur - 1); }
            if (e.key === 'ArrowRight') { e.preventDefault(); show(cur + 1); }
        });
        wrap.appendChild(svg);
        tip = makeTip(wrap);
    }

    /**
     * Ranked list with meter bars. items: [{ name, value, n?, swatch? }] sorted biggest first.
     * opts: { limit, max, fmt (value), sub(it, total) → text, empty,
     *         scale (bar length relative to this number instead of the biggest item) }
     */
    function barList(box, items, color, opts) {
        opts = opts || {};
        clear(box);
        if (!items.length) { box.appendChild(h('div', { class: 'bl-empty', text: opts.empty || 'Inget under den här perioden.' })); return; }
        var fmt = opts.fmt || num;
        var total = items.reduce(function (a, it) { return a + it.value; }, 0);
        var max = opts.scale || items.reduce(function (a, it) { return Math.max(a, it.value); }, 0) || 1;
        var limit = opts.limit || 8;
        var expanded = box.getAttribute('data-expanded') === '1';
        items.slice(0, expanded ? opts.max || items.length : limit).forEach(function (it) {
            box.appendChild(h('div', {}, [
                h('div', { class: 'bl-head' }, [
                    h('span', { class: 'bl-name', title: it.name }, [
                        it.swatch ? h('span', { class: 'swatch', style: 'background:' + it.swatch }) : null,
                        it.name
                    ]),
                    h('span', { class: 'bl-val', text: fmt(it.value) })
                ]),
                h('div', { class: 'bl-track' }, [it.value > 0
                    ? h('div', { class: 'bl-bar', style: 'width:' + Math.min(100, Math.max(0.5, it.value / max * 100)) + '%;background:' + color })
                    : null]),
                opts.sub ? h('div', { class: 'bl-sub', text: opts.sub(it, total) }) : null
            ]));
        });
        var hiddenCount = Math.min(items.length, opts.max || items.length) - limit;
        if (hiddenCount > 0) {
            box.appendChild(h('button', {
                type: 'button', class: 'table-toggle', text: expanded ? 'Visa färre' : 'Visa ' + hiddenCount + ' till',
                onclick: function () { box.setAttribute('data-expanded', expanded ? '0' : '1'); barList(box, items, color, opts); }
            }));
        }
    }

    /** One horizontal bar split into parts (part-to-whole of 2–3 groups), with labels under it. */
    function splitBar(box, parts, opts) {
        opts = opts || {};
        clear(box);
        var total = parts.reduce(function (a, p) { return a + p.value; }, 0);
        if (!total) { box.appendChild(h('div', { class: 'bl-empty', text: opts.empty || 'Ingen data.' })); return; }
        var bar = h('div', { class: 'split-bar', role: 'img', 'aria-label': parts.map(function (p) { return p.name + ' ' + num(p.value); }).join(', ') });
        parts.forEach(function (p) {
            if (!p.value) return;
            bar.appendChild(h('div', { class: 'split-seg', title: p.name + ': ' + num(p.value), style: 'flex:' + p.value + ';background:' + p.color }));
        });
        box.appendChild(bar);
        box.appendChild(h('div', { class: 'split-labels' }, parts.map(function (p) {
            return h('div', { class: 'split-label' }, [
                h('span', { class: 'swatch', style: 'background:' + p.color }),
                h('span', {}, [h('strong', { text: num(p.value) }), ' ' + p.name + ' · ' + pct(p.value / total * 100)])
            ]);
        })));
    }

    root.DashKit = {
        GAS_URL: GAS_URL, GRID: GRID, AXIS: AXIS, MONTHS: MONTHS, MONTHS_LONG: MONTHS_LONG,
        $: $, h: h, s: s, clear: clear, feedback: feedback,
        api: api, hasPassword: hasPassword, logout: logout,
        num: num, kr: kr, signedKr: signedKr, pct: pct, compact: compact, pad2: pad2, capital: capital,
        daysIn: daysIn, dayMs: dayMs, isoOf: isoOf, nextDay: nextDay, prevDay: prevDay,
        ymLabel: ymLabel, ymShort: ymShort, dateLabel: dateLabel,
        kpi: kpi, legend: legend, table: table, wireTableToggles: wireTableToggles,
        niceScale: niceScale, barPath: barPath, makeTip: makeTip, showTip: showTip,
        columnChart: columnChart, lineChart: lineChart, barList: barList, splitBar: splitBar
    };
})(window);
