import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { Container, Input, Spacer, Text, fuzzyFilter } from "@earendil-works/pi-tui";

type Store = Record<string, { models?: Array<{ id: string }> }>;
type ModelItem = { provider: string; id: string; model: Model<any> };

const dir = join(homedir(), ".pi", "agent");
const hiddenPath = join(dir, "modelx.json");
const storePath = join(dir, "models-store.json");
const settingsPath = join(dir, "settings.json");

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function normalize(id: string) {
  return id.trim().replace(/^@/, "");
}

function hidden() {
  return new Set(readJson<string[]>(hiddenPath, []).map(normalize).filter(Boolean));
}

function saveHidden(items: Set<string>) {
  writeJson(hiddenPath, [...items].sort());
}

function pruneStore() {
  const items = hidden();
  if (items.size === 0 || !existsSync(storePath)) return 0;

  const store = readJson<Store>(storePath, {});
  let removed = 0;

  for (const [provider, entry] of Object.entries(store)) {
    const models = entry.models ?? [];
    entry.models = models.filter((model) => {
      const hide = items.has(`${provider}/${model.id}`) || items.has(model.id);
      if (hide) removed++;
      return !hide;
    });
  }

  if (removed > 0) {
    const backup = `${storePath}.bak-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
    copyFileSync(storePath, backup);
    writeJson(storePath, store);
  }

  return removed;
}

function searchText(item: ModelItem) {
  const name = item.model.name ? ` ${item.model.name}` : "";
  return `${item.provider} ${item.provider}/${item.id} ${item.provider} ${item.id}${name}`;
}

function sameModel(a: Model<any> | undefined, b: Model<any>) {
  return !!a && a.provider === b.provider && a.id === b.id;
}

function sortModels(models: ModelItem[], current: Model<any> | undefined) {
  return [...models].sort((a, b) => {
    const ac = sameModel(current, a.model);
    const bc = sameModel(current, b.model);
    if (ac && !bc) return -1;
    if (!ac && bc) return 1;
    return a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
  });
}

function saveDefaultModel(model: Model<any>) {
  const settings = readJson<Record<string, unknown>>(settingsPath, {});
  settings.defaultProvider = model.provider;
  settings.defaultModel = model.id;
  writeJson(settingsPath, settings);
}

function exactMatch(query: string, models: Model<any>[]) {
  const q = query.trim();
  const [provider, ...rest] = q.split("/");
  if (rest.length) {
    const id = rest.join("/");
    return models.find((m) => m.provider === provider && m.id === id);
  }
  const matches = models.filter((m) => m.id === q || `${m.provider}/${m.id}` === q);
  return matches.length === 1 ? matches[0] : undefined;
}

async function refreshModels(ctx: ExtensionCommandContext) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    await ctx.modelRegistry.refresh({ signal: controller.signal });
  } catch {
    // Match /model spirit: keep cached models on refresh failure.
  } finally {
    clearTimeout(timeout);
    pruneStore();
  }
}

class ModelXSelector extends Container {
  private input = new Input();
  private list = new Container();
  private all: ModelItem[];
  private filtered: ModelItem[];
  private selected = 0;

  constructor(
    private current: Model<any> | undefined,
    models: Model<any>[],
    private theme: any,
    private keybindings: any,
    private done: (model: Model<any> | undefined) => void,
    initialSearch = "",
  ) {
    super();
    this.all = sortModels(models.map((model) => ({ provider: model.provider, id: model.id, model })), current);
    this.filtered = this.all;

    this.addChild(new Text("────────────────────────────────────────────────", 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.fg("warning", "Only showing models from configured providers. Use /login to add providers."), 0, 0));
    this.addChild(new Spacer(1));
    if (initialSearch) this.input.setValue(initialSearch);
    this.input.onSubmit = () => this.choose();
    this.addChild(this.input);
    this.addChild(new Spacer(1));
    this.addChild(this.list);
    this.addChild(new Spacer(1));
    this.addChild(new Text("────────────────────────────────────────────────", 0, 0));
    this.addChild(new Text(this.theme.fg("muted", "↑/↓ move   Enter select   x hide/show   Tab visible/all   Esc cancel"), 0, 0));
    this.filter(this.input.getValue());
  }

  handleInput(key: string) {
    if (this.keybindings.matches(key, "tui.select.up")) {
      if (this.filtered.length) this.selected = this.selected === 0 ? this.filtered.length - 1 : this.selected - 1;
      this.renderList();
      return;
    }
    if (this.keybindings.matches(key, "tui.select.down")) {
      if (this.filtered.length) this.selected = this.selected === this.filtered.length - 1 ? 0 : this.selected + 1;
      this.renderList();
      return;
    }
    if (key === "x") return this.toggleHidden();
    if (this.keybindings.matches(key, "tui.select.confirm")) return this.choose();
    if (this.keybindings.matches(key, "tui.select.cancel")) return this.done(undefined);
    this.input.handleInput(key);
    this.filter(this.input.getValue());
  }

  get focused() { return true; }
  set focused(_value: boolean) { this.input.focused = _value; }

  private choose() {
    this.done(this.filtered[this.selected]?.model);
  }

  private toggleHidden() {
    const item = this.filtered[this.selected];
    if (!item) return;
    const id = `${item.provider}/${item.id}`;
    const items = hidden();
    items.has(id) ? items.delete(id) : items.add(id);
    saveHidden(items);
    this.renderList();
  }

  private isHidden(item: ModelItem) {
    const items = hidden();
    return items.has(`${item.provider}/${item.id}`) || items.has(item.id);
  }

  private filter(query: string) {
    this.filtered = query ? fuzzyFilter(this.all, query, searchText) : this.all;
    this.selected = query ? 0 : Math.min(this.selected, Math.max(0, this.filtered.length - 1));
    this.renderList();
  }

  private renderList() {
    this.list.clear();
    const max = 10;
    const start = Math.max(0, Math.min(this.selected - Math.floor(max / 2), this.filtered.length - max));
    const end = Math.min(start + max, this.filtered.length);

    for (let i = start; i < end; i++) {
      const item = this.filtered[i];
      const selected = i === this.selected;
      const current = sameModel(this.current, item.model);
      const isHidden = this.isHidden(item);
      const prefix = selected ? this.theme.fg("accent", "→ ") : "  ";
      const color = isHidden ? "dim" : selected ? "accent" : "text";
      const model = this.theme.fg(color, item.id);
      const provider = this.theme.fg(isHidden ? "dim" : "muted", `[${item.provider}]`);
      const check = current ? this.theme.fg(isHidden ? "dim" : "success", " ✓") : "";
      this.list.addChild(new Text(`${prefix}${model} ${provider}${check}`, 0, 0));
    }

    if (start > 0 || end < this.filtered.length) {
      this.list.addChild(new Text(this.theme.fg("muted", `  (${this.selected + 1}/${this.filtered.length})`), 0, 0));
    }

    if (this.filtered.length === 0) {
      this.list.addChild(new Text(this.theme.fg("muted", "  No matching models"), 0, 0));
    } else {
      const selected = this.filtered[this.selected];
      const isHidden = this.isHidden(selected);
      this.list.addChild(new Spacer(1));
      this.list.addChild(new Text(this.theme.fg("muted", `  Model Name: ${selected.model.name}`), 0, 0));
      this.list.addChild(new Text(this.theme.fg("muted", `  Status: ${isHidden ? "Hidden" : "Visible"}`), 0, 0));
    }
  }
}

async function modelx(args: string, ctx: ExtensionCommandContext, pi: ExtensionAPI) {
  pruneStore();
  const models = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
  const query = args.trim();

  if (query) {
    const found = exactMatch(query, models);
    if (found) {
      if (await pi.setModel(found)) {
        saveDefaultModel(found);
        ctx.ui.notify(`Model: ${found.id}`, "info");
      } else {
        ctx.ui.notify(`No API key for ${found.provider}`, "error");
      }
      return;
    }
    if (!ctx.scopedModels.length) await refreshModels(ctx);
  } else {
    void refreshModels(ctx);
  }

  const fresh = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
  const selected = await ctx.ui.custom<Model<any> | undefined>((_tui, theme, keybindings, done) =>
    new ModelXSelector(ctx.model, fresh, theme, keybindings, done, query),
  );
  if (!selected) return;
  if (await pi.setModel(selected)) {
    saveDefaultModel(selected);
    ctx.ui.notify(`Model: ${selected.id}`, "info");
  } else {
    ctx.ui.notify(`No API key for ${selected.provider}`, "error");
  }
}

export default function (pi: ExtensionAPI) {
  pruneStore();

  pi.on("session_start", () => {
    pruneStore();
  });

  pi.on("input", (event) => {
    if (/^\/(model|models|login)\b/.test(event.text.trim())) pruneStore();
  });

  pi.registerCommand("modelx", {
    description: "Select models and toggle their visibility",
    handler: (args, ctx) => modelx(args, ctx, pi),
  });
}
