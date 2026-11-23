# VESPER

Live panel for **Fresh Food Off Earth** (VESPER, earlier working name RipeBy): modular sealed pods, one fruit each, that sense the ethylene the fruit gives off, watch it with a camera, and run a small fan to flush the gas before ripening spreads.

**Open it:** <https://shuiee.github.io/dashboard/>, or double-click `index.html`. No build step and no install.

## Live data

```
DGS2  --USB-->  sensor laptop: bridge/dgs2_bridge.py  -->  Supabase  -->  this dashboard, on any device
```

- The **bridge** reads the DGS2 once a second (carriage return only, never a settings command), keeps every reading in `logs/`, and sends a 5-second average to Supabase. It holds readings while offline and sends them when the connection returns.
- The **dashboard** loads the last 12 hours and updates as each reading arrives. The plate at the top right says what you are looking at: **LIVE**, **STALE** (no reading for 25 s), **NO SIGNAL**, **OFFLINE**, **NOT SET UP**, or **SIM**.
- **Mark the load** on the sensor laptop: type `l` and Enter in the bridge window when the produce goes in. Every viewer gets the same baseline (the two minutes before).
- Pods with `live: true` in `js/config.js` get a feed; the others show *No sensor*.

First-time setup (Supabase project, sensor account, tables and access rules, sensor laptop): **[SETUP.md](SETUP.md)**.

The **SIM** source key replays Experiment 3 (rebuilt from the write-up) and three simulated pods, for when the sensor is not running. `?feed=practice` shows live mode with a made-up banana on your own computer.

## The panel

One screen, laid out like a flight locker display: a dark bezel with an arched screen, labels printed on the bezel, and hardware controls along the bottom. It shows one pod at a time.

**On the screen**

- **Status line**: the pod, its fruit, its readiness word (*Wait*, *Soon*, *Ready*, *Eat now*), *Fan on* or *Vent needed* when it applies, and its place in the eat order. The GMT clock is the time of the readings shown. The time window (10 min, 1 h or all) is chosen on the right.
- **Three live logs**: ethylene (temperature-corrected rise above baseline, with the ripening rate and the vent and caution limits), temperature (with the cabin range) and humidity (with its caution limit). Each has a 7-segment readout, min and max for the window, and a trace with fan runs shaded blue and the load marked.
- **Camera**: the newest frame from the pod camera, with when it was taken, its size, and what the classifier sees.
- **Lamps**: C2H4, T/RH, CAM, FAN.
- **Events** for the pod; in SIM, the replay controls sit above them.

**On the bezel**

- **POD 01 to 04**: each key has a lamp for its readiness (amber = eat now, green = ready, dim = soon, red = spoilage seen), so the eat order reads at a glance from any pod.
- **SOURCE**: LIVE or SIM.
- **DISPLAY** rocker: switches the screen off and on.
- **ANNUNCIATOR**: *Master caution* lights for any new caution or warning and flashes until pressed; *Lamp test* lights every lamp and segment for a moment (it also runs at power-up).

The panel is drawn at 1376 x 800 and scaled to fill the window, so it is always one screen on a laptop or projector. Phones get the same parts stacked in one scrolling column.

Keyboard: `1` to `4` select a pod, `Space` runs or holds the replay, arrow keys jump 5 minutes, `M` marks the moment produce went in (SIM only; in live mode the bridge marks it).

## Demo data (please read before presenting)

- **POD-1 Banana** replays Experiment 3, phase D (one spotted banana, 167 g, closed bowl, four hours). It is **reconstructed from the values published in our experiment write-up** (baseline -146.7 ppb, rise of about 297 / 545 / 711 / 814 ppb at 1 / 2 / 3 / 4 h, the 1.7 &deg;C temperature swing, the humidity jump at 7:46:34 PM), not from the raw CSV. Drag the real CSV onto the console to replace it.
- **POD-2 Apple, POD-3 Tomato, POD-4 Avocado are simulated.** They run the same fan rules the console shows, so their fan runs are what our logic would do, not measurements.
- Thresholds marked `PLACEHOLDER` in `js/config.js` are our assumptions. Tune them with test data.
- The battery figure is the pinup estimate (about 13 mA with the fan, roughly six days on 2500 mAh). It has not been measured.

## The rules (no machine learning on this side)

Every decision has a reason the console can print.

1. **Temperature correction first.** `corrected = reading - 120 ppb/&deg;C x (T - T at baseline)`. The slope is `sensor.tempSlopePpbPerC`.
2. **Rise** = corrected reading minus the baseline (the mean of the readings just before the produce went in).
3. **Ripening rate** = how fast the rise grows over 30 minutes, in ppb/h. Fan runs and the 3 minutes after them are left out, because venting dilutes the gas and would look like the fruit got less ripe.
4. **Readiness.** A pod steps from *Wait* to *Soon* to *Ready* to *Eat now* when its ripening rate (60 / 150 / 250 ppb/h) or its rise (150 / 400 / 700 ppb) passes a step, whichever is higher. Ripening only goes one way, so a pod never steps back during a load. These steps are placeholders until we calibrate them against daily peel scores.
5. **Eat order** = most ripe stage first, then fastest ripening.
6. **Vent** when the rise passes 300 ppb, or when the last 15 minutes rise at least 1.5x faster than the hour before (ripening speeding up). The fan runs 120 s, then waits 10 minutes. Pods without a fan show *Vent needed* instead. **No venting at *Eat now***: flushing only slows fruit that has not ripened yet (NIAB), so at that point the answer is to eat it.

## Display language

From the VESPER design, with NASA caution and warning practice:

- **One typeface**, Share Tech Mono, in a few sizes, with wide letter spacing on labels.
- **7-segment readouts** keep their unlit segments faintly visible, so digits never jump.
- **Green** = in band. **Amber** = out of band or act soon. **Red** = fault, spoilage seen, or simulated data (the SIM marks). **Blue** = the fan.
- **Lamps glow only when lit.** An unlit lamp is a dark outline.
- **Colour is never the only cue**: every state also carries a word, and lamps and readouts have screen reader labels.
- **Staleness is a caution**: in live mode, a sensor or camera that stops reporting turns amber and lights master caution.

## Camera

The camera goes through the same path. Started with `--camera <IP>`, the bridge fetches `http://<ip>/capture` from the XIAO every 30 seconds, uploads the frame to the public `frames` bucket in Supabase, points the pod row at it and deletes the frame before. Every open dashboard gets the new frame within a second and runs the Teachable Machine model in `camera.modelUrl` on it. Browsers cannot fetch an `http://` camera from the `https://` site directly, which is why the bridge relays it.

**Logged CSV.** In SIM, drop a CSV from the bridge's `logs/` (or the old logging script) onto the page. Recognised headers: a time column (`time`, `timestamp`, `iso`, `epoch`, `elapsed`), `ppb` or `ethylene`, `temp`, and optionally `rh` or `humidity`, and `fan`. Scrub to the moment the produce went in and press `M`.

## Files

```
index.html        the panel
css/console.css   display tokens, layout, phone layout
js/config.js      every threshold, the pods, the Supabase URL and key, camera settings
js/feeds.js       live readings from Supabase (and the practice feed)
js/model.js       Series (temperature correction, rates) and the rule set
js/data.js        Experiment 3 reconstruction, simulated pods, CSV import
js/charts.js      live log: 7-segment readout and SVG trace
js/live.js        camera frames (from Supabase) and the classifier
bridge/           dgs2_bridge.py (sensor laptop to Supabase) and .env.example
supabase/         schema.sql (tables; public read, sensor-only write)
js/app.js         wiring, replay clock, rendering
```

## Credits

Design: the VESPER Mission Dashboard mock-up. Typeface: [Share Tech Mono](https://fonts.google.com/specimen/Share+Tech+Mono), Open Font License.

## Open items

- Replace the Experiment 3 reconstruction with the raw CSV in the repo.
- Add a CO2 channel when the SCD41 arrives (the ML summary calls CO2 our most reliable early signal).
- Add a cabin reference sensor so the alcohol in ISS air (about 1 to 6 ppm) can be subtracted.
- Days-left estimate (model 4, stretch goal).
- Cartridge state once the permanganate cartridge is built.
