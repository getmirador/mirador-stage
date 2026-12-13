import { describe, expect, test } from "bun:test";
import { diffImages, diffPngs } from "../stage/diff.ts";
import { cropImage, decodePng, encodePng, type RgbaImage } from "../stage/png.ts";

function solidImage(width: number, height: number, color: [number, number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = color[0];
    data[i * 4 + 1] = color[1];
    data[i * 4 + 2] = color[2];
    data[i * 4 + 3] = color[3];
  }
  return { width, height, data };
}

function paintBox(img: RgbaImage, x0: number, y0: number, w: number, h: number, color: [number, number, number, number]) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const o = (y * img.width + x) * 4;
      img.data[o] = color[0];
      img.data[o + 1] = color[1];
      img.data[o + 2] = color[2];
      img.data[o + 3] = color[3];
    }
  }
}

describe("PNG codec and cropper", () => {
  test("encodes and decodes RGBA PNGs losslessly", () => {
    const img = solidImage(40, 30, [24, 48, 96, 255]);
    paintBox(img, 5, 6, 12, 10, [220, 60, 140, 200]);

    const encoded = encodePng(img);
    const decoded = decodePng(encoded);

    expect(decoded.width).toBe(40);
    expect(decoded.height).toBe(30);
    expect(decoded.data).toEqual(img.data);
  });

  test("crops with context padding, clamps bounds, and draws red highlight frame", () => {
    const img = solidImage(100, 80, [255, 255, 255, 255]);
    const cropped = cropImage(img, { x: 20, y: 15, width: 30, height: 20 }, { padding: 10, highlightBox: true, scale: 1 });

    expect(cropped.width).toBe(50);
    expect(cropped.height).toBe(40);
    // Top-left corner of the highlighted box inside the crop is at (10, 10)
    const o = (10 * cropped.width + 10) * 4;
    expect([cropped.data[o], cropped.data[o + 1], cropped.data[o + 2], cropped.data[o + 3]]).toEqual([239, 68, 68, 255]);
  });
});

describe("Pixel diff engine", () => {
  test("reports zero diff for identical images and ignores minor subpixel jitter", () => {
    const before = solidImage(64, 64, [100, 120, 140, 255]);
    const jitter = solidImage(64, 64, [105, 118, 144, 255]);
    const res = diffImages(before, jitter);

    expect(res.changedPixels).toBe(0);
    expect(res.changedPercent).toBe(0);
    expect(res.sizeChanged).toBe(false);
    expect(res.regions).toEqual([]);
  });

  test("detects localized change, clusters bounding region, and outputs valid diff PNG", () => {
    const before = solidImage(128, 128, [240, 240, 245, 255]);
    const after = solidImage(128, 128, [240, 240, 245, 255]);
    paintBox(after, 40, 40, 20, 15, [40, 60, 220, 255]);

    const res = diffPngs(encodePng(before), encodePng(after));
    expect(res.changedPixels).toBe(300);
    expect(res.changedPercent).toBeGreaterThan(1.5);
    expect(res.regions.length).toBe(1);
    expect(res.regions[0]!.x).toBeLessThanOrEqual(40);
    expect(res.regions[0]!.y).toBeLessThanOrEqual(40);

    const decodedDiff = decodePng(res.diffPng);
    expect(decodedDiff.width).toBe(128);
    expect(decodedDiff.height).toBe(128);
  });

  test("handles mismatched image sizes cleanly", () => {
    const before = solidImage(64, 64, [255, 255, 255, 255]);
    const after = solidImage(64, 96, [255, 255, 255, 255]);

    const res = diffImages(before, after);
    expect(res.sizeChanged).toBe(true);
    expect(res.height).toBe(96);
    expect(res.changedPixels).toBe(64 * 32);
  });
});
