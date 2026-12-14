import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StageFlow, ThemeMode } from "./model.ts";
import { parseActSteps } from "./steps.ts";

export interface StageSuiteFile {
  baseUrl?: string;
  viewports?: string[];
  theme?: ThemeMode;
  flows: StageFlow[];
}

function resolveFlowUrl(baseUrl: string | undefined, rawUrl: string | undefined): string | undefined {
  const url = rawUrl?.trim();
  if (!url) return baseUrl?.trim() || undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) return url;
  if (baseUrl?.trim()) {
    try {
      return new URL(url, baseUrl.trim()).toString();
    } catch {
      return url;
    }
  }
  return url;
}

/** Reads an optional `.stage.json` visual regression suite from a workspace root. */
export function loadStageSuiteConfig(workspaceFolder: string | undefined): StageSuiteFile | null {
  if (!workspaceFolder) return null;
  const configPath = join(workspaceFolder, ".stage.json");
  if (!existsSync(configPath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid .stage.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl.trim() : undefined;
  const defaultViewports = Array.isArray(obj.viewports)
    ? obj.viewports.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : undefined;
  const defaultTheme: ThemeMode | undefined =
    obj.theme === "light" || obj.theme === "dark" || obj.theme === "both" ? obj.theme : undefined;

  const rawFlows = Array.isArray(obj.flows)
    ? obj.flows
    : Array.isArray(obj.routes)
      ? obj.routes
      : [];

  const flows: StageFlow[] = [];
  for (let i = 0; i < rawFlows.length; i++) {
    const raw = rawFlows[i];
    if (typeof raw === "string") {
      const url = resolveFlowUrl(baseUrl, raw);
      if (!url) continue;
      flows.push({
        id: `cfg-${i + 1}`,
        name: raw,
        url,
        steps: [],
        viewports: defaultViewports,
        theme: defaultTheme,
        source: "config",
      });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const f = raw as Record<string, unknown>;
    const id =
      typeof f.id === "string" && f.id.trim()
        ? `cfg-${f.id.trim().replace(/[^a-zA-Z0-9_-]/g, "-")}`
        : `cfg-${i + 1}`;
    const name = typeof f.name === "string" && f.name.trim() ? f.name.trim() : typeof f.url === "string" ? f.url.trim() : `Flow ${i + 1}`;
    const url = resolveFlowUrl(baseUrl, typeof f.url === "string" ? f.url : undefined);
    const steps = Array.isArray(f.steps) ? parseActSteps(f.steps, { allowEmpty: true }) : [];
    const viewports = Array.isArray(f.viewports)
      ? f.viewports.filter((v): v is string => typeof v === "string" && v.trim() !== "")
      : defaultViewports;
    const theme: ThemeMode | undefined =
      f.theme === "light" || f.theme === "dark" || f.theme === "both" ? f.theme : defaultTheme;
    flows.push({ id, name, url, steps, viewports, theme, source: "config" });
  }

  return {
    baseUrl,
    viewports: defaultViewports,
    theme: defaultTheme,
    flows,
  };
}
