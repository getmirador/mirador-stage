import type { CanvasPluginStorage } from "../mirador/api.ts";
import type { StageScope } from "../stage/controller.ts";

/** A conversation of the workspace, as Mirador hands its live page to the controller. */
export const scopeIn = (workspaceId: string, storage: CanvasPluginStorage, conversationId: string | null = "conv-1"): StageScope => ({ workspaceId, conversationId, storage });

export function memoryStorage(): CanvasPluginStorage {
  const map = new Map<string, unknown>();
  return {
    get: (key) => map.get(key),
    set: (key, value) => void (value === undefined ? map.delete(key) : map.set(key, structuredClone(value))),
  };
}
