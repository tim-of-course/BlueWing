export interface HandoffDocument {
  name: string;
  status: 'Draft' | 'Complete' | 'Status not supplied';
  html: string;
  /** Set for a document stored online, which a reader may want to keep. */
  download?: { name: string; html: string };
}

/** The status an agent wrote. Undefined when it is missing or malformed, which
 * never prevents viewing an otherwise useful file. */
export function handoffDraft(metadata = ''): boolean | undefined {
  try {
    const value: unknown = JSON.parse(metadata);
    if (
      value &&
      typeof value === 'object' &&
      'draft' in value &&
      typeof value.draft === 'boolean'
    )
      return value.draft;
  } catch {
    // Not JSON.
  }
  return undefined;
}

/** Parse inertly; only the isolated viewer executes document scripts. */
export function prepareHandoff(name: string, html: string): HandoffDocument {
  const document = new DOMParser().parseFromString(html, 'text/html');
  const metadata = document.querySelectorAll(
    'script#bluewing-handoff[type="application/json"]',
  );
  const draft = handoffDraft(
    metadata.length === 1 ? (metadata[0]?.textContent ?? '') : '',
  );
  // Embedded content stays usable without loading app, network, or local assets.
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  document
    .querySelectorAll('base, meta[http-equiv="refresh" i]')
    .forEach((node) => {
      node.remove();
    });
  document.head.prepend(policy);
  return {
    name,
    status:
      draft === undefined
        ? 'Status not supplied'
        : draft
          ? 'Draft'
          : 'Complete',
    html: `<!doctype html>\n${document.documentElement.outerHTML}`,
  };
}
