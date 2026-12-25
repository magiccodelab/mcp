import { createInstanceId, isValidInstanceId } from "@browsermcp/protocol";

import { instanceIdItem } from "../storage";

let pending: Promise<string> | null = null;

/**
 * Returns this browser profile's fixed instance ID (`instance-xxxxxx`), reading it from `local:instanceId` or creating and persisting a new one if missing or invalid
 */
export function getOrCreateInstanceId(): Promise<string> {
  if (!pending) {
    pending = (async () => {
      const stored = await instanceIdItem.getValue();
      if (isValidInstanceId(stored)) {
        return stored;
      }
      const instanceId = createInstanceId();
      await instanceIdItem.setValue(instanceId);
      return instanceId;
    })().finally(() => {
      pending = null;
    });
  }
  return pending;
}
