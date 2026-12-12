import { type Browser, type BrowserContext, type Page, test as base, expect } from "@playwright/test";
import { URLS, findChrome } from "./env.js";

export { expect };

/**
 * The only console error the pages may log: the sign-in check on /auth/me answers 401 when nobody is
 * signed in yet. Anything else (a failed request, an uncaught exception, a React warning) fails the test.
 */
function allowed(url: string, text: string): boolean {
  return url.endsWith("/auth/me") && /\b401\b/.test(text);
}

export interface Watched {
  /** Open a new browser context with its own page, with console errors collected. */
  open(baseURL?: string): Promise<Page>;
  /** Open a page and sign in to the console as one of the dev users (alice, bob, carol, dave, ...). */
  signIn(user: string, baseURL?: string): Promise<Page>;
  /** Tolerate console errors matching this pattern (for specs that break things on purpose). */
  allow(pattern: RegExp): void;
}

export const test = base.extend<{ watched: Watched; chromeRequired: void }>({
  chromeRequired: [
    async ({}, use, testInfo) => {
      testInfo.skip(!findChrome(), "no Chrome found");
      await use();
    },
    { auto: true },
  ],
  watched: async ({ browser }, use) => {
    const errors: string[] = [];
    const tolerated: RegExp[] = [];
    const contexts: BrowserContext[] = [];
    const watch = (page: Page, tag: string) => {
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        if (allowed(m.location().url, m.text()) || tolerated.some((re) => re.test(m.text()))) return;
        errors.push(`[${tag}] console.error: ${m.text()} (${m.location().url})`);
      });
      page.on("pageerror", (e) => errors.push(`[${tag}] pageerror: ${e.message}`));
    };
    let n = 0;
    const open = async (baseURL = URLS.console) => {
      const context = await (browser as Browser).newContext({ baseURL, acceptDownloads: true });
      contexts.push(context);
      const page = await context.newPage();
      watch(page, `page${++n}`);
      return page;
    };
    const signIn = async (user: string, baseURL = URLS.console) => {
      const page = await open(baseURL);
      await page.goto("/");
      await page.getByLabel("Test user").selectOption(user);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("button", { name: "Sign out" }).waitFor();
      return page;
    };
    await use({ open, signIn, allow: (re) => tolerated.push(re) });
    for (const c of contexts) await c.close().catch(() => undefined);
    expect(errors, "unexpected console errors").toEqual([]);
  },
});

/** The digits of the code shown in an element, without spaces. */
export function digits(text: string | null): string {
  return (text ?? "").replace(/\D/g, "");
}
