// Move a tab to another space without restarting what runs in it.
//
// Herdr has no cross-space tab move, so each of the tab's terminals is parked
// (pane gone, program still running; the emptied tab closes), then kept again as a
// tab of the target space, which has to be the shown one for terminal.keep.
// A split tab comes back as its first terminal with the others split to its right.
// Afterwards: the tab's name, the terminals' own labels (claude.* for
// claude-resume.js) and its tab note follow it, and the view goes back to where it
// was, or follows the tab if it was the one on screen.
//
// Requested by my-menu: setShared("tabs.move", {tab, space}), run("my-sidebar.move-tab").

import { spaces, panes, terminals, focused, run, exec, notify, appHome, shared, setShared } from "herdr";
import * as fs from "fs/promises";

const pause = () => exec("sleep", ["0.15"]);

async function until(test, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const v = test();
    if (v) return v;
    await pause();
  }
  return null;
}

const term = addr => terminals().find(t => t.address === addr);
const paneOf = addr => panes().find(p => p.terminal === addr);

export async function moveTab({ tab, space: to }) {
  const from = spaces().find(s => (s.tabs ?? []).some(t => t.id === tab));
  const info = from?.tabs.find(t => t.id === tab);
  const target = spaces().find(s => s.id === to);
  if (!from || !info || !target || from.id === to) return;
  if ((from.machine ?? null) !== (target.machine ?? null)) throw new Error("A tab can only move to a space on the same machine.");
  const addrs = panes().filter(p => p.tab === tab && p.terminal).map(p => p.terminal);
  if (!addrs.length) throw new Error("This tab has no terminal to move.");

  const view = focused();
  const following = view?.tab === tab;
  const kept = Object.fromEntries(addrs.map(a => [a, Object.entries(term(a)?.labels ?? {}).filter(([k]) => !k.startsWith("herdr."))]));

  for (const a of addrs) run("terminal.park", { terminal: a });
  const parked = await until(() => addrs.every(a => !paneOf(a) && term(a)?.state === "live" && !term(a)?.labels?.["herdr.space"]));
  if (!parked) throw new Error("The terminals didn't come out of the tab; nothing was moved.");

  run("space.select", { id: to });
  let newTab = null;
  for (const [i, a] of addrs.entries()) {
    const keep = () => {
      if (i > 0) run("pane.focus", { terminal: addrs[0] });
      run("terminal.keep", { terminal: a, place: i === 0 ? "tab" : "right" });
    };
    keep();
    let pane = await until(() => paneOf(a), 14);
    if (!pane) { keep(); pane = await until(() => paneOf(a)); } // parking can still be settling
    if (!pane) throw new Error(`Terminal ${a} is still running but has no pane: right-click its parent or use \`herdr-app do terminal.keep --terminal ${a}\`.`);
    newTab ??= pane.tab;
  }

  // terminal.keep names the new tab after its terminal ("t2g"): give it the old
  // tab's name, or none ("" = its number) if it had none. A name auto-naming set
  // stays auto-named, so the tab keeps following its Claude session's title.
  run("tab.rename", { id: newTab, name: info.named ? info.name : "" });
  const auto = shared("tabs.autoname") ?? {};
  if (info.named && auto[tab] === info.name) {
    const next = { ...auto, [newTab]: info.name };
    delete next[tab];
    setShared("tabs.autoname", next);
  }
  for (const [a, labels] of Object.entries(kept))
    if (labels.length) await exec("hc", ["label", a, ...labels.map(([k, v]) => `${k}=${v}`)]).catch(() => {});
  const note = id => `${appHome()}/tab-notes/${encodeURIComponent(id)}.md`;
  await fs.rename(note(tab), note(newTab)).catch(() => {});

  if (following) run("tab.select", { id: newTab });
  else if (view?.space && view.space !== to) {
    run("space.select", { id: view.space });
    if (view.tab) run("tab.select", { id: view.tab });
  }
  return { tab: newTab, name: info.name, space: target.name };
}

export function moveTabNotifying(req) {
  return moveTab(req).catch(e => notify({ title: "Couldn't move the tab", body: String(e?.message ?? e), level: "error" }));
}
