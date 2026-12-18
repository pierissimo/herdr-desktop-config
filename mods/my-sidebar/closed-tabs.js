// Reopen closed tabs and panes (cmd-shift-t, or "Reopen closed tab" in the palette).
//
// Closing a pane ends its terminal, so nothing can bring the program back as it
// was. What comes back: the same place (the split's tab if it's still there, else
// a new tab in its space, else a new space), its folder, its tab's name if someone
// gave one, and for Claude Code the same conversation (`--resume`, from the
// claude.* labels claude-resume.js keeps on each Claude terminal). Anything else
// comes back as a shell in its folder.
//
// How a close is noticed: every render the sidebar notes each local pane's
// terminal. One that leaves the panes and whose terminal is no longer live was
// closed (a moved tab or a parked terminal stays live, so it doesn't count).
// Up to 20 are kept, newest last, in localStorage "closed".

import { panes, spaces, terminals, shared, run, notify } from "herdr";

const KEY = "closed";
const MAX = 20;
const GRACE = 15000; // how long a vanished terminal may take to end

export class ClosedTabs {
  constructor() {
    this.seen = new Map(); // terminal address -> what to reopen it as
    this.pending = new Map(); // address -> { info, at }: gone from the panes, terminal maybe still ending
  }

  list() { try { return JSON.parse(localStorage.getItem(KEY) ?? "[]"); } catch { return []; } }
  save(list) { localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX))); }

  // Called on every render: note the panes, and what left since last time.
  observe() {
    const now = Date.now();
    const sp = spaces();
    const tabInfo = new Map();
    for (const s of sp) for (const tab of s.tabs ?? []) tabInfo.set(tab.id, { s, tab });
    const auto = shared("tabs.autoname") ?? {};
    const live = new Map(terminals().map(t => [t.address, t]));
    const current = new Map();
    for (const p of panes()) {
      if (!p.terminal || p.terminal.includes("/")) continue; // mod panes, other machines
      const where = tabInfo.get(p.tab);
      if (!where) continue;
      const { s, tab } = where;
      const l = live.get(p.terminal)?.labels ?? {};
      let argv = null;
      if (l["claude.session"]) {
        try { argv = JSON.parse(l["claude.argv"] || '["claude"]'); } catch { argv = ["claude"]; }
        argv = [...argv, "--resume", l["claude.session"]];
      }
      current.set(p.terminal, {
        address: p.terminal, tab: tab.id, space: s.id,
        // Its own name only if someone gave it (not one auto-naming set: a resumed
        // Claude gets its title back by itself).
        tabName: tab.named && auto[tab.id] !== tab.name ? tab.name : null,
        spaceName: s.named ? s.name : null,
        folder: (argv && l["claude.cwd"]) || p.cwd || null,
        argv,
        label: tab.named ? tab.name : p.name || p.title || p.program?.name || "shell",
        program: p.program?.name ?? null,
      });
    }
    // A sidebar that just started has no previous picture.
    if (this.seen.size) for (const [addr, info] of this.seen) if (!current.has(addr) && !this.pending.has(addr)) this.pending.set(addr, { info, at: now });
    this.seen = current;
    this.settle(now, live);
  }

  settle(now = Date.now(), live = new Map(terminals().map(t => [t.address, t]))) {
    if (!this.pending.size) return;
    const list = this.list();
    let changed = false;
    for (const [addr, { info, at }] of this.pending) {
      const t = live.get(addr);
      if (this.seen.has(addr) || (t?.state === "live" && now - at > GRACE)) { this.pending.delete(addr); continue; }
      if (t?.state === "live") continue; // still ending, or moved: look again later
      this.pending.delete(addr);
      list.push({ ...info, closed: at });
      changed = true;
    }
    if (changed) this.save(list);
  }

  forget() { this.save([]); this.pending.clear(); }

  // Reopen the last close: every pane of one tab closed together (within 2 s).
  reopen() {
    const list = this.list();
    const last = list.at(-1);
    if (!last) { notify({ title: "Nothing to reopen", level: "info", timeout: 3000 }); return; }
    const group = list.filter(e => e.tab === last.tab && Math.abs(e.closed - last.closed) < 2000);
    this.save(list.filter(e => !group.includes(e)));
    const sp = spaces();
    const opts = e => ({ ...(e.argv ? { argv: e.argv } : {}), ...(e.folder ? { folder: e.folder } : {}) });
    const tabPane = panes().find(p => p.tab === last.tab);
    const [first, ...rest] = group;
    if (tabPane) {
      // A split pane: back beside what's left of its tab.
      run("pane.focus", { pane: tabPane.pane });
      run("terminal.open", { ...opts(first), place: "right" });
    } else if (sp.some(s => s.id === first.space)) {
      run("tab.new", { space: first.space, ...opts(first), ...(first.tabName ? { name: first.tabName } : {}) });
    } else {
      // Its space went with it (it was the last tab).
      run("space.new", { ...opts(first), ...(first.spaceName ? { name: first.spaceName } : {}), ...(first.tabName ? { tab: first.tabName } : {}), machine: "" });
    }
    for (const e of rest) run("terminal.open", { ...opts(e), place: "right" });
    const what = group.length > 1 ? `${first.label} (${group.length} panes)` : first.label;
    notify({ title: "Reopened", body: first.argv ? `${what}, resuming its Claude conversation` : `${what}, as a shell in its folder`, level: "info", timeout: 3000 });
  }
}
