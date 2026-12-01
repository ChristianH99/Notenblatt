import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';

export const ROOT = path.resolve(__dirname, '../..');
/** Screenshots taken by the E2E tests (gitignored; uploaded as a CI artifact). */
export const SCREENSHOTS = path.join(ROOT, 'test-results', 'screenshots');

export function tempDir(prefix = 'nb-e2e-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export interface App {
  app: ElectronApplication;
  page: Page;
  dataDir: string;
}

export interface LaunchOptions {
  /** Show the first-start tour (otherwise a new data folder starts with it marked as done). */
  onboarding?: boolean;
  /** Extra environment, e.g. NOTENBLATT_UPDATE_URL. */
  env?: Record<string, string>;
}

export async function launch(dataDir: string, size = { width: 1280, height: 720 }, opts: LaunchOptions = {}): Promise<App> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE' && !k.startsWith('NOTENBLATT_')) env[k] = v;
  env.NOTENBLATT_USER_DATA = dataDir;
  env.NOTENBLATT_E2E = '1';
  Object.assign(env, opts.env);
  const config = path.join(dataDir, 'config.json');
  if (!opts.onboarding && !fs.existsSync(config)) fs.writeFileSync(config, JSON.stringify({ version: 1, dbDir: null, onboarding: 'done' }));
  const app = await _electron.launch({ args: [ROOT], cwd: ROOT, env });
  const page = await app.firstWindow();
  await page.setViewportSize(size);
  await page.waitForLoadState('domcontentloaded');
  return { app, page, dataDir };
}

/** URLs requested that were not local (recorded by main). */
export async function netLog(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { __nbNetLog: string[] }).__nbNetLog);
}

export async function mockSaveDialog(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate(({ dialog }, f) => {
    (dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = async () => ({ canceled: false, filePath: f });
  }, file);
}

/**
 * Puts text on the app's clipboard. The tests replace Electron's clipboard with an
 * in-memory one so they never touch (or depend on) the user's real system clipboard.
 */
export async function setClipboard(app: ElectronApplication, text: string): Promise<void> {
  await app.evaluate(({ clipboard }, t) => {
    const cb = clipboard as unknown as { __mem?: boolean; readText: () => Promise<string>; writeText: (x: string) => Promise<void>; clear: () => Promise<void> };
    const g = globalThis as unknown as { __nbClip: string };
    if (!cb.__mem) {
      cb.__mem = true;
      cb.readText = async () => g.__nbClip;
      cb.writeText = async (x: string) => {
        g.__nbClip = x;
      };
      cb.clear = async () => {
        g.__nbClip = '';
      };
    }
    g.__nbClip = t;
  }, text);
}

export const cell = (page: Page, r: number, c: number) => page.locator(`#cell-${r}-${c}`);

export async function expectFlash(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByTestId('flash')).toHaveText(text);
}

/** Calls the typed bridge directly from the renderer (used only to seed layout tests). */
export async function invoke<T>(page: Page, method: string, arg?: unknown): Promise<T> {
  return page.evaluate(
    async ([m, a]) => {
      const r = await (window as unknown as { notenblatt: { invoke: (m: string, a: unknown) => Promise<{ ok: boolean; value: unknown; error?: string }> } }).notenblatt.invoke(
        m as string,
        a,
      );
      if (!r.ok) throw new Error(r.error);
      return r.value;
    },
    [method, arg] as const,
  ) as Promise<T>;
}

/** Clicks an entry in the class/exam navigation, opening it first if collapsed (narrow window). */
export async function navClick(page: Page, name: string | RegExp, nth = 0): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Klassen und Prüfungen' });
  if (!(await nav.isVisible())) {
    await page.keyboard.press('Control+b');
    await expect(nav.getByRole('button', { name }).nth(nth)).toBeVisible();
  }
  await nav.getByRole('button', { name }).nth(nth).click();
}

/**
 * Texts on screen that are not fully visible: cut off by their own box (overflow, ellipsis) or
 * covered by another element (e.g. a sticky column). Text scrolled out of a scroll area is not
 * counted. Returns "text (reason)" for each problem.
 */
export async function clippedTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const isScroller = (el: Element): boolean => {
      const st = getComputedStyle(el);
      return /(auto|scroll)/.test(st.overflowX + st.overflowY);
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? '').trim();
      const el = n.parentElement;
      // (screen-reader-only labels are invisible on purpose)
      if (!text || !el || el.closest('option, select, script, style, svg, [aria-hidden="true"], .sr-only')) continue;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.opacity === '0') continue;
      // Nearest box (not an inline element) that holds the text.
      let box: HTMLElement = el;
      while (getComputedStyle(box).display === 'inline' && box.parentElement) box = box.parentElement;
      const range = document.createRange();
      range.selectNodeContents(n);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (rects.length === 0) continue;
      // Visible area: the viewport intersected with every scrolling ancestor.
      let vis = { l: 0, t: 0, r: innerWidth, b: innerHeight };
      for (let a = el.parentElement; a; a = a.parentElement) {
        if (!isScroller(a)) continue;
        const c = a.getBoundingClientRect();
        vis = { l: Math.max(vis.l, c.left), t: Math.max(vis.t, c.top), r: Math.min(vis.r, c.left + a.clientWidth), b: Math.min(vis.b, c.top + a.clientHeight) };
      }
      const b = box.getBoundingClientRect();
      for (const r of rects) {
        const cy = (r.top + r.bottom) / 2;
        if (cy < vis.t || cy > vis.b || r.right < vis.l || r.left > vis.r) continue; // scrolled out
        if (r.left < b.left - 1 || r.right > b.right + 1) {
          out.push(`${text} (overflows its box)`);
          break;
        }
        let covered: Element | null = null;
        for (const x of [r.left + 2, (r.left + r.right) / 2, r.right - 2]) {
          if (x < vis.l || x > vis.r) continue;
          const hit = document.elementFromPoint(x, cy);
          if (!hit || hit === el || el.contains(hit) || hit.contains(el)) continue;
          // Not a problem: an open dialog or menu in front of the page, or content scrolled under
          // a sticky header/column of its own scroll area (scrolling shows it).
          const overlay: Element | null = hit.closest('dialog[open], [role="menu"]');
          if (overlay && !overlay.contains(el)) continue;
          const sticky = (x0: Element | null): Element | null => {
            for (let q = x0; q; q = q.parentElement) if (getComputedStyle(q).position === 'sticky') return q;
            return null;
          };
          const scroller = (x0: Element | null): Element | null => {
            for (let q = x0?.parentElement ?? null; q; q = q.parentElement) if (isScroller(q)) return q;
            return null;
          };
          if (sticky(hit) && scroller(hit) === scroller(el) && sticky(hit) !== sticky(el)) continue;
          covered = hit;
        }
        if (covered) {
          out.push(`${text} (covered by ${covered.tagName.toLowerCase()}.${String(covered.className).split(' ')[0] ?? ''})`);
          break;
        }
      }
    }
    // Text fields whose value does not fit (the text inside an <input> is not a text node).
    for (const inp of document.querySelectorAll<HTMLInputElement>('input:not([type]), input[type="text"], input[type="search"]')) {
      const r = inp.getBoundingClientRect();
      if (!inp.value || r.width === 0 || r.bottom < 0 || r.top > innerHeight || getComputedStyle(inp).visibility === 'hidden') continue;
      if (inp.closest('[aria-hidden="true"]')) continue;
      if (inp.scrollWidth > inp.clientWidth + 1) out.push(`${inp.value} (field too narrow)`);
    }
    return [...new Set(out)];
  });
}
