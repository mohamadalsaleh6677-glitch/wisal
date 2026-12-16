'use strict';
// Username validation for NEW registrations only. Existing accounts are never renamed.
// Rules: 3-30 chars, starts with a Latin/Arabic letter or digit, no whitespace,
// only letters, digits, dot and underscore; no leading/trailing/consecutive . or _
const USERNAME_RE = /^[A-Za-z0-9\u0621-\u064A\u0671-\u06D3][A-Za-z0-9._\u0621-\u064A\u0671-\u06D3]{2,29}$/;

function isValidUsername(username) {
  if (typeof username !== 'string') return false;
  if (username.length < 3 || username.length > 30) return false;
  if (/\s/.test(username)) return false;
  if (!USERNAME_RE.test(username)) return false;
  if (/[._]$/.test(username)) return false;
  if (/[._]{2,}/.test(username)) return false;
  return true;
}

// Read-only audit used on startup logs and `npm run check:usernames`.
// It reports case-insensitive duplicates and usernames invalid under the new rules,
// but does NOT modify or rename anything.
function auditUsernames(rows) {
  const byLower = new Map();
  const invalid = [];
  for (const row of rows) {
    const username = String(row.username || '');
    const key = username.toLowerCase();
    if (!byLower.has(key)) byLower.set(key, []);
    byLower.get(key).push({ id: row.id, username });
    if (!isValidUsername(username)) invalid.push({ id: row.id, username });
  }
  const duplicates = [];
  for (const [key, users] of byLower) {
    if (users.length > 1) duplicates.push({ key, users });
  }
  return { duplicates, invalid };
}

module.exports = { USERNAME_RE, isValidUsername, auditUsernames };
