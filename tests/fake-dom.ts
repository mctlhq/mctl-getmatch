// Just enough DOM to run the page scripts as they are and read what they put on screen.
export class FakeElement {
  children: any[] = [];
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  className = "";
  hidden = false;
  open = false;
  checked = false;
  value = "";
  parent: FakeElement | null = null;
  classes = new Set<string>();
  classList = {
    add: (c: string) => void this.classes.add(c),
    remove: (c: string) => void this.classes.delete(c),
    toggle: (c: string, on = !this.classes.has(c)) => void (on ? this.classes.add(c) : this.classes.delete(c)),
    replace: () => {},
  };
  set textContent(t: string) { this.children = [String(t)]; }
  get textContent(): string { return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(""); }
  get parentElement(): FakeElement { return (this.parent ??= new FakeElement()); }
  appendChild(c: any) { this.children.push(c); return c; }
  append(...c: any[]) { this.children.push(...c); }
  replaceChildren(...c: any[]) { this.children = c; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  listeners: Record<string, (ev?: any) => any> = {};
  addEventListener(name: string, fn: (ev?: any) => any) { this.listeners[name] = fn; }
  querySelector(_selector: string): FakeElement | null { return null; }
  querySelectorAll(_selector: string): FakeElement[] { return []; }
}

export function fakeDocument(byId: Record<string, FakeElement> = {}) {
  return {
    documentElement: new FakeElement(),
    hidden: false,
    getElementById: (id: string) => (byId[id] ??= new FakeElement()),
    createElement: () => new FakeElement(),
    createTextNode: (t: string) => String(t),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
}
