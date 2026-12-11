# The Voice UBCO: tests

Automated checks for `projects/the-voice/`. They run against the Firebase emulators, so they never touch the real database.

```bash
./run.sh              # everything
./run.sh e2e.cjs      # one file
```

| File | What it checks |
| --- | --- |
| `rules.test.mjs` | The Voice parts of `misc/firestore.rules`: who can check in, vote, score, and see the venue code |
| `feud-rules.test.mjs` | The Christmas Family Feud parts of the same rules file: sending a response, opening and changing your own, nothing listed or deleted except by the owner, no changes once closed |
| `e2e.cjs` | A whole show: setup and photos, check-in, judges scoring, audience voting, score maths, reveal, timer, intermission, results, remove and block |
| `e2e-rotate.cjs` | The venue code changing every minute, and the 30-second grace period |
| `e2e-finale.cjs` | The results finale: no scores in the room, one reveal per click (top 10, top 5, 3rd, 2nd, 1st with confetti), the host's "next reveal" card, back and end |
| `e2e-testdata.cjs` | Setup's "Load test data" (singers, judges, fans, scores) and "Put my setup back" |
| `e2e-viewas.cjs` | The host's "View as" picker: audience, judge and singer views, nothing saved in a preview, back to host |
| `e2e-walkon.cjs` | Judges' walk-on clips: pick a song, choose the start, save a 5-second clip; the big screen plays it as that judge appears, nothing for a judge without one; removing it |
| `e2e-details.cjs` | A singer's Details window: answers shown tidily ("Yes"), the host editing any answer, saving only what changed, Cancel |
| `e2e-changes.cjs` | Singer detail changes: the lineup follows their answers (and the Performers list reaches their details), the singer's "hosts updated" banner and View details highlight, the WARNING, hosts' 🔔 Singer changes and Dismiss, the lock date |
| `e2e-audio.cjs` | Singers' backing tracks on the big screen (Play, Pause, Restart, stops when the next singer is on), automatic level balancing, the Audio balance tab's sliders |
| `e2e-slides.cjs` | The big screen's pre-show slides: their order, the QR code on every slide, the countdown footer, the big QR on "Scan to vote", nothing under the QR corner, the host's per-slide settings |
| `e2e-feud.cjs` | Family Feud survey: Enter doesn't send it, someone changing their answers after sending, the organizer's Recent responses (edited mark, Delete) |
| `e2e-transitions.cjs` | Smooth phase changes on the big screen (fades, the singer gliding into the score); small updates do not animate. Mid-transition frames go in `shots/t-*.png` |

Screenshots of each step go in `shots/` (not committed).

Needs Node, Python 3, Java (for the Firestore emulator), and Playwright with Chromium (`npm i -g playwright && npx playwright install chromium` if it isn't already there). `fixtures/` holds two made-up photos used for the upload tests.

The show's rules (scoring, finale order, timers, slide timing) are checked by the unit tests in `tests/` (`node --test tests/`, under a second). These browser tests check that the screens show it right.

Output: one character per check as it runs (`.` passed, `F` failed, `E` error on the page), then one line per file and details only for what failed. Each file's full output is kept in `logs/`, every line marked with the seconds since that file started.

Speed: `run.sh` runs 3 files at a time (4 overloads a MacBook Air and makes timing checks fail) (`JOBS=1 ./run.sh` for one at a time). Each parallel run has its own emulators on its own ports (passed to the pages as `&fsPort=`/`&authPort=` and to the tests as `FS_PORT`/`AUTH_PORT`), started once and emptied before each file. Tests that would wait on real timers open the page with `?emulator&fast`, which makes the code rotation (12s instead of 60s) and the pre-show slides run quicker; it only works together with `?emulator`.

`e2e-transitions.cjs` only saves its mid-transition screenshots when asked: `SHOTS=1 ./run.sh e2e-transitions.cjs`.

## In the cloud

`.github/workflows/voice-tests.yml` runs on GitHub's computers. Every push runs the unit tests (about 15 seconds). These browser tests run only when asked for: Actions tab → "Voice tests" → "Run workflow", or `gh workflow run voice-tests.yml` (about 3 minutes). Screenshots and the timed logs are under Artifacts on each browser run.
