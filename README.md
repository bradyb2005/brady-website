# Brady's Awesome Website

My personal site, hosted on GitHub Pages: https://bradyb2005.github.io/brady-website/

- `/` : home page
- `/projects/daily-agenda/` : Daily Agenda
- `/projects/family-feud/` : Christmas Family Feud survey
- `/projects/the-voice/` : The Voice UBCO 2027 live voting (audience, judges, host controls; `?screen` is the projector view). Published on the Karaoke Club's site (bradyb2005/karaoke-club, karaokeclubsuo.ca) by `.github/workflows/karaoke-club-site.yml`; the old address redirects there
- `/karaoke-club/` : the Karaoke Club site's home page (published with The Voice)
- `/misc/` : small pages (phone, privacy policy, email signature)

Firestore security rules are in `misc/firestore.rules` (paste them into the Firebase console to publish).
`misc/notifier/` is the Cloudflare Worker that sends Daily Agenda notifications.

Every page uses `assets/layout.css` for its width.
