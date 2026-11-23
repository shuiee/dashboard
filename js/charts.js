/*
 * charts.js
 * The VESPER live log: a 7-segment readout beside a trace of the last few minutes or hours.
 * Drawn as SVG in a 600 x 100 box stretched to the panel, with strokes that keep their width.
 */
(function () {
  'use strict';
  const F = window.FFOE;
  const NS = 'http://www.w3.org/2000/svg';
  const r1 = n => Math.round(n * 10) / 10;

  /** 7-segment digits as two SVG paths: the lit segments and every segment unlit ("ghost"). */
  function seg7(str, H) {
    const W = H * 0.56, t = H * 0.12, g = H * 0.02, adv = W + H * 0.2, h2 = t / 2, k = H * 0.11;
    const hz = (x1, x2, y) => 'M' + r1(x1) + ' ' + r1(y) + 'L' + r1(x1 + h2) + ' ' + r1(y - h2) + 'L' + r1(x2 - h2) + ' ' + r1(y - h2) +
      'L' + r1(x2) + ' ' + r1(y) + 'L' + r1(x2 - h2) + ' ' + r1(y + h2) + 'L' + r1(x1 + h2) + ' ' + r1(y + h2) + 'Z';
    const vt = (x, y1, y2) => 'M' + r1(x) + ' ' + r1(y1) + 'L' + r1(x + h2) + ' ' + r1(y1 + h2) + 'L' + r1(x + h2) + ' ' + r1(y2 - h2) +
      'L' + r1(x) + ' ' + r1(y2) + 'L' + r1(x - h2) + ' ' + r1(y2 - h2) + 'L' + r1(x - h2) + ' ' + r1(y1 + h2) + 'Z';
    const segs = o => ({
      a: hz(o + h2 + g, o + W - h2 - g, h2), b: vt(o + W - h2, h2 + g, H / 2 - g), c: vt(o + W - h2, H / 2 + g, H - h2 - g),
      d: hz(o + h2 + g, o + W - h2 - g, H - h2), e: vt(o + h2, H / 2 + g, H - h2 - g), f: vt(o + h2, h2 + g, H / 2 - g),
      g: hz(o + h2 + g, o + W - h2 - g, H / 2),
    });
    const map = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', '-': 'g', ' ': '' };
    let lit = '', ghost = '', x = k;
    for (const ch of String(str)) {
      if (ch === '.') { const px = x - adv + W + H * 0.05; lit += 'M' + r1(px) + ' ' + r1(H - t) + 'h' + r1(t) + 'v' + r1(t) + 'h' + r1(-t) + 'Z'; continue; }
      const s = segs(x);
      ghost += s.a + s.b + s.c + s.d + s.e + s.f + s.g;
      (map[ch] || '').split('').forEach(c => { lit += s[c]; });
      x += adv;
    }
    return { lit, ghost, vw: r1(x - adv + W + H * 0.04), vh: r1(H) };
  }

  const COLOR = { green: '#57F7A0', amber: '#FFB33D', red: '#FF4D3D', blue: '#4DB8FF', off: '#8A969B' };

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  class LogChart {
    /** spec: { key, name, unit, digitH, aria } */
    constructor(parent, spec) {
      this.spec = spec;
      const sec = document.createElement('section');
      sec.className = 'log ' + spec.key;
      sec.setAttribute('aria-label', spec.aria + ' live log');
      sec.innerHTML =
        '<div class="log-info">' +
          '<span class="lbl">' + spec.name + '</span>' +
          '<div class="readout"><span data-r="svg"></span><span class="unit">' + spec.unit + '</span></div>' +
          '<span class="small" data-r="sub"></span>' +
          '<span class="small" data-r="mm"></span>' +
        '</div>' +
        '<div class="log-plot">' +
          '<div class="plot" data-r="plot">' +
            '<span class="corner a"></span><span class="corner b"></span><span class="corner c"></span><span class="corner d"></span>' +
            '<span class="scale top" data-r="top"></span><span class="scale bot" data-r="bot"></span>' +
            '<span class="plot-msg" data-r="msg"></span>' +
          '</div>' +
          '<div class="taxis"><span data-r="ax0"></span><span data-r="ax1"></span><span data-r="ax2"></span></div>' +
        '</div>';
      parent.appendChild(sec);
      this.r = {};
      sec.querySelectorAll('[data-r]').forEach(e => { this.r[e.dataset.r] = e; });

      // readout
      const d = el('svg', { role: 'img' });
      const gg = el('g', { transform: 'skewX(-6)' }, d);
      this.ghost = el('path', { class: 'seg-ghost' }, gg);
      this.lit = el('path', {}, gg);
      this.r.svg.replaceWith(d);
      this.digits = d;

      // plot
      const p = el('svg', { viewBox: '0 0 600 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      const nse = { 'vector-effect': 'non-scaling-stroke' };
      el('path', Object.assign({ class: 'grid', d: 'M0 25H600M0 50H600M0 75H600M150 0V100M300 0V100M450 0V100' }, nse), p);
      this.fans = el('path', { class: 'fan' }, p);
      this.limits = el('path', Object.assign({ class: 'limit' }, nse), p);
      this.loadLine = el('path', Object.assign({ class: 'load' }, nse), p);
      this.trace = el('path', Object.assign({ class: 'trace' }, nse), p);
      this.r.plot.prepend(p);
      this.sig = {};
    }

    _set(key, node, attr, v) {
      if (this.sig[key] === v) return;
      this.sig[key] = v;
      if (attr) node.setAttribute(attr, v); else node.textContent = v;
    }

    /** str: what to show ('88.8' for a lamp test, '----' for no data); color: green | amber | red | off */
    readout(str, color, aria) {
      const key = str + '|' + color;
      if (this.sig.digits !== key) {
        this.sig.digits = key;
        const s = seg7(str, this.spec.digitH);
        const c = COLOR[color] || COLOR.green;
        this.digits.setAttribute('width', s.vw); this.digits.setAttribute('height', s.vh);
        this.digits.setAttribute('viewBox', '0 0 ' + s.vw + ' ' + s.vh);
        this.ghost.setAttribute('d', s.ghost); this.ghost.setAttribute('fill', c);
        this.lit.setAttribute('d', s.lit); this.lit.setAttribute('fill', c);
        this.lit.style.filter = 'drop-shadow(0 0 6px ' + c + '80)';
      }
      this._set('aria', this.digits, 'aria-label', aria);
    }

    text(sub, mm) { this._set('sub', this.r.sub, null, sub); this._set('mm', this.r.mm, null, mm); }
    axis(a, b, c) { this._set('ax0', this.r.ax0, null, a); this._set('ax1', this.r.ax1, null, b); this._set('ax2', this.r.ax2, null, c); }

    /**
     * d: { t, y, iEnd, x: [t0, t1], minSpan, dec, color, limits: [values], loadT, fans: [[a, b]], msg }
     * Returns { min, max } of the values on screen (NaN when there are none).
     */
    plot(d) {
      const [x0, x1] = d.x;
      const X = t => (t - x0) / (x1 - x0) * 600;
      let i0 = 0;
      const t = d.t || [], y = d.y || [], iEnd = d.iEnd == null ? -1 : d.iEnd;
      // first index inside the window (binary search)
      let lo = 0, hi = iEnd + 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < x0) lo = m + 1; else hi = m; }
      i0 = lo;
      let vmin = Infinity, vmax = -Infinity;
      for (let i = i0; i <= iEnd; i++) { const v = y[i]; if (Number.isFinite(v)) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; } }
      const has = Number.isFinite(vmin);
      this._set('msg', this.r.msg, null, has ? '' : (d.msg || ''));
      if (!has) {
        ['trace', 'limits', 'loadLine', 'fans'].forEach(k => this._set(k, this[k], 'd', ''));
        this._set('top', this.r.top, null, ''); this._set('bot', this.r.bot, null, '');
        return { min: NaN, max: NaN };
      }
      let a = vmin, b = vmax;
      const pad = Math.max((b - a) * 0.15, (d.minSpan - (b - a)) / 2, 0);
      a -= pad; b += pad;
      const Y = v => r1(96 - (v - a) / (b - a) * 92);

      // trace: one min/max pair per column when there are more points than columns
      let path = '';
      const n = iEnd - i0 + 1;
      if (n <= 1200) {
        let pen = false;
        for (let i = i0; i <= iEnd; i++) {
          const v = y[i];
          if (!Number.isFinite(v)) { pen = false; continue; }
          path += (pen ? 'L' : 'M') + r1(X(t[i])) + ' ' + Y(v);
          pen = true;
        }
      } else {
        let col = null, mn = 0, mx = 0, pen = false;
        const flush = () => { if (col != null) { path += (pen ? 'L' : 'M') + col + ' ' + Y(mn) + 'L' + col + ' ' + Y(mx); pen = true; } };
        for (let i = i0; i <= iEnd; i++) {
          const v = y[i];
          if (!Number.isFinite(v)) continue;
          const c = Math.round(X(t[i]) * 2) / 2;
          if (c !== col) { flush(); col = c; mn = mx = v; } else { if (v < mn) mn = v; if (v > mx) mx = v; }
        }
        flush();
      }
      this._set('trace', this.trace, 'd', path);
      this._set('color', this.trace, 'stroke', COLOR[d.color] || COLOR.green);

      const lim = (d.limits || []).filter(v => v > a && v < b).map(v => 'M0 ' + Y(v) + 'H600').join('');
      this._set('limits', this.limits, 'd', lim);
      const ld = d.loadT != null && d.loadT >= x0 && d.loadT <= x1 ? 'M' + r1(X(d.loadT)) + ' 0V100' : '';
      this._set('loadLine', this.loadLine, 'd', ld);
      const fans = (d.fans || []).map(([fa, fb]) => {
        const xa = Math.max(0, X(fa)), xb = Math.min(600, X(fb));
        return xb > xa ? 'M' + r1(xa) + ' 0H' + r1(Math.max(xb, xa + 0.5)) + 'V100H' + r1(xa) + 'Z' : '';
      }).join('');
      this._set('fans', this.fans, 'd', fans);
      this._set('top', this.r.top, null, b.toFixed(d.dec));
      this._set('bot', this.r.bot, null, a.toFixed(d.dec));
      return { min: vmin, max: vmax };
    }
  }

  F.charts = { seg7, LogChart, COLOR };
})();
