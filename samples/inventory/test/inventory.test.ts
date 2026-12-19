import { expect, test } from "bun:test";
import { Inventory } from "../src/inventory";

const widget = { sku: "W-100", name: "Widget", quantity: 5, reorderLevel: 2 };

test("add and get", () => {
  const inv = new Inventory();
  inv.add(widget);
  expect(inv.get("W-100")).toEqual(widget);
});

test("rejects bad and duplicate skus", () => {
  const inv = new Inventory();
  expect(() => inv.add({ ...widget, sku: "x" })).toThrow("invalid sku");
  inv.add(widget);
  expect(() => inv.add(widget)).toThrow("duplicate sku");
});

test("adjust changes stock and refuses to go negative", () => {
  const inv = new Inventory();
  inv.add(widget);
  expect(inv.adjust("W-100", -3)).toBe(2);
  expect(() => inv.adjust("W-100", -3)).toThrow("not enough stock");
});
