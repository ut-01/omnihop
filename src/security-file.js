// security-file.js
//
// Loads the security policy (see policy.js) from the ONLY two files allowed to hold it:
// the user's ~/.omnihop/security.json, or one named explicitly (--security=<path> or a
// library option). Nothing is ever discovered from the working directory, because a
// shared flow can arrive with whatever files its author likes next to it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PolicyError, normalizeSecurity } = require('./policy');

function requireHome(homeDir) {
  // path.resolve() would quietly turn a relative or empty HOME into a cwd lookup.
  if (typeof homeDir !== 'string' || !path.isAbsolute(homeDir)) {
    throw new PolicyError(
      'POLICY_FILE_NOT_FOUND',
      'Cannot determine your home directory (it must be an absolute path); set HOME or pass --security=<path>.'
    );
  }
  return homeDir;
}

function defaultSecurityPath(homeDir = os.homedir()) {
  return path.join(requireHome(homeDir), '.omnihop', 'security.json');
}

function resolveNamedFile(file, homeDir, cwd) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new PolicyError('POLICY_FILE_NOT_FOUND', 'A security policy file needs a path: --security=<path>.');
  }
  const expanded = file.startsWith('~/') ? path.join(requireHome(homeDir), file.slice(2)) : file;
  return path.resolve(cwd, expanded);
}

// Returns a normalised policy carrying `source: { path, found }`. A missing default file
// means "deny everything"; a missing named file, or any unreadable or invalid one, throws.
// A named file replaces the user file; the two are never merged.
function loadSecurity({ file, homeDir = os.homedir(), cwd = process.cwd() } = {}) {
  const named = file !== undefined;
  const filePath = named ? resolveNamedFile(file, homeDir, cwd) : defaultSecurityPath(homeDir);

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' && !named) return normalizeSecurity({ source: { path: filePath, found: false } });
    throw new PolicyError(
      err.code === 'ENOENT' ? 'POLICY_FILE_NOT_FOUND' : 'POLICY_FILE_UNREADABLE',
      `Cannot read security policy file ${filePath} (${err.code}).`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    // The parser's own message quotes the file, so only the position is repeated.
    const position = /position (\d+)/.exec(err.message)?.[1];
    const line = position === undefined ? '' : ` (near line ${text.slice(0, Number(position)).split('\n').length})`;
    throw new PolicyError('INVALID_POLICY', `Security policy file ${filePath} is not valid JSON${line}.`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PolicyError('INVALID_POLICY', `Security policy file ${filePath} must contain a JSON object.`);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'source')) {
    throw new PolicyError('INVALID_POLICY', `Invalid security policy in ${filePath}: remove the "source" key.`);
  }
  return normalizeSecurity({ ...parsed, source: { path: filePath, found: true } });
}

module.exports = { loadSecurity, defaultSecurityPath };
