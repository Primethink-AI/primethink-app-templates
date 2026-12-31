// The Share button shows for the people who may share, and only where PrimeThink has
// the share dialog. Both decisions are pure, so they are tested without a browser.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { hasShareDialog, maySharePeople } from '../src/lib/pt-share.js';

const access = (over) => ({ principalType: 'member', role: null, canInvite: [], ...over });

test('no share dialog without pt, without getAccess, or without share.openDialog', () => {
  assert.equal(hasShareDialog(undefined), false);
  assert.equal(hasShareDialog({}), false);
  assert.equal(hasShareDialog({ getAccess() {}, share: { invite() {} } }), false);
  assert.equal(hasShareDialog({ share: { openDialog() {} } }), false);
  assert.equal(hasShareDialog({ getAccess() {}, share: { openDialog() {} } }), true);
});

test('the owner shares, with or without an app role', () => {
  assert.equal(maySharePeople(access({ principalType: 'owner' })), true);
});

test('a member shares only when their role may invite', () => {
  assert.equal(maySharePeople(access({ role: 'manager', canInvite: ['client'] })), true);
  assert.equal(maySharePeople(access({ role: 'client' })), false);
  assert.equal(maySharePeople(access({})), false);
});

test('visitors do not share', () => {
  for (const principalType of ['registered', 'guest', 'anonymous']) {
    assert.equal(maySharePeople(access({ principalType, role: 'client' })), false);
  }
  assert.equal(maySharePeople(null), false);
  assert.equal(maySharePeople(undefined), false);
});

test('the manifest ships with the build and keeps its two roles', () => {
  const manifest = JSON.parse(readFileSync(new URL('../public/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 1);
  assert.deepEqual(Object.keys(manifest.roles).sort(), ['client', 'manager']);
  assert.deepEqual(manifest.roles.manager.can_invite, ['client']);
});
