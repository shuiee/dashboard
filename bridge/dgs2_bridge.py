#!/usr/bin/env python3
"""
dgs2_bridge.py: publishes live DGS2 ethylene readings to the dashboard.

    DGS2 (USB serial) -> this script on the sensor laptop -> Supabase -> dashboard

SAFETY: the only byte this script ever sends to the sensor is a carriage return (0x0D), the
documented single-read command. It never sends zero, calibration or settings commands.
A stray command once changed the sensor's stored settings; keep it read-only.

What it does
  * asks the sensor for one reading a second and saves every reading to a local CSV (logs/)
  * every --push-every seconds, sends the average to Supabase (the readings table)
  * if the network drops, keeps the readings and sends them when it comes back
  * with --camera, takes a frame from the pod camera every --camera-every seconds and puts it
    on the dashboard (only the newest frame is kept)

While it runs, type a letter and press Enter:
  l   mark the load: the produce went into the pod now (the dashboard takes its baseline
      from the two minutes before this)
  c   clear the load mark
  on  turn the fan on   (needs --fan-port: the bridge sends "on" to the fan's UNO)
  off turn the fan off  (sends "off")
  q   quit

Examples
  python3 bridge/dgs2_bridge.py --port /dev/tty.usbserial-0001 --fruit banana
  python3 bridge/dgs2_bridge.py --port /dev/tty.usbserial-0001 --fruit banana --camera 172.20.10.3
  python3 bridge/dgs2_bridge.py --port /dev/tty.usbserial-0001 --fan-port /dev/tty.usbserial-110 --fruit banana
  python3 bridge/dgs2_bridge.py --fake --dry-run          # no sensor, no network: test the loop
  python3 bridge/dgs2_bridge.py --fake                    # made-up readings to a real database

Settings come from bridge/.env (copy bridge/.env.example). Needs pyserial for the real sensor and
certifi for secure connections on macOS:  pip3 install pyserial certifi
"""
import argparse
import csv
import datetime as dt
import json
import math
import os
import queue
import random
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))


# ---------------------------------------------------------------- settings
def load_env(path):
    """Reads KEY=VALUE lines into os.environ (values already set in the shell win)."""
    if not os.path.exists(path):
        return
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


# ---------------------------------------------------------------- Supabase (REST)
def _tls_context():
    """Python from python.org on macOS ships without trusted certificates; certifi supplies them."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


TLS = _tls_context()


class SignInError(Exception):
    pass


def _http_detail(e):
    """Short reason from an HTTP error response."""
    try:
        body = json.loads(e.read().decode() or "{}")
        msg = body.get("message") or body.get("msg") or body.get("error_description") or body.get("error")
    except (ValueError, OSError, AttributeError):
        msg = None
    return "HTTP %s%s" % (e.code, ": " + str(msg) if msg else "")


class Supabase:
    """Minimal Supabase client over REST, signed in as the sensor account."""

    def __init__(self, url, key=None, email=None, password=None, dry_run=False):
        self.url = (url or "").rstrip("/")
        self.key, self.email, self.password = key, email, password
        self.dry_run = dry_run
        self.access = None
        self.refresh = None
        self.expires = 0
        self.lock = threading.Lock()  # readings and camera frames are sent from different threads

    def _call(self, method, url, body, headers):
        data = None if body is None else json.dumps(body, allow_nan=False).encode()
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        with urllib.request.urlopen(req, timeout=15, context=TLS) as r:
            txt = r.read().decode()
            return json.loads(txt) if txt.strip() else None

    def _token(self):
        with self.lock:
            return self._token_locked()

    def _token_locked(self):
        if self.access and time.time() < self.expires - 120:
            return self.access
        h = {"apikey": self.key, "Content-Type": "application/json"}
        auth = self.url + "/auth/v1/token?grant_type="
        try:
            if self.refresh:
                try:
                    r = self._call("POST", auth + "refresh_token", {"refresh_token": self.refresh}, h)
                except urllib.error.HTTPError:
                    self.refresh = None  # expired or already used: sign in again
                    return self._token_locked()
            else:
                r = self._call("POST", auth + "password", {"email": self.email, "password": self.password}, h)
        except urllib.error.HTTPError as e:
            raise SignInError("could not sign in as %s (%s)" % (self.email, _http_detail(e)))
        self.access, self.refresh = r["access_token"], r["refresh_token"]
        self.expires = time.time() + int(r.get("expires_in", 3600))
        return self.access

    def request(self, method, path, body, prefer="return=minimal"):
        if self.dry_run:
            print("  [dry run] %s %s %s" % (method, path, json.dumps(body)))
            return None
        h = {"apikey": self.key, "Authorization": "Bearer " + self._token(),
             "Content-Type": "application/json", "Prefer": prefer}
        return self._call(method, self.url + "/rest/v1/" + path, body, h)

    def storage(self, method, path, data=None, ctype=None):
        """Supabase Storage: POST uploads `data` to bucket/path, DELETE removes bucket/path."""
        if self.dry_run:
            print("  [dry run] %s storage %s%s" % (method, path, " (%d bytes)" % len(data) if data else ""))
            return None
        h = {"apikey": self.key, "Authorization": "Bearer " + self._token()}
        if ctype:
            h["Content-Type"] = ctype
        url = self.url + "/storage/v1/object/" + urllib.parse.quote(path)
        req = urllib.request.Request(url, data=data, method=method, headers=h)
        with urllib.request.urlopen(req, timeout=30, context=TLS) as r:
            r.read()


class Outbox(threading.Thread):
    """Sends writes in order; on failure waits and retries, so nothing is lost while offline."""

    def __init__(self, db):
        super().__init__(daemon=True)
        self.db, self.q, self.pending = db, queue.Queue(), None
        self.online = True

    def put(self, method, path, body, prefer="return=minimal"):
        self.q.put((method, path, body, prefer))

    def _retry_later(self, why, wait):
        if self.online:
            print("  %s; will keep retrying (every reading is still in the log)" % why)
        self.online = False
        time.sleep(wait)
        return min(wait * 2, 60)

    def run(self):
        wait = 2
        while True:
            item = self.pending or self.q.get()
            self.pending = item
            try:
                self.db.request(*item)
                self.pending = None
                if not self.online:
                    print("  sending again; queued readings are going out")
                self.online, wait = True, 2
            except SignInError as e:
                wait = self._retry_later(str(e), wait)
            except urllib.error.HTTPError as e:
                if e.code == 400:  # the database rejected this row; retrying would block the rest
                    why = _http_detail(e)
                    body = item[2]
                    if isinstance(body, dict) and "fan" in body and "fan" in why:
                        # database made before the fan column: send the reading without it
                        if not getattr(self, "_fan_hint", False):
                            print("  the database has no fan column yet; sending readings without the fan state. "
                                  "Run the fan line from SETUP.md in the Supabase SQL Editor")
                            self._fan_hint = True
                        body.pop("fan")
                        continue
                    print("  the database rejected a write (%s); skipped it" % why)
                    self.pending = None
                    continue
                wait = self._retry_later("the database refused a write (%s)" % _http_detail(e), wait)
            except (urllib.error.URLError, OSError, KeyError, ValueError) as e:
                why = "could not reach Supabase (%s)" % e
                if "CERTIFICATE_VERIFY_FAILED" in str(e):
                    why += ". Fix: pip3 install certifi"
                wait = self._retry_later(why, wait)

    def backlog(self):
        return self.q.qsize() + (1 if self.pending else 0)


# ---------------------------------------------------------------- camera
class CameraRelay(threading.Thread):
    """Puts the pod camera on the dashboard.

    Every `every` seconds: asks the camera for a frame (XIAO ESP32S3 CameraWebServer, GET /capture),
    uploads it to the public "frames" bucket and points the pod row at it, then deletes the frame
    before it. A frame that cannot be sent is dropped, not queued: only the newest one matters.
    """

    def __init__(self, db, pod, addr, every):
        super().__init__(daemon=True)
        self.db, self.pod, self.every = db, pod, max(5.0, every)
        base = addr if addr.startswith("http") else "http://" + addr
        self.capture = base.rstrip("/") + "/capture"
        self.this_pod = "pods?id=eq." + urllib.parse.quote(pod)
        self.prev = None
        self.said = None

    def _say(self, key, msg):
        """Prints only when the camera's situation changes, so a dead camera does not flood the screen."""
        if key != self.said:
            print("  " + msg)
        self.said = key

    def grab(self):
        req = urllib.request.Request("%s?t=%d" % (self.capture, time.time() * 1000))
        with urllib.request.urlopen(req, timeout=10) as r:  # plain http on the local hotspot
            jpg = r.read()
        if not jpg.startswith(b"\xff\xd8"):
            raise ValueError("the camera did not send a JPEG")
        return jpg

    def run(self):
        try:  # pick up the frame a previous run left, so it is cleaned up after the first new one
            row = self.db.request("GET", self.this_pod + "&select=frame_path", None, prefer="")
            self.prev = row[0].get("frame_path") if row else None
        except Exception:
            pass
        while True:
            t0 = time.time()
            self.once()
            time.sleep(max(1.0, self.every - (time.time() - t0)))

    def once(self):
        try:
            jpg = self.grab()
        except (urllib.error.URLError, OSError, ValueError) as e:
            self._say("camera", "camera not reachable at %s (%s). Same hotspot as this laptop? "
                      "IP matches Serial Monitor? Close any browser tab showing its stream." % (self.capture, e))
            return
        t = int(time.time() * 1000)
        path = "%s/%d.jpg" % (self.pod, t)
        try:
            self.db.storage("POST", "frames/" + path, jpg, "image/jpeg")
            try:
                self.db.request("PATCH", self.this_pod, {"frame_path": path, "frame_t": t})
            except Exception:
                self._delete(path)
                raise
        except SignInError as e:
            self._say("upload", "camera frame not sent: %s" % e)
            return
        except urllib.error.HTTPError as e:
            hint = ". Run supabase/schema.sql again (it adds the frames bucket)" if e.code in (400, 403, 404) else ""
            self._say("upload", "camera frame not sent (%s)%s" % (_http_detail(e), hint))
            return
        except (urllib.error.URLError, OSError) as e:
            self._say("upload", "camera frame not sent: could not reach Supabase (%s)" % e)
            return
        if self.prev and self.prev != path:
            self._delete(self.prev)
        self.prev = path
        self._say("ok", "camera frames going to the dashboard (%d KB each, every %d s)" % (
            max(1, len(jpg) // 1024), self.every))

    def _delete(self, path):
        try:
            self.db.storage("DELETE", "frames/" + path)
        except Exception:
            pass  # an old frame left behind costs a little space, nothing else


# ---------------------------------------------------------------- sensors
def parse_dgs2(line):
    """DGS2 reply: serial, ppb, temperature, humidity, raw counts, uptime. Returns a dict or None."""
    parts = [p.strip() for p in line.split(",")]
    if len(parts) < 4:
        return None
    try:
        ppb, temp, rh = float(parts[1]), float(parts[2]), float(parts[3])
    except ValueError:
        return None
    if not all(math.isfinite(v) for v in (ppb, temp, rh)):
        return None
    if abs(temp) > 100:  # some firmware reports hundredths
        temp /= 100.0
    if rh > 100:
        rh /= 100.0
    return {"serial": parts[0], "ppb": ppb, "temp": temp, "rh": rh, "line": line}


class DGS2:
    CR = b"\r"  # the ONLY thing ever written to the sensor

    def __init__(self, port, baud=9600):
        try:
            import serial  # pyserial
        except ImportError:
            sys.exit("pyserial is missing. Install it with:  pip3 install pyserial")
        self.s = serial.Serial(port, baud, timeout=0.6)
        self.serial_no = None

    def read(self):
        self.s.reset_input_buffer()
        self.s.write(self.CR)
        for _ in range(3):  # skip an echoed carriage return or a blank line
            raw = self.s.readline().decode(errors="replace").strip()
            if not raw:
                continue
            r = parse_dgs2(raw)
            if r:
                self.serial_no = r["serial"]
                return r
        return None

    def close(self):
        self.s.close()


class FakeSensor:
    """Made-up banana readings for testing the pipeline. Labelled FAKE in the database."""
    serial_no = "FAKE"

    def __init__(self):
        self.t0 = time.time()

    def read(self):
        m = (time.time() - self.t0) / 60.0
        temp = 23 + 0.3 * math.sin(m / 15)
        rise = 0 if m < 2 else 900 * (1 - math.exp(-(m - 2) / 140))
        return {"serial": "FAKE", "ppb": -150 + rise + 120 * (temp - 23) + random.uniform(-1, 1),
                "temp": temp, "rh": 42 if m < 2 else 80, "line": ""}

    def close(self):
        pass



# ---------------------------------------------------------------- fan (Elegoo UNO)
class FanLink(threading.Thread):
    """Switches the fan through its Arduino (UNO) and keeps track of whether it is running.

    Type `on` or `off` in the bridge window: the bridge sends that word (plus a newline) to the UNO,
    exactly as typing it in the Arduino Serial Monitor would, and records the new fan state.
    If the sketch also prints lines such as FAN ON / FAN OFF (or fan: 1 / fan: 0), those are
    picked up too, so a fan the sketch switches by itself also shows on the dashboard.
    The bridge sends nothing to the UNO except the words you type. Opening the port restarts
    an UNO's sketch (normal for Arduino boards), so the fan starts off.
    """
    PAT = re.compile(r"\bfan\b\W*(on|off|1|0|true|false|high|low)\b", re.I)

    def __init__(self, port, baud=9600, fake=False):
        super().__init__(daemon=True)
        self.port, self.baud, self.fake = port, baud, fake
        self.state = 0 if fake else None  # None = unknown until the first command or report
        self.on_in_window = False         # was the fan on at any moment since the last average?
        self.lock = threading.Lock()
        self.ser = None

    def _set(self, on):
        with self.lock:
            if on != self.state:
                print("  fan %s" % ("ON" if on else "OFF"))
            self.state = on
            if on:
                self.on_in_window = True

    def take(self):
        """1 if the fan ran at any point since the last call, 0 if not, None if not known yet."""
        with self.lock:
            if self.state is None:
                return None
            v = 1 if (self.on_in_window or self.state) else 0
            self.on_in_window = False
            return v

    def command(self, word):
        """Sends `on` or `off` to the UNO and records the state."""
        if self.fake:
            self._set(1 if word == "on" else 0)
            return
        ser = self.ser
        if ser is None:
            print("  fan command not sent: the UNO on %s is not connected" % self.port)
            return
        try:
            ser.write((word + "\n").encode())
            ser.flush()
        except Exception as e:
            print("  fan command not sent (%s)" % e)
            return
        self._set(1 if word == "on" else 0)

    def run(self):
        if self.fake:
            return
        try:
            import serial  # pyserial
        except ImportError:
            print("  pyserial is missing, so the fan cannot be reached: pip3 install pyserial")
            return
        said = None
        while True:
            try:
                with serial.Serial(self.port, self.baud, timeout=2) as s:
                    time.sleep(2)  # the UNO restarts when the port opens; wait until its sketch is running
                    s.reset_input_buffer()
                    self.ser = s
                    self._set(0)  # the restart leaves the fan off
                    if said != "ok":
                        print("  fan UNO connected on %s; type on or off to switch the fan" % self.port)
                    said = "ok"
                    while True:
                        line = s.readline().decode(errors="replace").strip()
                        m = self.PAT.search(line) if line else None
                        if m:
                            self._set(1 if m.group(1).lower() in ("on", "1", "true", "high") else 0)
            except Exception as e:  # unplugged or busy: say so once, keep trying
                self.ser = None
                if said != "err":
                    print("  cannot open the fan UNO on %s (%s). Close the Arduino Serial Monitor or any other "
                          "terminal using it, and check the cable; will keep trying" % (self.port, e))
                said = "err"
                time.sleep(3)


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description="Publish live DGS2 readings to the dashboard.")
    ap.add_argument("--port", help="serial port, e.g. /dev/tty.usbserial-0001 (ls /dev/tty.usb*)")
    ap.add_argument("--pod", default="POD-1", help="pod ID on the dashboard (default POD-1)")
    ap.add_argument("--fruit", default=None, help="banana, apple, tomato or avocado")
    ap.add_argument("--push-every", type=float, default=5.0, help="seconds per average sent (default 5)")
    ap.add_argument("--camera", default=os.environ.get("CAMERA_IP"),
                    help="pod camera IP from Serial Monitor, e.g. 172.20.10.3 (or CAMERA_IP in .env)")
    ap.add_argument("--camera-every", type=float, default=30.0, help="seconds between camera frames (default 30)")
    ap.add_argument("--fan-port", default=None,
                    help="serial port of the fan's UNO, e.g. /dev/tty.usbserial-110 (or FAN_PORT in .env); "
                         "then type on / off in the bridge to switch the fan. 'fake' for a made-up fan")
    ap.add_argument("--fan-baud", type=int, default=9600, help="fan Arduino baud rate (default 9600)")
    ap.add_argument("--env", default=os.path.join(HERE, ".env"), help="settings file")
    ap.add_argument("--logs", default=os.path.join(HERE, "..", "logs"), help="folder for the CSV log")
    ap.add_argument("--fake", action="store_true", help="made-up readings, no sensor needed")
    ap.add_argument("--dry-run", action="store_true", help="print what would be sent, send nothing")
    a = ap.parse_args()

    load_env(a.env)
    if not a.camera:
        a.camera = os.environ.get("CAMERA_IP")
    if not a.fan_port:
        a.fan_port = os.environ.get("FAN_PORT") or None
    db_url = os.environ.get("SUPABASE_URL", "")
    if not a.dry_run:
        missing = [k for k in ("SUPABASE_URL", "SUPABASE_KEY", "SENSOR_EMAIL", "SENSOR_PASSWORD")
                   if not os.environ.get(k)]
        if missing:
            sys.exit("%s not set. Copy bridge/.env.example to bridge/.env and fill it in (see SETUP.md)."
                     % (", ".join(missing) + (" is" if len(missing) == 1 else " are")))
    if not a.fake and not a.port:
        sys.exit("Give the sensor port with --port (find it with: ls /dev/tty.usb*), or use --fake.")

    db = Supabase(db_url, os.environ.get("SUPABASE_KEY"), os.environ.get("SENSOR_EMAIL"),
                  os.environ.get("SENSOR_PASSWORD"), dry_run=a.dry_run)
    out = Outbox(db)
    out.start()

    sensor = FakeSensor() if a.fake else DGS2(a.port)
    pod = a.pod
    this_pod = "pods?id=eq." + urllib.parse.quote(pod)

    os.makedirs(a.logs, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y-%m-%d_%H%M")
    log_path = os.path.join(a.logs, "%s_%s.csv" % (pod, stamp))
    log_f = open(log_path, "w", newline="")
    log = csv.writer(log_f)
    log.writerow(["time", "epoch_ms", "ppb", "temp_c", "rh", "fan", "raw"])

    # Create or update this pod's row (columns not listed here, like load_t, are kept)
    meta = {"id": pod, "sensor": "FAKE" if a.fake else "DGS2", "started_at": int(time.time() * 1000),
            "bridge": "dgs2_bridge.py"}
    if a.fruit:
        meta["fruit"] = a.fruit.lower()
    out.put("POST", "pods", meta, prefer="resolution=merge-duplicates,return=minimal")

    cmds = queue.Queue()

    def read_keys():
        while True:  # readline, not "for line in sys.stdin": no read-ahead buffering on pipes
            line = sys.stdin.readline()
            if not line:
                return
            cmds.put(line.strip().lower())

    threading.Thread(target=read_keys, daemon=True).start()

    if a.camera:
        CameraRelay(db, pod, a.camera, a.camera_every).start()

    fan = None
    if a.fan_port:
        fan = FanLink(a.fan_port, a.fan_baud, fake=a.fan_port.lower() == "fake")
        fan.start()

    print("Publishing %s from %s to %s" % (pod, "FAKE sensor" if a.fake else a.port, db_url or "(dry run)"))
    print("Logging every reading to %s" % log_path)
    if a.camera:
        print("Camera frames from %s every %d s" % (a.camera, max(5, a.camera_every)))
    if fan:
        print("Fan: %s. Type on + Enter or off + Enter to switch it." % ("made up (no UNO)" if fan.fake else a.fan_port))
    print("Type l + Enter when the produce goes in, c + Enter to clear, q + Enter to quit.")
    print("With --fan-port: on + Enter / off + Enter switch the fan.\n")

    buf, missed = [], 0
    next_push = time.time() + a.push_every
    serial_sent = False
    try:
        while True:
            tick = time.time()
            r = sensor.read()
            now_ms = int(time.time() * 1000)
            if r:
                missed = 0
                log.writerow([dt.datetime.now().isoformat(timespec="seconds"), now_ms,
                              "%.1f" % r["ppb"], "%.2f" % r["temp"], "%.1f" % r["rh"],
                              "" if fan is None or fan.state is None else fan.state, r["line"]])
                log_f.flush()
                buf.append(r)
                if not serial_sent and getattr(sensor, "serial_no", None):
                    out.put("PATCH", this_pod, {"serial": sensor.serial_no})
                    serial_sent = True
            else:
                missed += 1
                if missed in (3, 30):
                    print("  no reply from the sensor (%d tries); check the cable" % missed)

            if time.time() >= next_push:
                # After a stall, resume the normal rhythm instead of sending a burst to catch up
                next_push = max(next_push + a.push_every, time.time() + a.push_every * 0.5)
                if buf:
                    n = len(buf)
                    avg = {
                        "pod": pod,
                        "t": now_ms,
                        "ppb": round(sum(x["ppb"] for x in buf) / n, 1),
                        "temp": round(sum(x["temp"] for x in buf) / n, 3),
                        "rh": round(sum(x["rh"] for x in buf) / n, 1),
                        "n": n,
                    }
                    f_on = fan.take() if fan else None
                    if f_on is not None:  # only sent once the Arduino has reported, so older databases keep working
                        avg["fan"] = f_on
                    out.put("POST", "readings", avg)
                    print("%s  %7.1f ppb  %5.2f C  %4.1f %%RH%s  (n=%d, queued %d)" % (
                        dt.datetime.now().strftime("%H:%M:%S"), avg["ppb"], avg["temp"], avg["rh"],
                        "" if f_on is None else ("  fan ON" if f_on else "  fan off"), n, out.backlog()))
                    buf = []

            while not cmds.empty():
                c = cmds.get()
                if c == "l":
                    out.put("PATCH", this_pod, {"load_t": now_ms})
                    print("  load marked at %s" % dt.datetime.now().strftime("%H:%M:%S"))
                elif c == "c":
                    out.put("PATCH", this_pod, {"load_t": None})
                    print("  load mark cleared")
                elif c in ("on", "off"):
                    if fan:
                        fan.command(c)
                    else:
                        print("  to switch the fan from here, start the bridge with --fan-port (see SETUP.md)")
                elif c == "q":
                    raise KeyboardInterrupt

            time.sleep(max(0.0, 1.0 - (time.time() - tick)))
    except KeyboardInterrupt:
        print("\nStopping. Sending what is left...")
        t_end = time.time() + 10
        while out.backlog() and time.time() < t_end:
            time.sleep(0.2)
        if out.backlog():
            print("  %d writes could not be sent; every reading is still in %s" % (out.backlog(), log_path))
    finally:
        sensor.close()
        log_f.close()


if __name__ == "__main__":
    main()
