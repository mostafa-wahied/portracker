export function resolveRequestUrl(input, baseHref = globalThis.window?.location?.href) {
  if (typeof input !== 'string' || !input) {
    return input;
  }
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(input)) {
    try {
      const absolute = new URL(input);
      if ((absolute.protocol === 'http:' || absolute.protocol === 'https:') && (absolute.username || absolute.password)) {
        absolute.username = '';
        absolute.password = '';
        return absolute.toString();
      }
    } catch {
      return input;
    }
    return input;
  }
  if (!baseHref) {
    return input;
  }
  try {
    const base = new URL(baseHref);
    base.username = '';
    base.password = '';
    const resolved = new URL(input, base);
    resolved.username = '';
    resolved.password = '';
    return resolved.toString();
  } catch {
    return input;
  }
}

export function apiFetch(input, init) {
  return globalThis.fetch(resolveRequestUrl(input), init);
}
