/** ws(s) URL of /signal for the page's own origin (the dev server proxies it). */
export function signalUrlFor(loc: { protocol: string; host: string }): string {
  return `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}/signal`;
}
