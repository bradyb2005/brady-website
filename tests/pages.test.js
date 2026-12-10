// Every file the pages load exists, and the cache-busting versions are set. Run all tests with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const repo = new URL('../', import.meta.url);
const root = new URL('../projects/', import.meta.url);
for (const [dir, entry] of [['the-voice', 'voice.js'], ['family-feud', 'feud.js']]) {
  test(`${dir}: scripts, styles and imports exist`, () => {
    const html = readFileSync(new URL(`${dir}/index.html`, root), 'utf8');
    const js = readFileSync(new URL(`${dir}/${entry}`, root), 'utf8');
    const versioned = [...html.matchAll(/(?:src|href)="([^"#:]+\.(?:js|css))\?v=\d+"/g)].map((m) => m[1]);
    const allAssets = [...html.matchAll(/(?:src|href)="([^"#:?]+\.(?:js|css))(?:\?[^"]*)?"/g)].map((m) => m[1]);
    const imports = [...js.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1].replace(/\?.*$/, ''));
    assert.ok(versioned.includes(entry), `${entry} isn't loaded with a ?v= version`);
    for (const r of [...allAssets, ...imports]) assert.ok(existsSync(new URL(`${dir}/${r}`, root)), `${dir}/${r} is missing`);
  });
}

for (const page of ['index.html', 'projects/daily-agenda/index.html', 'misc/phone/index.html', 'misc/privacy/index.html', 'misc/signature/index.html']) {
  test(`${page}: local scripts and styles exist`, () => {
    const html = readFileSync(new URL(page, repo), 'utf8');
    const base = new URL(page, repo);
    for (const m of html.matchAll(/(?:src|href)="([^"#:?]+\.(?:js|css))(?:\?[^"]*)?"/g)) {
      assert.ok(existsSync(new URL(m[1], base)), `${page} references missing ${m[1]}`);
    }
  });
}
