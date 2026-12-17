// Self-contained portable directory resolver for Chrome-Band.
// Guarantees application data never silently falls back to Windows %APPDATA% / %LOCALAPPDATA%.

export function isOsUserProfileAppDataPath(dirPath) {
  const norm = String(dirPath || '').replace(/\\/g, '/').toLowerCase();
  return /\/appdata\/(roaming|local|locallow)(\/|$)/.test(norm);
}

export function resolveSelfContainedDataDir({
  envDataDir = '',
  appPathsData = '',
  exePath = '',
  cwd = '',
} = {}) {
  const explicit = String(envDataDir || '').trim();
  if (explicit) {
    return explicit.replace(/\\/g, '/').replace(/\/$/, '');
  }

  // Prefer TinyJS's portable data directory ONLY when it is NOT inside Windows AppData.
  const cleanAppData = String(appPathsData || '').trim().replace(/\\/g, '/').replace(/\/$/, '');
  if (cleanAppData && !isOsUserProfileAppDataPath(cleanAppData)) {
    return cleanAppData;
  }

  // Otherwise anchor strictly beside the packaged chrome-band.exe binary.
  const cleanExe = String(exePath || '').trim().replace(/\\/g, '/');
  const exeBase = cleanExe.split('/').pop()?.toLowerCase() || '';
  if (
    cleanExe &&
    exeBase &&
    exeBase !== 'tjs.exe' &&
    exeBase !== 'tjs' &&
    exeBase !== 'node.exe' &&
    exeBase !== 'node'
  ) {
    const exeDir = cleanExe.replace(/\/[^/]+$/, '');
    if (exeDir && !isOsUserProfileAppDataPath(exeDir)) {
      return `${exeDir}/data`;
    }
  }

  const cleanCwd = String(cwd || '.').trim().replace(/\\/g, '/').replace(/\/$/, '');
  return `${cleanCwd}/data`;
}
