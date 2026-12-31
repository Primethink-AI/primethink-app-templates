/**
 * Who sees the Share button.
 *
 * Two questions, both answered by the platform and never guessed here:
 * `hasShareDialog(pt)` says whether this PrimeThink can open the share dialog at all,
 * and `maySharePeople(access)` reads `pt.getAccess()`: the chat's owner, and anyone
 * whose app role may invite (`can_invite` in `public/manifest.json`).
 *
 * This only decides what to show. The server checks every invite again.
 */

/** True when `pt` has both `getAccess()` and `share.openDialog()`. */
export function hasShareDialog(pt) {
  return typeof pt?.getAccess === 'function' && typeof pt?.share?.openDialog === 'function';
}

/** True for the owner, and for a role that may invite someone. */
export function maySharePeople(access) {
  if (!access) return false;
  return access.principalType === 'owner' || (access.canInvite?.length ?? 0) > 0;
}
