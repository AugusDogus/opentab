declare const OPENTAB_SERVER: string;
declare const OPENTAB_API: string;
export const defaultServer = OPENTAB_SERVER;

export function parseServer(value: string) {
  const text = value.trim();
  if (text === defaultServer) return defaultServer;
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!url.hostname || url.port === "0" || url.hostname.includes("*")) return null;
  return url.origin;
}

export function apiOrigin(server: string) {
  return server === defaultServer ? OPENTAB_API : server;
}
