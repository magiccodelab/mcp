/** What the page script returns: what it removed and saw, for the error when attaching still fails */
export interface FrameScan {
  removed: number;
  iframes: number;
  shadowRoots: number;
  hasDom: boolean;
  schemes: string[];
  budgetExceeded?: boolean;
}

/** The message the background sends the content script (`@browsermcp/extension-core/content`) when another extension's frame blocks attaching */
export const REMOVE_FRAMES_MESSAGE = "browsermcp:removeExtensionFrames";

/**
 * Runs in the page: removes the iframes and embeds of extensions other than `ownId` (and any whose `src`/`data` matches `redirectedUrls`, for normal frames that were redirected into another extension's page after loading), also from open and closed shadow roots, where password managers put their inline menus (the shadow host goes too when the frame was all that was in it).
 *
 * Uses a two-phase bounded scan so giant SPAs never freeze the renderer main thread:
 * 1. Direct `iframe, frame, embed, object` query on the current root first.
 * 2. Bounded incremental Shadow DOM scan (hard cap of 4,000 inspected elements and 40ms wall-clock time), skipping common leaf tags that never host shadow roots.
 *
 * Self-contained, since `scripting.executeScript()` serializes it.
 */
export function removeExtensionFrames(
  ownId: string,
  redirectedUrls: string[] = [],
): FrameScan {
  const MAX_SHADOW_SCAN_NODES = 4000;
  const MAX_SHADOW_SCAN_MS = 40;
  const scheme = "chrome-extension://";
  const stripHash = (raw: string) => raw.split("#", 1)[0] ?? raw;
  const redirected = new Set(redirectedUrls.filter(Boolean).map(stripHash));
  const isRedirected = (raw: string): boolean => {
    if (redirected.size === 0 || !raw) {
      return false;
    }
    try {
      return redirected.has(stripHash(new URL(raw, document.baseURI).href));
    } catch {
      return redirected.has(stripHash(raw));
    }
  };
  const dom = (
    globalThis as {
      chrome?: {
        dom?: { openOrClosedShadowRoot?: (el: Element) => ShadowRoot | null };
      };
    }
  ).chrome?.dom;
  const now = () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  const startMs = now();
  // Tags that cannot legally attach a shadow root (per DOM spec) or are common leaf nodes
  const SKIP_TAGS = new Set([
    "A",
    "AREA",
    "AUDIO",
    "BASE",
    "BR",
    "BUTTON",
    "CANVAS",
    "COL",
    "COLGROUP",
    "DATA",
    "DATALIST",
    "EMBED",
    "FIELDSET",
    "FORM",
    "FRAME",
    "HEAD",
    "HR",
    "IFRAME",
    "IMG",
    "INPUT",
    "LABEL",
    "LEGEND",
    "LINK",
    "MAP",
    "META",
    "METER",
    "NOSCRIPT",
    "OBJECT",
    "OPTGROUP",
    "OPTION",
    "OUTPUT",
    "PARAM",
    "PICTURE",
    "PROGRESS",
    "SCRIPT",
    "SELECT",
    "SLOT",
    "SOURCE",
    "STYLE",
    "SVG",
    "TABLE",
    "TBODY",
    "TD",
    "TEMPLATE",
    "TEXTAREA",
    "TFOOT",
    "TH",
    "THEAD",
    "TIME",
    "TITLE",
    "TR",
    "TRACK",
    "VIDEO",
    "WBR",
  ]);

  let removed = 0;
  let iframes = 0;
  let shadowRoots = 0;
  let scannedNodes = 0;
  let budgetExceeded = false;
  const schemes = new Set<string>();

  const checkBudget = (): boolean => {
    if (scannedNodes >= MAX_SHADOW_SCAN_NODES) {
      budgetExceeded = true;
      return false;
    }
    if ((scannedNodes & 63) === 0 && now() - startMs >= MAX_SHADOW_SCAN_MS) {
      budgetExceeded = true;
      return false;
    }
    return true;
  };

  const scanDirectFrames = (root: ParentNode) => {
    for (const frame of root.querySelectorAll("iframe, frame, embed, object")) {
      const url = frame.getAttribute("src") ?? frame.getAttribute("data") ?? "";
      iframes++;
      if (
        (url.startsWith(scheme) && !url.startsWith(`${scheme}${ownId}/`)) ||
        isRedirected(url)
      ) {
        frame.remove();
        removed++;
      } else if (!/^https?:/.test(url)) {
        // Frames that might be an extension's but aren't recognized: only the URL's scheme, never its path or query, since the note goes into an error for the model
        const urlScheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1];
        schemes.add(urlScheme ?? (url ? "relative" : "no src"));
      }
    }
  };

  const visitShadowRoots = (root: ParentNode) => {
    const inspectElement = (element: Element) => {
      if (!checkBudget()) {
        return false;
      }
      scannedNodes++;
      const tag = typeof element.tagName === "string" ? element.tagName : "";
      if (tag && SKIP_TAGS.has(tag)) {
        return true;
      }
      // `openOrClosedShadowRoot()` throws for anything but an `HTMLElement` (an SVG icon, say)
      let shadow = element.shadowRoot ?? null;
      if (
        !shadow &&
        dom?.openOrClosedShadowRoot &&
        typeof HTMLElement !== "undefined" &&
        element instanceof HTMLElement
      ) {
        try {
          shadow = dom.openOrClosedShadowRoot(element) ?? null;
        } catch {
          // Keep null when element cannot host a shadow root
        }
      }
      if (shadow) {
        shadowRoots++;
        const before = removed;
        visit(shadow);
        // The host the frame lived in would only be filled again, so it goes too when nothing but styles is left
        if (
          removed > before &&
          [...shadow.children].every((child) => child.matches("style, link"))
        ) {
          shadow.host.remove();
        }
      }
      return !budgetExceeded;
    };

    if (
      typeof document.createTreeWalker === "function" &&
      typeof NodeFilter !== "undefined"
    ) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let current = walker.nextNode();
      while (current) {
        if (!inspectElement(current as Element)) {
          break;
        }
        current = walker.nextNode();
      }
      return;
    }

    for (const element of root.querySelectorAll("*")) {
      if (!inspectElement(element)) {
        break;
      }
    }
  };

  const visit = (root: ParentNode) => {
    scanDirectFrames(root);
    if (!budgetExceeded) {
      visitShadowRoots(root);
    }
  };

  visit(document);
  return {
    removed,
    iframes,
    shadowRoots,
    hasDom: !!dom,
    schemes: [...schemes],
    ...(budgetExceeded ? { budgetExceeded: true } : {}),
  };
}
