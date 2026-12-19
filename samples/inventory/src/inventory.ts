export interface Item {
  sku: string;
  name: string;
  quantity: number;
  reorderLevel: number;
}

export class Inventory {
  private items = new Map<string, Item>();

  add(item: Item): void {
    if (!/^[A-Z0-9-]{3,20}$/.test(item.sku)) throw new Error(`invalid sku: ${item.sku}`);
    if (item.quantity < 0 || item.reorderLevel < 0) throw new Error("quantities must not be negative");
    if (this.items.has(item.sku)) throw new Error(`duplicate sku: ${item.sku}`);
    this.items.set(item.sku, { ...item });
  }

  get(sku: string): Item | undefined {
    const it = this.items.get(sku);
    return it ? { ...it } : undefined;
  }

  adjust(sku: string, delta: number): number {
    const it = this.items.get(sku);
    if (!it) throw new Error(`unknown sku: ${sku}`);
    if (it.quantity + delta < 0) throw new Error(`not enough stock for ${sku}`);
    it.quantity += delta;
    return it.quantity;
  }

  list(): Item[] {
    return [...this.items.values()].map((i) => ({ ...i })).sort((a, b) => a.sku.localeCompare(b.sku));
  }
}
