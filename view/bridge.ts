import type { PluginViewBridge } from "../mirador/api.ts";
import type { StageCanvasItemData, StageTabState } from "../stage/model.ts";

declare global {
  interface Window {
    mirador: PluginViewBridge<StageCanvasItemData, StageTabState>;
  }
}

export function bridge(): PluginViewBridge<StageCanvasItemData, StageTabState> {
  return window.mirador;
}

export async function sendAction<T = unknown>(action: Record<string, unknown>): Promise<T> {
  return (await bridge().send(action)) as T;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
