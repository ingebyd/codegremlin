// @vitest-environment node
// DES-147: the preload runs in every frame of the app window. The app page (the main frame) gets `window.agent`; a
// frame of the HTML preview gets no API, only the guard, run in its main world before its scripts: no WebRTC
// constructors (the page cannot put them back), and a pass-through default Trusted Types policy.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BLOCKED_GLOBALS, previewFrameGuard } from "../shared/previewFrameGuard";

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), executeInMainWorld: vi.fn() }));
vi.mock("electron", () => ({
  contextBridge: bridge,
  ipcRenderer: { sendSync: vi.fn(() => ({ system: ["en"], choice: "system" })), on: vi.fn(), invoke: vi.fn(), send: vi.fn() },
}));

const proc = process as { isMainFrame?: boolean };

describe("the preload in the app window's frames", () => {
  beforeEach(() => {
    vi.resetModules();
    bridge.exposeInMainWorld.mockClear();
    bridge.executeInMainWorld.mockClear();
  });
  afterEach(() => {
    delete proc.isMainFrame;
  });

  test("the app page gets the API and no guard", async () => {
    proc.isMainFrame = true;
    await import("./index");
    expect(bridge.exposeInMainWorld).toHaveBeenCalledWith("agent", expect.any(Object));
    expect(bridge.executeInMainWorld).not.toHaveBeenCalled();
  });

  test.each([false, undefined])("a subframe (isMainFrame %s) gets the guard and no API", async (main) => {
    proc.isMainFrame = main;
    await import("./index");
    expect(bridge.exposeInMainWorld).not.toHaveBeenCalled();
    expect(bridge.executeInMainWorld).toHaveBeenCalledTimes(1);
    const [script] = bridge.executeInMainWorld.mock.calls[0]! as [{ func: () => void; args: unknown[] }];
    // The module was loaded again for this test: the same function, another instance.
    expect(script.func.toString()).toBe(previewFrameGuard.toString());
    expect(script.args).toEqual([[...BLOCKED_GLOBALS]]);
  });
});

describe("the guard", () => {
  const g = globalThis as Record<string, unknown>;
  let policies: Array<[string, Record<string, (s: string, sink?: string) => string>]>;
  beforeEach(() => {
    policies = [];
    for (const name of BLOCKED_GLOBALS) {
      // Once locked by a test, a name stays locked in this file's world.
      if (Object.getOwnPropertyDescriptor(g, name)?.configurable !== false) Object.defineProperty(g, name, { value: class {}, writable: true, configurable: true });
    }
    Object.defineProperty(g, "trustedTypes", {
      value: { createPolicy: (name: string, rules: Record<string, (s: string) => string>) => policies.push([name, rules]) },
      configurable: true,
    });
  });
  afterEach(() => {
    delete g.trustedTypes;
  });

  test("takes WebRTC away for good", () => {
    // The serialized function runs alone in the page's world: no outer names.
    const run = new Function(`return (${previewFrameGuard.toString()})`)() as typeof previewFrameGuard;
    run(BLOCKED_GLOBALS);
    expect(BLOCKED_GLOBALS).toContain("RTCPeerConnection");
    for (const name of BLOCKED_GLOBALS) {
      expect(g[name]).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(g, name)).toMatchObject({ value: undefined, writable: false, configurable: false });
      // The page cannot put it back.
      expect(() => Object.defineProperty(g, name, { value: class {} })).toThrow();
      expect(Reflect.deleteProperty(g, name)).toBe(false);
    }
    // A second run in the same document is harmless.
    expect(() => run(BLOCKED_GLOBALS)).not.toThrow();
  });

  test("installs a pass-through default Trusted Types policy; a page's own default goes into it", () => {
    previewFrameGuard([]);
    const tt = g.trustedTypes as { createPolicy(name: string, rules?: object): unknown; defaultPolicy?: unknown };
    expect(policies).toHaveLength(1);
    const [name, rules] = policies[0]!;
    expect(name).toBe("default");
    for (const kind of ["createHTML", "createScript", "createScriptURL"]) expect(rules[kind]!("<b>x</b>")).toBe("<b>x</b>");
    // The page registers its sanitizer: no error, and ours applies its rule from then on.
    expect(() => tt.createPolicy("default", { createHTML: (s: string) => s.toUpperCase() })).not.toThrow();
    expect(rules.createHTML!("<b>x</b>")).toBe("<B>X</B>");
    // What the page's policy leaves out is refused.
    expect(rules.createScript!("a")).toBeNull();
    expect(rules.createScriptURL!("a")).toBeNull();
    // One default per document, as without the guard.
    expect(() => tt.createPolicy("default", {})).toThrow(TypeError);
    // Other names go to the browser's factory.
    tt.createPolicy("lit-html", { createHTML: (s: string) => s });
    expect(policies.map(([n]) => n)).toEqual(["default", "lit-html"]);
  });
});
