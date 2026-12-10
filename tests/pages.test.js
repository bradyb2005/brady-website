// Every file the pages load exists, and the cache-busting versions are set. Run all tests with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const root = new URL('../projects/', import.meta.url);
for (const [dir, entry] of [['the-voice', 'voice.js'], ['family-feud', 'feud.js']]) {
  test(`${dir}: scripts, styles and imports exist`, () => {
    const html = readFileSync(new URL(`${dir}/index.html`, root), 'utf8');
    const js = readFileSync(new URL(`${dir}/${entry}`, root), 'utf8');
    const refs = [
      ...[...html.matchAll(/(?:src|href)="([^"#:]+\.(?:js|css))\?v=\d+"/g)].map((m) => m[1]),
      ...[...js.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1].replace(/\?.*$/, '')),
    ];
    assert.ok(refs.includes(entry), `${entry} isn't loaded with a ?v= version`);
    for (const r of refs) assert.ok(existsSync(new URL(`${dir}/${r}`, root)), `${dir}/${r} is missing`);
  });
}
