# Brady's Awesome Website

My personal site, hosted on GitHub Pages: https://bradyb2005.github.io/brady-website/

- `/` : home page
- `/projects/daily-agenda/` : Daily Agenda
- `/projects/family-feud/` : Christmas Family Feud survey
- `/misc/` : small pages (phone, privacy policy, email signature)

The SUO Karaoke Club's site and The Voice UBCO live in their own repo, [bradyb2005/karaoke-club](https://github.com/bradyb2005/karaoke-club) (https://karaokeclubsuo.ca). The home page's Voice card links there, and `/projects/the-voice/` and `/karaoke-club/` here only forward old links and QR codes (keeping `?code=` and the rest).

Firestore security rules are in `misc/firestore.rules` (paste them into the Firebase console to publish). They're one file for the whole Firebase project, so they also cover The Voice: karaoke-club's tests read them from here.
`misc/notifier/` is the Cloudflare Worker that sends Daily Agenda notifications.

Tests: `node --test 'tests/*.test.js'`, and the Family Feud browser tests in `misc/tests/browser/`. `.github/workflows/tests.yml` runs them on GitHub.

Every page uses `assets/layout.css` for its width.
