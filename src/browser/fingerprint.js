/**
 * THE BROWSER'S OWN SHAPE — and, since the fix, NOTHING IS PATCHED IN THE PAGE.
 *
 * WHAT WAS WRONG, measured with `tools/probe-guard.mjs` (one plain Chrome, one driven by this client):
 *
 *   `navigator.webdriver`       this client answered `false` from a document-start script, while the
 *                               browser's OWN accessor (`Object.getOwnPropertyDescriptor(
 *                               Navigator.prototype, 'webdriver').get`) was left as a JavaScript function.
 *                               Every real Chrome has a NATIVE accessor there, so a guard that checks
 *                               `Function.prototype.toString` sees a spoof — the value was right and the
 *                               fingerprint was still a confession.
 *   `navigator.userAgent`       headless was corrected the same way, with another non-native accessor.
 *
 * WHAT REPLACED THEM, and neither touches the page:
 *
 *   webdriver   `--disable-blink-features=AutomationControlled` (see `launchOptions`), so the ENGINE
 *               reports `false` and the accessor stays native.
 *   user agent  `Emulation.setUserAgentOverride` on the page's own CDP session (see `manager.js`), so
 *               the string is overridden in the browser rather than in JavaScript.
 *
 * What is left here is the reading of the string the browser reports: whether it announces headless, and
 * the same string with Chrome's own name, which is the one a windowed browser sends.
 */

/** Whether a user agent announces the headless browser. */
export const isHeadlessAgent = (value) => /HeadlessChrome\//.test(String(value ?? ''));

/** The same agent with Chrome's own name, which is what a windowed browser reports. */
export const visibleAgent = (value) => String(value ?? '').replace(/HeadlessChrome\//g, 'Chrome/');

/**
 * THE SAME AGENT, NAMING A DIFFERENT CHROME BUILD — the one token that changes when Chrome updates.
 *
 * `manager.js` remembers what a build called itself so the NEXT launch can start with `--user-agent` (the
 * only correction that covers a popup's redirect hop, measured with `tools/probe-popup.mjs`). When Chrome
 * updates, the remembered string still names the previous version; `product` (`Chrome/158.0.0.0`) is what
 * the browser reports about itself, so the token is re-pointed rather than the string rebuilt from a
 * template — everything else in a Chrome agent (platform, engine, engine version) is stable across builds.
 */
export const agentForBuild = (agent, product) => {
  const version = /Chrome\/([\d.]+)/.exec(String(product ?? ''))?.[1] ?? null;
  if (!agent || !version) return null;
  const updated = String(agent).replace(/Chrome\/[\d.]+/, `Chrome/${version}`);
  return updated === agent ? agent : updated;
};
