// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, terminals, spaces, panes, exec, notify, setShared, window as herdrWindow } from "herdr";
import { toQuote } from "./quote.js";

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

// Spaces a tab can move to (my-sidebar/move-tab.js does it): the others on its machine.
// A space's last tab can go too: the emptied space closes, its terminals move on.
function moveTargets(tab) {
  const all = spaces();
  const here = all.find((s) => (s.tabs ?? []).some((c) => c.id === tab));
  if (!here) return [];
  return all.filter((s) => s.id !== here.id && (s.machine ?? null) === (here.machine ?? null));
}

// Close a tab, asking first when a pane in it has an agent or a program in front
// of its shell (a dev server, vitest, nvim). Idle shells close at once (Herdr still
// asks for a space's last tab). Same rule as my-pane's Cmd-W.
function closeTabAsking(id) {
  const tab = spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === id);
  const busy = panes().filter((p) => p.tab === id && p.terminal && (p.status || !p.program?.shell));
  if (!busy.length) { run("tab.close", { id }); return; }
  const live = new Map(terminals().map((t) => [t.address, t]));
  // An unnamed tab is called by its number: use the agent's own title then.
  const title = (p) => tab?.named ? tab.name : (p.title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim() || tab?.name || "This tab";
  const names = busy.map((p) => p.status ? `${title(p)} (${p.program?.name ?? "agent"})` : p.program?.name ?? "a program");
  const resumable = busy.some((p) => live.get(p.terminal)?.labels?.["claude.session"]);
  openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 180, props: {
    title: "Close this tab?",
    detail: `${names.join(", ")} ${busy.length === 1 ? "ends" : "end"} with it. Cmd-Shift-T reopens it${resumable ? " and resumes the conversation" : " as a shell in its folder"}.`,
    command: { name: "tab.close", args: { id, confirmed: true } },
  } });
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      const paneTab = panes().find((x) => x.pane === tg.pane)?.tab;
      return [
        ...(term ? [["Quote selection", "quote", { pane: tg.pane, terminal: term.address }]] : []),
        ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
        ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
        ["Zoom", "pane.zoom", { pane: tg.pane }],
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        // The tab bar's "Move to", here too now that the tab bar is gone.
        ...(paneTab && moveTargets(paneTab).length ? [["Move tab to", "move-menu", { tab: paneTab }]] : []),
        ["Close pane", "pane.close", { pane: tg.pane }],
      ];
    }
    case "tab":
      // "Move to" opens a submenu of spaces (the "move" menu below).
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ...(moveTargets(tg.id).length ? [["Move to", "move-menu", { tab: tg.id }]] : []),
        ["Close", "tab.close", { id: tg.id }],
      ];
    case "move":
      return moveTargets(tg.id).map((s) => [s.name || "~", "move-tab", { tab: tg.id, space: s.id }]);
    case "space":
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        ["Close", "space.close", { id: tg.id }],
      ];
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command) {
  if (command === "quote") return "mods/my-menu/quote.svg";
  if (command === "move-menu") return "mods/workspace-chrome/layers.svg";
  if (command === "move-tab") return "mods/workspace-chrome/folder.svg";
  const name = command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? "panel-right" : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.git = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  // The "Move to" submenu: a second popup of this mod, beside the row (window px).
  openSub(it, bounds) {
    this.closeSub();
    const n = items({ tab: "move", target: { id: it[2].tab } }).length;
    this.sub = openOverlay({
      mod: "my-menu", kind: "popup", width: 200, height: n * 31 + 12,
      at: bounds ? { x: bounds.x + bounds.width + 9, y: bounds.y - 6 } : "pointer",
      props: { tab: "move", target: { id: it[2].tab }, parent: props()?.overlay },
    });
  }

  closeSub() {
    if (this.sub) closeOverlay(this.sub);
    this.sub = null;
  }

  choose(i, cx) {
    const it = items(props(), this.git)[i];
    if (!it) return;
    if (it[1] === "quote") return this.quote(it[2], cx);
    if (it[1] === "move-menu") return this.openSub(it, this.moveBounds);
    this.closeSub();
    closeOverlay(props()?.overlay);
    // The move outlives these popups, so my-sidebar (always loaded) runs it.
    if (it[1] === "move-tab") {
      if (props()?.parent) closeOverlay(props().parent);
      setShared("tabs.move", { ...it[2], at: Date.now() });
      run("my-sidebar.move-tab");
    }
    // Close a tab: ask first when something in it is alive (as Cmd-W does, my-pane).
    else if (it[1] === "tab.close") closeTabAsking(it[2].id);
    else if (it[1] === "worktree") openOverlay({ mod: "worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: it[2] });
    else run(it[1], it[2]);
  }

  // Quote selection: the text selected in the terminal, as "> " lines, pasted into
  // that terminal's input (not sent). Herdr puts a selection on the primary
  // selection; right-clicking clears the terminal's own, so terminal.copy would
  // find nothing. The paste goes through the clipboard, which keeps the quote.
  // (No check that the text came from this terminal: hc read waits seconds right
  // after a click in the terminal.)
  // macOS has no primary selection, so there it quotes the clipboard: cmd-c first.
  quote(target, cx) {
    if (this.quoting) return;
    this.quoting = true;
    const mac = herdrWindow().platform === "macos";
    cx.spawn(async () => {
      const close = () => closeOverlay(props()?.overlay);
      try {
        const sel = await (mac
          ? exec("pbpaste", [])
          : exec("wl-paste", ["--primary", "--no-newline", "--type", "text/plain;charset=utf-8"])
        ).catch(() => null);
        const quoted = toQuote(sel?.code === 0 ? sel.stdout : "");
        if (!quoted) {
          close();
          const body = mac
            ? "Select text and press cmd-c, then right-click and choose Quote selection."
            : "Select text in the terminal, then right-click it.";
          notify({ title: "Nothing selected", body, level: "info", timeout: 3500 });
          return;
        }
        if (mac) await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", quoted]);
        // wl-copy keeps a helper holding stdout/stderr open; detach them or exec never returns.
        else await exec("sh", ["-c", 'wl-copy -- "$1" >/dev/null 2>&1', "sh", quoted]);
        close();
        run("pane.focus", { pane: target.pane });
        run("terminal.paste");
      } catch (e) {
        close();
        notify({ title: "Quote failed", body: String(e), level: "error" });
      }
    });
  }

  render(cx) {
    const t = theme();
    const list = items(props(), this.git);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "right" && list[this.at]?.[1] === "move-menu") this.choose(this.at, cx);
        else if (e.key === "left" && props()?.tab === "move") closeOverlay(props().overlay);
        else if (e.key === "escape") { this.closeSub(); closeOverlay(props().overlay); }
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[1] === "move-menu" || it[1].endsWith(".close") || it[1] === "app.help" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            // Hovering "Move to" opens its submenu; entering any other row closes it.
            .on_hover((hovered) => { if (hovered) this.entered = i; })
            .on_mouse_move((e) => {
              if (this.entered !== i) return;
              this.entered = null;
              if (it[1] === "move-menu") { this.moveBounds = e.bounds; this.openSub(it, e.bounds); }
              else this.closeSub();
            })
            .child(svg(menuIcon(it[1])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().child(it[0]))
            .child(it[1] === "move-menu"
              ? svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim)
              : div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
