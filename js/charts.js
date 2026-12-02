/*
 * charts.js
 * VESPER instruments, drawn as SVG:
 *   Readout  a 7-segment number with its unlit segments faintly visible
 *   Trace    a live log: the reading over the last few minutes or hours in a 600 x 100 box
 *   Gauge    a vertical bar meter in a bracket frame, for temperature and humidity
 */
(function () {
  'use strict';
  const F = window.FFOE;
  const NS = 'http://www.w3.org/2000/svg';
  const r1 = n => Math.round(n * 10) / 10;
  // brand palette: status colours for lamps and squares; readings are INK, the ethylene trace is ORANGE
  const COLOR = { green: '#D9DAD8', amber: '#E8832A', red: '#C34232', off: '#858685' };
  const INK = '#EDEDEB', ORANGE = '#E8832A', FRAME = '#9FA09F';

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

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

  /** Text, HTML and attribute writes only when the value changes. */
  class Writes {
    constructor() { this.sig = {}; }
    set(key, node, attr, v) {
      if (this.sig[key] === v) return;
      this.sig[key] = v;
      if (attr === 'html') node.innerHTML = v; else if (attr) node.setAttribute(attr, v); else node.textContent = v;
    }
  }

  class Readout {
    /** Replaces `slot` with the digits. */
    constructor(slot, H) {
      this.H = H;
      this.svg = el('svg', { role: 'img' });
      const g = el('g', { transform: 'skewX(-6)' }, this.svg);
      this.ghost = el('path', { class: 'seg-ghost' }, g);
      this.lit = el('path', {}, g);
      slot.replaceWith(this.svg);
      this.key = null;
      this.w = new Writes();
    }
    /** str: what to show ('88.8' for a lamp test, '--.-' for no data); color: green | amber | red | off */
    set(str, color, aria) {
      const key = str + '|' + color;
      if (this.key !== key) {
        this.key = key;
        const s = seg7(str, this.H);
        const c = color === 'off' ? COLOR.off : INK; // readings are off-white; status shows on the lamps
        this.svg.setAttribute('width', s.vw); this.svg.setAttribute('height', s.vh);
        this.svg.setAttribute('viewBox', '0 0 ' + s.vw + ' ' + s.vh);
        this.ghost.setAttribute('d', s.ghost); this.ghost.setAttribute('fill', c);
        this.lit.setAttribute('d', s.lit); this.lit.setAttribute('fill', c);
        this.lit.style.filter = 'drop-shadow(0 0 6px ' + c + '40)';
      }
      this.w.set('aria', this.svg, 'aria-label', aria);
    }
  }

  class Trace {
    constructor(box) {
      this.w = new Writes();
      box.innerHTML =
        '<span class="corner a"></span><span class="corner b"></span><span class="corner c"></span><span class="corner d"></span>' +
        '<span class="scale top"></span><span class="scale bot"></span><span class="plot-msg"></span><div class="plot-labels"></div>';
      [this.top, this.bot, this.msg] = box.querySelectorAll('.scale.top, .scale.bot, .plot-msg');
      this.labels = box.querySelector('.plot-labels');
      const p = el('svg', { viewBox: '0 0 600 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      const nse = { 'vector-effect': 'non-scaling-stroke' };
      el('path', Object.assign({ class: 'grid', d: 'M0 25H600M0 50H600M0 75H600M100 0V100M200 0V100M300 0V100M400 0V100M500 0V100' }, nse), p);
      this.bands = el('path', { class: 'band' }, p);
      this.fans = el('path', { class: 'fan' }, p);
      this.limits = el('path', Object.assign({ class: 'limit' }, nse), p);
      this.lines = el('path', Object.assign({ class: 'fanline' }, nse), p);
      this.loadLine = el('path', Object.assign({ class: 'load' }, nse), p);
      this.trace = el('path', Object.assign({ class: 'trace' }, nse), p);
      box.prepend(p);
    }

    /**
     * d: { t, y, iEnd, x: [t0, t1], minSpan, dec, color, loadT, fans: [[a, b]], msg,
     *      lines: [{ v, label }]  dashed lines with a label (fan thresholds),
     *      bands: [{ lo, hi, label }]  shaded horizontal bands (sensor noise),
     *      include: [values]  kept inside the y range }
     * Returns { min, max } of the values on screen (NaN when there are none).
     */
    plot(d) {
      const W = this.w;
      const [x0, x1] = d.x;
      const X = t => (t - x0) / (x1 - x0) * 600;
      const t = d.t || [], y = d.y || [], iEnd = d.iEnd == null ? -1 : d.iEnd;
      let lo = 0, hi = iEnd + 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < x0) lo = m + 1; else hi = m; }
      const i0 = lo;
      let vmin = Infinity, vmax = -Infinity;
      for (let i = i0; i <= iEnd; i++) { const v = y[i]; if (Number.isFinite(v)) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; } }
      const has = Number.isFinite(vmin);
      W.set('msg', this.msg, null, has ? '' : (d.msg || ''));
      if (!has) {
        ['trace', 'limits', 'loadLine', 'fans', 'lines', 'bands'].forEach(k => W.set(k, this[k], 'd', ''));
        W.set('top', this.top, null, ''); W.set('bot', this.bot, null, '');
        W.set('labels', this.labels, 'html', '');
        return { min: NaN, max: NaN };
      }
      let a = vmin, b = vmax;
      for (const v of d.include || []) { if (v < a) a = v; if (v > b) b = v; }
      const pad = Math.max((b - a) * 0.15, (d.minSpan - (b - a)) / 2, 0);
      a -= pad; b += pad;
      const Y = v => r1(96 - (v - a) / (b - a) * 92);

      // one min/max pair per half column when there are more points than columns
      let path = '';
      if (iEnd - i0 + 1 <= 1200) {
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
      W.set('trace', this.trace, 'd', path);
      W.set('color', this.trace, 'stroke', ORANGE);
      W.set('limits', this.limits, 'd', (d.limits || []).filter(v => v > a && v < b).map(v => 'M0 ' + Y(v) + 'H600').join(''));
      W.set('loadLine', this.loadLine, 'd', d.loadT != null && d.loadT >= x0 && d.loadT <= x1 ? 'M' + r1(X(d.loadT)) + ' 0V100' : '');
      W.set('fans', this.fans, 'd', (d.fans || []).map(([fa, fb]) => {
        const xa = Math.max(0, X(fa)), xb = Math.min(600, X(fb));
        return xb > xa ? 'M' + r1(xa) + ' 0H' + r1(Math.max(xb, xa + 0.5)) + 'V100H' + r1(xa) + 'Z' : '';
      }).join(''));
      const inside = v => v > a && v < b;
      W.set('lines', this.lines, 'd', (d.lines || []).filter(l => inside(l.v)).map(l => 'M0 ' + Y(l.v) + 'H600').join(''));
      W.set('bands', this.bands, 'd', (d.bands || []).map(bd => {
        const y1 = Y(Math.min(b, bd.hi)), y0 = Y(Math.max(a, bd.lo));
        return y0 > y1 ? 'M0 ' + y1 + 'H600V' + y0 + 'H0Z' : '';
      }).join(''));
      // labels: lines on the right, bands on the left, placed as a percentage of the plot height
      const lab = (d.lines || []).filter(l => inside(l.v)).map(l => '<span class="pl line' + (l.below ? ' below' : '') + '" style="top:' + Y(l.v) + '%">' + l.label + '</span>')
        .concat((d.bands || []).filter(bd => bd.hi > a && bd.lo < b).map(bd => '<span class="pl band" style="top:' + Y(Math.min(b, bd.hi)) + '%">' + bd.label + '</span>'));
      W.set('labels', this.labels, 'html', lab.join(''));
      W.set('top', this.top, null, b.toFixed(d.dec));
      W.set('bot', this.bot, null, a.toFixed(d.dec));
      return { min: vmin, max: vmax };
    }
  }

  /*
   * Gauge: a segmented vertical bar inside a double bracket frame, with ticks for the limits
   * on the right and a status square under the bar. spec: { name, unit, lo, hi, ticks: [{ v, label }] }
   */
  const SEGS = 18;
  class Gauge {
    constructor(box, spec) {
      this.spec = spec;
      this.w = new Writes();
      box.innerHTML =
        '<div class="rowhead"><span class="lbl">' + spec.name + '</span><span class="small">' + spec.unit + '</span></div>' +
        '<div class="g-body"><span data-r="frame"></span>' +
          '<div class="g-info"><span data-r="seg"></span><div class="g-lines" data-r="lines"></div></div>' +
        '</div>';
      const r = {};
      box.querySelectorAll('[data-r]').forEach(e => { r[e.dataset.r] = e; });
      this.r = r;

      // frame: two outlines shaped like a bracket, open on the right where the ticks sit
      const svg = el('svg', { class: 'g-frame', viewBox: '0 0 118 200', role: 'img' });
      const shape = i => 'M' + (72 - i) + ' ' + (34 + i) + 'V' + (16 + i) + 'Q' + (72 - i) + ' ' + (4 + i) + ' ' + (60 - i) + ' ' + (4 + i) +
        'H' + (16 + i) + 'Q' + (4 + i) + ' ' + (4 + i) + ' ' + (4 + i) + ' ' + (16 + i) + 'V' + (184 - i) + 'Q' + (4 + i) + ' ' + (196 - i) + ' ' + (16 + i) + ' ' + (196 - i) +
        'H' + (60 - i) + 'Q' + (72 - i) + ' ' + (196 - i) + ' ' + (72 - i) + ' ' + (184 - i) + 'V' + (60 - i);
      this.frameOuter = el('path', { d: shape(0), fill: 'none', 'stroke-width': 2.4, opacity: 0.55 }, svg);
      this.frameInner = el('path', { d: shape(6), fill: 'none', 'stroke-width': 1.2, opacity: 0.28 }, svg);
      // bar segments, bottom to top
      const top = 22, bottom = 168, gap = 2;
      const sh = (bottom - top - (SEGS - 1) * gap) / SEGS;
      const yOf = v => bottom - Math.max(0, Math.min(1, (v - spec.lo) / (spec.hi - spec.lo))) * (bottom - top);
      // the green range as a light stripe behind the bar
      if (spec.band) {
        const y1 = yOf(spec.band[1]), y0 = yOf(spec.band[0]);
        el('rect', { class: 'g-band', x: 21, y: r1(y1), width: 34, height: r1(y0 - y1), rx: 2 }, svg);
      }
      this.segs = [];
      for (let n = 0; n < SEGS; n++) {
        const yy = bottom - (n + 1) * sh - n * gap;
        this.segs.push(el('rect', { x: 26, y: r1(yy), width: 24, height: r1(sh), rx: 1 }, svg));
      }
      this.y = yOf;
      // ticks and their labels, on the right of the frame
      const tg = el('g', { class: 'g-ticks' }, svg);
      spec.ticks.forEach(tk => {
        const yy = r1(this.y(tk.v));
        el('path', { d: 'M54 ' + yy + 'H' + (tk.label ? 82 : 70), 'stroke-width': 1.4 }, tg);
        if (tk.label) { const tx = el('text', { x: 86, y: yy + 3.5 }, tg); tx.textContent = tk.label; }
      });
      // status square under the bar
      this.dot = el('rect', { x: 32, y: 177, width: 12, height: 9, rx: 1.5 }, svg);
      r.frame.replaceWith(svg);
      this.svg = svg;
      this.readout = new Readout(r.seg, spec.digitH || 32);
    }

    /** v: value (NaN for none); color: green | amber | red | off; lines: HTML under the readout; test: light every segment */
    set(v, color, str, aria, lines, test) {
      const c = color === 'off' ? COLOR.off : INK;
      const dot = COLOR[color] || COLOR.off;
      const lit = test ? SEGS : Number.isFinite(v) ? Math.round(Math.max(0, Math.min(1, (v - this.spec.lo) / (this.spec.hi - this.spec.lo))) * SEGS) : 0;
      const key = lit + '|' + c + '|' + dot;
      if (this.key !== key) {
        this.key = key;
        this.frameOuter.setAttribute('stroke', FRAME); this.frameInner.setAttribute('stroke', FRAME);
        this.segs.forEach((s, n) => {
          s.setAttribute('fill', c);
          s.setAttribute('opacity', n < lit ? '1' : '0.09');
          s.style.filter = n < lit ? 'drop-shadow(0 0 3px ' + c + '50)' : '';
        });
        this.dot.setAttribute('fill', dot);
        this.dot.setAttribute('opacity', color === 'off' ? '0.15' : '1');
      }
      this.w.set('aria', this.svg, 'aria-label', aria);
      this.readout.set(str, color, aria);
      this.w.set('lines', this.r.lines, 'html', lines);
    }
  }

  F.charts = { seg7, Readout, Trace, Gauge, COLOR };
})();
