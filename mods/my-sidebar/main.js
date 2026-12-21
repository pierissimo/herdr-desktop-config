// Spaces with their agents (a copy of Herdr's spaces mod, plus agents). Each space:
// a stable colored avatar, worktrees under their checkout, grouped by machine when
// more than one is known, the repo/branch/ahead-behind only where unusual. Under
// it, one row per agent: status first, running and waiting ones tinted with a
// colored edge, idle ones dimmed. On top, a bar counts what needs you and what's
// running; clicking it goes to the next one. Click a space to switch, right-click
// for its menu, drag to reorder; click an agent to go to it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, agents, terminals, run, openOverlay, exec, hc, theme, shared, setShared, setAgentOrder, watchFolder, window, layout, readTextFile, appHome, checking, nextCommand } from "herdr";
import * as fs from "fs/promises";
// Moved here from the tab bar (my-tabs), so they run with no tab bar in the layout.
import { syncTabNames } from "./autoname.js";
import { ClaudeResume } from "./claude-resume.js";
import { claudeFind } from "./claude-find.js";
import { moveTabNotifying } from "./move-tab.js";
import { ClosedTabs } from "./closed-tabs.js";

// Tab notes: one file per tab with a note (tab-notes deletes empty ones).
const notesDir = () => `${appHome()}/tab-notes`;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail, or back to the width it had (the same as workspace-chrome's button,
// which macOS hides on the rail: the traffic lights take its row).
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

// Priority view: an idle agent nobody touched for this long (no state change, not
// looked at) goes under its space's "N inactive" row.
const INACTIVE_MS = 24 * 60 * 60 * 1000;

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const tabOf = a => spaces().flatMap(s => s.tabs).find(t => t.id === a.tab);

// "Background": an agent whose turn ended but that waits on background shells,
// monitors or tasks. Claude Code (2.1.326+) reports that as `working` with a
// message like "1 shell still running", and one record per task with its title.
// After a later turn it may report `done` instead while the task still runs
// (anthropics/claude-code#110902): there the live records say it. A `done` the
// person hasn't looked at stays "finished"; once seen (idle) it shows as background.
// Herdr shows it as running; here it is its own quiet state (as Orca, cmux and
// T3 Code do). Background agents (sub-agents) stay working. The status protocol
// says not to read meaning into `msg`: if Claude Code rewords it, these go back
// to showing as running.
const STILL_RUNNING = /still running$/i;
function backgroundWork(turnEnd = {}) {
  const map = new Map(); // address -> { tasks: titles still running, since: when the turn ended }
  for (const t of terminals()) {
    const r = t.report;
    const tasks = Object.values(t.records ?? {}).filter(x => x?.state === "working");
    const waiting = r?.state === "working" ? STILL_RUNNING.test(r.msg ?? "") && !/agent/i.test(r.msg)
      : (r?.state === "done" || r?.state === "idle") && tasks.length > 0;
    if (!waiting) continue;
    // The turn's end: herdr-core's status_ms, asked by refreshTurnEnds (the copy in
    // terminals() is stale: it moves only when the state word changes).
    map.set(t.address, { since: turnEnd[t.address] || null, tasks: tasks.filter(x => x.title).map(x => x.title) });
  }
  return map;
}
// Labels and colors per status, "background" included (theme() has no color for
// it, and t.background is the terminals' own background).
const LABEL = { blocked: "needs you", done: "finished", working: "running", background: "background" };
// Background gets a violet of its own: no other status uses it (amber running,
// red needs you, blue finished, grey idle).
const statusColor = (t, s) => s === "background" ? (t.ansi5 ?? t.accent) : t[s] ?? t.dim;
const URGENT = ["blocked", "done", "working", "background"];

// The tab's name, else the agent's own title (minus spinners), else its program.
function agentName(a, tab) {
  if (tab?.named) return tab.name;
  const title = (a.title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return title && title !== a.program?.name ? title : a.program?.name || tab?.name || a.address;
}

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    // When each agent last changed state (ms), kept across restarts: Herdr's own
    // changed_at starts empty at every launch. Done and idle count as one
    // (looking at a finished agent isn't the agent doing anything).
    this.activity = JSON.parse(localStorage.getItem("activity") ?? "{}");
    // Since when this panel keeps that record: an agent started before then has no
    // known activity; one started after counts its start as activity.
    this.tracking = Number(localStorage.getItem("activity.since")) || Date.now();
    localStorage.setItem("activity.since", String(this.tracking));
    // Each record's `ch` is the agent's last state change: the age on its row, its
    // place in the priority order and the inactive fold. Looking at an agent
    // doesn't change it. (`at` is kept for older records; nothing reads it.)
    // Records from before `ch` existed start with their `at`.
    for (const rec of Object.values(this.activity)) if (rec.ch === undefined) rec.ch = rec.at ?? 0;
    this.frozen = null; // the priority order while the pointer is over the list
    this.openInactive = new Set(JSON.parse(localStorage.getItem("inactive.open") ?? "[]")); // spaces showing theirs
    // Spaces folded to their running / waiting agents (idle ones hidden).
    this.foldedSpaces = new Set(JSON.parse(localStorage.getItem("spaces.folded") ?? "[]"));
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    // Durations on agent rows ("5m") change once a minute.
    cx.timer.every(30000, (cx) => cx.notify());
    // Tabs with no agent (shell rows): when each was last shown, kept across restarts.
    this.shellSeen = JSON.parse(localStorage.getItem("shells.seen") ?? "{}");
    this.hoverSpace = null;
    // Per-space side panel; the first time, carried over from the tab bar's store.
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "null");
    if (!this.panels) {
      this.panels = {};
      if (!checking()) cx.spawn(async () => {
        try {
          const old = JSON.parse(await readTextFile(`${appHome()}/data/my-tabs/store.json`));
          const p = typeof old.panels === "string" ? JSON.parse(old.panels) : old.panels;
          if (p && typeof p === "object") this.panels = { ...p, ...this.panels };
        } catch {}
        localStorage.setItem("panels", JSON.stringify(this.panels));
      });
    }
    this.startJobs(cx);
  }

  // What the tab bar used to run: note markers, key commands (Claude find, Move to)
  // and Claude resume after a reboot. Tab auto-naming runs in render.
  startJobs(cx) {
    this.turnEnd = {}; // background agent's address -> when its last turn ended
    if (!checking()) {
      this.refreshTurnEnds(cx);
      cx.timer.every(10000, (cx) => this.refreshTurnEnds(cx));
      // A newly backgrounded agent: fetch its turn's end within 2 s, not 10.
      cx.timer.every(2000, (cx) => { if ([...backgroundWork(this.turnEnd).keys()].some(a => !this.turnEnd[a])) this.refreshTurnEnds(cx); });
    }
    this.closed = new ClosedTabs();
    // A closed terminal can take a moment to end: look again between renders.
    if (!checking()) cx.timer.every(3000, () => this.closed.settle());
    this.noted = new Set();
    this.scanNotes(cx);
    // Watch for instant updates; the slow timer covers a watch that fails or misses.
    cx.spawn(async cx => {
      try { await fs.mkdir(notesDir(), { recursive: true }); for (;;) { await watchFolder(notesDir()); this.scanNotes(cx); } }
      catch {}
    });
    cx.timer.every(5000, cx => this.scanNotes(cx));
    if (checking()) return;
    // Key commands for this mod (keys.json "my-sidebar.<name>").
    cx.spawn(async () => {
      for (;;) {
        const c = await nextCommand();
        if (c === "claude-find") claudeFind().catch(() => {});
        // cmd-shift-t: reopen the last closed tab or pane (closed-tabs.js).
        else if (c === "reopen") this.closed.reopen();
        else if (c === "reopen-forget") this.closed.forget();
        // my-menu's "Move to <space>" (move-tab.js); the request is in shared state.
        else if (c === "move-tab" && !this.moving) {
          const req = shared("tabs.move");
          if (req?.tab && req?.space && Date.now() - (req.at ?? 0) < 10000) {
            this.moving = true;
            moveTabNotifying(req).finally(() => { this.moving = false; });
          }
        }
      }
    });
    // Claude sessions back after a reboot (claude-resume.js). Once terminals are
    // listed, resume what needs it, then keep the records up to date.
    this.resume = new ClaudeResume();
    // The 5 s record is a timer, not a sleep loop: Herdr stops timers when the mod
    // reloads, while a loop that never touches cx would outlive every reload.
    cx.spawn(async (cx) => {
      for (let i = 0; i < 30 && !terminals().some(t => t.state === "live" && t.labels?.["herdr.space"]); i++) await exec("sleep", ["1"]);
      const done = await this.resume.resumeAll().catch(e => [`error: ${e}`]);
      const seen = terminals().filter(t => t.labels?.["claude.session"]).map(t => `${t.address}:${t.foreground?.name ?? "-"}`).join(" ");
      await fs.writeFile(`${appHome()}/.claude-resume.log`, `${new Date().toISOString()} start; labelled: ${seen}\n${done.join("\n")}\n`).catch(() => {});
      cx.timer.every(5000, () => {
        if (this.recording) return;
        this.recording = true;
        this.resume.record().catch(() => {}).finally(() => { this.recording = false; });
      });
    });
  }

  scanNotes(cx) {
    cx.spawn(async cx => {
      const names = await fs.readdir(notesDir()).catch(() => []);
      const ids = new Set();
      for (const n of names) {
        if (!n.endsWith(".md")) continue;
        try { ids.add(decodeURIComponent(n.slice(0, -3))); } catch {}
      }
      const key = [...ids].sort().join("\n");
      if (key === this.notedKey) return;
      this.notedKey = key; this.noted = ids;
      if (!checking()) setShared("tabs.noted", [...ids]); // my-pane's Notes button
      cx.notify();
    });
  }

  // The side panel is remembered per space (moved from the tab bar): switching
  // shows that space's choice (closed if it never had one), and opening or
  // closing it records it.
  syncPanel(space) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    if (!space || !panel || checking()) return;
    const enabled = [...(shared("workspace.panels") ?? ["files", "changes"]), "tab-notes"];
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.panelSpace) {
      const first = this.panelSpace === undefined;
      this.panelSpace = space.id; this.panelPending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.panelPending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.panelPending) {
      if (this.panelPending.want !== now && Date.now() < this.panelPending.until) return;
      this.panelPending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // The shown tab counts as seen; saved at most once a minute per tab.
  markSeen(sp, now) {
    const tab = sp.find(s => s.active)?.tabs?.find(c => c.active);
    if (!tab || now - (this.shellSeen[tab.id] ?? 0) < 60000) return;
    this.shellSeen[tab.id] = now;
    const live = new Set(sp.flatMap(s => (s.tabs ?? []).map(c => c.id)));
    for (const id of Object.keys(this.shellSeen)) if (!live.has(id)) delete this.shellSeen[id];
    localStorage.setItem("shells.seen", JSON.stringify(this.shellSeen));
  }

  // agents(), with "background" in place of "working" where that's all it is, and
  // the tasks' titles in `tasks`. Read once per render (it scans every terminal).
  agentList() {
    const bg = this.bgWork ?? backgroundWork(this.turnEnd);
    return agents().map(a => (a.status === "working" || a.status === "idle") && bg.has(a.address) ? { ...a, status: "background", tasks: bg.get(a.address).tasks, bgSince: bg.get(a.address).since } : a);
  }

  // Ask herdr-core when each background agent's last turn ended (its report's
  // status_ms); a few quick `hc get`s, only for agents in background.
  refreshTurnEnds(cx) {
    if (this.turnBusy) return;
    const addrs = [...backgroundWork(this.turnEnd).keys()];
    // Forget agents no longer in background: a later background spell has its own
    // turn's end, and an old one would show (and sort by) the wrong time meanwhile.
    for (const a of Object.keys(this.turnEnd)) if (!addrs.includes(a)) delete this.turnEnd[a];
    if (!addrs.length) return;
    this.turnBusy = true;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        for (const a of addrs) {
          const r = await exec("hc", ["get", a, "--json"]).catch(() => null);
          if (!r || r.code) continue;
          let d; try { d = JSON.parse(r.stdout); } catch { continue; }
          const ms = d?.status_ms ?? d?.terminal?.status_ms;
          if (ms && this.turnEnd[a] !== ms) { this.turnEnd[a] = ms; changed = true; }
        }
      } finally { this.turnBusy = false; }
      if (changed) { this.frozen = null; cx.notify(); }
    });
  }

  // The pill filter in effect: a status, or null. One whose state no agent is in
  // any more (the last finished one was looked at) shows everything again.
  only() {
    const f = this.filter;
    return f && this.agentList().some(a => a.status === f) ? f : null;
  }

  // A shell tab folds away (priority view) when it hasn't been shown for INACTIVE_MS.
  shellInactive(w, tab, now) {
    return !(w.active && tab.active) && now - (this.shellSeen[tab.id] ?? 0) > INACTIVE_MS;
  }

  // Everything a space lists: its agents, then tabs with no agent (shells, mod
  // tabs). Each: { id, n (tab index), status, inactive, name(), row(t) }.
  // Priority: agents by rank, shells after them in tab order.
  entries(w) {
    const tabs = w.tabs ?? [], now = Date.now();
    const idx = new Map(tabs.map((tab, n) => [tab.id, n]));
    const byId = new Map(tabs.map(tab => [tab.id, tab]));
    const ag = this.agentList().filter(a => idx.has(a.tab));
    const withAgent = new Set(ag.map(a => a.tab));
    const list = ag.map(a => ({
      id: a.address, n: idx.get(a.tab), status: a.status, agent: a, inactive: this.inactive(a, now),
      name: () => agentName(a, byId.get(a.tab)), row: t => this.agentRow(a, byId.get(a.tab), t),
    }));
    const shells = tabs.filter(tab => !withAgent.has(tab.id)).map(tab => ({
      id: tab.id, n: idx.get(tab.id), status: "idle", inactive: this.shellInactive(w, tab, now),
      name: () => this.shellName(tab), row: t => this.shellRow(w, tab, t),
    }));
    // A pill's filter: only the agents in that state, never folded as inactive.
    const only = this.only();
    if (only) {
      const kept = list.filter(e => e.status === only).map(e => ({ ...e, inactive: false }));
      if (this.priority()) { const { agentRank } = this.ranking(); kept.sort((x, y) => (agentRank.get(x.id) ?? Infinity) - (agentRank.get(y.id) ?? Infinity)); }
      return kept;
    }
    if (this.priority()) {
      const { agentRank } = this.ranking();
      list.sort((x, y) => (agentRank.get(x.id) ?? Infinity) - (agentRank.get(y.id) ?? Infinity));
      shells.sort((x, y) => x.n - y.n); // tab order: showing one doesn't move it
      return [...list, ...shells];
    }
    return [...list, ...shells].sort((x, y) => x.n - y.n);
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) await this.check(key, cx);
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
      const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on });
      const repo = common.stdout.trim();
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), linked: repo !== `${top.stdout.trim()}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      // Background rows first seen before their turn's end time was used.
      const rec = this.activity[a.address];
      // Background: the last change is the turn's end, as herdr-core keeps it (a
      // record can miss a turn, e.g. while the sidebar reloads).
      if (rec?.s === s && s === "background" && a.bgSince && rec.ch !== a.bgSince) { rec.ch = a.bgSince; rec.at = Math.max(rec.at ?? 0, a.bgSince); dirty = true; continue; }
      if (rec?.s === s) continue;
      // A state change sets both times. First sighting after a start isn't
      // activity: no record yet, so both stay unknown (0).
      // Into background: the change happened when the turn ended, not when seen.
      const when = this.activity[a.address] ? Math.min(now, a.bgSince ?? now) : 0;
      this.activity[a.address] = { s, at: when, ch: when };
      dirty = true;
    }
    if (!dirty) return;
    const live = new Set(list.map(a => a.address));
    for (const [k, v] of Object.entries(this.activity)) if (!live.has(k) && now - v.at > 30 * 86400000) delete this.activity[k];
    localStorage.setItem("activity", JSON.stringify(this.activity));
  }

  // Three views (shared "sidebar.order"): "custom" (your order, by space),
  // "priority" (ranked, by space) and "flat" (ranked, one list across spaces).
  priority() { const o = shared("sidebar.order"); return o === "priority" || o === "flat"; }
  flat() { return shared("sidebar.order") === "flat"; }

  // A space's avatar: its stored color with its first letter.
  spaceMark(w, t, size = 18) {
    const color = (shared("space.colors") ?? {})[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    return h_flex().size(size).flex_none().rounded(size > 16 ? 5 : 4).bg(fill).items_center().justify_center()
      .text_size(size >= 20 ? 11.5 : size > 16 ? 10.5 : 9).font_bold().text_color("#ffffff").child([...(w.name ?? "")][0]?.toUpperCase() ?? "?");
  }

  // Flat view: every space's rows in one ranked list (agents by rank, then shell
  // tabs in tab order), each marked with its space. Inactive ones
  // go under one "N inactive" row at the end.
  flatRows(t) {
    const all = this.ordered().flatMap(r => this.entries(r.w));
    const { agentRank } = this.ranking();
    const key = e => e.agent ? [0, agentRank.get(e.id) ?? Infinity] : [1, e.n];
    all.sort((x, y) => { const a = key(x), b = key(y); return a[0] - b[0] || a[1] - b[1]; });
    const active = all.filter(e => !e.inactive), rest = all.filter(e => e.inactive);
    const rows = active.map(e => e.row(t));
    if (!rest.length) return rows;
    const open = localStorage.getItem("inactive.open.flat") === "1";
    rows.push(h_flex().id("inactive-flat").h(24).mt(6).pl(8).pr(8).gap(8).flex_none().items_center().rounded(7)
      .text_size(11.5).text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { localStorage.setItem("inactive.open.flat", open ? "0" : "1"); cx.notify(); })
      .child(h_flex().w(14).flex_none().justify_center().child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))
      .child(div().flex_1().child(`${rest.length} inactive`)));
    if (open) rows.push(...rest.map(e => e.row(t)));
    return rows;
  }

  // When its terminal started, if after tracking began (a new agent is fresh; one
  // that was already running is unknown: 0).
  startedTracked(a) {
    this.created ??= new Map();
    if (!this.created.has(a.address)) {
      const created = terminals().find(x => x.address === a.address)?.created_ms ?? 0;
      this.created.set(a.address, created > this.tracking ? created : 0);
    }
    return this.created.get(a.address);
  }

  // When an agent last changed state: the kept record, else Herdr's time for its
  // tab, else its start if after tracking began. Looks never count. The row's
  // age, the priority order and the inactive fold all use this one time.
  lastChanged(a, tab = this.tabById?.get(a.tab) ?? tabOf(a)) {
    return this.activity[a.address]?.ch || tab?.changed_at || this.startedTracked(a);
  }

  // An idle agent with no state change for INACTIVE_MS. Looking at one doesn't
  // count: it shows while it has focus and folds again when focus leaves.
  inactive(a, now = Date.now()) {
    return a.status === "idle" && !a.focused && now - this.lastChanged(a) > INACTIVE_MS;
  }

  // Priority view, every row of the space inactive: the space shows as one row.
  sleeping(w) {
    if (!this.priority() || this.foldedSpaces.has(w.id)) return false;
    const mine = this.entries(w);
    return mine.length > 0 && mine.every(e => e.inactive);
  }

  // Needs you > running > background > idle; then the most recent change.
  // Running counts as now.
  // The time is the one the row shows (background: its turn's end; others: the last
  // state change), so looking at an agent never moves it; only its state does.
  score(a, now) {
    const urgency = a.status === "blocked" || a.status === "done" ? 3 : a.status === "working" ? 2 : a.status === "background" ? 1.5 : 1;
    return [urgency, a.status === "working" ? now : a.status === "background" && a.bgSince ? a.bgSince : this.lastChanged(a)];
  }

  // The priority order: space id -> rank, agent address -> rank. Kept while the
  // pointer is over the list, so nothing moves under a click.
  ranking() {
    if (this.hovering && this.frozen) return this.frozen;
    const now = Date.now(), cmp = (x, y) => y[0] - x[0] || y[1] - x[1];
    const all = this.agentList();
    const sc = new Map(all.map(a => [a.address, this.score(a, now)])); // once each, not per comparison
    const agentRank = new Map(all.slice().sort((x, y) => cmp(sc.get(x.address), sc.get(y.address))).map((a, n) => [a.address, n]));
    const spaceScore = s => {
      const tabs = new Set((s.tabs ?? []).map(t => t.id));
      return all.filter(a => tabs.has(a.tab)).map(a => sc.get(a.address)).sort(cmp)[0] ?? [0, 0];
    };
    const sp = spaces();
    const spaceRank = new Map(sp.map((s, i) => ({ s, i, k: spaceScore(s) })).sort((x, y) => cmp(x.k, y.k) || x.i - y.i).map((r, n) => [r.s.id, n]));
    return (this.frozen = { spaceRank, agentRank });
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    let out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Herdr's own space order follows this list (worktrees under their repo), so
    // Ctrl+1..9 match what's shown (from Herdr 0.1.13). Always the custom order:
    // priority sorting below is for display only and never moves spaces.
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    out = out.filter(r => this.shown.has(r.w.id));
    if (!this.priority()) return out;
    // Priority: move whole blocks (a space and the worktrees under it) by their best rank.
    const { spaceRank } = this.ranking();
    const blocks = [];
    for (const r of out) (r.tree ? blocks.at(-1) : blocks[blocks.push([]) - 1]).push(r);
    const best = b => Math.min(...b.map(r => spaceRank.get(r.w.id) ?? Infinity));
    return blocks.map((b, n) => ({ b, n })).sort((x, y) => best(x.b) - best(y.b) || x.n - y.n).flatMap(x => x.b);
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    const rows = this.ordered();
    // Filtered: spaces with nothing in that state go.
    const draw = (r) => this.only() && !this.entries(r.w).length ? []
      : collapsed ? [this.compact(r, t)] : [this.row(r, t), ...this.agentRows(r.w, t)];
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => div().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.flatMap(draw);
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const folded = this.folded.has(m);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 2 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none())
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .child(svg("mods/workspace-chrome/plus.svg").size(12)).when(!collapsed, el => el.child("New space there"));
      if (!collapsed && rebuilt) return [head];
      return [head, ...(folded ? [] : mine.length ? mine.flatMap(draw) : [loading(m) ? loadingRow(m) : empty])];
    });
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_1()
      .min_w(0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t) {
    // The selected fill goes on one row only: the focused agent's when it's in
    // this space, else the space's. The active space's name is semibold either way.
    const tabs = new Set((w.tabs ?? []).map(tab => tab.id));
    const agentFocused = this.agentList().some(a => a.focused && tabs.has(a.tab));
    // A shown shell tab has its own row, which takes the fill.
    const shown = (w.tabs ?? []).find(c => c.active);
    const shellShown = Boolean(shown) && !this.agentList().some(a => a.tab === shown.id);
    const on = w.active && !agentFocused && !shellShown;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        if (this.priority()) return; // the order is the panel's: no dragging
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .on_hover((hovered, cx) => {
        if (hovered) this.hoverSpace = w.id;
        else if (this.hoverSpace === w.id) this.hoverSpace = null;
        cx.notify();
      })
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).text_color(t.dim)))
          .when(!tree, el => el.child(h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?")))
          .child(div().flex_shrink(0).max_w(150).truncate().text_color(t.foreground).when(w.active, el => el.font_semibold()).child(w.name))
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .when(this.hoverSpace === w.id, el => el.child(this.newTab(w, t)))
          .child(this.fold(w, t)),
      );
  }

  // One row per agent in the space, in tab order: status, name, how long. A
  // folded space keeps the ones running or waiting: attention never folds away.
  agentRows(w, t) {
    const mine = this.entries(w);
    if (this.only()) return mine.map(e => e.row(t));
    if (this.foldedSpaces.has(w.id)) return mine.filter(e => e.status !== "idle").map(e => e.row(t));
    if (!this.priority()) return mine.map(e => e.row(t));
    // Priority: idle agents and shells nobody touched for a while go under one "N inactive" row.
    const active = mine.filter(e => !e.inactive), rest = mine.filter(e => e.inactive);
    const open = this.openInactive.has(w.id);
    // All inactive: the space row's chevron opens it; no "inactive" row of its own.
    if (!active.length) return open ? rest.map(e => e.row(t)) : [];
    const rows = active.map(e => e.row(t));
    if (!rest.length) return rows;
    rows.push(h_flex().id(`inactive-${w.id}`).h(24).mt(2).ml(10).pl(12).pr(8).gap(8).flex_none().items_center().rounded(7)
      .text_size(11.5).text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(rest.map(e => e.name()).join("\n"))
      .on_click((_e, cx) => {
        open ? this.openInactive.delete(w.id) : this.openInactive.add(w.id);
        localStorage.setItem("inactive.open", JSON.stringify([...this.openInactive]));
        cx.notify();
      })
      .child(h_flex().w(14).flex_none().justify_center().child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))
      .child(div().flex_1().child(`${rest.length} inactive`)));
    if (open) rows.push(...rest.map(e => e.row(t)));
    return rows;
  }

  // A tab with no agent: its name if named, else what runs in front ("zsh",
  // "nvim") and where.
  shellName(tab) {
    if (tab.named) return tab.name;
    const ps = panes().filter(p => p.tab === tab.id);
    const p = ps.find(x => x.focused) ?? ps[0];
    const what = p?.program?.name ?? "Terminal";
    const dir = p?.cwd ? base(p.cwd) : "";
    return dir ? `${what} · ${dir}` : what;
  }

  // The same row as an agent's, quieter: a terminal icon, no status or age.
  shellRow(w, tab, t) {
    const on = w.active && tab.active;
    const pane = panes().find(p => p.tab === tab.id);
    return h_flex()
      .id(`shell-${tab.id}`)
      .h(28).mt(2).flex_none().ml(this.flat() ? 0 : 10).pl(this.flat() ? 8 : 12).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(on, el => el.bg(t.selected))
      .hover(s => s.bg(on ? t.selected : t.hover))
      .on_click(() => {
        if (pane) run("pane.focus", { pane: pane.pane });
        else { run("space.select", { id: w.id }); run("tab.select", { id: tab.id }); }
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: 560, props: { tab: "tab", target: { id: tab.id, space: w.id } } });
      })
      .child(h_flex().w(14).flex_none().items_center().justify_center().child(svg("icons/shell.svg").size(12).text_color(t.dim)))
      .when(this.flat(), el => el.child(this.spaceMark(w, t, 15)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(on ? t.foreground : t.dim).child(this.shellName(tab)))
      .when(this.noted?.has(tab.id), el => el.child(svg("mods/tab-notes/notes.svg").size(12).flex_none().text_color(on ? t.accent : t.dim)));
  }

  toggleSpace(id) {
    this.foldedSpaces.has(id) ? this.foldedSpaces.delete(id) : this.foldedSpaces.add(id);
    const live = new Set(spaces().map(s => s.id));
    localStorage.setItem("spaces.folded", JSON.stringify([...this.foldedSpaces].filter(x => live.has(x))));
  }

  agentRow(a, tab, t) {
    const hot = a.status === "working" || a.status === "blocked" || a.status === "done" || a.status === "background";
    const color = statusColor(t, a.status);
    // Idle/done: the last state change (lastChanged); background: its turn's end.
    // The same time orders the list, so what the row says is why it sits there.
    const since = a.status === "working" ? tab.working_since : a.status === "background" && a.bgSince ? a.bgSince : this.lastChanged(a, tab);
    return h_flex()
      .id(`agent-${a.address}`)
      .relative()
      .h(28)
      .mt(2)
      .flex_none()
      .ml(this.flat() ? 0 : 10)
      .pl(this.flat() ? 8 : 12)
      .pr(8)
      .gap(8)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      // Fill means selected (neutral, one row); status speaks through the edge,
      // the icon and the time. Only "needs you" keeps a faint tint.
      .when(a.status === "blocked" && !a.focused, el => el.bg(color + "14"))
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(a.focused ? t.selected : t.hover))
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(a.status === "background", el => el.tooltip(this.tasksTip(a)))
      // The tab bar's menu, for the agent's tab (my-menu: rename, new, move to, close).
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: 560, props: { tab: "tab", target: { id: a.tab, space: a.space } } });
      })
      // The colored edge: the part that catches the eye from across the room.
      // Background: the same edge, half as strong.
      .when(hot, el => el.child(div().absolute().left(0).top(5).bottom(5).w(3).rounded(2).bg(a.status === "background" ? color + "80" : color)))
      .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a.status)))
      // Flat view: which space it is in.
      .when(this.flat(), el => { const w = spaces().find(s => s.id === a.space); return w ? el.child(this.spaceMark(w, t, 15)) : el; })
      .child(div().flex_1().min_w(0).truncate()
        .text_size(12.5)
        .when(hot, el => el.font_medium().text_color(t.foreground))
        .when(!hot, el => el.text_color(a.focused ? t.foreground : t.muted))
        .child(agentName(a, tab)))
      .when(this.noted?.has(a.tab), el => el.child(svg("mods/tab-notes/notes.svg").size(12).flex_none().text_color(a.focused ? t.accent : t.dim)))
      .when(a.status === "blocked", el => el.child(div().flex_none().px(6).h(17).rounded(5).bg(color + "33").text_size(10.5).font_semibold().text_color(color).flex().items_center().child("Needs you")))
      .when(a.status !== "blocked" && Boolean(since), el => el.child(div().flex_none().text_size(11).text_color(hot ? color : t.dim).child(duration(Date.now() - since))));
  }

  // The tab bar's "+": the new-tab menu (agents, terminal, worktree) for this
  // space. The menu works on the shown space, so this shows the space first.
  newTab(w, t) {
    return div().id(`tab-new-${w.id}`).size(20).flex_none().flex().items_center().justify_center().rounded(5)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip("New tab in this space")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!w.active) run("space.select", { id: w.id });
        openOverlay({ mod: "new-menu", kind: "popup", at: "pointer", width: 250, height: 512 });
      })
      .child(svg("mods/workspace-chrome/plus.svg").size(12));
  }

  // The fold chevron; folded, how many idle agents it hides. Its press is its own
  // (no select, no drag of the row).
  fold(w, t) {
    const mine = this.entries(w);
    if (!mine.length) return div().w(18).flex_none();
    const sleeping = this.sleeping(w);
    const folded = sleeping ? !this.openInactive.has(w.id) : this.foldedSpaces.has(w.id);
    const hidden = !folded ? 0 : sleeping ? mine.length : mine.filter(e => e.status === "idle").length;
    return h_flex().id(`fold-${w.id}`).flex_none().h(20).px(3).gap(3).items_center().rounded(5)
      .text_size(11).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(sleeping ? (folded ? "Nothing here for a day. Show its agents" : "Hide its agents") : folded ? "Show all agents" : "Fold: keep only running and waiting agents")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (sleeping) {
          folded ? this.openInactive.add(w.id) : this.openInactive.delete(w.id);
          localStorage.setItem("inactive.open", JSON.stringify([...this.openInactive]));
        } else this.toggleSpace(w.id);
        cx.notify();
      })
      .when(hidden > 0, el => el.child(`+${hidden}`))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none());
  }

  // What a background agent waits on, for its tooltip.
  tasksTip(a) {
    const n = a.tasks?.length ?? 0;
    const head = n ? `Turn ended, waiting on ${n} background task${n === 1 ? "" : "s"}:` : "Turn ended, waiting on background work";
    return [head, ...(a.tasks ?? []).map(x => `· ${x}`)].join("\n");
  }

  status(t, status) {
    if (status === "background") return svg("mods/my-sidebar/hourglass.svg").size(12).flex_none().text_color(statusColor(t, status))
      .loop("opacity", { from: 0.45, to: 1, period: 2400 });
    if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    if (status === "blocked") return div().size(14).flex_none().rounded(4).bg(t.blocked).text_size(10.5).font_bold().text_color("#ffffff").flex().items_center().justify_center().child("!")
      .loop("opacity", { from: 0.55, to: 1, period: 1100 });
    if (status === "done") return div().size(8).flex_none().rounded(4).bg(t.done);
    return div().size(7).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  }

  // One chip per state, in the colors and icons the rows use: "1 needs you",
  // "1 finished", "2 running", "3 background". A click shows only those agents
  // (spaces with none go); a second click, or the other pills, change it back.
  attention(t, collapsed) {
    const all = this.agentList();
    const groups = [
      { id: "blocked", list: all.filter(a => a.status === "blocked"), label: n => `${n} need${n === 1 ? "s" : ""} you` },
      { id: "done", list: all.filter(a => a.status === "done"), label: n => `${n} finished` },
      { id: "working", list: all.filter(a => a.status === "working"), label: n => `${n} running` },
      { id: "background", list: all.filter(a => a.status === "background"), label: n => `${n} background` },
    ].filter(g => g.list.length);
    // Hover: each agent, and for background ones what they wait on.
    const tip = list => list.map(a => a.status === "background" && a.tasks?.length
      ? `${agentName(a, tabOf(a))}\n${a.tasks.map(x => `   · ${x}`).join("\n")}` : agentName(a, tabOf(a))).join("\n");
    if (!groups.length) return null;
    const only = this.only();
    const pick = (g, cx) => { this.filter = only === g.id ? null : g.id; this.frozen = null; cx.notify(); };
    // On: a stronger fill and edge; the others step back.
    const look = (el, g, color) => el.border(1.5).border_color(only === g.id ? color : color + "00")
      .bg(color + (only === g.id ? "3d" : "24")).when(Boolean(only) && only !== g.id, el => el.opacity(0.55))
      .hover(s => s.bg(color + "3d").opacity(1));
    const hint = g => only === g.id ? "Click to show all" : "Click to show only these";
    if (collapsed) return v_flex().flex_none().items_center().gap(4).pb(8)
      .children(groups.map(g => {
        const color = statusColor(t, g.id);
        return h_flex().id(`attn-${g.id}`).w(44).h(24).gap(5).justify_center().items_center().rounded(7)
          .text_size(11.5).font_semibold().text_color(color).cursor_pointer()
          .map(el => look(el, g, color))
          .tooltip(`${g.label(g.list.length)} · ${hint(g)}\n${tip(g.list)}`)
          .on_click((_e, cx) => pick(g, cx))
          .child(this.status(t, g.id))
          .child(String(g.list.length));
      }));
    return h_flex().flex_none().px(collapsed ? 4 : 10).pb(6).gap(6).flex_wrap()
      .children(groups.map(g => {
        const color = statusColor(t, g.id);
        return h_flex().id(`attn-${g.id}`).h(24).px(collapsed ? 4 : 8).gap(6).items_center().rounded(6)
          .text_size(11.5).font_medium().text_color(color).cursor_pointer()
          .map(el => look(el, g, color))
          .tooltip(`${hint(g)}\n${tip(g.list)}`)
          .on_click((_e, cx) => pick(g, cx))
          .child(this.status(t, g.id))
          .when(!collapsed, el => el.child(g.label(g.list.length)))
          .when(only === g.id, el => el.child(svg("mods/workspace-chrome/x.svg").size(11).flex_none()));
      }));
  }

  // On the rail: the space's avatar in a tile (filled when shown), with a badge
  // for the most urgent agent: needs you, finished, running, background. Name on
  // hover. The space's own status counts background as running, so it's redone here.
  compact({ w }, t) {
    const tabs = new Set((w.tabs ?? []).map(x => x.id));
    const mine = new Set(this.agentList().filter(a => tabs.has(a.tab)).map(a => a.status));
    const status = URGENT.find(s => mine.has(s)) ?? "idle";
    const badge = status === "working"
      ? svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900)
      : status === "blocked" || status === "done"
        ? div().size(9).rounded(5).bg(t[status]).border(1.5).border_color(t.chrome)
        : status === "background"
          ? div().size(13).rounded(7).bg(t.chrome).flex().items_center().justify_center().child(svg("mods/my-sidebar/hourglass.svg").size(9).text_color(statusColor(t, "background")))
          : null;
    const what = LABEL[status];
    return h_flex()
      .id(`space-${w.id}`)
      .relative()
      .size(34)
      .mt(2)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(8)
      .cursor_pointer()
      .when(w.active, (el) => el.bg(t.selected))
      .hover((s) => s.bg(w.active ? t.selected : t.hover))
      .tooltip(what ? `${w.name} · ${what}` : w.name)
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu(w))
      .child(this.spaceMark(w, t, 22))
      .when(Boolean(badge), el => el.child(div().absolute().top(2).right(2).child(badge)));
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    this.bgWork = backgroundWork(this.turnEnd);
    // Tabs by id, read once per render (spaces() copies every space each call).
    this.tabById = new Map(sp.flatMap(s => s.tabs ?? []).map(x => [x.id, x]));
    if (!checking()) this.closed.observe();
    this.track(this.agentList(), Date.now());
    this.markSeen(sp, Date.now());
    syncTabNames();
    this.syncPanel(sp.find(s => s.active));
    // agent.next / agent.prev follow this list: spaces in order, agents in tab order
    // (priority: as ranked).
    if (this.priority()) {
      const { agentRank } = this.ranking();
      setAgentOrder(this.agentList().slice().sort((x, y) => (agentRank.get(x.address) ?? 0) - (agentRank.get(y.address) ?? 0)).map(a => a.address));
    } else {
      const order = new Map(sp.flatMap(s => s.tabs).map((tab, n) => [tab.id, n]));
      setAgentOrder(this.agentList().slice().sort((x, y) => (order.get(x.tab) ?? 0) - (order.get(y.tab) ?? 0)).map(a => a.address));
    }
    const prio = this.priority(), flat = this.flat();
    const bar = this.attention(t, collapsed);
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .when(collapsed, el => el.child(h_flex().h(36).flex_none().justify_center().items_center()
        .child(div().id("expand").size(28).flex().items_center().justify_center().rounded(7).text_color(t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Expand sidebar")
          .on_click(() => toggleSidebar())
          .child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .when(!collapsed, el => el.child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .child("Spaces")
        .when(!collapsed, el => el.child(h_flex().flex_1()))
        .child(div().id("order").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .when(prio, el => el.text_color(t.accent))
          // Cycles: your order -> priority by space -> priority, one list -> your order.
          .tooltip(flat ? "Priority, one list: needs you, running, then most recent, across spaces. Click for your own order."
            : prio ? "Priority by space: needs you, running, then most recent. Click for one list across spaces."
            : "Your order (drag to change). Click for priority order.")
          .on_click(() => { this.frozen = null; setShared("sidebar.order", flat ? "custom" : prio ? "flat" : "priority"); })
          .child(svg(flat ? "mods/my-sidebar/list.svg" : `mods/workspace-chrome/${prio ? "clock" : "layers"}.svg`).size(14)))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14)))))
      .when(Boolean(bar), el => el.child(bar))
      .when(collapsed && Boolean(bar), el => el.child(div().h(1).mx(18).mb(6).flex_none().bg(t.border)))
      .child(v_flex().id("space-list").flex_1().min_h(0).px(8).pb(14).when(collapsed, el => el.items_center()).overflow_y_scrollbar().mode(collapsed ? "hover" : "always")
        // Priority order holds still while the pointer is here; it catches up on leaving.
        .on_hover((on, cx) => { this.hovering = on; if (!on) { this.frozen = null; cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(flat && !collapsed ? this.flatRows(t) : this.grouped(t, collapsed)));
  }
}
