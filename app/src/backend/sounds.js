// Portable custom alert sounds manager (<dataDir>/sounds/).
// Lists .wav/.mp3/.ogg/.flac files dropped into ./data/sounds/ and serves them safely over 127.0.0.1.

const AUDIO_MIME = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
};

function sanitizeFilename(name) {
  const clean = String(name || '').trim();
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) return '';
  const dot = clean.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = clean.slice(dot).toLowerCase();
  if (!AUDIO_MIME[ext]) return '';
  return clean;
}

export class SoundLibrary {
  constructor(dataDir) {
    this.dir = `${String(dataDir).replace(/\\/g, '/').replace(/\/$/, '')}/sounds`;
    this.readyPromise = tjs.makeDir(this.dir, { recursive: true }).catch(() => {});
  }

  async listCustomSounds() {
    await this.readyPromise;
    const files = [];
    try {
      const iter = await tjs.readDir(this.dir);
      for await (const entry of iter) {
        if (entry.isDirectory) continue;
        const safe = sanitizeFilename(entry.name);
        if (safe) {
          files.push({
            id: `file:${safe}`,
            filename: safe,
            label: `🎵 ${safe}`,
          });
        }
      }
    } catch {
      // Directory unreadable or empty
    }
    files.sort((a, b) => a.filename.localeCompare(b.filename));
    return files;
  }

  async getSoundResponse(rawFilename) {
    const safe = sanitizeFilename(rawFilename);
    if (!safe) return new Response(null, { status: 404 });
    await this.readyPromise;
    const ext = safe.slice(safe.lastIndexOf('.')).toLowerCase();
    try {
      const bytes = await tjs.readFile(`${this.dir}/${safe}`);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': AUDIO_MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'Access-Control-Allow-Origin': '*',
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  }
}
