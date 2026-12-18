// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "my-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, layout, shared, spaces, openOverlay, terminals, nextCommand, checking } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// An agent's pane: the name the sidebar gives it (the tab's name, else the agent's
// own title minus spinners), so the icon alone says which program it is.
function agentName(p) {
  const tab = spaces().flatMap(s => s.tabs ?? []).find(x => x.id === p.tab);
  if (tab?.named) return tab.name;
  const title = (p.title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return title && title !== p.program?.name ? title : p.program?.name;
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false;
    if (checking()) return;
    // Cmd-W (keys.json: my-pane.close-tab). Every pane's header gets it; the one
    // on the focused pane acts. Here rather than in the sidebar: the header is
    // always on screen, and a mod's commands reach only copies on screen.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "close-tab" && this.me()?.focused) this.closeTab();
      }
    });
  }

  // Close the focused pane's tab, asking first when something in it is alive: an
  // agent, or a program in front of a shell (a dev server, vitest, nvim). A tab
  // of idle shells closes at once (Herdr still asks for a space's last tab).
  closeTab() {
    const me = this.me();
    if (!me) return;
    const mine = panes().filter(p => p.tab === me.tab && p.terminal);
    const busy = mine.filter(p => p.status || !p.program?.shell);
    if (!busy.length) { run("tab.close", { id: me.tab }); return; }
    const live = new Map(terminals().map(t => [t.address, t]));
    const names = busy.map(p => p.status ? `${agentName(p)} (${p.program?.name ?? "agent"})` : p.program?.name ?? "a program");
    const resumable = busy.some(p => live.get(p.terminal)?.labels?.["claude.session"]);
    openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 180, props: {
      title: "Close this tab?",
      detail: `${names.join(", ")} ${busy.length === 1 ? "ends" : "end"} with it. Cmd-Shift-T reopens it${resumable ? " and resumes the conversation" : " as a shell in its folder"}.`,
      command: { name: "tab.close", args: { id: me.tab, confirmed: true } },
    } });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/my-pane/${icon}.svg`).size(14));
  }

  // × asks first (Enter confirms, Esc cancels): closing ends the terminal and what
  // runs in it. cmd-shift-t brings it back (my-sidebar's closed-tabs.js).
  closeButton(t, p, name) {
    const what = p.status ? `${name} (${p.program?.name ?? "agent"})` : name;
    const resumable = Boolean(terminals().find(x => x.address === p.terminal)?.labels?.["claude.session"]);
    return div().id(`ph-x-${p.pane}`).p(3).rounded(4).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Close pane")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "confirm", kind: "dialog", width: 380, height: 170, props: {
          title: "Close this pane?",
          detail: `${what} ends with it. Cmd-Shift-T reopens it${resumable ? " and resumes the conversation" : " as a shell in its folder"}.`,
          command: { name: "pane.close", args: { pane: p.pane } },
        } });
      })
      .child(svg("mods/my-pane/close.svg").size(14));
  }

  // The side panel's toggles (Files, Changes, Notes), here since the tab bar went.
  // Always shown, icon only; lit while that panel is open. Notes is marked (accent)
  // when the shown tab has a note (the sidebar shares "tabs.noted").
  panelButtons(t, p) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    if (!panel) return [];
    const enabled = [...(shared("workspace.panels") ?? ["files", "changes"]), "tab-notes"];
    const noted = new Set(shared("tabs.noted") ?? []);
    const list = [["files", "Files", "mods/files/file.svg"], ["changes", "Changes", "mods/changes/changes.svg"], ["tab-notes", "Notes", "mods/tab-notes/notes.svg"]];
    return list.filter(([id]) => enabled.includes(id)).map(([id, label, icon]) => {
      const on = !panel.hidden && body?.active === id;
      const marked = id === "tab-notes" && noted.has(p.tab);
      return div().id(`ph-panel-${id}-${p.pane}`).p(3).rounded(4).flex_none()
        .bg(on ? t.selected : t.background)
        .text_color(marked ? t.accent : on ? t.foreground : t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(on ? `Hide ${label}` : label)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        })
        .child(svg(icon).size(14));
    });
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const agent = Boolean(p.program?.agent || p.status);
    const name = p.name || (agent && agentName(p)) || (p.program?.shell && p.program.name) || p.title || p.program?.name || "shell";
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .when(bottom, el => el.border_t(1))
      .when(!bottom, el => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      // Right-click: the tab's menu (rename, new tab, move to, close), as the tab bar had.
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        const space = spaces().find(s => (s.tabs ?? []).some(x => x.id === p.tab));
        openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: 560, props: { tab: "tab", target: { id: p.tab, space: space?.id } } });
      })
      // The program's name moves to the icon's tooltip.
      .when(Boolean(pic), (el) => el.child(div().id(`ph-icon-${pane}`).flex_none().tooltip(p.program?.name ?? "").child(pic)))
      .child(div().flex_shrink(1).min_w(0).truncate().max_w(agent ? 520 : 260).font_medium().text_color(t.foreground).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      // Hover-only pane buttons sit left of the panel buttons, so those always stay
      // at the right edge instead of moving when the pointer comes in.
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.closeButton(t, p, name))
        .child(div().w(1).h(14).flex_none().bg(t.border)))
      .children(this.panelButtons(t, p));
  }
}
