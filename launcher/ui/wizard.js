// Setting up an account, a step at a time: where it plays, its sign-in, the game's files, DAT
// overlays, then everything to check before saving. Adding an account starts at the first step;
// changing one opens at the summary with every step a click away. Loaded after main.js, whose
// state (cfg, selected, installs...) and helpers (save, pick, openSheet...) it uses.
//
// Editing works on `draft`, a copy of the account; nothing is saved until the last step's Save.
// Moving the account among the cards, deleting it and installing its client act at once, as on home.

const wizard = $("#sheet-wizard");
const WZ_STEPS = [
  ["server", "Server"],
  ["game", "Game files"],
  ["signin", "Sign-in"],
  ["mods", "Overlays"],
  ["summary", "Summary"],
];
let draft = null; // the account being set up, a copy
let draftIsNew = false;
let editTab = null; // the provider's kind, lsb, or a preset (phoenix, cexi): kind lsb with that profile
let wzStep = 0;
let wzSeen = 0; // the furthest step reached: the step list jumps up to it (to any step when editing)
let wzGameMode = "locate"; // the game step's choice: install | locate

const tabOf = (a) => (a.kind === "lsb" && preset(a.profile) ? a.profile : a.kind);
const kindLabel = (tab) =>
  tab === PROV.kind ? PROV.label : ({ phoenix: "Phoenix XI", cexi: "CatsEyeXI", lsb: "A private server" })[tab];
const provTab = () => !!PROV.kind && editTab === PROV.kind;

// The provider's fields join the steps once, from its templates (docs/provider.md).
let wzMounted = false;
async function mountProvider() {
  if (wzMounted) return;
  await PROV.ready;
  wzMounted = true;
  const put = (id, into, first) => {
    const t = document.getElementById(id);
    if (t) $(into)[first ? "prepend" : "append"](t.content.cloneNode(true));
  };
  put("xi-wizard-kind", "#wz-kinds", true); // the provider's kind leads the list
  put("xi-wizard-server", "#wz-prov-server");
  put("xi-wizard-signin", "#wz-prov-signin");
  wizard.querySelectorAll("#wz-kinds .wz-choice").forEach(bindKind);
  wizard.querySelectorAll(".wz-hint").forEach(bindHint);
}

function openEdit(id) {
  draftIsNew = id == null;
  draft = draftIsNew
    ? {
        id: newId(), name: "", kind: PROV.kind || "lsb", profile: "none", game_path: "", dats: [], overlays_off: [], login: "",
        server: "127.0.0.1", second_password_saved: false, save_password: true, password_saved: false,
        otp_required: false, color: COLORS[cfg.accounts.length % COLORS.length][1], portrait: DEFAULT_PORTRAIT,
        wallpaper: 0, wallpaper_image: "", auth_port: 0, data_port: 0, view_port: 0, profile_port: 0,
        ...(PROV.hooks.newAccount?.() ?? {}),
      }
    : structuredClone(cfg.accounts.find((a) => a.id === id));
  draft.profile ??= "none";
  draft.overlays_off ??= [];
  editTab = draftIsNew ? null : tabOf(draft);
  const f = wizard.elements;
  $("#wz-title").textContent = draftIsNew ? "Add an account" : `Change “${label(draft)}”`;
  f.name.value = draft.name;
  f.server.value = draft.kind === "lsb" ? draft.server : "";
  f.login_lsb.value = draft.kind === "lsb" ? draft.login : "";
  f.password_lsb.value = "";
  f.password_lsb.placeholder = draft.password_saved ? "saved (type to change)" : "";
  f.otp_lsb.checked = draft.otp_required;
  if (isProv(draft)) PROV.hooks.wizardFill?.(draft, f);
  f.save_password.checked = draft.save_password;
  for (const k of ["auth_port", "data_port", "view_port", "profile_port"]) f[k].value = draft[k] || "";
  wizard.querySelector("details[data-for='lsb']").open = ["auth_port", "data_port", "view_port", "profile_port"].some((k) => draft[k]);
  wizard.querySelectorAll(".wz-hint-text").forEach((h) => (h.hidden = true));
  $("#keychain-note").textContent = IS_MAC
    ? "They're kept in your Mac's Keychain."
    : /Windows/.test(navigator.userAgent)
      ? "They're kept in Windows Credential Manager."
      : "They're kept in a file only you can read (~/.config).";
  wzGameMode = draftIsNew ? "locate" : draft.game_path ? "locate" : "install";
  wzSeen = draftIsNew ? 0 : WZ_STEPS.length - 1;
  showKind();
  gamesListed = null;
  wzGo(draftIsNew ? 0 : WZ_STEPS.length - 1);
  openSheet("wizard");
}

// --- moving between the steps ----------------------------------------------------------------------
function wzGo(i) {
  // The step slides in from the side it is on.
  wizard.querySelector(".wz-body").dataset.dir = i < wzStep ? "back" : "fwd";
  wzStep = i;
  wzSeen = Math.max(wzSeen, i);
  const name = WZ_STEPS[i][0];
  wizard.querySelectorAll(".wz-step").forEach((s) => (s.hidden = s.dataset.step !== name));
  const nav = $("#wz-steps");
  nav.innerHTML = "";
  WZ_STEPS.forEach(([, title], j) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "wz-dot" + (j === i ? " on" : "") + (j < i || (!draftIsNew && j !== i) ? " done" : "");
    b.innerHTML = '<span class="n"></span><span class="t"></span>';
    b.querySelector(".n").textContent = j + 1;
    b.querySelector(".t").textContent = title;
    b.disabled = j > wzSeen;
    b.addEventListener("click", () => wzJump(j));
    nav.append(b);
  });
  $("#wz-back").hidden = i === 0;
  $("#wz-next").textContent = i === WZ_STEPS.length - 1 ? (draftIsNew ? "Add account" : "Save") : "Next";
  $("#edit-delete").hidden = draftIsNew || name !== "summary";
  if (name === "game") renderGameStep();
  if (name === "mods") renderDats();
  if (name === "summary") renderSummary();
  wizard.querySelector(".wz-body").scrollTop = 0;
}
// a step further on is reached only through the ones before it, each checked on the way
function wzJump(j) {
  for (let k = Math.min(wzStep, j); k < j; k++) {
    const problem = wzCheck(k);
    if (problem) {
      if (k !== wzStep) wzGo(k);
      return wzSay(problem);
    }
  }
  wzGo(j);
}
function wzSay(text) {
  toast(text, { kind: "error", key: "wizard" });
  replay($("#wz-next"), "shake");
}
// what stops step i, or "" when it can be left
function wzCheck(i) {
  const f = wizard.elements;
  const step = WZ_STEPS[i][0];
  if (step === "server") {
    if (!editTab) return "Choose where you play.";
    if (!provTab() && !f.server.value.trim()) return "Enter the server's address.";
  }
  if (provTab()) {
    const problem = PROV.hooks.wizardCheck?.(step, f);
    if (problem) return problem;
  } else if (step === "signin" && !f.login_lsb.value.trim()) {
    return "Enter your username.";
  }
  if (step === "game" && !draft.game_path) return "Choose the game's files, or install them.";
  if (step === "mods" && preset(editTab) && !draft.dats.length)
    return `${preset(editTab).name} needs its DATs folder${preset(editTab).dats ? ` (${preset(editTab).dats})` : ""}. Add it with "Add a folder…".`;
  return "";
}
$("#wz-back").addEventListener("click", () => wzGo(Math.max(0, wzStep - 1)));
$("#wz-cancel").addEventListener("click", closeSheet);
wizard.addEventListener("submit", (e) => {
  e.preventDefault();
  const problem = wzCheck(wzStep);
  if (problem) return wzSay(problem);
  if (wzStep < WZ_STEPS.length - 1) wzGo(wzStep + 1);
  else wzSave();
});

// --- step 1: where it plays ------------------------------------------------------------------------
function showKind() {
  wizard.querySelectorAll("#wz-kinds .wz-choice").forEach((b) => b.classList.toggle("on", b.dataset.kind === editTab));
  wizard.querySelectorAll("[data-for]").forEach((e) => (e.hidden = !editTab || !e.dataset.for.split(" ").includes(editTab)));
  PROV.hooks.wizardShow?.(editTab, wizard.elements);
}
function bindKind(b) {
  b.addEventListener("click", () => {
    const was = editTab;
    editTab = b.dataset.kind;
    // a server the launcher knows comes filled in; another private server starts empty
    const server = wizard.elements.server;
    const known = !server.value.trim() || Object.values(PRESETS).some((p) => p.server === server.value.trim());
    if (preset(editTab) && known) server.value = preset(editTab).server;
    else if (editTab === "lsb" && known) server.value = "";
    // a new account takes the game files and overlays of the newest account playing the same way
    if (draftIsNew && was !== editTab) {
      const like = cfg.accounts.filter((a) => tabOf(a) === editTab).at(-1);
      draft.game_path = like?.game_path ?? "";
      draft.dats = [...(like?.dats ?? [])];
      draft.overlays_off = [...(like?.overlays_off ?? [])];
    }
    showKind();
    if (editTab === "lsb") server.focus();
  });
}
wizard.querySelectorAll("#wz-kinds .wz-choice").forEach(bindKind);
// "What's this?": the longer story, under the line it explains
function bindHint(b) {
  b.addEventListener("click", () => {
    const t = $("#hint-" + b.dataset.hint);
    t.hidden = !t.hidden;
    b.textContent = t.hidden ? "What's this?" : "Hide";
  });
}
wizard.querySelectorAll(".wz-hint").forEach(bindHint);

// --- step 3: the game's files ----------------------------------------------------------------------
// Installs the launcher knows: other accounts' folders, the fixed places installs usually are
// (known_games), and, once per opening, a search of the home folder and drives (find_games).
let gamesListed = null; // [path]
let gamesSearched = false;
const say = (el, dot, text) => {
  el.querySelector(".dot").className = "dot " + dot;
  el.querySelector("span:last-child").textContent = text;
};
function installLine(info) {
  if (!info) return ["dot", "Checking…"];
  if (!info.found) return ["dot-bad", "No game here (FFXiMain.dll is missing)"];
  if (info.supported) return ["dot-ok", `Version ${info.version} · ready to play`];
  return ["dot-warn", `Version ${info.version} · not playable with the launcher yet`];
}
async function renderGameStep() {
  wizard.querySelectorAll("[data-game]").forEach((b) => b.classList.toggle("on", b.dataset.game === wzGameMode));
  wizard.querySelectorAll("[data-for-game]").forEach((e) => (e.hidden = e.dataset.forGame !== wzGameMode));
  const state = $("#wz-game-state");
  state.className = "wz-state";
  state.textContent = draft.game_path ? `Using: ${draft.game_path}` : "";
  if (wzGameMode === "install") {
    const defs = await invoke("game_files_defaults");
    $("#wz-install-size").textContent = `Download the game from Square Enix (${(defs.download_bytes / 1e9).toFixed(1)} GB, about 15 GB once installed) and set it up.`;
    $("#wz-install-where").textContent = `It goes in ${defs.game}. This takes a while; the launcher shows how far it has got.`;
    return;
  }
  if (!gamesListed) {
    gamesListed = [];
    const add = (p) => p && !gamesListed.includes(p) && gamesListed.push(p);
    add(draft.game_path);
    for (const a of cfg.accounts) add(a.game_path);
    for (const p of await invoke("known_games").catch(() => [])) add(p);
    if (!gamesSearched) {
      gamesSearched = true;
      $("#wz-searching").textContent = "Looking for more…";
      invoke("find_games")
        .catch(() => [])
        .then((found) => {
          $("#wz-searching").textContent = "";
          for (const p of found) add(p);
          if (WZ_STEPS[wzStep][0] === "game") renderGameList();
        });
    }
  }
  renderGameList();
}
function renderGameList() {
  const box = $("#wz-games");
  box.innerHTML = "";
  if (!gamesListed.length) box.innerHTML = '<p class="wz-help">No game found yet. Use Browse… to pick its folder.</p>';
  for (const path of gamesListed) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "wz-game" + (path === draft.game_path ? " on" : "");
    b.innerHTML = '<span class="wz-path mono"><span></span></span><span class="found"><span class="dot"></span><span></span></span>';
    b.querySelector(".wz-path span").textContent = path;
    b.title = path;
    const [dot, text] = installLine(installs[path]);
    say(b.querySelector(".found"), dot, text);
    b.addEventListener("click", () => chooseGame(path));
    box.append(b);
    if (!installs[path])
      invoke("install_info", { gamePath: path }).then((info) => {
        installs[path] = info;
        say(b.querySelector(".found"), ...installLine(info));
      });
  }
}
function chooseGame(path) {
  draft.game_path = path;
  if (!gamesListed.includes(path)) gamesListed.unshift(path);
  renderGameStep();
}
wizard.querySelectorAll("[data-game]").forEach((b) =>
  b.addEventListener("click", () => {
    wzGameMode = b.dataset.game;
    renderGameStep();
  })
);
$("#wz-browse").addEventListener("click", async () => {
  const path = await pickFolder();
  if (!path) return;
  delete installs[path];
  chooseGame(path);
});
// Installing the game's own files (gamefiles.rs): from Square Enix's installer set in a folder the
// player picks, or downloaded from Square Enix first. The setup steps aside meanwhile and comes back
// with the new folder chosen.
async function installGameFiles(from) {
  const d = draft;
  const was = phase;
  let failed = "";
  $("#sheet").hidden = true;
  setError("");
  busy("Installing FINAL FANTASY XI", "");
  allowCancel(true);
  try {
    const got = await invoke("install_game", { from });
    d.game_path = got.game;
    delete installs[d.game_path];
    if (got.update_error) failed = `Installed, but not updated yet (signing in updates it): ${got.update_error}`;
  } catch (err) {
    failed = String(err);
  }
  const stopped = failed === "Stopped.";
  if (stopped) failed = "";
  phase = was;
  render();
  if (draft !== d) return;
  openSheet("wizard");
  wzGameMode = d.game_path ? "locate" : "install";
  gamesListed = null;
  wzGo(wzStep);
  if (failed) toast(failed, { kind: "error", key: "wizard" });
  if (stopped) toast("Install cancelled. The files were removed.", { key: "wizard" });
}
$("#wz-download").addEventListener("click", () => installGameFiles(null));
$("#wz-from-installer").addEventListener("click", async () => {
  const dir = await pickFolder();
  if (dir) installGameFiles(dir);
});

// --- step 4: DAT overlays --------------------------------------------------------------------------
function renderDats() {
  const d = draft;
  const need = $("#wz-dats-need");
  need.hidden = !(preset(editTab) && !d.dats.length);
  if (!need.hidden) need.textContent = `${preset(editTab).name} needs its DATs folder${preset(editTab).dats ? `: ${preset(editTab).dats}` : ""}.`;
  const list = $("#wz-dats");
  list.innerHTML = d.dats.length ? "" : '<p class="wz-help">None. The game uses its own files, which is fine for most servers.</p>';
  d.dats.forEach((dir, i) => {
    const row = document.createElement("div");
    row.className = "wz-dat";
    row.innerHTML = '<span class="n"></span><span class="wz-path mono"><span></span></span><button type="button" class="link up" title="Move up (wins over the ones below)">↑</button><button type="button" class="link dim">Remove</button>';
    row.querySelector(".n").textContent = i + 1;
    row.querySelector(".wz-path span").textContent = dir;
    row.title = dir;
    const up = row.querySelector(".up");
    up.disabled = i === 0;
    up.addEventListener("click", () => {
      [d.dats[i - 1], d.dats[i]] = [d.dats[i], d.dats[i - 1]];
      renderDats();
    });
    row.querySelector(".dim").addEventListener("click", () => {
      d.dats.splice(i, 1);
      d.overlays_off = d.overlays_off.filter((p) => d.dats.some((k) => p.startsWith(k)));
      renderDats();
    });
    list.append(row);
  });
}
$("#wz-add-dats").addEventListener("click", async () => {
  const path = await pickFolder();
  if (!path || draft.dats.includes(path)) return;
  draft.dats.push(path);
  renderDats();
});

// --- step 5: the summary ---------------------------------------------------------------------------
// what the steps will save, without saving it: the draft with the form's values in it
function wzValues() {
  const f = wizard.elements;
  const common = {
    profile: preset(editTab) ? editTab : "none",
    name: f.name.value.trim(),
    save_password: f.save_password.checked,
  };
  if (provTab()) {
    // the provider's: kind, login, one-time password flag and its own fields
    return { ...common, kind: PROV.kind, server: draft.server, auth_port: draft.auth_port, data_port: draft.data_port, view_port: draft.view_port, profile_port: draft.profile_port, ...PROV.hooks.wizardValues?.(f, draft) };
  }
  return {
    ...common,
    kind: "lsb",
    login: f.login_lsb.value.trim(),
    server: f.server.value.trim(),
    otp_required: f.otp_lsb.checked,
    auth_port: parseInt(f.auth_port.value, 10) || 0,
    data_port: parseInt(f.data_port.value, 10) || 0,
    view_port: parseInt(f.view_port.value, 10) || 0,
    profile_port: parseInt(f.profile_port.value, 10) || 0,
  };
}
function renderSummary() {
  const v = wzValues();
  const f = wizard.elements;
  $("#wz-summary-title").textContent = draftIsNew ? "Ready to go" : "Your account";
  const typed = provTab() ? !!PROV.hooks.wizardTyped?.(f) : f.password_lsb.value !== "";
  const pw = typed
    ? v.save_password ? "Will be remembered" : "Used until you quit, not remembered"
    : draft.password_saved ? "Remembered" : "Asked for when you sign in";
  const ports = ["auth_port", "data_port", "view_port", "profile_port"].filter((k) => v[k]).map((k) => v[k]);
  const prov = provTab() ? PROV.hooks.wizardSummary?.(v) ?? {} : {};
  const where = provTab() ? prov.where ?? PROV.label : v.server + (ports.length ? ` (ports ${ports.join(", ")})` : "");
  const info = installs[draft.game_path];
  const rows = [
    ["server", "Plays on", kindLabel(editTab)],
    ["server", "Connects to", where],
    ["game", "Game files", draft.game_path ? draft.game_path + (info?.found ? ` · version ${info.version}` : "") : "—"],
    ["signin", provTab() ? prov.loginLabel ?? "Login" : "Username", v.login + (prov.loginExtra ?? "")],
    ["signin", "Password", pw + (v.otp_required ? " · asks for a one-time code" : "")],
    ["signin", "Name on the card", v.name || `${v.login || "—"} (none set)`],
    ["mods", "DAT overlays", draft.dats.length ? draft.dats.join(", ") : "None"],
  ];
  const dl = $("#wz-summary");
  dl.innerHTML = "";
  for (const [step, k, val] of rows) {
    const row = document.createElement("div");
    row.innerHTML = '<dt></dt><dd><span class="v"></span><button type="button" class="link">Change</button></dd>';
    row.querySelector("dt").textContent = k;
    row.querySelector(".v").textContent = val;
    row.querySelector("button").addEventListener("click", () => wzGo(WZ_STEPS.findIndex(([s]) => s === step)));
    dl.append(row);
  }
  $("#wz-account-tools").hidden = draftIsNew;
  if (!draftIsNew) {
    renderEditOrder();
    renderClient();
  }
}
// the client (host64, made for this account's game), which the launcher carries
async function renderClient() {
  const d = draft;
  const client = $("#client-found");
  const path = d.game_path;
  if (!path) return say(client, "dot-bad", "Choose the game's files first.");
  if (cfg.host_program) return say(client, "dot-ok", "Your own (Settings › Advanced)");
  say(client, "dot", "Checking…");
  const st = await invoke("client_status", { gamePath: path }).catch(() => null);
  if (draft !== d || d.game_path !== path || !st) return;
  runtimes[path] = st;
  if (!st.install_build) say(client, "dot-warn", "This version of the game can't be played with the launcher yet.");
  else if (st.has_host) say(client, "dot-ok", `Ready (${st.runtime || "?"})`);
  else say(client, "dot-warn", "This launcher has no game for this version: update the launcher.");
}
// the account's place among the cards, moved at once (not with Save)
function renderEditOrder() {
  const i = cfg.accounts.findIndex((a) => a.id === draft?.id);
  $("#edit-order").hidden = cfg.accounts.length < 2;
  $("#edit-earlier").disabled = i <= 0;
  $("#edit-later").disabled = i < 0 || i >= cfg.accounts.length - 1;
  $("#edit-place").textContent = i < 0 ? "" : `${i + 1} of ${cfg.accounts.length}`;
}
$("#edit-earlier").addEventListener("click", async () => {
  await moveAccount(draft.id, -1);
  renderEditOrder();
});
$("#edit-later").addEventListener("click", async () => {
  await moveAccount(draft.id, 1);
  renderEditOrder();
});
$("#edit-delete").addEventListener("click", () => deleteAccount(draft.id));

// Saving: the account, then its passwords (the keychain, or this run only).
async function wzSave() {
  for (let k = 0; k < WZ_STEPS.length - 1; k++) {
    const problem = wzCheck(k);
    if (problem) {
      wzGo(k);
      return wzSay(problem);
    }
  }
  const f = wizard.elements;
  Object.assign(draft, wzValues());
  const typedPw = isProv(draft) ? PROV.hooks.wizardPasswords?.(f) ?? {} : { password: f.password_lsb.value };
  const password = typedPw.password || "";
  const secondPassword = typedPw.second_password || "";
  const i = cfg.accounts.findIndex((a) => a.id === draft.id);
  if (i >= 0) cfg.accounts[i] = draft;
  else cfg.accounts.push(draft);
  await save();
  let keychainError = "";
  if (draft.save_password && (password || secondPassword)) {
    try {
      const saved = await invoke("set_passwords", { accountId: draft.id, password, secondPassword });
      draft.password_saved = saved.password;
      draft.second_password_saved = saved.second_password;
      await save();
    } catch (err) {
      // kept for this run instead, so Sign in still works
      keychainError = "The passwords were not saved: " + err;
      pending[draft.id] = { password: password || pending[draft.id]?.password, second_password: secondPassword || pending[draft.id]?.second_password };
    }
  } else if (password || secondPassword) {
    pending[draft.id] = { password: password || pending[draft.id]?.password, second_password: secondPassword || pending[draft.id]?.second_password };
  }
  closeSheet();
  await pick(draft.id);
  toast(`${label(draft)} ${i >= 0 ? "saved" : "added"}.`, { kind: "ok" });
  if (keychainError) setError(keychainError);
}
mountProvider();
