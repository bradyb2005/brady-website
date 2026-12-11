# Tests

Run them all from the repo folder (needs only Node, nothing to install):

```bash
node --test 'tests/*.test.js'
```

- `feud.test.js`: Family Feud question reordering and the response limit.
- `quota.test.js`: Firestore quota error detection and midnight Pacific reset countdown.
- `pages.test.js`: every script, stylesheet and import the pages load exists.
- `voice-redirect.test.js`: old links to The Voice and the club's page forward to karaokeclubsuo.ca, keeping `?code=` and the rest.

They test the logic in `projects/family-feud/feud-logic.js` and `projects/quota.js`. They don't sign in, open a browser or touch the real Firebase data. The Voice's tests are in [karaoke-club](https://github.com/bradyb2005/karaoke-club).
