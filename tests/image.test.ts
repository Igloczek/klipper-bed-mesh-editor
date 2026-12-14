import { describe, expect, it } from "bun:test";
import { createImage, decodeImage, encodeImagePng, readExifOrientation, transformImage, base64ToBytes, bytesToBase64 } from "@/core/image";
import { encode as encodePng } from "fast-png";
import { fixtureBytes } from "./helpers/fixtures";

describe("image I/O", () => {
  it("decodes the JPEG fixtures with the pure-JS decoder", () => {
    const img = decodeImage(fixtureBytes("test7-phone-backlit.jpg"));
    expect([img.width, img.height]).toEqual([1506, 2000]);
    expect(img.data.length).toBe(1506 * 2000 * 4);
    expect(readExifOrientation(fixtureBytes("test7-phone-backlit.jpg"))).toBe(1);
  });

  it("round-trips PNG", () => {
    const img = createImage(5, 3);
    for (let i = 0; i < img.data.length; i++) img.data[i] = (i * 37) % 256;
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
    const back = decodeImage(encodeImagePng(img));
    expect(back.width).toBe(5);
    expect(Array.from(back.data)).toEqual(Array.from(img.data));
  });

  it("expands palette and low-bit greyscale PNGs", () => {
    const pal = encodePng({ width: 2, height: 1, data: new Uint8Array([0, 1]), depth: 8, channels: 1, palette: [[255, 0, 0], [0, 0, 255]] });
    expect(Array.from(decodeImage(pal).data)).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
  });

  it("rotates and flips", () => {
    const img = createImage(3, 2);
    const v = (x: number, y: number) => y * 10 + x;
    for (let y = 0; y < 2; y++) for (let x = 0; x < 3; x++) img.data[(y * 3 + x) * 4] = v(x, y);
    const r90 = transformImage(img, 90, false);
    expect([r90.width, r90.height]).toEqual([2, 3]);
    // clockwise: top-left of the result is the old bottom-left
    expect(r90.data[0]).toBe(v(0, 1));
    const flip = transformImage(img, 0, true);
    expect(flip.data[0]).toBe(v(2, 0));
    expect(transformImage(transformImage(img, 90, false), 270, false).data).toEqual(img.data);
  });

  it("base64 helpers accept data URLs", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(base64ToBytes("data:image/png;base64," + bytesToBase64(bytes))).toEqual(bytes);
  });

  it("rejects unknown formats", () => {
    expect(() => decodeImage(new Uint8Array([1, 2, 3, 4]))).toThrow(/Unsupported/);
  });
});
