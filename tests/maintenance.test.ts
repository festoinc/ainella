import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
test("scoped edits and confirmed deletion in shared specs", async () => {
  const dir = mkdtempSync(tmpdir() + "/ain-maint-");
  vi.stubEnv("REPO", "local")
    .stubEnv("WORKSPACE", dir)
    .stubEnv("DATA_DIR", dir)
    .stubEnv("AINELLA_AUTO_COMMIT", "true")
    .stubEnv("AINELLA_ARCHITECT", "off");
  try {
    const c = await import("../src/core.ts");
    const { editTarget, deleteTarget } = await import("../src/maintenance.ts");
    await c.initializeWorkspace();
    const spec = "tests/ui/cart.spec.ts";
    const path = (id: string) => ".ainella/scenarios/" + id + ".yaml";
    const original = (id: string) => ({
      id,
      title: "Cart",
      feature: "Shop",
      surface: "ui",
      mode: "automated",
      steps: [{ action: "Open cart" }],
      implementation: { file: spec },
    });
    for (const id of ["cart", "cart-more", "other"])
      c.write(path(id), stringify(original(id)));
    const sibling = "test('cart-more',async()=>{});";
    const code =
      "import {test} from '@playwright/test';\ntest.describe('Basket',()=>{\ntest('[cart] opens',async()=>{});\n" +
      sibling +
      "\n});";
    c.write(spec, code);
    c.put("files", [spec, ...["cart", "cart-more", "other"].map(path)]);
    await c.commit();
    await c.index();
    const signal = AbortSignal.timeout(60000);
    const selection = { id: "cart", target: "test" as const };
    const preview = await deleteTarget(selection, signal);
    expect(c.read(spec)).toBe(code);
    expect(preview.testTitle).toBe("[cart] opens");
    if (!("token" in preview)) throw Error();
    await expect(
      deleteTarget(
        { ...selection, target: "both", confirm: preview.token },
        signal,
      ),
    ).rejects.toThrow("expired");
    await editTarget(
      {
        id: "cart",
        target: "scenario",
        changes: { title: "Open cart", tags: ["new"] },
      },
      "job",
      signal,
    );
    expect(c.search("Open cart").find((x) => x.id === "cart")).toMatchObject({
      title: "Open cart",
      tags: ["new"],
    });
    expect(c.read(spec)).toBe(code);
    await expect(
      deleteTarget({ ...selection, confirm: preview.token }, signal),
    ).rejects.toThrow("expired");
    await expect(
      editTarget(
        { id: "cart", target: "scenario", changes: { steps: [] } },
        "job",
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      editTarget(
        {
          ...selection,
          testSource: "test('cart',async()=>{});test('other',async()=>{})",
        },
        "job",
        signal,
      ),
    ).rejects.toThrow("one static");
    await expect(
      editTarget(
        {
          ...selection,
          target: "both",
          changes: { title: "rollback" },
          testSource: "test('cart',async()=>{});",
        },
        "job",
        signal,
      ),
    ).rejects.toThrow("approved environment");
    expect(c.read(spec)).toBe(code);
    expect(c.search().find((x) => x.id === "cart").title).toBe("Open cart");
    expect((await c.status())?.changes).toBe("");
    // Explicit edits win over an objective: accepting both prevents a blind retry.
    c.put("project", {
      environments: {
        demo: { webUrl: "http://127.0.0.1:9/", networkPolicy: "allow-all" },
      },
    });
    const both = await editTarget(
      {
        id: "cart",
        target: "test",
        objective: "describe the same change",
        testSource: "test('[cart] opens',async()=>{expect(3).toBe(3)});",
      },
      "edit-both",
      signal,
    ).then(
      () => null,
      (e) => String(e),
    );
    // The argument combination is accepted: any failure comes from verification
    // in this fixture environment, never from rejecting both fields.
    expect(both ?? "").not.toMatch(/not both|objective or explicit/);
    c.put("project", null);
    const remove = async (id: string, target: "test" | "scenario" | "both") => {
      const preview = await deleteTarget({ id, target }, signal);
      if (!("token" in preview)) throw Error();
      await deleteTarget({ id, target, confirm: preview.token }, signal);
    };
    await remove("cart", "test");
    expect(c.read(spec)).toContain(sibling);
    expect(c.read(spec)).not.toContain("[cart]");
    expect(
      c.search().find((x) => x.id === "cart").implementation,
    ).toBeUndefined();
    await remove("cart-more", "both");
    expect(c.read(spec)).not.toContain(sibling);
    expect(existsSync(c.file(path("cart-more")))).toBe(false);
    c.put("auto", false);
    await remove("cart", "scenario");
    await c.index();
    expect(c.search().map((x) => x.id)).toEqual(["other"]);
    await c.commit();
    expect((await c.status())?.changes).toBe("");
    c.write(spec, "test('other',async()=>{});test('other',async()=>{});");
    c.put("files", [spec]);
    await c.commit();
    await expect(
      deleteTarget({ id: "other", target: "both" }, signal),
    ).rejects.toThrow("one static");
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
}, 90000);
