import { describe, expect, it } from "vitest";
import { crc32, storedZip } from "./zip.js";

const encoder = new TextEncoder();

describe("stored zip", () => {
  it("computes the standard CRC-32 check value", () => {
    expect(crc32(encoder.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("writes local headers, a central directory and an end record for each entry", () => {
    const data = encoder.encode("hello, ünïcode\r\n");
    const zip = storedZip(
      [
        { name: "export.json", data },
        { name: "README.md", data: encoder.encode("# x\n") },
      ],
      new Date("2026-12-10T00:05:04.000Z"),
    );
    const view = new DataView(zip.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(8, true)).toBe(0); // stored
    expect(view.getUint32(14, true)).toBe(crc32(data));
    expect(view.getUint32(18, true)).toBe(data.length);
    const end = zip.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(2);
    const central = view.getUint32(end + 16, true);
    expect(view.getUint32(central, true)).toBe(0x02014b50);
    // 2026-12-10 00:05:04 in MS-DOS form.
    expect(view.getUint16(12, true)).toBe(((2026 - 1980) << 9) | (12 << 5) | 10);
    expect(view.getUint16(10, true)).toBe((0 << 11) | (5 << 5) | 2);
  });
});
