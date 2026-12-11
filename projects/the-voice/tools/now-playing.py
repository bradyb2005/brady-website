#!/usr/bin/env python3
"""The Voice UBCO: "Now playing" helper for the big screen.

Run this on the Mac that shows the big screen and plays the music, before the show:

    python3 now-playing.py

It reads what the Music app is playing (title, artist, cover art) and lets the host's
"Fade out music" / "Fade music in" buttons change the Music app's volume smoothly.
The big screen page in your browser talks to it at http://127.0.0.1:47613; nothing
leaves your Mac. Stop it with Ctrl+C.

The first time, macOS asks whether Terminal may control "Music": click OK.
Your browser may also ask whether the site may reach devices on your local network: allow it.

No installs needed beyond Python 3 (if macOS says it needs the Command Line Tools, let it install them).
Testing without a Mac: python3 now-playing.py --fake
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

PORT = 47613
# Only these pages may use the helper (so another website can't pause your music): (scheme, host), any port
ALLOWED = {('https', 'bradyb2005.github.io'), ('https', 'karaokeclubsuo.ca'), ('https', 'www.karaokeclubsuo.ca'), ('http', '127.0.0.1'), ('http', 'localhost')}


def allowed_origin(origin):
    """The page's origin rebuilt from the allowlist if it's one of ours, else None.
    The host must match exactly, so a look-alike such as https://bradyb2005.github.io.example.com is refused."""
    try:
        u = urlparse(origin)
        port = u.port
    except ValueError:
        return None
    key = (u.scheme, (u.hostname or '').lower())
    if key not in ALLOWED or u.path or u.query or u.username or u.password:
        return None
    scheme, host = next(k for k in ALLOWED if k == key)
    return f'{scheme}://{host}' + (f':{int(port)}' if port else '')
FAKE = '--fake' in sys.argv


last_error = None


def report_error(msg):
    global last_error
    if msg != last_error:
        last_error = msg
        print(f"Couldn't read the Music app: {msg}", flush=True)


def osa_js(script):
    r = subprocess.run(['osascript', '-l', 'JavaScript', '-e', script], capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise RuntimeError(r.stderr.strip())
    return r.stdout.strip()


def osa(script):
    r = subprocess.run(['osascript', '-e', script], capture_output=True, text=True, timeout=15)
    if r.returncode:
        raise RuntimeError(r.stderr.strip())
    return r.stdout.strip()


class Music:
    """The Mac's Music app."""

    def __init__(self):
        self.art_id, self.art, self.art_type = None, b'', 'image/jpeg'
        self.fading = False
        self._lock = threading.Lock()

    def now(self):
        # While fading, don't interrupt Music with questions (it makes the fade stutter)
        if self.fading and getattr(self, 'last', None):
            return {**self.last, 'fading': True}
        with self._lock:
            self.last = self.read_now()
            return self.last

    def get_art(self):
        with self._lock:
            return self.art, self.art_type

    def read_now(self):
        # Each field is read on its own: streamed Apple Music songs can refuse some of them
        out = osa('''
if application "Music" is not running then return "stopped"
tell application "Music"
  set vpState to player state as string
  if vpState is not "playing" and vpState is not "paused" then return vpState
  set vpName to ""
  set vpArtist to ""
  set vpAlbum to ""
  set vpId to ""
  try
    set vpTrack to current track
    try
      set vpName to name of vpTrack
    end try
    try
      set vpArtist to artist of vpTrack
    end try
    try
      set vpAlbum to album of vpTrack
    end try
    try
      set vpId to persistent ID of vpTrack
    end try
  end try
  if vpName is "" then
    try
      set vpName to current stream title
    end try
  end if
  return vpState & tab & vpName & tab & vpArtist & tab & vpAlbum & tab & vpId
end tell''')
        parts = (out.split('\t') + [''] * 5)[:5]
        state, title, artist, album, tid = parts
        state = state or 'stopped'
        if not title:
            return {'state': state, 'playing': False}
        tid = tid or f'{title}|{artist}'
        if tid != self.art_id:
            print(f'Now playing: {title}' + (f' by {artist}' if artist else ''), flush=True)
            self.load_art(tid)
        return {'state': state, 'playing': state == 'playing', 'fading': self.fading,
                'title': title, 'artist': artist, 'album': album, 'id': tid, 'art': bool(self.art)}

    def load_art(self, tid):
        self.art_id, self.art = tid, b''
        fd, path = tempfile.mkstemp(prefix='voice-now-playing-art-')
        os.close(fd)
        try:
            ok = osa(f'''
tell application "Music"
  set vpTrack to current track
  if (count of artworks of vpTrack) is 0 then return "none"
  set vpData to raw data of artwork 1 of vpTrack
end tell
set vpFile to open for access (POSIX file "{path}") with write permission
set eof of vpFile to 0
write vpData to vpFile
close access vpFile
return "ok"''')
            if ok == 'ok':
                with open(path, 'rb') as fh:
                    self.art = fh.read()
                self.art_type = 'image/png' if self.art[:4] == b'\x89PNG' else 'image/jpeg'
        except Exception:
            self.art = b''
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def fade(self, out, seconds):
        # One JavaScript-for-Automation run does the whole fade: no new process per step, timed by the
        # clock (so it takes the time asked for), and only sends Music a change when the level moves
        if self.fading:
            return
        self.fading = True
        try:
            osa_js(f"""
const m = Application('Music');
const out = {'true' if out else 'false'}, ms = {seconds * 1000:.0f};
if (!(out && m.playerState() !== 'playing')) {{
  let full = m.soundVolume();
  if (!out) {{ full = full || 70; m.soundVolume = 0; m.play(); }}
  const t0 = Date.now();
  let last = -1;
  for (;;) {{
    const x = Math.min(1, (Date.now() - t0) / ms);
    const k = 0.5 - 0.5 * Math.cos(Math.PI * x);  // eases in and out
    const level = Math.round(full * (out ? 1 - k : k));
    if (level !== last) {{ m.soundVolume = level; last = level; }}
    if (x >= 1) break;
    delay(0.01);
  }}
  if (out) {{
    // Music keeps sounding for a moment after pause(): wait until it has really stopped (plus a little),
    // so putting the volume back doesn't give a loud blip at the end of the fade
    m.pause();
    for (let i = 0; i < 50 && m.playerState() === 'playing'; i++) delay(0.02);
    delay(0.6);
  }}
  m.soundVolume = full;
}}""")
        finally:
            self.fading = False


class FakeMusic(Music):
    """Pretend music, for testing the page without a Mac."""

    def __init__(self):
        super().__init__()
        self.state = 'playing'
        self.art = bytes.fromhex('89504e470d0a1a0a0000000d4948445200000001000000010806000000'
                                 '1f15c4890000000d49444154789c63f8cf50ff1f0005fe02fea7d6a8'
                                 'cf0000000049454e44ae426082')
        self.art_type = 'image/png'
        self.log = []

    def now(self):
        return {'state': self.state, 'playing': self.state == 'playing', 'fading': self.fading,
                'title': 'Mr. Brightside', 'artist': 'The Killers', 'album': 'Hot Fuss', 'id': 'FAKE1', 'art': True}

    def fade(self, out, seconds):
        self.log.append(('out' if out else 'in', seconds))
        self.fading = True
        time.sleep(seconds)
        self.state = 'paused' if out else 'playing'
        self.fading = False


music = FakeMusic() if FAKE else Music()


class Handler(BaseHTTPRequestHandler):
    def origin_ok(self):
        o = self.headers.get('Origin', '')
        return not o or allowed_origin(o) is not None

    def cors(self):
        o = self.headers.get('Origin', '')
        ok = allowed_origin(o) if o else None
        if ok:
            self.send_header('Access-Control-Allow-Origin', ok)
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Cache-Control', 'no-store')

    def reply(self, code, body=b'', ctype='application/json'):
        self.send_response(code)
        self.cors()
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.reply(204 if self.origin_ok() else 403)

    def do_GET(self):
        if not self.origin_ok():
            return self.reply(403)
        path = urlparse(self.path).path
        if path == '/now':
            try:
                return self.reply(200, json.dumps(music.now()).encode())
            except Exception as e:
                msg = str(e)
                if '-1743' in msg or 'not allowed' in msg.lower() or 'not authori' in msg.lower():
                    msg = 'macOS is blocking Terminal from reading Music. Open System Settings > Privacy & Security > Automation, find Terminal and switch on Music.'
                report_error(msg)
                return self.reply(200, json.dumps({'state': 'error', 'playing': False, 'error': msg}).encode())
        if path == '/art':
            art, art_type = music.get_art() if hasattr(music, 'get_art') else (music.art, music.art_type)
            return self.reply(200, art, art_type) if art else self.reply(404)
        if path == '/log' and FAKE:
            return self.reply(200, json.dumps(music.log).encode())
        self.reply(404)

    def do_POST(self):
        if not self.origin_ok():
            return self.reply(403)
        path = urlparse(self.path).path
        if path not in ('/fade-out', '/fade-in'):
            return self.reply(404)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}')
        except ValueError:
            body = {}
        seconds = min(20.0, max(0.5, float(body.get('seconds') or 4)))
        threading.Thread(target=music.fade, args=(path == '/fade-out', seconds), daemon=True).start()
        self.reply(202, b'{"ok":true}')

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    print(f'Now playing helper is running{" (fake music)" if FAKE else ""}. Leave this window open during the show; Ctrl+C stops it.')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nStopped.')
