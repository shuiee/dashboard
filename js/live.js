/*
 * live.js
 * Hardware adapters.
 *
 * The ethylene sensor is read by bridge/dgs2_bridge.py on the sensor laptop, which
 * publishes to Supabase; the page reads it through js/feeds.js.
 *
 * Camera: the same bridge takes a frame from the pod camera (XIAO ESP32S3, /capture) every
 * 30 s and uploads it to the Supabase "frames" bucket. The pod row says which frame is newest
 * (feeds.js passes it on as meta.frameUrl). FrameView loads that frame and can run the team's
 * Teachable Machine model on it.
 */
(function () {
  'use strict';
  const F = window.FFOE;

  class FrameView {
    constructor(cfg, onUpdate) {
      this.cfg = cfg;
      this.onUpdate = onUpdate;
      this.busy = false; this.next = null;
      this.model = null; this.modelUrl = '';
      // link: 'none' (no frame yet) | 'ok' | 'lost' (frames stopped arriving)
      this.state = { link: 'none', msg: '', preds: null, frameMs: null, photo: null, w: 0, h: 0 };
    }

    /** A new frame was announced. Loads it; if one is already loading, only the newest waits. */
    show(url, frameMs) {
      if (!url || frameMs === this.state.frameMs) return;
      this.next = { url, frameMs };
      if (!this.busy) this.load();
    }

    /** Marks the camera lost when no frame has come for a while. Call it on every redraw. */
    check(nowMs) {
      const s = this.state;
      if (!s.frameMs) return;
      const link = nowMs - s.frameMs > this.cfg.camera.staleS * 1000 ? 'lost' : 'ok';
      if (link !== s.link) { s.link = link; this.onUpdate(s); }
    }

    async ensureModel(url) {
      if (!url.endsWith('/')) url += '/';
      if (this.model && this.modelUrl === url) return;
      await F.feeds.loadScript(this.cfg.camera.tfjs);
      await F.feeds.loadScript(this.cfg.camera.tmImage);
      /* global tmImage */
      this.model = await tmImage.load(url + 'model.json', url + 'metadata.json');
      this.modelUrl = url;
    }

    static square(img) {
      const size = 224, c = document.createElement('canvas');
      c.width = size; c.height = size;
      const s = Math.min(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, size, size);
      return c;
    }

    async load() {
      this.busy = true;
      while (this.next) {
        const { url, frameMs } = this.next;
        this.next = null;
        const s = this.state;
        try {
          const res = await fetch(url, { cache: 'no-store' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const photo = URL.createObjectURL(await res.blob());
          const img = new Image();
          img.src = photo;
          await img.decode();
          let preds = null, note = '';
          const modelUrl = this.cfg.camera.modelUrl;
          if (modelUrl) {
            try {
              await this.ensureModel(modelUrl);
              preds = (await this.model.predict(FrameView.square(img)))
                .map(p => ({ name: p.className, p: p.probability })).sort((a, b) => b.p - a.p);
            } catch (e) {
              note = 'Classifier failed: ' + e.message;
            }
          }
          if (s.photo) URL.revokeObjectURL(s.photo);
          Object.assign(s, { photo, preds, frameMs, w: img.naturalWidth, h: img.naturalHeight, msg: note, link: 'ok' });
          this.check(Date.now());
        } catch (e) {
          // keep showing the last good frame
          s.msg = 'Could not load the newest frame (' + (e && e.message || e) + ')';
        }
        this.onUpdate(s);
      }
      this.busy = false;
    }
  }

  F.live = { FrameView };
})();
