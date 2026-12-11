# Browser tests

Automated checks for the Christmas Family Feud survey (`projects/family-feud/`) and its part of `misc/firestore.rules`. They run against the Firebase emulators, so they never touch the real database.

```bash
./run.sh                  # everything
./run.sh e2e-feud.cjs     # one file
```

| File | What it checks |
| --- | --- |
| `feud-rules.test.mjs` | The Family Feud parts of `misc/firestore.rules`: sending a response, opening and changing your own, nothing listed or deleted except by the owner, no changes once closed |
| `e2e-feud.cjs` | The survey in a browser: Enter doesn't send it, someone changing their answers after sending, the organizer's Recent responses (edited mark, Delete) |

Screenshots of each step go in `shots/` (not committed). Needs Node, Python 3, Java (for the Firestore emulator), and Playwright with Chromium (`npm i -g playwright && npx playwright install chromium` if it isn't already there).

The Voice UBCO's tests (including the Voice parts of `misc/firestore.rules`) moved with it to [karaoke-club](https://github.com/bradyb2005/karaoke-club): `misc/tests/the-voice/`. They read the rules from this repo.

## In the cloud

`.github/workflows/tests.yml` runs on GitHub's computers. Every push runs the unit tests (a few seconds). These browser tests run only when asked for: Actions tab → "Tests" → "Run workflow", or `gh workflow run tests.yml`. Screenshots and the timed logs are under Artifacts on each browser run.
