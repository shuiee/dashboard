/*
 * pod.js
 * The VESPER pod as a hologram: a wireframe drawn on a canvas, turning slowly over a projector
 * disc, drawn in the brand orange over a grey projector. It is not decoration; it shows the pod's state:
 *   - particles inside the pod = ethylene above baseline (more particles, more gas;
 *     green in band, amber over the vent limit, red on a sensor fault)
 *   - the fan on the lid spins while the fan runs
 *   - callouts name the pod, the gas reading and the fan state
 * The pod shape is a chamfered box (the bezel's octagon, extruded) with a lid, a slatted
 * window and the DGS2 sensor module on its side. Reduced motion: it stands still.
 */
(function () {
  'use strict';
  const F = window.FFOE;
  // brand palette
  const DISC = [159, 160, 159];  // the projector disc: brand grey
  const LINE = [232, 131, 42];   // the pod and its callouts: brand orange
  const INK = '#EDEDEB', LABEL = '#9FA09F';
  const rgba = (c, a) => 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
  const HEX = { green: [217, 218, 216], amber: LINE, red: [195, 66, 50], off: [133, 134, 133] };
  const reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  // ---------- model ----------
  const W = 1.5, D = 1.0, C = 0.16;          // footprint and chamfer
  function ring(y, grow) {
    const w = W / 2 + grow, d = D / 2 + grow, c = C + grow * 0.4;
    return [[-w + c, y, d], [w - c, y, d], [w, y, d - c], [w, y, -d + c], [w - c, y, -d], [-w + c, y, -d], [-w, y, -d + c], [-w, y, d - c]];
  }
  const BODY_BOT = -0.5, SEAM = 0.34, BODY_TOP = 0.44, LID_TOP = 0.56;
  const rings = {
    bot: ring(BODY_BOT, 0), seam: ring(SEAM, 0), top: ring(BODY_TOP, 0),
    lidB: ring(BODY_TOP, 0.05), lidT: ring(LID_TOP, 0.05),
  };
  function sides(a, b, tag) {
    const out = [];
    for (let i = 0; i < 8; i++) { const j = (i + 1) % 8; out.push({ pts: [a[i], a[j], b[j], b[i]], tag: tag + i }); }
    return out;
  }
  // sensor module on the right side
  function box(x0, x1, y0, y1, z0, z1, tag) {
    const v = [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]];
    const f = [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0]];
    return f.map((q, n) => ({ pts: q.map(i => v[i]), tag: tag + n }));
  }
  const FACES = [].concat(
    sides(rings.bot, rings.seam, 'body'),
    sides(rings.seam, rings.top, 'band'),
    sides(rings.lidB, rings.lidT, 'lid'),
    [{ pts: rings.bot.slice().reverse(), tag: 'floor' }, { pts: rings.lidT, tag: 'lidtop' }],
    box(W / 2, W / 2 + 0.16, -0.26, 0.12, -0.17, 0.17, 'sensor'),
  );

  class Pod {
    constructor(box) {
      this.box = box;
      this.c = document.createElement('canvas');
      this.c.setAttribute('aria-hidden', 'true');
      box.appendChild(this.c);
      this.ctx = this.c.getContext('2d');
      this.s = { id: 'POD 01', gas: NaN, reading: NaN, color: 'off', fan: false, vent: false, word: '', on: true, test: false };
      this.yaw = 0.7; this.fanA = 0; this.scan = 0; this.last = 0; this.tick = 0;
      this.parts = [];
      for (let n = 0; n < 160; n++) this.parts.push(this.spawn(true));
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(box);
      this.resize();
      const loop = ts => { this.frame(ts); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    }

    spawn(any) {
      return { x: (Math.random() - 0.5) * 1.2, y: any ? BODY_BOT + 0.06 + Math.random() * 0.74 : BODY_BOT + 0.06, z: (Math.random() - 0.5) * 0.76, v: 0.04 + Math.random() * 0.08, p: Math.random() * 6.28 };
    }

    update(s) { Object.assign(this.s, s); }

    resize() {
      const r = this.box.getBoundingClientRect();
      // the panel is scaled with a CSS transform; size the canvas in panel pixels
      const w = this.box.clientWidth || r.width, h = this.box.clientHeight || r.height;
      const dpr = Math.min(2, (window.devicePixelRatio || 1) * (r.width / Math.max(1, w)));
      this.w = w; this.h = h;
      this.c.width = Math.max(1, Math.round(w * dpr)); this.c.height = Math.max(1, Math.round(h * dpr));
      this.c.style.width = w + 'px'; this.c.style.height = h + 'px';
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    frame(ts) {
      if (ts - this.last < 33) return; // about 30 frames a second is plenty for a hologram
      const dt = Math.min(0.1, (ts - this.last) / 1000);
      this.last = ts;
      const still = reduce.matches;
      if (!still) {
        this.yaw += dt * 0.21;
        this.scan = (this.scan + dt * 0.28) % 1.3;
        if (this.s.fan) this.fanA += dt * 9;
        for (const p of this.parts) { p.y += p.v * dt; p.p += dt * 2; if (p.y > SEAM - 0.02) Object.assign(p, this.spawn(false)); }
      }
      this.tick++;
      this.draw(still);
    }

    proj(p) {
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      let x = p[0] * cy + p[2] * sy, z = -p[0] * sy + p[2] * cy, y = p[1];
      const pitch = 0.42, cp = Math.cos(pitch), sp = Math.sin(pitch);
      const y2 = y * cp - z * sp; z = y * sp + z * cp; y = y2;
      const dist = 7.5, f = this.scale / (dist - z);
      return [this.cx + x * f, this.cy - y * f, z];
    }

    draw(still) {
      const ctx = this.ctx, s = this.s, w = this.w, h = this.h;
      ctx.clearRect(0, 0, w, h);
      if (!s.on || w < 40 || h < 40) return;
      this.scale = Math.min(w * 0.62, h * 1.18) * 2.05;
      this.cx = w * 0.5; this.cy = h * 0.5;
      const flick = still ? 1 : 0.9 + 0.1 * Math.abs(Math.sin(this.tick * 0.37) * Math.sin(this.tick * 0.11));
      const gasC = s.color === 'off' ? HEX.off : LINE; // the gas is drawn in the brand orange

      // projector disc
      const disc = (r, y, a, ticks) => {
        ctx.beginPath();
        for (let i = 0; i <= 64; i++) { const t = i / 64 * Math.PI * 2; const q = this.proj([Math.cos(t) * r, y, Math.sin(t) * r]); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }
        ctx.strokeStyle = rgba(DISC, a); ctx.stroke();
        if (ticks) {
          for (let i = 0; i < ticks; i++) {
            const t = i / ticks * Math.PI * 2 - this.yaw * 0.6;
            const a1 = this.proj([Math.cos(t) * r, y, Math.sin(t) * r]), a2 = this.proj([Math.cos(t) * (r + 0.08), y, Math.sin(t) * (r + 0.08)]);
            ctx.beginPath(); ctx.moveTo(a1[0], a1[1]); ctx.lineTo(a2[0], a2[1]); ctx.strokeStyle = rgba(DISC, a * 0.9); ctx.stroke();
          }
        }
      };
      ctx.lineWidth = 1;
      const base = this.proj([0, -0.78, 0]);
      const rx = this.scale / 7.5 * 1.45, ry = rx * 0.41; // the disc's size on screen
      ctx.save();
      ctx.translate(base[0], base[1]); ctx.scale(1, ry / rx);
      const g = ctx.createRadialGradient(0, 0, 2, 0, 0, rx);
      g.addColorStop(0, rgba(DISC, 0.16)); g.addColorStop(1, rgba(DISC, 0));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      disc(1.25, -0.78, 0.5 * flick, 48); disc(1.0, -0.78, 0.35 * flick, 0); disc(0.72, -0.78, 0.25 * flick, 0);

      // faces, back to front; back faces faint, front faces lit
      const faces = FACES.map(f => {
        const p = f.pts.map(q => this.proj(q));
        let area = 0;
        for (let i = 0; i < p.length; i++) { const j = (i + 1) % p.length; area += p[i][0] * p[j][1] - p[j][0] * p[i][1]; }
        return { f, p, z: p.reduce((m, q) => m + q[2], 0) / p.length, front: area < 0 };
      }).sort((a, b) => a.z - b.z);

      const drawFace = (o, front) => {
        const p = o.p;
        ctx.beginPath(); p.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.closePath();
        const col = LINE;
        if (front) { ctx.fillStyle = rgba(col, o.f.tag.startsWith('sensor') ? 0.1 : 0.05); ctx.fill(); }
        ctx.strokeStyle = rgba(col, (front ? 0.9 : 0.22) * flick);
        ctx.lineWidth = front ? 1.3 : 1;
        ctx.stroke();
      };
      ctx.save();
      ctx.shadowColor = rgba(LINE, 0.8); ctx.shadowBlur = 8;
      faces.filter(o => !o.front).forEach(o => drawFace(o, false));
      ctx.restore();

      // gas inside the body
      const n = Number.isFinite(s.gas) ? Math.max(6, Math.min(this.parts.length, Math.round(6 + Math.max(0, s.gas) / 6))) : 0;
      ctx.save();
      ctx.shadowColor = rgba(gasC, 0.9); ctx.shadowBlur = 6;
      for (let i = 0; i < n; i++) {
        const p = this.parts[i];
        const q = this.proj([p.x, p.y, p.z]);
        const a = (0.45 + 0.4 * Math.sin(p.p)) * flick;
        ctx.fillStyle = rgba(gasC, a.toFixed(3));
        ctx.fillRect(q[0] - 1.3, q[1] - 1.3, 2.6, 2.6);
      }
      ctx.restore();

      // scan slice sweeping up through the body
      if (!still && this.scan < 1) {
        const y = BODY_BOT + this.scan * (LID_TOP - BODY_BOT);
        const sl = ring(y, 0.004).map(q => this.proj(q));
        ctx.save();
        ctx.beginPath(); sl.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.closePath();
        ctx.strokeStyle = rgba(LINE, 0.8 * (1 - this.scan)); ctx.shadowColor = rgba(LINE, 1); ctx.shadowBlur = 10; ctx.lineWidth = 1.4; ctx.stroke();
        ctx.fillStyle = rgba(LINE, 0.05 * (1 - this.scan)); ctx.fill();
        ctx.restore();
      }

      ctx.save();
      ctx.shadowColor = rgba(LINE, 0.9); ctx.shadowBlur = 10;
      faces.filter(o => o.front).forEach(o => {
        drawFace(o, true);
        // slatted window on the long front and back sides
        if (o.f.tag === 'body0' || o.f.tag === 'body4') {
          const [a, b, c2, d] = o.f.pts;
          for (let i = 1; i < 8; i++) {
            const t = i / 8;
            const lo = [a[0] + (b[0] - a[0]) * t, BODY_BOT + 0.12, a[2]], hi = [lo[0], SEAM - 0.1, a[2]];
            const p1 = this.proj(lo), p2 = this.proj(hi);
            ctx.beginPath(); ctx.moveTo(p1[0], p1[1]); ctx.lineTo(p2[0], p2[1]);
            ctx.strokeStyle = rgba(LINE, 0.45 * flick); ctx.lineWidth = 1; ctx.stroke();
          }
        }
      });
      ctx.restore();

      // fan on the lid
      const fy = LID_TOP + 0.002, fr = 0.27;
      ctx.save();
      ctx.shadowColor = rgba(LINE, 0.9); ctx.shadowBlur = 6;
      ctx.beginPath();
      for (let i = 0; i <= 40; i++) { const t = i / 40 * Math.PI * 2; const q = this.proj([Math.cos(t) * fr, fy, Math.sin(t) * fr]); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }
      if (s.noFan && !s.fan) ctx.setLineDash([3, 4]); // pod without a fan: an empty mount
      ctx.strokeStyle = rgba(LINE, (s.fan ? 0.95 : 0.6) * flick); ctx.lineWidth = 1.2; ctx.stroke();
      ctx.setLineDash([]);
      for (let k = 0; k < (s.noFan && !s.fan ? 0 : 5); k++) {
        const t = this.fanA + k / 5 * Math.PI * 2;
        const q0 = this.proj([0, fy, 0]), q1 = this.proj([Math.cos(t) * fr * 0.88, fy, Math.sin(t) * fr * 0.88]), q2 = this.proj([Math.cos(t + 0.5) * fr * 0.7, fy, Math.sin(t + 0.5) * fr * 0.7]);
        ctx.beginPath(); ctx.moveTo(q0[0], q0[1]); ctx.lineTo(q1[0], q1[1]); ctx.lineTo(q2[0], q2[1]); ctx.closePath();
        ctx.fillStyle = rgba(LINE, (s.fan ? 0.32 : 0.12) * flick); ctx.fill();
        ctx.strokeStyle = rgba(LINE, (s.fan ? 0.9 : 0.45) * flick); ctx.lineWidth = 1; ctx.stroke();
      }
      ctx.restore();

      // callouts: a leader from a point on the pod to a label at the edge of the panel
      ctx.font = '12px "Share Tech Mono", ui-monospace, monospace';
      ctx.textBaseline = 'middle';
      const callout = (pt, side, y, lines) => {
        const q = this.proj(pt);
        const xEdge = side < 0 ? 12 : w - 12;
        const elbow = side < 0 ? Math.min(q[0] - 24, 150) : Math.max(q[0] + 24, w - 150);
        ctx.strokeStyle = rgba(LINE, 0.55); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(q[0], q[1]); ctx.lineTo(elbow, y); ctx.lineTo(xEdge + (side < 0 ? 0 : 0), y); ctx.stroke();
        ctx.fillStyle = rgba(LINE, 0.9); ctx.fillRect(q[0] - 2, q[1] - 2, 4, 4);
        ctx.textAlign = side < 0 ? 'left' : 'right';
        lines.forEach((ln, i) => { ctx.fillStyle = ln[1]; ctx.fillText(ln[0], xEdge, y - 9 - (lines.length - 1 - i) * 15); });
      };
      const word = s.test ? 'LAMP TEST' : s.word;
      callout(rings.lidT[6], -1, h * 0.22, word ? [[s.id, LABEL], [word, INK]] : [[s.id, LABEL]]);
      callout([W / 2 + 0.16, -0.07, 0], 1, h * 0.56, [['DGS2 · C2H4', LABEL], [Number.isFinite(s.reading) ? Math.round(s.reading) + ' PPB' : Number.isFinite(s.gas) ? (s.gas >= 0 ? '+' : '') + Math.round(s.gas) + ' PPB' : 'NO DATA', s.color === 'off' ? '#858685' : INK]]);
      callout([fr * 0.7, fy, 0], 1, h * 0.2, [['FAN', LABEL], [s.vent ? 'VENT NEEDED' : s.fan ? 'RUNNING' : s.noFan ? 'NOT FITTED' : 'STANDBY', s.vent ? '#E8832A' : INK]]);
    }
  }

  F.Pod = Pod;
})();
