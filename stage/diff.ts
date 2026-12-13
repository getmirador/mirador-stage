import type { DiffRegion } from "./model.ts";
import { decodePng, encodePng, type RgbaImage } from "./png.ts";

export interface PixelDiffResult {
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  changedPercent: number;
  sizeChanged: boolean;
  regions: DiffRegion[];
  diffPng: Uint8Array;
}

export interface PixelDiffOptions {
  /** Per-channel delta above which a pixel counts as changed (filters subpixel font jitter). */
  channelThreshold?: number;
  /** Coarse tile size for grouping changed pixels into bounding regions. */
  tileSize?: number;
  /** Maximum number of merged regions returned, largest first. */
  maxRegions?: number;
}

/** Compares two PNG buffers and produces a highlighted diff overlay PNG plus clustered changed regions. */
export function diffPngs(beforePng: Uint8Array, afterPng: Uint8Array, options: PixelDiffOptions = {}): PixelDiffResult {
  return diffImages(decodePng(beforePng), decodePng(afterPng), options);
}

/** Compares two decoded RGBA images across their union bounds, tinting changed pixels magenta and size deltas amber. */
export function diffImages(before: RgbaImage, after: RgbaImage, options: PixelDiffOptions = {}): PixelDiffResult {
  const threshold = options.channelThreshold ?? 14;
  const tileSize = options.tileSize ?? 32;
  const maxRegions = options.maxRegions ?? 12;

  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const sizeChanged = before.width !== after.width || before.height !== after.height;
  const totalPixels = width * height;
  const out = new Uint8Array(totalPixels * 4);

  const cols = Math.ceil(width / tileSize);
  const rows = Math.ceil(height / tileSize);
  const tileCounts = new Uint32Array(cols * rows);
  let changedPixels = 0;

  for (let y = 0; y < height; y++) {
    const inBeforeY = y < before.height;
    const inAfterY = y < after.height;
    const tileRow = Math.floor(y / tileSize) * cols;

    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      const inBefore = inBeforeY && x < before.width;
      const inAfter = inAfterY && x < after.width;

      if (!inBefore || !inAfter) {
        changedPixels++;
        tileCounts[tileRow + Math.floor(x / tileSize)]!++;
        out[dst] = 245;
        out[dst + 1] = 158;
        out[dst + 2] = 11;
        out[dst + 3] = 215;
        continue;
      }

      const bi = (y * before.width + x) * 4;
      const ai = (y * after.width + x) * 4;
      const br = before.data[bi]!;
      const bg = before.data[bi + 1]!;
      const bb = before.data[bi + 2]!;
      const ba = before.data[bi + 3]!;

      const ar = after.data[ai]!;
      const ag = after.data[ai + 1]!;
      const ab = after.data[ai + 2]!;
      const aa = after.data[ai + 3]!;

      const delta = Math.max(Math.abs(br - ar), Math.abs(bg - ag), Math.abs(bb - ab), Math.abs(ba - aa));
      if (delta > threshold) {
        changedPixels++;
        tileCounts[tileRow + Math.floor(x / tileSize)]!++;
        // Vivid magenta highlight blended lightly with the after pixel for visual legibility
        out[dst] = Math.round(236 * 0.8 + ar * 0.2);
        out[dst + 1] = Math.round(72 * 0.8 + ag * 0.2);
        out[dst + 2] = Math.round(153 * 0.8 + ab * 0.2);
        out[dst + 3] = 240;
      } else {
        // Desaturated, dimmed background so diff hotspots pop immediately
        const luma = Math.round(0.299 * ar + 0.587 * ag + 0.114 * ab);
        const muted = Math.round(luma * 0.35 + 24);
        out[dst] = muted;
        out[dst + 1] = muted;
        out[dst + 2] = muted;
        out[dst + 3] = 255;
      }
    }
  }

  const regions = extractRegions(tileCounts, cols, rows, tileSize, width, height, maxRegions);
  const changedPercent = totalPixels === 0 ? 0 : Math.round((changedPixels / totalPixels) * 10_000) / 100;

  return {
    width,
    height,
    changedPixels,
    totalPixels,
    changedPercent,
    sizeChanged,
    regions,
    diffPng: encodePng({ width, height, data: out }),
  };
}

function extractRegions(
  tileCounts: Uint32Array,
  cols: number,
  rows: number,
  tileSize: number,
  width: number,
  height: number,
  maxRegions: number,
): DiffRegion[] {
  const visited = new Uint8Array(cols * rows);
  const regions: DiffRegion[] = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const startIdx = r * cols + c;
      if (visited[startIdx] || tileCounts[startIdx]! === 0) continue;

      let minC = c;
      let maxC = c;
      let minR = r;
      let maxR = r;
      let pixels = 0;
      const stack: number[] = [startIdx];
      visited[startIdx] = 1;

      while (stack.length > 0) {
        const idx = stack.pop()!;
        const cr = Math.floor(idx / cols);
        const cc = idx % cols;
        pixels += tileCounts[idx]!;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;

        // 8-connected neighbors so diagonal changes coalesce cleanly
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = cr + dr;
            const nc = cc + dc;
            if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
            const nIdx = nr * cols + nc;
            if (!visited[nIdx] && tileCounts[nIdx]! > 0) {
              visited[nIdx] = 1;
              stack.push(nIdx);
            }
          }
        }
      }

      const x = minC * tileSize;
      const y = minR * tileSize;
      const x1 = Math.min(width, (maxC + 1) * tileSize);
      const y1 = Math.min(height, (maxR + 1) * tileSize);
      regions.push({ x, y, width: x1 - x, height: y1 - y, changedPixels: pixels });
    }
  }

  return regions.sort((a, b) => b.changedPixels - a.changedPixels).slice(0, maxRegions);
}
