# Tests

Run them all from the repo folder (needs only Node, nothing to install):

```bash
node --test tests/
```

- `voice-form.test.js`: The Voice sign-up form. Key/tempo sliders, the KaraFun song check (including the real `karafun-songs.txt`), Instagram usernames, Import emails, and that `misc/firestore.rules` allows every field the form saves.
- `feud.test.js`: Family Feud question reordering and the response limit.
- `quota.test.js`: Firestore quota error detection and midnight Pacific reset countdown.
- `pages.test.js`: every script, stylesheet and import the pages load exists.

They test the logic in `projects/the-voice/form-logic.js` and `projects/family-feud/feud-logic.js`. They don't sign in, open a browser or touch the real Firebase data.
