// The Voice moved to the Karaoke Club's site: the old address sends people there, keeping ?code=… and the rest,
// but the page never redirects on the new site itself or when it's run locally for the tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const guard = (file) => {
  const html = readFileSync(new URL(file, root), 'utf8');
  const js = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  return (href) => {
    const u = new URL(href);
    let went = null;
    const location = { hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash, replace: (to) => { went = to; } };
    new Function('location', js)(location);
    return went;
  };
};

test('old Voice links go to the Karaoke Club site, keeping the code and the rest', () => {
  const go = guard('projects/the-voice/index.html');
  assert.equal(go('https://bradyb2005.github.io/brady-website/projects/the-voice/'), 'https://bradyb2005.github.io/karaoke-club/the-voice/');
  assert.equal(go('https://bradyb2005.github.io/brady-website/projects/the-voice/?code=K7Q2'), 'https://bradyb2005.github.io/karaoke-club/the-voice/?code=K7Q2');
  assert.equal(go('https://bradyb2005.github.io/brady-website/projects/the-voice/index.html?screen#x'), 'https://bradyb2005.github.io/karaoke-club/the-voice/?screen#x');
  assert.equal(go('https://bradyb2005.github.io/karaoke-club/the-voice/?code=K7Q2'), null, 'no loop on the new site');
  assert.equal(go('https://karaokeclubsuo.ca/the-voice/?screen'), null);
  assert.equal(go('http://127.0.0.1:5055/brady-website/projects/the-voice/?emulator'), null, 'the tests still run it locally');
});

test("the club's home page only redirects on Brady's site", () => {
  const go = guard('karaoke-club/index.html');
  assert.equal(go('https://bradyb2005.github.io/brady-website/karaoke-club/'), 'https://bradyb2005.github.io/karaoke-club/');
  assert.equal(go('https://bradyb2005.github.io/karaoke-club/'), null);
  assert.equal(go('https://karaokeclubsuo.ca/'), null);
});
