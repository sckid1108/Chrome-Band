// Self-contained portable directory resolver for Chrome-Band (v4 H04).
// Guarantees application data resolves to one canonical absolute packaged root,
// never silently falls back into Windows AppData or UNC paths, and never follows
// an arbitrary shortcut working directory when running packaged.

export function isUncPath(dirPath) {
  const raw = String(dirPath || '').trim().replace(/\\/g, '/');
  return raw.startsWith('//');
}

export function isAbsolutePortablePath(dirPath) {
  const raw = String(dirPath || '').trim().replace(/\\/g, '/');
  return raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw) || /^[a-zA-Z]:$/.test(raw);
}

export function normalizePortablePath(dirPath) {
  const raw = String(dirPath || '').trim().replace(/\\/g, '/');
  if (!raw) return '';

  let prefix = '';
  let rest = raw;

  if (raw.startsWith('//')) {
    prefix = '//';
    rest = raw.replace(/^\/+/, '');
  } else if (/^[a-zA-Z]:(\/|$)/.test(raw)) {
    prefix = `${raw.slice(0, 2)}/`;
    rest = raw.slice(2).replace(/^\/+/, '');
  } else if (raw.startsWith('/')) {
    prefix = '/';
    rest = raw.replace(/^\/+/, '');
  }

  const stack = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!prefix) {
        stack.push('..');
      }
    } else {
      stack.push(seg);
    }
  }

  const joined = stack.join('/');
  if (!prefix) return joined || '.';
  if (prefix === '//') return `//${joined}`;
  if (prefix.endsWith('/')) return joined ? `${prefix}${joined}` : prefix.replace(/\/$/, '') || '/';
  return `${prefix}${joined}`;
}

function dirnamePortable(absPath) {
  const norm = normalizePortablePath(absPath);
  if (!norm) return '';
  const idx = norm.lastIndexOf('/');
  if (idx <= 0) return '';
  if (norm.startsWith('//') && idx < 2) return '';
  return norm.slice(0, idx);
}

function resolveAgainstBase(baseDir, relOrAbs) {
  const raw = String(relOrAbs || '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  if (isAbsolutePortablePath(raw)) {
    return normalizePortablePath(raw);
  }
  const cleanBase = normalizePortablePath(baseDir);
  if (!cleanBase) return normalizePortablePath(raw);
  return normalizePortablePath(`${cleanBase}/${raw}`);
}

export function isPathWithinRoot(candidatePath, rootPath) {
  const c = normalizePortablePath(candidatePath).toLowerCase();
  const r = normalizePortablePath(rootPath).toLowerCase();
  if (!c || !r) return false;
  return c === r || c.startsWith(`${r}/`);
}

export function isOsUserProfileAppDataPath(dirPath) {
  const norm = normalizePortablePath(dirPath).toLowerCase();
  return /\/appdata\/(roaming|local|locallow)(\/|$)/.test(norm);
}

export function isDisallowedImplicitPortablePath(dirPath) {
  return !dirPath || isUncPath(dirPath) || isOsUserProfileAppDataPath(dirPath);
}

function isDevRuntimeExecutable(exePath) {
  const norm = normalizePortablePath(exePath);
  if (!norm) return true;
  const base = norm.split('/').pop()?.toLowerCase() || '';
  return !base || base === 'tjs.exe' || base === 'tjs' || base === 'node.exe' || base === 'node';
}

export function resolveSelfContainedDataDir({
  envDataDir = '',
  appPathsData = '',
  exePath = '',
  cwd = '',
  allowCwdFallback = false,
} = {}) {
  // 1. Explicit environment override (CHROME_BAND_DATA_DIR) is intentional & documented.
  const explicit = String(envDataDir || '').trim();
  if (explicit) {
    if (isAbsolutePortablePath(explicit)) {
      return normalizePortablePath(explicit);
    }
    const base = !isDevRuntimeExecutable(exePath)
      ? dirnamePortable(exePath)
      : normalizePortablePath(cwd || '');
    return base ? resolveAgainstBase(base, explicit) : normalizePortablePath(explicit);
  }

  // 2. Packaged runtime: enforce one canonical absolute root beside chrome-band.exe.
  // Relative appPathsData (e.g. "./data") resolves against packagedRoot, NEVER cwd!
  const packaged = !isDevRuntimeExecutable(exePath);
  if (packaged) {
    const packagedRoot = dirnamePortable(exePath);
    if (!isAbsolutePortablePath(packagedRoot) || isDisallowedImplicitPortablePath(packagedRoot)) {
      throw new Error(
        `Portable data root refused: packaged executable is inside a disallowed location (${packagedRoot || exePath}). ` +
        `Move Chrome-Band out of Windows AppData / UNC shares, or set CHROME_BAND_DATA_DIR explicitly.`
      );
    }

    const rawAppData = String(appPathsData || '').trim();
    if (rawAppData) {
      const resolvedCandidate = resolveAgainstBase(packagedRoot, rawAppData);
      if (
        isAbsolutePortablePath(resolvedCandidate) &&
        !isDisallowedImplicitPortablePath(resolvedCandidate) &&
        isPathWithinRoot(resolvedCandidate, packagedRoot)
      ) {
        return resolvedCandidate;
      }
    }

    return normalizePortablePath(`${packagedRoot}/data`);
  }

  // 3. Explicit development mode (tjs/node runtime or tests): allow permitted appPathsData or cwd fallback.
  const rawAppData = String(appPathsData || '').trim();
  if (rawAppData && isAbsolutePortablePath(rawAppData)) {
    const normAppData = normalizePortablePath(rawAppData);
    if (!isDisallowedImplicitPortablePath(normAppData)) {
      return normAppData;
    }
  }

  const cleanCwd = normalizePortablePath(cwd || '');
  if (!cleanCwd || cleanCwd === '.' || (!allowCwdFallback && !isAbsolutePortablePath(cleanCwd))) {
    if (!allowCwdFallback) {
      throw new Error(
        'Unable to resolve a permitted absolute portable data directory. Pass a packaged exePath or set CHROME_BAND_DATA_DIR.'
      );
    }
  }
  if (isDisallowedImplicitPortablePath(cleanCwd)) {
    throw new Error(
      `Portable data root refused: development working directory is inside a disallowed location (${cleanCwd}). ` +
      `Run from a permitted folder or set CHROME_BAND_DATA_DIR explicitly.`
    );
  }

  if (rawAppData && !isAbsolutePortablePath(rawAppData)) {
    const resolvedRel = resolveAgainstBase(cleanCwd, rawAppData);
    if (!isDisallowedImplicitPortablePath(resolvedRel) && isPathWithinRoot(resolvedRel, cleanCwd)) {
      return resolvedRel;
    }
  }

  return normalizePortablePath(`${cleanCwd}/data`);
}
