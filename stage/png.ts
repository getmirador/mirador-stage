import { deflateSync, inflateSync } from "node:zlib";
import type { Rect } from "./model.ts";

export interface RgbaImage {
  width: number;
  height: number;
  /** Row-major RGBA bytes, length = width * height * 4. */
  data: Uint8Array;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decodes an 8-bit PNG buffer (RGB, RGBA, Grayscale, Grayscale+Alpha, or Indexed) into RGBA pixels. */
export function decodePng(bytes: Uint8Array): RgbaImage {
  if (bytes.length < 33) throw new Error("Invalid PNG: buffer too short.");
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("Invalid PNG signature.");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error(`Invalid PNG: truncated ${type} chunk.`);

    if (type === "IHDR") {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (compression !== 0 || filter !== 0) throw new Error("Unsupported PNG compression or filter method.");
      if (interlace !== 0) throw new Error("Interlaced PNGs are not supported.");
      if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${bitDepth}; expected 8.`);
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width === 0 || height === 0 || idatChunks.length === 0) {
    throw new Error("Invalid PNG: missing IHDR or IDAT.");
  }

  const totalIdat = idatChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const compressed = new Uint8Array(totalIdat);
  let pos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos);
    pos += chunk.length;
  }

  const inflated = new Uint8Array(inflateSync(compressed));
  const bpp = bytesPerPixel(colorType);
  const stride = width * bpp;
  const expectedLength = height * (stride + 1);
  if (inflated.length < expectedLength) {
    throw new Error(`Invalid PNG data length: got ${inflated.length}, expected ${expectedLength}.`);
  }

  const reconstructed = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const dstRow = y * stride;
    const filterType = inflated[srcRow]!;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcRow + 1 + x]!;
      const left = x >= bpp ? reconstructed[dstRow + x - bpp]! : 0;
      const up = y > 0 ? reconstructed[dstRow - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? reconstructed[dstRow - stride + x - bpp]! : 0;
      let val = raw;
      if (filterType === 1) val = (raw + left) & 0xff;
      else if (filterType === 2) val = (raw + up) & 0xff;
      else if (filterType === 3) val = (raw + ((left + up) >>> 1)) & 0xff;
      else if (filterType === 4) val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filterType !== 0) throw new Error(`Unsupported PNG filter type ${filterType}.`);
      reconstructed[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(reconstructed);
  } else if (colorType === 2) {
    for (let i = 0, o = 0; i < reconstructed.length; i += 3, o += 4) {
      rgba[o] = reconstructed[i]!;
      rgba[o + 1] = reconstructed[i + 1]!;
      rgba[o + 2] = reconstructed[i + 2]!;
      rgba[o + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, o = 0; i < reconstructed.length; i += 1, o += 4) {
      const v = reconstructed[i]!;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, o = 0; i < reconstructed.length; i += 2, o += 4) {
      const v = reconstructed[i]!;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = reconstructed[i + 1]!;
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error("Indexed PNG missing PLTE chunk.");
    for (let i = 0, o = 0; i < reconstructed.length; i += 1, o += 4) {
      const idx = reconstructed[i]!;
      rgba[o] = palette[idx * 3] ?? 0;
      rgba[o + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[o + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[o + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  } else {
    throw new Error(`Unsupported PNG color type ${colorType}.`);
  }

  return { width, height, data: rgba };
}

function bytesPerPixel(colorType: number): number {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`Unsupported PNG color type ${colorType}.`);
  }
}

function makeChunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(payload, 8);
  const crc = crc32(out.subarray(4, 8 + payload.length));
  view.setUint32(8 + payload.length, crc, false);
  return out;
}

/** Encodes an RGBA image into a standard 8-bit RGBA PNG buffer. */
export function encodePng(image: RgbaImage): Uint8Array {
  const { width, height, data } = image;
  if (width <= 0 || height <= 0) throw new Error("Cannot encode empty PNG.");
  if (data.length !== width * height * 4) throw new Error("RGBA buffer size does not match width * height * 4.");

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    raw[dstRow] = 1; // Sub filter compresses UI screenshots nicely
    for (let x = 0; x < stride; x++) {
      const cur = data[srcRow + x]!;
      const left = x >= 4 ? data[srcRow + x - 4]! : 0;
      raw[dstRow + 1 + x] = (cur - left) & 0xff;
    }
  }

  const compressed = new Uint8Array(deflateSync(raw, { level: 6 }));
  const ihdrChunk = makeChunk("IHDR", ihdr);
  const idatChunk = makeChunk("IDAT", compressed);
  const iendChunk = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let pos = 0;
  out.set(PNG_SIGNATURE, pos);
  pos += PNG_SIGNATURE.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
}

export interface CropOptions {
  /** Pixels of surrounding UI context to include around the target box (in source image pixels). */
  padding?: number;
  /** Draws a 2px red rectangle around the exact target box inside the cropped image. */
  highlightBox?: boolean;
  /** Scale factor converting CSS pixels (`rect`) to image pixels (`dpr`). */
  scale?: number;
}

/** Crops a region from a decoded PNG, with optional context padding and a crisp highlight frame around the target box. */
export function cropImage(source: RgbaImage, rect: Rect, options: CropOptions = {}): RgbaImage {
  const scale = options.scale ?? 1;
  const padding = Math.max(0, Math.round((options.padding ?? 28) * scale));
  const targetX = Math.round(rect.x * scale);
  const targetY = Math.round(rect.y * scale);
  const targetW = Math.max(1, Math.round(rect.width * scale));
  const targetH = Math.max(1, Math.round(rect.height * scale));

  const x0 = Math.max(0, Math.min(source.width - 1, targetX - padding));
  const y0 = Math.max(0, Math.min(source.height - 1, targetY - padding));
  const x1 = Math.max(x0 + 1, Math.min(source.width, targetX + targetW + padding));
  const y1 = Math.max(y0 + 1, Math.min(source.height, targetY + targetH + padding));

  const width = x1 - x0;
  const height = y1 - y0;
  const out = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const srcOffset = ((y0 + y) * source.width + x0) * 4;
    const dstOffset = y * width * 4;
    out.set(source.data.subarray(srcOffset, srcOffset + width * 4), dstOffset);
  }

  if (options.highlightBox) {
    const bx0 = Math.max(0, targetX - x0);
    const by0 = Math.max(0, targetY - y0);
    const bx1 = Math.min(width - 1, bx0 + targetW);
    const by1 = Math.min(height - 1, by0 + targetH);
    const thickness = Math.max(2, Math.round(2 * scale));
    drawRectBorder(out, width, height, bx0, by0, bx1, by1, thickness, [239, 68, 68, 255]);
  }

  return { width, height, data: out };
}

function drawRectBorder(
  data: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
  color: [number, number, number, number],
) {
  const paint = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const o = (y * width + x) * 4;
    data[o] = color[0];
    data[o + 1] = color[1];
    data[o + 2] = color[2];
    data[o + 3] = color[3];
  };
  for (let t = 0; t < thickness; t++) {
    for (let x = x0; x <= x1; x++) {
      paint(x, y0 + t);
      paint(x, y1 - t);
    }
    for (let y = y0; y <= y1; y++) {
      paint(x0 + t, y);
      paint(x1 - t, y);
    }
  }
}

export function pngToDataUrl(pngBytes: Uint8Array): string {
  return `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
}
