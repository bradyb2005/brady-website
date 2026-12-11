// The Voice and the club's home page moved to the Karaoke Club's site (bradyb2005/karaoke-club). What's left here are
// two small pages that send old links and QR codes there, keeping ?code=… and the rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const guard = (file) => {
  const html = readFileSync(new URL(file, root), 'utf8');
  // The page's first inline script is the redirect (found by position, not parsed: these are our own fixed files)
  const start = html.indexOf('<script>') + '<script>'.length;
  const js = html.slice(start, html.indexOf('</script>', start));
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
  assert.equal(go('https://bradyb2005.github.io/brady-website/projects/the-voice/'), 'https://karaokeclubsuo.ca/the-voice/');
  assert.equal(go('https://bradyb2005.github.io/brady-website/projects/the-voice/?code=K7Q2'), 'https://karaokeclubsuo.ca/the-voice/?code=K7Q2');
  assert.equal(go('https://bradyb2005.github.io/brady-website/projects/the-voice/index.html?screen#x'), 'https://karaokeclubsuo.ca/the-voice/?screen#x');
  assert.equal(go('https://karaokeclubsuo.ca/the-voice/?code=K7Q2'), null, 'no loop on the new site');
  assert.equal(go('https://karaokeclubsuo.ca/the-voice/?screen'), null);
  assert.equal(go('http://127.0.0.1:5055/brady-website/projects/the-voice/?emulator'), null, 'the tests still run it locally');
});

test("the club's old address goes to its own site", () => {
  const go = guard('karaoke-club/index.html');
  assert.equal(go('https://bradyb2005.github.io/brady-website/karaoke-club/'), 'https://karaokeclubsuo.ca/');
  assert.equal(go('https://karaokeclubsuo.ca/'), null);
  assert.equal(go('https://karaokeclubsuo.ca/'), null);
});
