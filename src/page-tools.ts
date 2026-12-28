import type { Locator, Page } from "@playwright/test";

/**
 * Browser helpers shared by the app's tester (execute.ts) and the Claude Code skill's browser.ts. The skill starts
 * a new process per action, so this file must stay free of heavy imports.
 */

export const ACTION_TIMEOUT = 10_000;

export interface Target {
  by: "role" | "label" | "placeholder" | "text" | "testId";
  role: string | null;
  name: string;
}

/** Pages often keep hidden copies of controls (collapsed menus, earlier wizard steps); act on a visible one. */
export function locate(page: Page, t: Target): Locator {
  const visible = (l: Locator) => l.filter({ visible: true }).first();
  switch (t.by) {
    case "role":
      return visible(page.getByRole((t.role ?? "button") as Parameters<Page["getByRole"]>[0], { name: t.name }));
    case "label":
      return visible(page.getByLabel(t.name));
    case "placeholder":
      return visible(page.getByPlaceholder(t.name));
    case "text":
      return visible(page.getByText(t.name));
    case "testId":
      return visible(page.getByTestId(t.name));
  }
}

/** Where the page or one of its scroll areas has content below the visible part. */
export async function scrollHints(page: Page): Promise<string[]> {
  return page
    .evaluate(() => {
      // No named helper functions in here: tsx wraps them in __name(), which does not exist in the page.
      const out: string[] = [];
      const doc = document.scrollingElement ?? document.documentElement;
      const below = doc.scrollHeight - (doc.scrollTop + doc.clientHeight);
      if (below > 50) {
        const seen = Math.round((100 * (doc.scrollTop + doc.clientHeight)) / doc.scrollHeight);
        out.push(`the page continues below what is visible (about ${seen}% of its current height seen)`);
      }
      for (const el of Array.from(document.querySelectorAll("body *"))) {
        if (out.length >= 5) break;
        if (el.clientHeight < 80 || !/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY)) continue;
        if (el.scrollHeight - (el.scrollTop + el.clientHeight) <= 50) continue;
        const label = (el.getAttribute("aria-label") || (el as HTMLElement).innerText || "").trim().split("\n")[0].slice(0, 60);
        out.push(`a scroll area starting "${label}" has more content below`);
      }
      return out;
    })
    .catch(() => []);
}

/** Label and placeholder of the message box that `from` (or the focused element) belongs to. */
export async function messageBoxLabel(page: Page, from: Locator | null): Promise<string> {
  const handle = from ? await from.elementHandle({ timeout: 3000 }).catch(() => null) : null;
  return page
    .evaluate((el) => {
      // No named helper functions in here: tsx wraps them in __name(), which does not exist in the page.
      const BOX = "textarea, input[type=text], input:not([type]), [contenteditable=true], [role=textbox]";
      const start = (el as Element | null) ?? document.activeElement;
      if (!start) return "";
      let box: Element | null = start.matches(BOX) ? start : (start.closest("form")?.querySelector(BOX) ?? null);
      for (let up = start.parentElement, i = 0; !box && up && i < 6; up = up.parentElement, i++) box = up.querySelector(BOX);
      if (!box) return "";
      const labelledBy = (box.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .map((id) => (id ? (document.getElementById(id)?.textContent ?? "") : ""))
        .join(" ");
      const labels = Array.from((box as HTMLInputElement).labels ?? []).map((l) => l.textContent ?? "").join(" ");
      return [box.getAttribute("aria-label"), box.getAttribute("placeholder"), labelledBy, labels].filter(Boolean).join(" | ");
    }, handle)
    .catch(() => "");
}

type ScrollTo = "bottom" | "top" | "down" | "up";

/**
 * Scroll the nearest scrollable ancestor of target (or the page). "bottom" repeats until the content
 * stops growing, so infinite-scroll and lazy-loaded lists are fully loaded before the tester counts them.
 */
export async function scroll(page: Page, to: ScrollTo, target: Target | null): Promise<string> {
  const handle = target ? await locate(page, target).elementHandle({ timeout: ACTION_TIMEOUT }) : null;
  // Scrolls (unless dir is "measure") and reports the area's position. Instant, not smooth: sites with
  // CSS scroll-behavior: smooth would otherwise still be moving when the position is read.
  const act = (dir: ScrollTo | "measure") =>
    page.evaluate(
      ([el, dir]) => {
        // No named helper functions in here: tsx wraps them in __name(), which does not exist in the page.
        let box = el as Element | null;
        while (
          box &&
          box !== document.body &&
          !(/(auto|scroll|overlay)/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 1)
        ) {
          box = box.parentElement;
        }
        const area = box && box !== document.body ? box : (document.scrollingElement ?? document.documentElement);
        if (dir !== "measure") {
          const top =
            dir === "bottom" ? area.scrollHeight : dir === "top" ? 0 : area.scrollTop + (dir === "down" ? 0.9 : -0.9) * area.clientHeight;
          area.scrollTo({ top, behavior: "instant" as ScrollBehavior });
        }
        return { inArea: area !== document.scrollingElement, top: area.scrollTop, height: area.scrollHeight, client: area.clientHeight };
      },
      [handle, dir] as const,
    );
  const settle = async () => {
    await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(600);
  };

  const start = await act("measure");
  const where = start.inArea ? "the scroll area around the target" : "the page";
  if (to !== "bottom") {
    await act(to);
    await settle();
    const end = await act("measure");
    return `Scrolled ${where} ${to === "top" ? "to the top" : to}${end.top === start.top ? " (it did not move: already there, or not scrollable)" : ""}.`;
  }

  // Keep going until we are at the bottom and nothing new has loaded for QUIET_MS. Infinite-scroll pages
  // often wait a moment (debounce) before fetching the next items, so a single quiet check is not enough.
  const QUIET_MS = 3000;
  const deadline = Date.now() + 60_000;
  let last = start;
  let grewAt = Date.now();
  let settled = false;
  while (Date.now() < deadline) {
    await act("bottom");
    await settle();
    const now = await act("measure");
    if (now.height !== last.height) grewAt = Date.now();
    last = now;
    if (now.top + now.client >= now.height - 2 && Date.now() - grewAt >= QUIET_MS) {
      settled = true;
      break;
    }
  }
  if (!settled) {
    return `Scrolled ${where} for 60 seconds and it was still loading more content, so the list may not be complete. Do not treat a count from it as final: say in the result that the list kept growing.`;
  }
  if (last.top === start.top && last.height === start.height) {
    return `Scrolled ${where} to the bottom: it did not move (already at the bottom, or not scrollable${target ? "" : "; if a list has its own scroll area, pass one of its items as target"}).`;
  }
  return `Scrolled ${where} to the bottom${last.height > start.height ? "; more content loaded while scrolling" : ""}. Everything loaded is in the tree below, unless the tree says it was truncated or the list only renders the rows on screen (then count by scrolling in steps).`;
}
