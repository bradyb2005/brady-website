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
| `e2e-legacy.cjs` | Photos for judges saved before judges had IDs |
| `e2e-screen.cjs` | Big-screen layouts: before the show (check-in on and off), singer slides, very long singer details, the sign-in screen |
| `e2e-finale.cjs` | The results finale: no scores in the room, one reveal per click (top 10, top 5, 3rd, 2nd, 1st with confetti), the host's "next reveal" card, back and end |
| `e2e-music.cjs` | The now-playing helper in pretend-music mode: the screen's card, the host's fade out / fade in buttons, other sites blocked |
| `e2e-testdata.cjs` | Setup's "Load test data" (singers, judges, fans, scores) and "Put my setup back" |
| `e2e-viewas.cjs` | The host's "View as" picker: audience, judge and singer views, nothing saved in a preview, back to host |
| `e2e-walkon.cjs` | Judges' walk-on clips: pick a song, choose the start, save a 5-second clip; the big screen plays it as that judge appears, nothing for a judge without one; removing it |
| `e2e-details.cjs` | A singer's Details window: answers shown tidily ("Yes"), the host editing any answer, saving only what changed, Cancel |
| `e2e-changes.cjs` | Singer detail changes: the lineup follows their answers (and the Performers list reaches their details), the singer's "hosts updated" banner and View details highlight, the WARNING, hosts' 🔔 Singer changes and Dismiss, the lock date |
| `e2e-feud.cjs` | Family Feud survey: Enter doesn't send it, someone changing their answers after sending, the organizer's Recent responses (edited mark, Delete) |
| `e2e-transitions.cjs` | Smooth phase changes on the big screen (fades, the singer gliding into the score); small updates do not animate. Mid-transition frames go in `shots/t-*.png` |

Screenshots of each step go in `shots/` (not committed).

Needs Node, Python 3, Java (for the Firestore emulator), and Playwright with Chromium (`npm i -g playwright && npx playwright install chromium` if it isn't already there). `fixtures/` holds two made-up photos used for the upload tests.
