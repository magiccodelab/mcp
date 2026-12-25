/**
 * Browser control for the popup: its state from the background, and the messages that act on it. The background's side is `@browsermcp/extension-core`
 */
import { useCallback, useEffect, useState } from "react";

import { sendBrowserControlMessage } from "./messages";
import type { BrowserControlView } from "./types";

export {
  type BrowserControlMessages,
  sendBrowserControlMessage,
} from "./messages";
export * from "./browser-label";
export * from "./types";

/** How often the open popup refreshes what it shows (non-overlapping serial poll) */
const REFRESH_MS = 1500;

/** Browser control's state from the background, refreshed serially while the popup is open */
export function useBrowserControl() {
  const [view, setView] = useState<BrowserControlView | null>(null);
  const refresh = useCallback(async () => {
    try {
      setView(await sendBrowserControlMessage("getBrowserControl"));
    } catch (error) {
      console.warn("Couldn't get browser control's state", error);
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (cancelled) {
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        void runPoll();
      }, REFRESH_MS);
    };

    const runPoll = async () => {
      if (cancelled) {
        return;
      }
      await refresh();
      scheduleNext();
    };

    void runPoll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [refresh]);
  return [view, refresh] as const;
}
