// PDFium caches ranges inside each worker. Several agents can start on
// the same file before any worker is warm. Share those reads by immutable
// source key, never by filename, size or page number. The cloud passes a
// hash of the tenant-scoped R2 key. Each device serves one project.
export class SourceReads {
  private active = new Map<string, Promise<Uint8Array>>();
  private recent = new Map<string, Uint8Array>();
  private bytes = 0;
  async get(key: string, load: () => Promise<Uint8Array>, length?: number) {
    const found = this.recent.get(key);
    if (found) {
      this.recent.delete(key);
      this.recent.set(key, found);
      return found;
    }
    const reading = this.active.get(key);
    if (reading) return reading;
    const result = load().then((bytes) => {
      if (length !== undefined && bytes.length !== length)
        throw new Error('Incomplete PDF source range');
      return bytes;
    });
    this.active.set(key, result);
    try {
      const bytes = await result;
      if (!bytes.length || bytes.length > 4 * 1024 * 1024) return bytes;
      this.recent.set(key, bytes);
      this.bytes += bytes.length;
      while (this.bytes > 16 * 1024 * 1024 || this.recent.size > 64) {
        const oldest = this.recent.entries().next().value;
        if (!oldest) break;
        this.recent.delete(oldest[0]);
        this.bytes -= oldest[1].length;
      }
      return bytes;
    } finally {
      this.active.delete(key);
    }
  }
}
