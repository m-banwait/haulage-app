import { crc32, deflateSync } from "node:zlib";

/** A real PNG of one solid colour: invented test artwork that browsers can display. */
export function solidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const row = Buffer.alloc(1 + width * 4); // each row starts with filter type 0
  for (let x = 0; x < width; x++) row.set(rgba, 1 + x * 4);
  return pngFromRows(width, height, Buffer.concat(Array.from({ length: height }, () => row)));
}

/** Wraps filtered pixel rows (each starting with filter byte 0) in the PNG file format. */
function pngFromRows(width: number, height: number, rows: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 6; // red, green, blue, alpha
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The start of a JPEG file: enough for the type check, which reads the content, not the name. */
export const JPEG_START = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

export function fileFrom(bytes: Buffer, name: string, type: string): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

type Rgba = [number, number, number, number];

/** Encodes raw RGBA pixels (row by row) as a PNG. */
function encodePng(width: number, height: number, pixel: (x: number, y: number) => Rgba): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    for (let x = 0; x < width; x++) row.set(pixel(x, y), 1 + x * 4);
    rows.push(row);
  }
  return pngFromRows(width, height, Buffer.concat(rows));
}

/**
 * An invented sample logo on a transparent background: a round badge and three bars like a
 * name. Drawn in one colour, so a dark version and a light version can be made for each theme.
 */
export function sampleLogoPng(width: number, height: number, colour: Rgba): Buffer {
  const r = height / 2 - 2;
  const clear: Rgba = [0, 0, 0, 0];
  return encodePng(width, height, (x, y) => {
    const inBadge = (x - r - 2) ** 2 + (y - height / 2) ** 2 <= r * r;
    const barX = x > height + 6 && x < width - 4;
    const bar = (top: number, bottom: number, right: number) => barX && x < right && y >= top && y < bottom;
    const inBars =
      bar(height * 0.18, height * 0.42, width - 4) ||
      bar(height * 0.52, height * 0.66, width * 0.8) ||
      bar(height * 0.74, height * 0.86, width * 0.65);
    return inBadge || inBars ? colour : clear;
  });
}
