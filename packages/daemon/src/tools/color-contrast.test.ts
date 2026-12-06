// `color_contrast` (ROLE-191): WCAG 2.x ratios of known pairs, the color forms it reads, translucent colors laid over the
// background, the shown ratio never lifted to a threshold it fails, and errors the model reads.
import { describe, expect, test } from "bun:test";
import { colorContrast, contrastText, createColorContrastTool, parseColor } from "./color-contrast.ts";

const run = (foreground: string, background: string) => createColorContrastTool().execute("c1", { foreground, background } as never, undefined as never);
const textOf = async (p: ReturnType<typeof run>) => ((await p).content[0] as { text: string }).text;

describe("known pairs", () => {
  test("black on white is 21:1 and passes everything", () => {
    const r = colorContrast("#000", "#fff");
    expect(r.ratio).toBeCloseTo(21, 10);
    expect(r.shown).toBe("21.00");
    expect(Object.values(r.pass).every(Boolean)).toBe(true);
    // The order does not matter.
    expect(colorContrast("#ffffff", "#000000").ratio).toBeCloseTo(21, 10);
  });

  test("#777 on white is about 4.48:1: AA large and UI pass, AA normal fails", () => {
    const r = colorContrast("#777", "#ffffff");
    expect(r.ratio).toBeCloseTo(4.478, 3);
    expect(r.shown).toBe("4.48");
    expect(r.pass).toEqual({ aaNormal: false, aaLarge: true, aaaNormal: false, aaaLarge: false, uiComponents: true });
  });

  test("#767676 on white just passes AA (4.54:1); the same color on itself is 1:1", () => {
    expect(colorContrast("#767676", "#fff").shown).toBe("4.54");
    expect(colorContrast("#767676", "#fff").pass.aaNormal).toBe(true);
    const same = colorContrast("#123456", "#123456");
    expect(same.shown).toBe("1.00");
    expect(Object.values(same.pass).some(Boolean)).toBe(false);
  });

  test("a translucent foreground is laid over the background", () => {
    // Black at 50% over white is 127.5 per channel: 3.98:1.
    const r = colorContrast("rgba(0, 0, 0, 0.5)", "#ffffff");
    expect(r.foreground).toEqual({ r: 127.5, g: 127.5, b: 127.5, a: 1 });
    expect(r.shown).toBe("3.98");
    expect(r.pass).toEqual({ aaNormal: false, aaLarge: true, aaaNormal: false, aaaLarge: false, uiComponents: true });
    // The same with #rrggbbaa and the space form, and a fully transparent color is the background itself.
    expect(colorContrast("#00000080", "#fff").ratio).toBeCloseTo(colorContrast("rgb(0 0 0 / 50.196%)", "#fff").ratio, 3);
    expect(colorContrast("rgba(0,0,0,0)", "#fff").ratio).toBeCloseTo(1, 10);
    expect(contrastText("rgba(0, 0, 0, 0.5)", "#ffffff", r)).toContain("(seen as rgb(127.5 127.5 127.5))");
    // A fractional color is never shown as a rounded hex that could fail where it passes (codex round 1).
    const near = colorContrast("rgb(118.6 118.6 118.6)", "#fff");
    expect(contrastText("rgb(118.6 118.6 118.6)", "#fff", near)).not.toContain("#777777");
    expect(contrastText("rgba(0, 0, 0, 0.333)", "#fff", colorContrast("rgba(0, 0, 0, 0.333)", "#fff"))).toContain("(seen as about rgb(170.09 170.09 170.09))");
  });

  test("never shows a failing ratio rounded up to its threshold", () => {
    // #647b7d on white is 4.4956:1: rounding would show 4.50, which reads as a pass.
    const r = colorContrast("#647b7d", "#fff");
    expect(r.ratio).toBeGreaterThan(4.495);
    expect(r.ratio).toBeLessThan(4.5);
    expect(r.pass.aaNormal).toBe(false);
    expect(r.shown).toBe("4.49");
  });
});

describe("color forms", () => {
  test("hex in 3, 4, 6 and 8 digits, with or without #; rgb() and rgba() with commas, spaces and percentages", () => {
    expect(parseColor("#abc")).toEqual({ r: 0xaa, g: 0xbb, b: 0xcc, a: 1 });
    expect(parseColor("ABC")).toEqual({ r: 0xaa, g: 0xbb, b: 0xcc, a: 1 });
    expect(parseColor("#abcd").a).toBeCloseTo(0xdd / 255, 10);
    expect(parseColor(" #A1B2C3 ")).toEqual({ r: 0xa1, g: 0xb2, b: 0xc3, a: 1 });
    expect(parseColor("#a1b2c3ff")).toEqual({ r: 0xa1, g: 0xb2, b: 0xc3, a: 1 });
    expect(parseColor("rgb(10, 20, 30)")).toEqual({ r: 10, g: 20, b: 30, a: 1 });
    expect(parseColor("RGBA(10,20,30,.25)")).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseColor("rgb(100% 0% 50% / 40%)")).toEqual({ r: 255, g: 0, b: 127.5, a: 0.4 });
    expect(parseColor("rgba(1, 2, 3, 50%)").a).toBe(0.5);
    // The space form may mix numbers and percentages (codex round 1); the comma form may not.
    expect(parseColor("rgb(100% 0 0)")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    // Out-of-range values are clamped as CSS does (codex round 2).
    expect(parseColor("rgb(256 -1 0)")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseColor("rgb(0 0 0 / 150%)").a).toBe(1);
    expect(parseColor("rgba(0, 0, 0, -1)").a).toBe(0);
    expect(parseColor("rgb(120% 0% 0%)").r).toBe(255);
  });

  test("anything else is an error that names the forms", () => {
    for (const bad of ["", "red", "#12", "#12345", "#ggg", "rgb(1, 2)", "rgb(50%, 0, 0)", "hsl(0, 0%, 0%)", "rgb(1, 2 3)", "rgb(1. 2 3)", "rgb(1e999 0 0)", "rgb(100%, 0, 0)"]) {
      expect(() => parseColor(bad), bad).toThrow();
    }
    expect(() => parseColor("red")).toThrow("#rrggbb");
  });

  test("a translucent background is refused", () => {
    expect(() => colorContrast("#000", "rgba(255, 255, 255, 0.5)")).toThrow("translucent");
  });
});

describe("the tool", () => {
  test("answers with the ratio and each check", async () => {
    const text = await textOf(run("#777", "#fff"));
    expect(text).toBe(
      [
        "Contrast 4.48:1, #777 (seen as #777777) on #fff.",
        "- AA normal text, 4.5:1: fail",
        "- AA large text, 3:1: pass",
        "- AAA normal text, 7:1: fail",
        "- AAA large text, 4.5:1: fail",
        "- UI components and focus (AA), 3:1: pass",
      ].join("\n"),
    );
    expect((await run("#000000", "#ffffff")).details.ratio).toBeCloseTo(21, 10);
    expect(await textOf(run("#000000", "#ffffff"))).toStartWith("Contrast 21.00:1, #000000 on #ffffff.");
  });

  test("a wrong color throws (pi gives the model an error result)", async () => {
    await expect(run("blue-ish", "#fff")).rejects.toThrow('"blue-ish" is not a color');
  });

  test("its description is short", () => {
    expect(createColorContrastTool().description.length).toBeLessThan(200);
  });
});
