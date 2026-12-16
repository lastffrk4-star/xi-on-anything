// The launcher on a phone (mobile.html). The same Rust commands and launcher.json as the desktop
// window (main.js), laid out for a phone:
//
//   Play      the account (tap to switch), whether its game is ready, and Play
//   Game      getting FINAL FANTASY XI from Square Enix (or installer files, or an install already
//             on the phone), where it is, and what this app will do with it
//   Addons    the account's addons on or off, and the catalogue to add from
//   Settings  accounts, the game's own settings that mean something on a phone, and about
//
// Sheets rise from the bottom for anything that asks something (an account, a password). On
// Android the game is an activity of this app (game.rs launch_android): Play hands it the account,
// and it makes its own code from the install the first time (BuildActivity).
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const gb = (n) => (n / 1e9).toFixed(1) + " GB";
const size = (n) => (n >= 1e9 ? gb(n) : Math.max(1, Math.round(n / 1e6)) + " MB");

// an account's colour when it has no portrait: the desktop window's (main.js COLORS)
// The launcher's art (wallpapers/ and portraits/, art.rs), served as art:// - http://art.localhost/ in
// Android's WebView, as on Windows
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const ART = /Android|Windows/.test(navigator.userAgent) ? "http://art.localhost/" : "art://localhost/";
const DEFAULT_WALL = "Default.jpeg";
const DEFAULT_PORTRAIT = "hnf000_0.png"; // a new account's default face
const SERVER_WALLS = { cexi: "CatsEyeXI.jpeg" }; // a known server's own, when the account picks none
const defaultWall = (a) => SERVER_WALLS[a?.profile] ?? DEFAULT_WALL;
const wallUrl = (file) => `${ART}wallpapers/${encodeURIComponent(file || DEFAULT_WALL)}`;
// The phone's own cut of a wallpaper, for the way the screen is turned: wallpapers/portrait/ and
// wallpapers/landscape/ hold the pictures redrawn to a phone's shape (the same name, as .jpg). Under it
// the 4:3 original, which shows where there is no such cut.
const portraitQuery = matchMedia("(orientation: portrait)");
function wallBackground(file) {
  const name = file || DEFAULT_WALL;
  const cut = `${ART}wallpapers/${portraitQuery.matches ? "portrait" : "landscape"}/${encodeURIComponent(name.replace(/\.[^.]+$/, ".jpg"))}`;
  return `url("${cut}"), url("${wallUrl(name)}")`;
}
portraitQuery.addEventListener("change", () => render());
const faceUrl = (file) => `${ART}portraits/faces/${encodeURIComponent(file)}`;
// The wallpapers' series, by file name (main.js WALL_SERIES); anything else is "Other".
const WALL_SERIES = [
  ["FINAL FANTASY THE SPIRITS WITHIN", "The Spirits Within"], ["FINAL FANTASY XI", "FINAL FANTASY XI"],
  ["FINAL FANTASY X", "FINAL FANTASY X"], ["Chocobo", "Chocobo"], ["Natsumi", "Natsumi"], ["CatsEyeXI", "CatsEyeXI"],
];
function wallInfo(file) {
  const m = file.match(/^(.*?)(?:\.(\d+))?\.(jpe?g|png)$/i);
  const full = m[1].replace(/_/g, " ");
  const [prefix, series] = WALL_SERIES.find(([p]) => full === p || full.startsWith(p + " ")) || ["", "Other"];
  let name = full.slice(prefix.length).trim();
  if (/^\d+$/.test(name)) name = `${series} ${Number(name)}`;
  name = name.replace(/[A-Za-z]+/g, (w) => (w.length > 2 && w === w.toUpperCase() ? w[0] + w.slice(1).toLowerCase() : w));
  if (name.length && name === name.toLowerCase()) name = name[0].toUpperCase() + name.slice(1);
  return { file, series, name: name.replace(/([a-z])([A-Z])/g, "$1 $2") || series, order: m[2] ? Number(m[2]) : 0 };
}
let walls = [wallInfo(DEFAULT_WALL)];
let portraitGroups = []; // [{ title, faces: [{ file, name, credit }] }] (art.rs portrait_groups)

const COLORS = ["#d9b86a", "#8fc3e8", "#9ad19a", "#e8a0c0", "#c9a77c", "#f0c070", "#90a8d0", "#b0a0e0", "#c07a6a", "#7ab0c0", "#90a070", "#a07090"];

let cfg = null; // launcher.json (config.rs LauncherConfig)
let selected = null; // the account's id
let gameDefs = null; // game_files_defaults: where an install from Square Enix goes, and its size
let about = null; // get_defaults
const installs = {}; // game folder -> install_info
const pending = {}; // account id -> { password, second_password } typed this run, not remembered
let tab = "play";
let gameJob = null; // an install under way: { progress } (game-files-progress)
let addonCat = null; // addons_catalog for the selected account

// --- accounts -----------------------------------------------------------------------------------------
const account = () => cfg?.accounts.find((a) => a.id === selected) ?? null;
const label = (a) => a.name || a.login || "New account";
const initial = (a) => (label(a).trim()[0] || "?").toUpperCase();
const color = (a) => a.color || COLORS[Math.max(0, cfg.accounts.indexOf(a)) % COLORS.length];
const kindName = (a) => (isProv(a) ? hook("kindName", a, PROV.label) : a.profile === "cexi" ? "CatsEyeXI" : a.profile === "phoenix" ? "Phoenix XI" : "Private server");
const sub = (a) => (isProv(a) ? hook("sub", a, a.login || "") : `${a.login || "?"} @ ${a.server || "?"}`);
// the install an account plays: its own folder, else the one this app installs into
const gamePath = (a) => (a && a.game_path) || gameDefs?.game || "";
const newId = () => "acct-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

async function save() {
  await invoke("save_config", { cfg });
}

async function refreshInstall(path) {
  if (!path) return null;
  installs[path] = await invoke("install_info", { gamePath: path }).catch(() => ({ found: false }));
  return installs[path];
}

// An account's portrait on a 2:3 element: its face, else its initial on its colour.
function paintPortrait(el, a) {
  el.style.background = a.portrait ? `#0d1117 url("${faceUrl(a.portrait)}") center / cover no-repeat` : color(a);
  el.textContent = a.portrait ? "" : initial(a);
}

// --- tabs -----------------------------------------------------------------------------------------------
const TAB_TITLES = { play: "Play", game: "Installs", addons: "Addons", settings: "Settings" };
function showTab(name) {
  tab = name;
  document.body.dataset.tab = name;
  for (const t of ["play", "game", "addons", "settings"]) $("#tab-" + t).hidden = t !== name;
  const shown = $("#tab-" + name);
  shown.classList.remove("enter");
  void shown.offsetWidth;
  shown.classList.add("enter");
  document.querySelectorAll("#tabbar button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  const label = $("#panel-label");
  label.textContent = TAB_TITLES[name];
  label.classList.remove("swap");
  void label.offsetWidth;
  label.classList.add("swap");
  render();
  if (name === "addons" && !addonCat) loadAddons(false);
}
document.querySelectorAll("#tabbar button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

// The wallpaper, the new one fading in over the old (an account picked, the phone turned)
function setWall(url) {
  const walls = document.querySelectorAll(".wall");
  const top = walls[walls.length - 1];
  if (top.dataset.was === url) return;
  if (!top.dataset.was) {
    top.style.backgroundImage = url;
    top.dataset.was = url;
    return;
  }
  const next = document.createElement("div");
  next.className = "wall incoming";
  next.style.backgroundImage = url;
  next.dataset.was = url;
  top.after(next);
  next.addEventListener("animationend", (e) => e.animationName === "wallin" && walls.forEach((w) => w.remove()));
}

function render() {
  if (!cfg) return;
  const a = account();
  const wall = wallBackground(a && (a.wallpaper_image || defaultWall(a)));
  setWall(wall);
  document.body.dataset.tab = tab;
  if (tab === "play") renderPlay();
  if (tab === "game") renderGame();
  if (tab === "addons") renderAddons();
  if (tab === "settings") renderSettings();
}

// --- Play -----------------------------------------------------------------------------------------------
function renderPlay() {
  const list = $("#play-accounts");
  list.innerHTML = "";
  notify("render", account());
  const a = account();
  const info = a && installs[gamePath(a)];
  // what keeps the chosen account from playing, said once above the list
  $("#play-line").textContent = !a ? "" : gameJob ? "Installing the game: see the Game tab." : info?.found && !info.supported ? `This install is ${info.version || "?"}; a newer app may play it.` : "";
  cfg.accounts.forEach((x, i) => {
    const li = document.createElement("li");
    li.className = "acct";
    li.innerHTML = `
      <div class="swipe-l"><button data-mv="-1" aria-label="Move up"${i === 0 ? " disabled" : ""}><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 15l7-7 7 7"/></svg></button><button data-mv="1" aria-label="Move down"${i === cfg.accounts.length - 1 ? " disabled" : ""}><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9l7 7 7-7"/></svg></button></div>
      <div class="swipe-r"><button data-edit>Edit</button><button class="danger" data-del>Delete</button></div>
      <button class="grow row"><span class="portrait" data-face="${esc(x.id)}"></span><span class="grow"><span class="title">${esc(label(x))}</span><span class="sub">${esc(kindName(x))}</span></span></button>`;
    paintPortrait($(".portrait", li), x);
    const row = $(".row", li);
    row.addEventListener("click", () => (swipeOpen ? closeSwipe() : playAccount(x.id)));
    swipeable(li, row);
    $("[data-edit]", li).addEventListener("click", () => { closeSwipe(); openEditor(x.id); });
    $("[data-del]", li).addEventListener("click", () => { closeSwipe(); deleteAccount(x); });
    li.querySelectorAll("[data-mv]").forEach((b) => b.addEventListener("click", () => moveAccount(i, +b.dataset.mv)));
    list.append(li);
  });
  const add = document.createElement("li");
  add.innerHTML = `<button class="grow" data-act="add"><span class="title">${cfg.accounts.length ? "Add account" : "Add an account"}</span><span class="sub">${esc(PROV.kind ? `${PROV.label} or a private server` : "A private server")}</span></button>`;
  $("button", add).addEventListener("click", () => openEditor(null));
  list.append(add);
}

// Swipe an account row left for Edit and Delete, right for Up and Down.
const SWIPE_W = 168;
let swipeOpen = null;
function closeSwipe() {
  if (swipeOpen) {
    swipeOpen.style.transform = "";
    swipeOpen.parentElement.classList.remove("sw-l", "sw-r");
  }
  swipeOpen = null;
}
function swipeable(li, row) {
  let x0 = 0, y0 = 0, base = 0, dx = 0, mode = "";
  row.addEventListener("pointerdown", (e) => {
    if (swipeOpen && swipeOpen !== row) closeSwipe();
    x0 = e.clientX; y0 = e.clientY; dx = 0; mode = "";
    base = swipeOpen === row ? Number(row.dataset.x) : 0;
  });
  row.addEventListener("pointermove", (e) => {
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (!mode && Math.hypot(mx, my) > 8) {
      mode = Math.abs(mx) > Math.abs(my) ? "x" : "y";
      if (mode === "x") row.setPointerCapture(e.pointerId);
    }
    if (mode !== "x") return;
    dx = Math.max(-SWIPE_W, Math.min(SWIPE_W, base + mx));
    row.style.transition = "none";
    row.style.transform = `translateX(${dx}px)`;
    li.classList.toggle("sw-l", dx > 0);
    li.classList.toggle("sw-r", dx < 0);
  });
  const end = () => {
    row.style.transition = "";
    if (mode !== "x") return;
    const to = dx < -SWIPE_W / 3 ? -SWIPE_W : dx > SWIPE_W / 3 ? SWIPE_W : 0;
    row.dataset.x = to;
    row.style.transform = to ? `translateX(${to}px)` : "";
    swipeOpen = to ? row : null;
    if (!to) li.classList.remove("sw-l", "sw-r");
    row.dataset.moved = "1";
    setTimeout(() => delete row.dataset.moved, 0);
  };
  row.addEventListener("pointerup", end);
  row.addEventListener("pointercancel", end);
  row.addEventListener("click", (e) => { if (row.dataset.moved) e.stopImmediatePropagation(); }, true);
}

async function moveAccount(i, by) {
  const j = i + by;
  if (j < 0 || j >= cfg.accounts.length) return;
  [cfg.accounts[i], cfg.accounts[j]] = [cfg.accounts[j], cfg.accounts[i]];
  swipeOpen = null;
  await save();
  renderPlay();
}

async function deleteAccount(a) {
  if (!(await ask(`Delete ${label(a)}? Its remembered password goes too.`, "Delete"))) return;
  await invoke("forget_password", { accountId: a.id }).catch(() => {});
  cfg.accounts = cfg.accounts.filter((x) => x.id !== a.id);
  delete pending[a.id];
  if (selected === a.id) selected = cfg.accounts[0]?.id ?? null;
  cfg.last_account = selected ?? "";
  await save();
  render();
}

// a tap on an account signs in to it: the game must be ready first, else an error says why
async function playAccount(id) {
  if (id !== selected) {
    selected = id;
    cfg.last_account = id;
    addonCat = null;
    await save();
    await refreshInstall(gamePath(account()));
    render();
  }
  const a = account();
  const info = installs[gamePath(a)];
  if (gameJob) return oops("The game is still installing. See the Game tab.");
  if (!info?.found) return oops(`${label(a)} has no game install. Go to the Game tab to add one.`);
  if (!info.supported) return oops(`${label(a)}'s install is ${info.version || "an unknown version"}, which this app can't play. Go to the Game tab to change it.`);
  play(a);
}

async function pickAccount(id) {
  selected = id;
  cfg.last_account = id;
  addonCat = null;
  await save();
  closeSheet();
  await refreshInstall(gamePath(account()));
  render();
}

// An account's look: its portrait (the face sets, or its initial) and the
// wallpaper behind it, as the desktop window's Settings has them. The provider's accounts' portraits go
// to the provider too (portraitChanged), as there.
function openLook(a, which = "portrait") {
  const body = openSheet(`
    <div class="sheet-head"><h1>${esc(label(a))}</h1><button class="chip" data-act="done">Done</button></div>
    <div class="segmented"><button data-look="portrait">Portrait</button><button data-look="wallpaper">Wallpaper</button></div>
    <div id="look-body"></div>`);
  $('[data-act="done"]', body).addEventListener("click", closeSheet);
  body.querySelectorAll("[data-look]").forEach((b) => b.addEventListener("click", () => openLook(a, b.dataset.look)));
  body.querySelectorAll("[data-look]").forEach((b) => b.classList.toggle("on", b.dataset.look === which));
  const box = $("#look-body", body);
  const choose = async (el, apply) => {
    apply();
    box.querySelectorAll(".pick.on").forEach((c) => c.classList.remove("on"));
    el.classList.add("on");
    await save();
    render();
    if (which === "portrait") notify("portraitChanged", a);
  };
  const pick = (cls, on, paint, title, apply) => {
    const b = document.createElement("button");
    b.className = `pick ${cls}` + (on ? " on" : "");
    b.title = title;
    paint(b);
    b.addEventListener("click", () => choose(b, apply));
    return b;
  };
  if (which === "portrait") {
    const groups = [{ title: "Initials", faces: [] }, ...portraitGroups];
    const chips = document.createElement("div");
    chips.className = "chips";
    const grid = document.createElement("div");
    grid.className = "picks faces";
    let shown = portraitGroups.find((g) => g.faces.some((f) => f.file === a.portrait))?.title ?? "Initials";
    const fill = () => {
      chips.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c.textContent === shown));
      grid.innerHTML = "";
      if (shown === "Initials")
        for (const c of COLORS)
          grid.append(pick("face", !a.portrait && color(a) === c, (el) => paintPortrait(el, { ...a, portrait: "", color: c }), "Initial",
            () => ((a.portrait = ""), (a.color = c))));
      else
        for (const f of groups.find((g) => g.title === shown).faces)
          grid.append(pick("face", a.portrait === f.file, (el) => (el.style.backgroundImage = `url("${faceUrl(f.file)}")`), f.name,
            () => (a.portrait = f.file)));
    };
    for (const g of groups) {
      const c = document.createElement("button");
      c.className = "chip";
      c.textContent = g.title;
      c.addEventListener("click", () => ((shown = g.title), fill()));
      chips.append(c);
    }
    box.append(chips, grid);
    fill();
    chips.querySelector(".chip.on")?.scrollIntoView({ inline: "center", block: "nearest" });
  } else {
    const current = a.wallpaper_image || defaultWall(a);
    for (const series of [...new Set(walls.map((w) => w.series))]) {
      const h = document.createElement("h2");
      h.textContent = series;
      const grid = document.createElement("div");
      grid.className = "picks walls";
      for (const w of walls.filter((w) => w.series === series))
        grid.append(pick("wallpaper", w.file === current, (el) => (el.style.backgroundImage = `url("${wallUrl(w.file)}")`), w.name,
          () => (a.wallpaper_image = w.file === defaultWall(a) ? "" : w.file)));
      box.append(h, grid);
    }
  }
}
const oops = (text) => toast(text, { kind: "error" });

// Errors show as a toast (toast.js). "" takes it away again, as a new try starts.
function setError(text) {
  if (text) invoke("ui_log", { line: "error: " + text }).catch(() => {});
  if (text) toast(text, { kind: "error", key: "play" });
  else toast.dismiss("play");
}

// Play: a private server's account needs its password (remembered, or asked for now) and maybe a
// one-time code; the game signs in with them itself. A provider's account signs in on the game's own
// screen, which carries the provider's client on a phone.
async function play(a, typed) {
  setError("");
  const second = secondPassword(a);
  const needPw = !a.password_saved && !pending[a.id]?.password;
  const needSecond = !!second && !a.second_password_saved && !pending[a.id]?.second_password;
  if (!typed && (a.otp_required || needPw || needSecond)) return askPassword(a);
  const pw = typed || {};
  const password = pw.password || pending[a.id]?.password || "";
  const secondPw = second ? pw.second_password || pending[a.id]?.second_password || "" : "";
  // kept for this run whatever Remember says: what Remember saves, the keychain, has no Android store yet
  if (pw.password || pw.second_password) {
    pending[a.id] = { password: password, second_password: secondPw };
  }
  try {
    // checks the account before the game starts (and its version): an error shows here, not in game
    if (a.kind === "lsb" && !pw.otp) {
      busy(`Signing in to ${a.server}…`, "Checking your account");
      const done = await invoke("login", { accountId: a.id, password, secondPassword: secondPw, otp: "" });
      a.password_saved = done.saved.password;
    }
    busy("Starting FINAL FANTASY XI…", "");
    const saved = await invoke("launch", { accountId: a.id, password, secondPassword: secondPw, otp: pw.otp || "" });
    a.password_saved = saved.password;
    a.second_password_saved = saved.second_password ?? a.second_password_saved;
    cfg.last_account = a.id;
    await save();
    idle();
  } catch (err) {
    idle();
    setError(String(err));
  }
}

// A question with two answers, in the window itself: iOS's WebView shows no confirm() (it answers
// it at once), and Android's looks like nothing else here. Resolves true for `yes`.
function ask(text, yes = "OK", danger = true) {
  return new Promise((done) => {
    const box = document.createElement("div");
    box.className = "ask";
    box.innerHTML = `<div class="ask-card" role="alertdialog"><p></p><div class="ask-actions"><button class="secondary" data-a="no">Cancel</button><button class="${danger ? "danger" : "primary"}" data-a="yes"></button></div></div>`;
    $("p", box).textContent = text;
    $('[data-a="yes"]', box).textContent = yes;
    const end = (v) => (box.remove(), done(v));
    $('[data-a="no"]', box).addEventListener("click", () => end(false));
    $('[data-a="yes"]', box).addEventListener("click", () => end(true));
    box.addEventListener("click", (e) => e.target === box && end(false));
    document.body.append(box);
  });
}

// --- busy -----------------------------------------------------------------------------------------------
function busy(title, line, fraction = null) {
  $("#busy").hidden = false;
  $("#busy-stats").hidden = true;
  $("#busy-cancel").hidden = true;
  $("#busy-title").textContent = title;
  $("#busy-line").textContent = line || "";
  const bar = $("#busy-bar");
  bar.classList.toggle("indeterminate", fraction === null);
  bar.style.width = fraction === null ? "" : Math.round(fraction * 100) + "%";
}
const idle = () => {
  $("#busy").hidden = true;
  $("#busy-stats").hidden = true;
  const b = $("#busy-cancel");
  b.hidden = true;
  b.disabled = false;
  b.textContent = "Cancel";
  speed = null;
};

// The update's dialog: a bar by bytes (by files when nothing is to download), with the current file
// on one line and fixed-width figures under it, so the card does not change size as numbers change.
let speed = null;
const mbs = (n) => (n / 1048576).toFixed(1) + " MB";
function busyUpdate(p, f, line) {
  busy("Updating FINAL FANTASY XI", line, f);
  const checking = p.to_check && p.checked < p.to_check;
  $("#busy-line").textContent = checking ? line : p.file || line;
  $("#busy-files").textContent = checking ? `${p.checked} / ${p.to_check}` : `${p.updated} / ${p.to_update}`;
  $("#busy-bytes").textContent = p.to_download ? `${mbs(p.downloaded)} / ${mbs(p.to_download)}` : "–";
  const now = performance.now();
  if (!speed || p.downloaded < speed.bytes) speed = { at: now, bytes: p.downloaded, rate: 0 };
  else if (now - speed.at >= 1000) {
    const r = ((p.downloaded - speed.bytes) / (now - speed.at)) * 1000;
    speed = { at: now, bytes: p.downloaded, rate: speed.rate ? speed.rate * 0.6 + r * 0.4 : r };
  }
  $("#busy-speed").textContent = speed.rate ? mbs(speed.rate) + "/s" : "–";
  $("#busy-stats").hidden = false;
  $("#busy-cancel").hidden = false;
}
$("#busy-cancel").addEventListener("click", () => {
  const b = $("#busy-cancel");
  b.disabled = true;
  b.textContent = "Stopping…";
  invoke("install_cancel", { id: null });
});

listen("game-state", ({ payload: p }) => {
  if (p.state === "signing-in" || p.state === "running") busy(p.message, "");
  else if (p.state === "playing") idle(); // iOS: the game made, and on screen
  else if (p.state === "updating") busy("Updating FINAL FANTASY XI", p.message);
  else if (p.state === "exited") {
    idle();
    $("#play-line").textContent = p.message || "";
  } else if (p.state === "error") {
    idle();
    setError(p.message);
  }
});
listen("update-progress", ({ payload: p }) => {
  const f = p.to_download ? p.downloaded / p.to_download : p.to_update ? p.updated / p.to_update : null;
  const line = p.to_check && p.checked < p.to_check ? "Checking files" : `${p.updated} of ${p.to_update} files`;
  // the update after an install shows in the install's card; one before Play over everything
  if (gameJob) {
    gameJob.progress = { step: 0, steps: 0, label: "Updating the game", fraction: f, detail: line };
    if (tab === "game" || tab === "play") render();
  } else busyUpdate(p, f, line);
});

// A game folder as a player reads it: this app's own storage, or the card or phone storage it is on
function placeName(path) {
  // iOS: the app's own container (Library/Application Support/…), the only place it plays from
  const mine = path.match(/\/(?:Containers\/Data\/Application|Application)\/[^/]+\/(?:Library|Documents)\/(.*)$/);
  if (mine) return "In this app · " + mine[1].split("/").slice(-1)[0];
  const own = path.match(/^\/(?:sdcard|storage\/emulated\/0)\/Android\/data\/[^/]+\/files\/(.*)$/);
  if (own) return "In this app's storage · " + own[1].split("/").slice(-1)[0];
  const card = path.match(/^\/storage\/([0-9A-F]{4}-[0-9A-F]{4})\/(.*)$/i);
  if (card) return "SD card · " + card[2];
  return path.replace(/^\/(?:sdcard|storage\/emulated\/0)\//, "Phone storage · ");
}

// --- sheets ---------------------------------------------------------------------------------------------
let sheetClosing = 0;
function openSheet(html) {
  const sheet = $("#sheet"), body = $("#sheet-body");
  const swap = !sheet.hidden && !sheet.classList.contains("closing"); // one sheet into the next
  clearTimeout(sheetClosing);
  sheet.classList.remove("closing");
  $("#scrim").classList.remove("closing");
  body.innerHTML = html;
  sheet.hidden = false;
  $("#scrim").hidden = false;
  sheet.scrollTop = 0;
  if (swap) {
    body.classList.remove("swap");
    void body.offsetWidth;
    body.classList.add("swap");
  }
  wireSheet(body);
  return body;
}
// the keyboard's Enter does what the sheet's first button does (Play, Save): the button may be under
// the keyboard. A field that takes focus scrolls into the room the keyboard leaves. Again after a sheet
// draws new fields.
function wireSheet(body) {
  body.querySelectorAll("input:not([type=checkbox]):not([data-wired])").forEach((input) => {
    input.dataset.wired = "1";
    input.setAttribute("enterkeyhint", "go");
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      body.querySelector(".sheet-actions .primary")?.click();
    });
    input.addEventListener("focus", () => setTimeout(() => input.scrollIntoView({ block: "center", behavior: "smooth" }), 300));
  });
}
// it falls away, then goes (an openSheet meanwhile keeps it)
function closeSheet() {
  const sheet = $("#sheet");
  if (sheet.hidden || sheet.classList.contains("closing")) return;
  sheet.classList.add("closing");
  $("#scrim").classList.add("closing");
  sheetClosing = setTimeout(() => {
    sheet.hidden = true;
    $("#scrim").hidden = true;
    sheet.classList.remove("closing");
    $("#scrim").classList.remove("closing");
  }, 200);
}
$("#scrim").addEventListener("click", closeSheet);

function openSwitcher() {
  const body = openSheet(`
    <div class="sheet-head"><h1>Accounts</h1><button class="chip" data-act="manage">Edit</button></div>
    <ul class="rows">${cfg.accounts
      .map(
        (a) => `<li class="${a.id === selected ? "cur" : ""}"><button class="grow" data-pick="${esc(a.id)}" style="display:flex;gap:12px;align-items:center">
          <span class="portrait" data-face="${esc(a.id)}" style="width:36px;height:54px;font-size:22px"></span>
          <span class="grow"><span class="title">${esc(label(a))}</span><span class="sub">${esc(kindName(a))} · ${esc(sub(a))}</span></span>
          </button></li>`
      )
      .join("")}</ul>
    <div class="sheet-actions"><button class="secondary" data-act="add">Add account</button></div>`);
  body.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => pickAccount(b.dataset.pick)));
  body.querySelectorAll("[data-face]").forEach((el) => paintPortrait(el, cfg.accounts.find((a) => a.id === el.dataset.face)));
  $('[data-act="add"]', body).addEventListener("click", () => openEditor(null));
  $('[data-act="manage"]', body).addEventListener("click", () => openEditor(selected));
}

// a provider account's second password (PlayOnline's Square Enix one): {label}, else null
const secondPassword = (a) => (isProv(a) ? hook("secondPassword", a, null) : null);

// the password (and one-time code) for Play, when none is remembered
function askPassword(a) {
  const second = secondPassword(a);
  const body = openSheet(`
    <div class="sheet-head"><h1>Sign in</h1></div>
    <p class="note">${esc(label(a))} · ${esc(sub(a))}</p>
    ${second ? `<label class="field"><span>${esc(second.label || "Second password")}</span><input id="ask-pw2" type="password" autocomplete="off"></label>` : ""}
    <label class="field"><span>${esc(hook("passwordLabel", a, "") || "Password")}</span><input id="ask-pw" type="password" autocomplete="current-password"></label>
    ${a.otp_required ? '<label class="field"><span>One-time code</span><input id="ask-otp" inputmode="numeric" maxlength="6" class="mono"></label>' : ""}
    <div class="sheet-actions"><button class="primary" id="ask-go">Play</button></div>`);
  const pw = $("#ask-pw", body);
  if (a.password_saved || pending[a.id]?.password) pw.placeholder = "Remembered";
  const pw2 = $("#ask-pw2", body);
  if (pw2 && (a.second_password_saved || pending[a.id]?.second_password)) pw2.placeholder = "Remembered";
  (pw2 || pw).focus();
  $("#ask-go", body).addEventListener("click", () => {
    const password = pw.value || pending[a.id]?.password || "";
    const secondPw = pw2 ? pw2.value || pending[a.id]?.second_password || "" : "";
    const otp = a.otp_required ? $("#ask-otp", body).value.replace(/\D/g, "") : "";
    const err = (t) => toast(t, { kind: "error", key: "ask" });
    if (pw2 && !secondPw && !a.second_password_saved) return err("Enter your Square Enix password.");
    if (!password && !a.password_saved) return err("Enter your password.");
    if (a.otp_required && otp.length !== 6) return err("The one-time code has 6 digits.");
    closeSheet();
    play(a, { password, second_password: secondPw, otp });
  });
}

// Setting up an account, a step at a time, as the desktop window does (wizard.js): where you play
// (the provider's kind, Phoenix XI, CatsEyeXI or another private server), its sign-in, the game's files, its DAT
// overlays, then everything to check before saving. Adding one starts at the first step; changing one
// opens at the summary with every step a tap away. Nothing is saved until the summary's button.
// The servers the launcher knows (main.js PRESETS): their server filled in, their DATs required.
const PRESETS = {
  phoenix: { name: "Phoenix XI", server: "game.phoenix-xi.com", dats: "" },
  cexi: { name: "CatsEyeXI", server: "server.catseyexi.com", dats: "its launcher's Ashita/polplugins/DATs" },
};
const WHERE = [
  ["phoenix", "Phoenix XI", "A free, community-run server. Make an account on its website first."],
  ["cexi", "CatsEyeXI", "A free, community-run server with its own items and story"],
  ["lsb", "Another private server", "Any other community server, or one you run yourself"],
];
// the provider's kind joins the choices once it has said what it is (provider.js)
const whereList = () => (PROV.kind ? [[PROV.kind, PROV.label, PROV.hooks.mDescription?.() ?? ""], ...WHERE] : WHERE);
const whereOf = (a) => (isProv(a) ? a.kind : PRESETS[a.profile] ? a.profile : "lsb");
const PORTS = ["auth_port", "data_port", "view_port", "profile_port"];
// one folder however it's written (/sdcard is /storage/emulated/0)
const samePath = (a, b) => !!a && !!b && [a, b].map((p) => p.replace(/^\/sdcard\//, "/storage/emulated/0/").replace(/\/+$/, "")).reduce((x, y) => x === y);
const PORT_NAMES = { auth_port: ["Sign-in", 54231], data_port: ["Game data", 54230], view_port: ["Character list", 54001], profile_port: ["Profile server", 51220] };
const WZ = [
  ["server", "Server"],
  ["game", "Game files"],
  ["signin", "Sign-in"],
  ["mods", "Overlays"],
  ["summary", "Summary"],
];

function openEditor(id) {
  const old = id ? cfg.accounts.find((a) => a.id === id) : null;
  const isNew = !old;
  const d = old
    ? structuredClone(old)
    : { id: newId(), name: "", kind: "lsb", profile: "none", game_path: "", dats: [], overlays_off: [], login: "", server: "",
        second_password_saved: false, save_password: true, password_saved: false, otp_required: false,
        color: COLORS[cfg.accounts.length % COLORS.length], portrait: DEFAULT_PORTRAIT, wallpaper: 0, wallpaper_image: "",
        auth_port: 0, data_port: 0, view_port: 0, profile_port: 0 };
  d.dats ??= [];
  d.overlays_off ??= [];
  let where = isNew ? null : whereOf(d);
  const prov = () => !!PROV.kind && where === PROV.kind;
  // the provider's own state for this editor (its fields, what it keeps across steps)
  // `typed` and `typed2` are the passwords typed here, kept across steps
  let typed = "";
  let typed2 = "";
  const pstate = { d, redraw: () => draw(), focus: (n) => f(n)?.focus(), get typed() { return typed; }, get typed2() { return typed2; } };
  // the game's files: one of the installs (the Game tab's), by its folder; empty while Square Enix's is
  // still being installed
  if (!d.game_path && seInstall()) d.game_path = seInstall().path;
  let step = isNew ? 0 : WZ.length - 1;
  let seen = step;
  let body;
  const f = (n) => $(`[name="${n}"]`, body);

  // what the step's fields hold now, into d (only the shown step has fields)
  const keep = () => {
    if (f("server")) d.server = f("server").value.trim();
    if (prov()) PROV.hooks.mKeep?.(pstate, f);
    for (const k of PORTS) if (f(k)) d[k] = parseInt(f(k).value, 10) || 0;
    if (f("login") && !prov()) d.login = f("login").value.trim();
    if (f("password")) typed = f("password").value;
    if (f("second_password")) typed2 = f("second_password").value;
    if (f("name")) d.name = f("name").value.trim();
  };
  // what stops step i, or "" when it can be left
  const check = (i) => {
    const s = WZ[i][0];
    if (s === "server") {
      if (!where) return "Choose where you play.";
      if (where === "lsb" && !d.server) return "Enter the server's address.";
    }
    if (prov()) {
      const problem = PROV.hooks.mCheck?.(s, pstate);
      if (problem) return problem;
    } else if (s === "signin" && !d.login) return "Enter your username.";
    if (s === "game" && !d.game_path && !gameJob) return "Choose an install, or add one.";
    if (s === "mods" && PRESETS[where] && !d.dats.length) return `${PRESETS[where].name} needs its DATs folder${PRESETS[where].dats ? ` (${PRESETS[where].dats})` : ""}. Add it with "Add a folder…".`;
    return "";
  };
  const fail = (t) => (t ? toast(t, { kind: "error", key: "wizard" }) : toast.dismiss("wizard"));
  let dir = 0; // the way the last move went: the next draw slides from that side
  const go = (i) => {
    dir = Math.sign(i - step);
    step = i;
    seen = Math.max(seen, i);
    draw();
  };
  // a step further on is reached only through the ones before it, each checked on the way
  const jump = (j) => {
    keep();
    for (let k = Math.min(step, j); k < j; k++) {
      const problem = check(k);
      if (problem) {
        if (k !== step) go(k);
        return fail(problem);
      }
    }
    go(j);
  };
  const reopen = () => {
    body = openSheet(`<div id="wz"></div>`);
    draw();
  };

  // the provider's own fields, plus the password boxes when it draws none
  const providerSignin = () => {
    let html = PROV.hooks.mSigninHtml?.(pstate) ?? "";
    const second = secondPassword(d);
    if (!html.includes('name="second_password"') && second)
      html += `<label class="field"><span>${esc(second.label || "Second password")}</span><input name="second_password" type="password" placeholder="${d.second_password_saved ? "Remembered (type to change)" : ""}" value="${esc(typed2)}"></label>`;
    if (!html.includes('name="password"'))
      html += `<label class="field"><span>${esc(hook("passwordLabel", d, "") || "Password")}</span><input name="password" type="password" placeholder="${d.password_saved ? "Remembered (type to change)" : ""}" value="${esc(typed)}"></label>`;
    if (!html.includes("save_password"))
      html += `<div class="check"><span>Remember my passwords on this phone</span><button class="switch ${d.save_password ? "on" : ""}" data-switch="save_password"></button></div>`;
    return html;
  };

  const stepHtml = {
    server: () => {
      const preset = PRESETS[where];
      return `<h2 class="wz-q">Where do you play?</h2>
        <div class="wz-choices">${whereList().map(([k, t, s]) => `<button class="choice ${k === where ? "on" : ""}" data-where="${k}"><span class="title">${t}</span><span class="sub">${esc(s)}</span></button>`).join("")}</div>
        ${prov()
          ? PROV.hooks.mServerHtml?.(pstate) ?? ""
          : where
            ? `<label class="field"><span>Server address</span><input name="server" class="mono" autocapitalize="off" autocorrect="off" placeholder="play.example.com or 192.168.1.20" value="${esc(preset ? preset.server : d.server)}" ${preset ? "readonly" : ""}></label>
               ${preset ? "" : `<p class="note">The name or number the server's website gives you to connect to.</p>
               <details ${PORTS.some((k) => d[k]) ? "open" : ""}><summary>Different port numbers?</summary><p class="note">Only if the server uses ports other than the usual ones. Leave a box empty for the usual one.</p>
               <div class="wz-ports">${PORTS.map((k) => `<label class="field"><span>${PORT_NAMES[k][0]}</span><input name="${k}" type="number" inputmode="numeric" class="mono" placeholder="${PORT_NAMES[k][1]}" value="${d[k] || ""}"></label>`).join("")}</div></details>`}`
            : ""}`;
    },
    signin: () =>
      prov()
        ? `<h2 class="wz-q">Your sign-in</h2>${providerSignin()}
           <label class="field"><span>Name on the card <span class="dim">(optional)</span></span><input name="name" placeholder="e.g. Main, or your character's name" value="${esc(d.name)}"></label>`
        : `<h2 class="wz-q">Your sign-in</h2>
           <label class="field"><span>Username</span><input name="login" autocapitalize="off" autocorrect="off" value="${esc(d.login)}"></label>
           <label class="field"><span>Password</span><input name="password" type="password" placeholder="${d.password_saved ? "Remembered (type to change)" : ""}" value="${esc(typed)}"></label>
           <div class="check"><span>Remember my password on this phone</span><button class="switch ${d.save_password ? "on" : ""}" data-switch="save_password"></button></div>
           <div class="check"><span>My account asks for a code from an authenticator app</span><button class="switch ${d.otp_required ? "on" : ""}" data-switch="otp_required"></button></div>
           <label class="field"><span>Name on the card <span class="dim">(optional)</span></span><input name="name" placeholder="e.g. Main, or your character's name" value="${esc(d.name)}"></label>`,
    game: () => {
      const pendingSe = gameJob && !seInstall();
      return `<h2 class="wz-q">The game's files</h2>
        <p class="note">This app plays FINAL FANTASY XI from your own copy of the Windows game. Private servers often need their own client: add it as another install.</p>
        <div class="wz-games">
          ${pendingSe ? `<button class="choice ${d.game_path ? "" : "on"}" data-se><span class="title">FINAL FANTASY XI</span><span class="sub">From Square Enix · installing now: this account uses it once it's done</span></button>` : ""}
          ${cfg.installs
            .map((i) => `<button class="choice ${samePath(d.game_path, i.path) ? "on" : ""}" data-inst="${esc(i.id)}"><span class="title">${esc(i.name)}</span><span class="sub">${esc(SOURCE_NAMES[i.source] || "")} · ${job?.id === i.id ? "installing now" : esc(versionLine(installs[i.path]))}</span></button>`)
            .join("")}
          <button class="choice" data-act="add-inst"><span class="title">Add an install…</span><span class="sub">From Square Enix, a server's mirror, an SD card, a USB drive or the phone's storage</span></button>
        </div>`;
    },
    mods: () => {
      const preset = PRESETS[where];
      return `<h2 class="wz-q">Need any DAT overlays?</h2>
        <p class="note">Optional. Some servers and mods come with folders of game files that change how the game looks or reads: new maps, sharper textures, a server's own items. The game reads them instead of its own; nothing in the game folder changes. The first one wins.</p>
        ${preset && !d.dats.length ? `<p class="wz-need">${preset.name} needs its DATs folder${preset.dats ? `: ${esc(preset.dats)}` : ""}.</p>` : ""}
        <div id="dats"></div>
        <button class="secondary wz-add" data-act="add-dats">Add a folder…</button>`;
    },
    summary: () => {
      const ext = prov() ? PROV.hooks.mSummary?.(pstate) ?? {} : {};
      const ports = PORTS.filter((k) => d[k]).map((k) => d[k]);
      const preset = PRESETS[where];
      const conn = prov() ? ext.where ?? PROV.label : (preset ? preset.server : d.server) + (ports.length ? ` (ports ${ports.join(", ")})` : "");
      const pw = prov()
        ? ext.password ?? (typed ? (d.save_password ? "Will be remembered" : "Used until you quit, not remembered") : d.password_saved ? "Remembered" : "Asked for when you play")
        : typed ? (d.save_password ? "Will be remembered" : "Used until you quit, not remembered") : d.password_saved ? "Remembered" : "Asked for when you play";
      const inst = d.game_path ? cfg.installs.find((i) => samePath(i.path, d.game_path)) : null;
      const game = inst
        ? `${inst.name}${installs[inst.path]?.version ? ` · version ${installs[inst.path].version}` : ""}`
        : d.game_path ? placeName(d.game_path) : gameJob ? "Square Enix's, once installed" : "—";
      const rows = [
        ["server", "Plays on", whereList().find(([k]) => k === where)?.[1] ?? "—"],
        ["server", "Connects to", conn],
        ["game", "Game files", game],
        ["signin", prov() ? ext.loginLabel ?? "Login" : "Username", (d.login || "—") + (prov() ? ext.loginExtra ?? "" : "")],
        ["signin", "Password", pw + (!prov() && d.otp_required ? " · asks for a one-time code" : "")],
        ["signin", "Name on the card", d.name || `${d.login || "—"} (none set)`],
        ["mods", "DAT overlays", d.dats.length ? d.dats.map(placeName).join(", ") : "None"],
      ];
      return `<h2 class="wz-q">${isNew ? "Ready to go" : "Your account"}</h2>
        <dl class="wz-summary">${rows.map(([s, k, v]) => `<button data-to="${s}"><dt>${esc(k)}</dt><dd>${esc(v)}</dd><span class="wz-change">Change</span></button>`).join("")}</dl>
        ${old ? `<button class="look-row" data-act="look"><span class="portrait" data-face="${esc(old.id)}"></span><span class="grow">Portrait and wallpaper</span><svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></button>
          <button class="secondary danger wz-delete" data-act="delete">Delete this account</button>` : ""}`;
    },
  };

  function draw() {
    const name = WZ[step][0];
    const last = step === WZ.length - 1;
    $("#wz", body).innerHTML = `
      <div class="sheet-head"><h1>${isNew ? "Add an account" : `Change “${esc(label(old))}”`}</h1><button class="chip" data-act="cancel">${isNew ? "Cancel" : "Close"}</button></div>
      <nav class="wz-steps">${WZ.map(([, t], j) => `<button data-step="${j}" class="${j === step ? "on" : j < step || (!isNew && j !== step) ? "done" : ""}" ${j > seen ? "disabled" : ""}><span class="n">${j + 1}</span><span class="t">${t}</span></button>`).join("")}</nav>
      <div class="wz-body">${stepHtml[name]()}</div>
      <div class="sheet-actions wz-foot">${step ? '<button class="secondary" data-act="back">Back</button>' : ""}<button class="primary" data-act="next">${last ? (isNew ? "Add account" : "Save") : "Next"}</button></div>`;
    $(".sheet").scrollTop = 0;
    if (dir) $(".wz-body", body).classList.add(dir > 0 ? "from-right" : "from-left");
    dir = 0;
    body.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => jump(+b.dataset.step)));
    $('[data-act="back"]', body)?.addEventListener("click", () => (keep(), go(step - 1)));
    $('[data-act="next"]', body).addEventListener("click", () => {
      keep();
      const problem = check(step);
      if (problem) return fail(problem);
      if (last) saveIt();
      else go(step + 1);
    });
    $('[data-act="cancel"]', body)?.addEventListener("click", closeSheet);
    body.querySelectorAll("[data-switch]").forEach((s) => s.addEventListener("click", () => s.classList.toggle("on", (d[s.dataset.switch] = !d[s.dataset.switch]))));

    if (name === "server") {
      body.querySelectorAll("[data-where]").forEach((b) =>
        b.addEventListener("click", () => {
          keep();
          const was = where;
          where = b.dataset.where;
          if (PRESETS[was] && !PRESETS[where]) d.server = ""; // a preset's address is not the next server's
          // a new account takes the game files and overlays of the newest one that plays the same way
          if (isNew && was !== where) {
            const like = [...cfg.accounts].reverse().find((a) => whereOf(a) === where);
            d.game_path = like?.game_path || seInstall()?.path || "";
            d.dats = [...(like?.dats ?? [])];
            d.overlays_off = [...(like?.overlays_off ?? [])];
          }
          draw();
          if (where === "lsb") f("server")?.focus();
        })
      );
      if (prov()) PROV.hooks.mBind?.(body, pstate);
    }
    if (name === "game") {
      $("[data-se]", body)?.addEventListener("click", () => ((d.game_path = ""), draw()));
      body.querySelectorAll("[data-inst]").forEach((b) =>
        b.addEventListener("click", () => {
          d.game_path = cfg.installs.find((i) => i.id === b.dataset.inst)?.path ?? "";
          draw();
        })
      );
      $('[data-act="add-inst"]', body).addEventListener("click", () =>
        openAddInstall((inst) => {
          d.game_path = inst ? inst.path : "";
          reopen();
        }, reopen)
      );
      for (const i of cfg.installs) if (!installs[i.path]) refreshInstall(i.path).then(() => WZ[step][0] === "game" && $("#wz", body)?.isConnected && draw());
    }
    if (name === "mods") {
      drawDats(d, $("#dats", body));
      $('[data-act="add-dats"]', body).addEventListener("click", () =>
        askFolder("DAT overlay", "A folder with an overlay's ROM folders, or a folder of overlays (XIPivot's DATs).", datsHome(), (dir) => {
          if (!d.dats.includes(dir)) d.dats.push(dir);
          reopen();
        }, reopen)
      );
    }
    if (name === "summary") {
      body.querySelectorAll("[data-to]").forEach((b) => b.addEventListener("click", () => go(WZ.findIndex(([s]) => s === b.dataset.to))));
      if (old) {
        paintPortrait($("[data-face]", body), old);
        $('[data-act="look"]', body).addEventListener("click", () => openLook(old));
        $('[data-act="delete"]', body).addEventListener("click", async () => {
          if (!(await ask(`Delete ${label(old)}? Its remembered password goes too.`, "Delete"))) return;
          await invoke("forget_password", { accountId: old.id }).catch(() => {});
          cfg.accounts = cfg.accounts.filter((a) => a.id !== old.id);
          delete pending[old.id];
          if (selected === old.id) selected = cfg.accounts[0]?.id ?? null;
          cfg.last_account = selected ?? "";
          await save();
          closeSheet();
          render();
        });
      }
    }
    wireSheet(body);
  }

  async function saveIt() {
    for (let k = 0; k < WZ.length - 1; k++) {
      const problem = check(k);
      if (problem) {
        go(k);
        return fail(problem);
      }
    }
    const preset = PRESETS[where];
    d.kind = prov() ? PROV.kind : "lsb";
    d.profile = preset ? where : "none";
    if (preset) d.server = preset.server;
    if (prov()) {
      for (const k of PORTS) d[k] = 0;
      PROV.hooks.mSave?.(pstate);
    } else PROV.hooks.mSaveOther?.(pstate);
    const i = cfg.accounts.findIndex((a) => a.id === d.id);
    if (i >= 0) cfg.accounts[i] = d;
    else cfg.accounts.push(d);
    selected = d.id;
    cfg.last_account = d.id;
    await save();
    const second = secondPassword(d) ? typed2 : "";
    if (typed || second) {
      pending[d.id] = { password: typed || pending[d.id]?.password, second_password: second || pending[d.id]?.second_password };
      if (d.save_password) {
        const saved = await invoke("set_passwords", { accountId: d.id, password: typed, secondPassword: second }).catch(() => null);
        if (saved) {
          d.password_saved = saved.password;
          d.second_password_saved = saved.second_password;
        }
        await save();
      }
    }
    closeSheet();
    await refreshInstall(gamePath(d));
    addonCat = null;
    render();
  }

  body = openSheet(`<div id="wz"></div>`);
  draw();
}

// An account's DAT overlays: the first wins; one that is a folder of overlays lists them, each on or off
async function drawDats(d, box) {
  box.innerHTML = d.dats.length ? "" : '<p class="note">None. The game uses its own files.</p>';
  for (const [i, dir] of d.dats.entries()) {
    const li = document.createElement("div");
    li.className = "dat";
    li.innerHTML = `<div class="dat-top"><span class="grow mono">${esc(placeName(dir))}</span>
      <button class="icon small" data-up aria-label="Earlier" ${i ? "" : "disabled"}>↑</button><button class="icon small danger" data-rm aria-label="Remove">✕</button></div><div class="dat-in"></div>`;
    $("[data-up]", li).addEventListener("click", () => {
      [d.dats[i - 1], d.dats[i]] = [d.dats[i], d.dats[i - 1]];
      drawDats(d, box);
    });
    $("[data-rm]", li).addEventListener("click", () => {
      d.dats.splice(i, 1);
      d.overlays_off = d.overlays_off.filter((p) => d.dats.some((k) => p.startsWith(k)));
      drawDats(d, box);
    });
    box.append(li);
    const inside = await invoke("list_overlays", { folder: dir }).catch(() => []);
    for (const o of inside) {
      const row = document.createElement("div");
      row.className = "check";
      const on = !d.overlays_off.includes(o.path);
      row.innerHTML = `<span>${esc(o.name)}</span><button class="switch ${on ? "on" : ""}"></button>`;
      $(".switch", row).addEventListener("click", (e) => {
        const now = !e.currentTarget.classList.contains("on");
        e.currentTarget.classList.toggle("on", now);
        d.overlays_off = now ? d.overlays_off.filter((p) => p !== o.path) : [...d.overlays_off, o.path];
      });
      $(".dat-in", li).append(row);
    }
  }
}

// --- Game -----------------------------------------------------------------------------------------------
// The game's copies on this phone (cfg.installs, config.rs Install): Square Enix's, kept up to date; a private server's client from a mirror (installs.rs); one copied from an SD card,
// a USB drive or the phone's storage (FolderCopy.kt); or one already in this app's storage, used where
// it is. An account plays one by its folder. Those the launcher made it can delete; others it forgets.
const SOURCE_NAMES = { squareenix: "From Square Enix", mirror: "From a mirror", device: "Copied from a folder", folder: "Used where it is" };
let job = null; // a mirror's or a folder's install under way: { id, kind: mirror | device, progress, fresh }

// a mirror's install named after what it fetches: client.zip on example.com is "client (example.com)"
function mirrorName(url) {
  const parts = url.replace(/^https?:\/\//, "").split(/[?#]/)[0].split("/").filter(Boolean);
  const host = parts[0] || "";
  const last = parts.length > 1 ? decodeURIComponent(parts.at(-1)).replace(/\.(zip|tar|tgz|tar\.gz)$/i, "") : "";
  return last ? `${last} (${host})` : host;
}
const installId = () => "inst-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const installOf = (a) => cfg.installs.find((i) => samePath(i.path, gamePath(a))) ?? null;
const usersOf = (inst) => cfg.accounts.filter((a) => samePath(gamePath(a), inst.path));
const seInstall = () => cfg.installs.find((i) => i.source === "squareenix") ?? null;
function versionLine(info) {
  if (!info) return "Checking…";
  if (!info.found) return "Not finished: no FFXiMain.dll yet";
  return `${info.version ? "Version " + info.version : "Installed"} · ${info.supported ? `build ${info.plays} · this app plays it` : `this app plays builds up to ${info.plays || "?"}, not this one`}`;
}

// cfg.installs from what is on the phone: Square Enix's install, and any folder an account plays that
// is not listed yet (the accounts of an earlier version of the app)
async function ensureInstalls() {
  cfg.installs ??= [];
  let changed = false;
  const se = gameDefs?.game;
  if (se && !seInstall() && (installs[se] ?? (await refreshInstall(se)))?.found) {
    cfg.installs.unshift({ id: "squareenix", name: "FINAL FANTASY XI", source: "squareenix", origin: "", path: se, owned: true });
    changed = true;
  }
  for (const a of cfg.accounts) {
    const p = a.game_path;
    if (p && !cfg.installs.some((i) => samePath(i.path, p))) {
      cfg.installs.push({ id: installId(), name: placeName(p).split(" · ").pop() || "FINAL FANTASY XI", source: "folder", origin: "", path: p, owned: false });
      changed = true;
    }
  }
  if (changed) await save();
  for (const i of cfg.installs) if (!installs[i.path]) refreshInstall(i.path).then(() => tab === "game" && render());
}

function renderGame() {
  const box = $("#game-body");
  const se = seInstall();
  const part = gameDefs?.partial || { downloaded: 0, unpacking: false };
  const seStopped = !se && !gameJob && (part.downloaded > 0 || part.unpacking);
  const card = (inst) => {
    const info = installs[inst.path];
    const users = usersOf(inst);
    const mine = job?.id === inst.id;
    const p = mine ? job.progress : null;
    const unfinished = info && !info.found;
    return `<div class="card install" data-inst="${esc(inst.id)}">
      <div class="title">${esc(inst.name)}</div>
      <div class="sub">${esc(SOURCE_NAMES[inst.source] || "")}${inst.source === "mirror" && inst.origin ? ` · ${esc(inst.origin.replace(/^https?:\/\//, ""))}` : inst.source === "device" && inst.origin ? ` · ${esc(inst.origin)}` : ""}</div>
      ${mine
        ? `<div class="sub">${esc(p?.label || "Starting")}</div>
           <div class="bar"><span style="width:${p?.fraction == null ? 2 : Math.round(p.fraction * 100)}%"></span></div>
           <div class="sub mono">${esc(p?.detail || "")}</div>
           <div class="actions"><button class="secondary" data-act="stop">Stop</button></div>`
        : `<div class="sub">${esc(versionLine(info))}</div>
           ${inst.owned ? "" : `<div class="sub path">${esc(placeName(inst.path))}</div>`}
           <div class="sub">${users.length ? "Played by " + esc(users.map(label).join(", ")) : "No account plays it yet"}</div>
           <div class="actions">
             ${unfinished && inst.source === "mirror" ? '<button class="primary" data-act="resume">Continue</button>' : ""}
             ${unfinished && inst.source === "device" ? '<button class="primary" data-act="resume">Pick the folder again</button>' : ""}
             <button class="secondary" data-act="rename">Rename</button>
             <button class="secondary danger" data-act="remove">${inst.owned ? "Delete" : "Forget"}</button>
           </div>`}
    </div>`;
  };
  let seCard = "";
  if (gameJob) {
    const p = gameJob.progress || { step: 1, steps: 3, label: "Starting", fraction: null, detail: "" };
    seCard = `<div class="card"><div class="title">Installing FINAL FANTASY XI</div>
        <div class="sub">From Square Enix · ${esc(p.label)}${p.steps ? ` · step ${p.step} of ${p.steps}` : ""}</div>
        <div class="bar"><span style="width:${p.fraction == null ? 2 : Math.round(p.fraction * 100)}%"></span></div>
        <div class="sub mono">${esc(p.detail)}</div>
        <p class="note">${IOS
          ? "You can leave the app: it goes on in the background, and iOS shows it as playing audio meanwhile. If it stops, Continue picks up where it was."
          : "You can leave the app: it goes on in the background, and the notification shows how far it has come. If it stops, Continue picks up where it was."}</p></div>`;
  } else if (seStopped) {
    seCard = `<div class="card"><div class="title">Finish installing from Square Enix</div>
        <div class="sub">The install stopped ${part.unpacking ? "while unpacking" : `at ${gb(part.downloaded)} of ${gb(gameDefs.download_bytes)}`}. It carries on from there.</div>
        <div class="actions"><button class="primary" data-act="se-continue">Continue install</button><button class="secondary danger" data-act="se-discard">Discard what's downloaded</button></div></div>`;
  }
  const free = gameDefs?.free_bytes;
  box.innerHTML = `
    ${seCard}
    ${cfg.installs.length ? cfg.installs.map(card).join("") : gameJob || seStopped ? "" : `<div class="card"><div class="title">No game on this phone yet</div><div class="sub">This app plays FINAL FANTASY XI from your own copy of the Windows game: download it from Square Enix, get a private server's client from its mirror, or copy one in from an SD card, a USB drive or the phone's storage.</div></div>`}
    <div class="actions"><button class="primary" data-act="add" ${job || gameJob ? "disabled" : ""}>Add an install</button></div>
    ${free != null ? `<p class="note">${gb(free)} free on this phone.</p>` : ""}
    ${se && !gameJob ? '<p class="note">Square Enix\'s install is kept up to date when you sign in. Others are never changed: a private server\'s client stays the build it is.</p>' : ""}`;
  $('[data-act="add"]', box).addEventListener("click", () => openAddInstall());
  $('[data-act="se-continue"]', box)?.addEventListener("click", askDownload);
  $('[data-act="se-discard"]', box)?.addEventListener("click", () => removeInstall({ id: "squareenix", name: "the download", source: "squareenix", owned: true, path: gameDefs.game }, true));
  box.querySelectorAll("[data-inst]").forEach((el) => {
    const inst = cfg.installs.find((i) => i.id === el.dataset.inst);
    $('[data-act="stop"]', el)?.addEventListener("click", () => invoke("install_cancel", { id: inst.id }));
    $('[data-act="resume"]', el)?.addEventListener("click", () => (inst.source === "mirror" ? runMirror(inst, false) : runDevice(inst, false)));
    $('[data-act="rename"]', el)?.addEventListener("click", async () => {
      const name = prompt("Name of this install", inst.name);
      if (!name?.trim()) return;
      inst.name = name.trim();
      await save();
      render();
    });
    $('[data-act="remove"]', el)?.addEventListener("click", () => removeInstall(inst));
  });
}

// Adding one: where it comes from, then what that needs. `after(inst)`, when given, is called once
// the install is listed (being installed, or there): the account setup goes back to its step.
function openAddInstall(after, back) {
  let from = null;
  let name = "", url = "";
  const body = openSheet(`<div id="add-inst"></div>`);
  const draw = () => {
    const hasSe = !!seInstall() || !!gameJob;
    const choices = [
      ...(hasSe ? [] : [["squareenix", "Square Enix", `The game as Square Enix ships it (${gameDefs ? gb(gameDefs.download_bytes) : "7.7 GB"} to download), kept up to date: for the official servers and most private ones`]]),
      ["mirror", "A mirror", "A private server's client from a web address: a .zip, .tar or .tar.gz of the game's folder, or a folder of it served as a listing"],
      IOS
        ? ["device", "Files", "A FINAL FANTASY XI folder in Files (on this iPhone, iCloud Drive, a USB drive or card reader): copied into this app, where the game can read it"]
        : ["device", "An SD card, USB drive or phone storage", "A FINAL FANTASY XI folder you have: copied into this app, where the game can read it"],
      IOS
        ? ["folder", "Put in with Finder or Files", "A FINAL FANTASY XI folder copied into this app's own folder (Finder: your iPhone > Files > XI on Anything; or the Files app): used where it is, no second copy"]
        : ["folder", "A folder on this phone", "A FINAL FANTASY XI folder already on the phone's storage (or in this app's storage): used where it is, no copy. Android asks for all-files access first"],
    ];
    $("#add-inst", body).innerHTML = `
      <div class="sheet-head"><h1>Add an install</h1>${back ? '<button class="chip" data-act="back">Back</button>' : '<button class="chip" data-act="cancel">Cancel</button>'}</div>
      <h2 class="wz-q">Where is the game coming from?</h2>
      <div class="wz-choices">${choices.map(([k, t, s]) => `<button class="choice ${k === from ? "on" : ""}" data-from="${k}"><span class="title">${t}</span><span class="sub">${esc(s)}</span></button>`).join("")}</div>
      ${from === "mirror"
        ? `<label class="field"><span>Web address</span><input name="url" class="mono" type="url" inputmode="url" autocapitalize="off" autocorrect="off" placeholder="https://example.com/client.zip" value="${esc(url)}"></label>
           <p class="note">The server's website gives it. A server that answers ranges lets a .zip carry on where it stopped; a listing always does.</p>`
        : ""}
      ${from && from !== "squareenix" ? `<label class="field"><span>Name <span class="dim">(optional)</span></span><input name="name" placeholder="e.g. the server's name" value="${esc(name)}"></label>` : ""}
      ${from === "squareenix" ? `<p class="note">Needs ${gameDefs ? gb(gameDefs.needed_bytes) : "about 16 GB"} free${gameDefs?.free_bytes != null ? ` · ${gb(gameDefs.free_bytes)} free now` : ""}. Use Wi-Fi.</p>` : ""}
      <div class="sheet-actions">${
        from === "squareenix"
          ? '<button class="primary" data-act="go">Download from Square Enix</button><button class="secondary" data-act="installer">Use installer files I have</button>'
          : from === "device" ? '<button class="primary" data-act="go">Pick the folder…</button>'
          : from === "folder" ? '<button class="primary" data-act="go">Choose the folder…</button>'
          : from === "mirror" ? '<button class="primary" data-act="go">Install</button>' : ""
      }</div>`;
    const keep = () => {
      if ($('[name="url"]', body)) url = $('[name="url"]', body).value.trim();
      if ($('[name="name"]', body)) name = $('[name="name"]', body).value.trim();
    };
    const fail = (t) => toast(t, { kind: "error", key: "add" });
    body.querySelectorAll("[data-from]").forEach((b) => b.addEventListener("click", () => (keep(), (from = b.dataset.from), draw(), $('[name="url"]', body)?.focus())));
    $('[data-act="cancel"]', body)?.addEventListener("click", closeSheet);
    $('[data-act="back"]', body)?.addEventListener("click", back);
    $('[data-act="installer"]', body)?.addEventListener("click", () =>
      askFolder("Installer files", "The folder holding FFXIFullSetup_US.part1.exe and its parts.", gameDefs?.download_dir || "", (dir) => {
        installGame(dir);
        after ? after(null) : showTab("game");
      }, () => openAddInstall(after, back))
    );
    $('[data-act="go"]', body)?.addEventListener("click", async () => {
      keep();
      if (from === "squareenix") {
        if (!(await askDownload())) return;
        return after ? after(null) : (closeSheet(), showTab("game"));
      }
      if (from === "mirror" && !/^https?:\/\/\S+$/i.test(url)) return fail("Enter the mirror's web address, starting https://");
      const id = installId();
      if (from === "folder") {
        return askFolder("The game's folder", "The FINAL FANTASY XI folder, holding FFXiMain.dll (or a folder holding it). It is used where it is.", "/storage/emulated/0", async (dir) => {
          // the folder itself, or one holding the game a few levels down
          const candidates = [dir, `${dir}/FINAL FANTASY XI`, `${dir}/SquareEnix/FINAL FANTASY XI`, `${dir}/PlayOnline/SquareEnix/FINAL FANTASY XI`];
          let game = null;
          for (const c of candidates) {
            const info = await refreshInstall(c);
            if (info?.found) { game = c; break; }
          }
          if (!game) return oops(`No FFXiMain.dll in ${dir}. If Android has not allowed all-files access yet, allow it and pick again.`);
          if (cfg.installs.some((i) => samePath(i.path, game))) return oops("That folder is already in the list.");
          const inst = { id, name: name || placeName(game).split(" · ").pop(), source: "folder", origin: "", path: game, owned: false };
          cfg.installs.push(inst);
          await save();
          after ? after(inst) : render();
        });
      }
      const inst = {
        id,
        name: name || (from === "mirror" ? mirrorName(url) : "FINAL FANTASY XI"),
        source: from, origin: from === "mirror" ? url : "", path: `${filesDir()}/Installs/${id}`, owned: true,
      };
      cfg.installs.push(inst);
      await save();
      closeSheet();
      if (after) after(inst);
      else showTab("game");
      from === "mirror" ? runMirror(inst, true) : runDevice(inst, true);
    });
    wireSheet(body);
  };
  draw();
}

// An install done (or stopped): its game folder found, the accounts on its own folder moved to it;
// one that was new and came to nothing is dropped
async function settle(inst, fresh, error) {
  const was = inst.path;
  const got = await invoke("install_locate", { id: inst.id }).catch(() => ({ game: null, bytes: 0 }));
  if (got.game) {
    inst.path = got.game;
    for (const a of cfg.accounts) if (samePath(a.game_path, was)) a.game_path = got.game;
    delete installs[was];
    await refreshInstall(got.game);
  } else if (fresh && got.bytes < 1e6) {
    await invoke("install_remove", { id: inst.id }).catch(() => {});
    cfg.installs = cfg.installs.filter((i) => i !== inst);
    for (const a of cfg.accounts) if (samePath(a.game_path, was)) a.game_path = "";
  } else await refreshInstall(inst.path);
  await save();
  job = null;
  gameDefs = await invoke("game_files_defaults").catch(() => gameDefs);
  render();
  if (error && error !== "Stopped.") oops(error);
}

async function runMirror(inst, fresh) {
  job = { id: inst.id, kind: "mirror", progress: null };
  render();
  let error = "";
  try {
    await invoke("install_from_url", { id: inst.id, url: inst.origin });
  } catch (e) {
    error = String(e);
  }
  await settle(inst, fresh, error);
}
listen("install-progress", ({ payload }) => {
  if (job?.id !== payload.id) return;
  job.progress = payload.progress;
  if (tab === "game") render();
});

async function runDevice(inst, fresh) {
  job = { id: inst.id, kind: "device", progress: { label: "Pick the folder", fraction: null, detail: "" } };
  render();
  try {
    await invoke("install_from_device", { id: inst.id });
  } catch (e) {
    return settle(inst, fresh, String(e));
  }
  for (;;) {
    await new Promise((r) => setTimeout(r, 800));
    const s = await invoke("install_device_status", { id: inst.id }).catch(() => ({ state: "copying" }));
    if (s.folder && !inst.origin) inst.origin = s.folder;
    if (s.state === "done") return settle(inst, fresh, "");
    if (s.state === "cancelled") return settle(inst, fresh, "");
    if (s.state === "failed") return settle(inst, fresh, s.error || "The copy failed.");
    job.progress =
      s.state === "picking"
        ? { label: "Pick the folder", fraction: null, detail: "" }
        : { label: "Copying", fraction: s.total ? s.done / s.total : null, detail: s.total ? `${gb(s.done)} of ${gb(s.total)} · ${s.file || ""}` : s.file || "" };
    if (tab === "game") render();
  }
}

// Deleting one the launcher made (or, for Square Enix's, what is downloaded of it), or forgetting one
// it was pointed at. The accounts that played it are left without one.
async function removeInstall(inst, discard) {
  const users = usersOf(inst);
  const who = users.length ? ` ${users.map(label).join(", ")} will have no game until you choose another install for ${users.length === 1 ? "it" : "them"}.` : "";
  const question = discard
    ? `Discard the ${gb(gameDefs?.partial?.downloaded || 0)} downloaded so far? The install starts over next time.`
    : inst.owned
      ? `Delete “${inst.name}” from this phone? It can't be undone: playing it again means installing it again.${who} Accounts, settings and addons stay.`
      : `Forget “${inst.name}”? Its folder stays where it is.${who}`;
  if (!(await ask(question, discard ? "Discard" : inst.owned ? "Delete" : "Forget"))) return;
  if (job?.id === inst.id) await invoke("install_cancel", { id: inst.id });
  if (!inst.owned) {
    cfg.installs = cfg.installs.filter((i) => i !== inst);
    await save();
    return render();
  }
  busy(discard ? "Discarding the download" : `Deleting ${inst.name}`, "");
  try {
    const freed = await invoke("install_remove", { id: inst.id });
    cfg.installs = cfg.installs.filter((i) => i.id !== inst.id);
    for (const a of users) a.game_path = "";
    await save();
    for (const k of Object.keys(installs)) delete installs[k];
    gameDefs = await invoke("game_files_defaults").catch(() => gameDefs);
    await Promise.all([gameDefs?.game, ...cfg.installs.map((i) => i.path)].filter(Boolean).map(refreshInstall));
    idle();
    render();
    if (freed) setTimeout(() => toast(`Done: ${size(freed)} freed.`, { kind: "ok" }), 50);
  } catch (err) {
    idle();
    oops(String(err));
    render();
  }
}

// A folder, picked by browsing (deck.rs list_dirs) or typed: this app's own storage first, which it
// may always read (Android/data/<app>/files: copy folders there over USB or with a file manager),
// and the phone's shared storage and cards, which it reads only with Android's permission.
const filesDir = () => (gameDefs?.root || "").replace(/\/PlayOnline\/?$/, "");
const datsHome = () => filesDir();
// iOS: the same browser, in the app's Documents (all of the phone an app may read on its own)
function askFolderIOS(title, note, value, done, cancel) {
  const docs = gameDefs.documents;
  const body = openSheet(`
    <div class="sheet-head"><h1>${esc(title)}</h1>${cancel ? '<button class="chip" data-act="back">Back</button>' : ""}</div>
    <p class="note">${esc(note)} In Finder: your iPhone, Files, XI on Anything; or the Files app: On My iPhone, XI on Anything.</p>
    <ul class="rows" id="folder-list"></ul>
    <div class="sheet-actions"><button class="primary" id="folder-ok">Use this folder</button></div>`);
  const list = $("#folder-list", body);
  let at = value && value.startsWith(docs) ? value : docs;
  const go = async (path) => {
    try {
      const l = await invoke("list_dirs", { path });
      at = l.path;
      toast.dismiss("folder");
      const name = at === docs ? "XI on Anything" : at.slice(docs.length + 1);
      list.innerHTML =
        `<li><span class="grow"><span class="title">${esc(name)}</span></span></li>` +
        (at !== docs && l.parent ? `<li><button class="grow" data-dir="${esc(l.parent)}"><span class="title">↑ Up</span></button></li>` : "") +
        (l.game ? '<li><span class="state ok"></span><span class="grow"><span class="title">FINAL FANTASY XI is here</span></span></li>' : "") +
        (l.dirs.length || at !== docs ? "" : '<li><span class="grow"><span class="sub">Nothing here yet: copy the FINAL FANTASY XI folder in first.</span></span></li>') +
        l.dirs.map((n) => `<li><button class="grow" data-dir="${esc(at.replace(/\/$/, "") + "/" + n)}"><span class="title">${esc(n)}</span></button><svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></li>`).join("");
      list.querySelectorAll("[data-dir]").forEach((b) => b.addEventListener("click", () => go(b.dataset.dir)));
    } catch (e) {
      toast(e, { kind: "error", key: "folder" });
    }
  };
  $('[data-act="back"]', body)?.addEventListener("click", cancel);
  $("#folder-ok", body).addEventListener("click", () => {
    if (!cancel) closeSheet();
    done(at);
  });
  go(at);
}
function askFolder(title, note, value, done, cancel) {
  if (IOS && gameDefs?.documents) return askFolderIOS(title, note, value, done, cancel);
  let at = value || filesDir() || "/storage/emulated/0";
  const body = openSheet(`
    <div class="sheet-head"><h1>${esc(title)}</h1>${cancel ? '<button class="chip" data-act="back">Back</button>' : ""}</div>
    <p class="note">${esc(note)}</p>
    <div class="chips" style="margin-top:4px">${filesDir() ? `<button class="chip" data-root="${esc(filesDir())}">This app's storage</button>` : ""}<button class="chip" data-root="/storage/emulated/0">Phone storage</button></div>
    <label class="field"><span>Folder</span><input id="folder-path" class="mono" autocapitalize="off" autocorrect="off"></label>
    <ul class="rows" id="folder-list"></ul>
    <div class="sheet-actions"><button class="primary" id="folder-ok">Use this folder</button><button class="secondary" id="folder-access">Allow all-files access</button></div>
    <p class="note">Folders outside this app's storage need Android's all-files access. Allow it, come back, and tap Phone storage again.</p>`);
  const input = $("#folder-path", body), list = $("#folder-list", body);
  const go = async (path) => {
    try {
      const l = await invoke("list_dirs", { path });
      at = l.path;
      input.value = at;
      toast.dismiss("folder");
      list.innerHTML =
        (l.parent ? `<li><button class="grow" data-dir="${esc(l.parent)}"><span class="title">↑ Up</span></button></li>` : "") +
        (l.game ? '<li><span class="state ok"></span><span class="grow"><span class="title">FINAL FANTASY XI is here</span></span></li>' : "") +
        l.dirs.map((n) => `<li><button class="grow" data-dir="${esc(at.replace(/\/$/, "") + "/" + n)}"><span class="title">${esc(n)}</span></button><svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></li>`).join("");
      list.querySelectorAll("[data-dir]").forEach((b) => b.addEventListener("click", () => go(b.dataset.dir)));
    } catch (e) {
      input.value = path;
      list.innerHTML = "";
      const why = /ermission|denied/i.test(String(e))
        ? "Android does not let this app read that folder yet. Tap Allow all-files access, allow it, then tap Phone storage again."
        : String(e);
      toast(why, { kind: "error", key: "folder" });
    }
  };
  body.querySelectorAll("[data-root]").forEach((b) => b.addEventListener("click", () => go(b.dataset.root)));
  $("#folder-access", body)?.addEventListener("click", async () => {
    if (await invoke("all_files_access").catch(() => false)) return toast("All-files access is already allowed.", { kind: "ok" });
    await invoke("request_all_files_access").catch((e) => oops(String(e)));
  });
  input.addEventListener("change", () => go(input.value.trim()));
  $('[data-act="back"]', body)?.addEventListener("click", cancel);
  $("#folder-ok", body).addEventListener("click", () => {
    const dir = input.value.trim();
    if (!dir) return;
    if (!cancel) closeSheet();
    done(dir);
  });
  go(at);
}

// Square Enix's installer, downloaded and installed, once there's room and the player says so
async function askDownload() {
  const left = gameDefs ? gameDefs.download_bytes - (gameDefs.partial?.downloaded || 0) : 0;
  const free = gameDefs?.free_bytes;
  if (free != null && gameDefs && free < gameDefs.needed_bytes - (gameDefs.partial?.downloaded || 0))
    return oops(`Not enough room: the install needs ${gb(gameDefs.needed_bytes)} free and this phone has ${gb(free)}.`), false;
  if (left > 0 && !(await ask(`Download ${gb(left)} from Square Enix? It's large: use Wi-Fi. It goes on with the app in the background.`, "Download", false))) return false;
  installGame(null);
  return true;
}

async function installGame(from) {
  gameJob = { progress: null };
  render();
  try {
    const got = await invoke("install_game", { from });
    // the install is every account's that has none of its own (or one whose folder has no game now)
    for (const a of cfg.accounts) if (!a.game_path || installs[a.game_path]?.found === false) a.game_path = got.game;
    await save();
    gameJob = null;
    await refreshInstall(got.game);
    await ensureInstalls();
    if (got.update_error) toast("Installed, but the update after it did not finish: " + got.update_error, { kind: "error" });
  } catch (err) {
    gameJob = null;
    oops(String(err));
  }
  gameDefs = await invoke("game_files_defaults").catch(() => gameDefs);
  render();
}
listen("game-files-progress", ({ payload }) => {
  if (!gameJob) gameJob = { progress: null };
  gameJob.progress = payload;
  if (tab === "game" || tab === "play") render();
});

// --- Addons ---------------------------------------------------------------------------------------------
// The desktop window's (main.js renderAddons): a tab per kind, Installed / Popular / All / Updates,
// each addon on or off, updated or removed, or installed from the registry or from a folder or .zip.
const KIND_NAMES = { ashita: "Ashita", windower: "Windower", xi: "XI on Anything" };
let addonKind = "ashita", addonShow = "installed", addonBusy = "", addonSaid = "", addonArmed = "";
const ago = (secs) => {
  const s = Math.max(0, Date.now() / 1000 - secs);
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};

async function loadAddons(refresh) {
  if (!account()) return;
  addonBusy = refresh ? "Checking for updates…" : addonBusy;
  renderAddons();
  try {
    addonCat = await invoke("addons_catalog", { account: selected, refresh });
    // the first time: the kind it has addons of
    if (!refresh && !addonCat.addons.some((x) => x.kind === addonKind && x.installed)) {
      const k = Object.keys(KIND_NAMES).find((k) => addonCat.addons.some((x) => x.kind === k && x.installed));
      if (k) addonKind = k;
      else addonShow = "all";
    }
  } catch (err) {
    addonSaid = String(err);
  }
  if (refresh) addonBusy = "";
  render();
}

// one change, then the catalog again
async function addonDo(command, args, busy) {
  addonArmed = "";
  addonBusy = busy;
  addonSaid = "";
  renderAddons();
  try {
    await invoke(command, { account: selected, ...args });
    addonCat = await invoke("addons_catalog", { account: selected, refresh: false });
  } catch (err) {
    addonSaid = String(err);
  }
  addonBusy = "";
  renderAddons();
}

function renderAddons() {
  const list = $("#addons-list");
  const a = account();
  if (!a) return (list.innerHTML = '<p class="note">Add an account first: addons are per account.</p>');
  const has = { installed: (x) => x.installed, popular: (x) => x.popular, all: (x) => x.installed || x.listed, updates: (x) => x.update };
  const all = addonCat?.addons || [];
  const ofKind = all.filter((x) => x.kind === addonKind);
  document.querySelectorAll("#addon-kinds [data-kind]").forEach((b) => {
    const n = all.filter((x) => x.kind === b.dataset.kind && x.installed).length;
    b.classList.toggle("on", b.dataset.kind === addonKind);
    b.innerHTML = esc(KIND_NAMES[b.dataset.kind]) + (n ? ` <span class="count">${n}</span>` : "");
  });
  document.querySelectorAll("#addon-show [data-show]").forEach((b) => {
    const s = b.dataset.show, n = ofKind.filter(has[s]).length;
    b.classList.toggle("on", s === addonShow);
    b.innerHTML = s[0].toUpperCase() + s.slice(1) + (n && s !== "all" ? ` <span class="count">${n}</span>` : "");
    b.hidden = s === "updates" && !n && addonShow !== "updates";
  });
  const q = $("#addons-search").value.trim().toLowerCase();
  const shown = ofKind
    .filter((x) => has[addonShow](x) && (!q || [x.title, x.name, x.author, x.description, x.repo].some((t) => (t || "").toLowerCase().includes(q))))
    .sort((x, y) => (addonShow === "installed" ? y.enabled - x.enabled : addonShow === "all" ? y.popular - x.popular : 0));
  const busy = !!addonBusy;
  list.innerHTML = "";
  for (const x of shown.slice(0, 200)) {
    const key = `${x.kind}/${x.name}`;
    const row = document.createElement("div");
    row.className = "addon" + (x.installed && !x.enabled ? " off" : "");
    const tags = [
      x.popular && addonShow !== "popular" && '<span class="tag">Popular</span>',
      x.origin && '<span class="tag file">From file</span>',
      x.update && addonShow !== "updates" && '<span class="tag update">Update</span>',
    ].filter(Boolean).join("");
    const by = [x.version && `v${x.version}`, x.author && `by ${x.author}`, x.repo && `github.com/${x.repo}`,
      x.origin ? `from ${x.origin}` : x.installed && !x.listed && "installed by hand"].filter(Boolean).join(" · ");
    row.innerHTML = `<div class="addon-top"><span class="addon-name">${esc(x.title || x.name)}${tags}</span>
        ${x.installed ? `<button class="switch ${x.enabled ? "on" : ""}" aria-label="On" ${busy ? "disabled" : ""}></button>` : ""}</div>
      ${by ? `<p class="addon-by">${esc(by)}</p>` : ""}${x.description ? `<p class="addon-desc">${esc(x.description)}</p>` : ""}
      <div class="addon-acts"></div>`;
    const acts = $(".addon-acts", row);
    const button = (text, cls, fn) => {
      const b = document.createElement("button");
      b.className = "chip " + cls;
      b.textContent = text;
      b.disabled = busy;
      b.addEventListener("click", fn);
      acts.append(b);
    };
    if (x.installed) {
      $(".switch", row).addEventListener("click", () => addonDo("addons_enable", { name: x.name, on: !x.enabled }, ""));
      if (x.update) button("Update", "on", () => addonDo("addons_install", { kind: x.kind, name: x.name }, `Updating ${x.title}…`));
      button(addonArmed === key ? "Remove?" : "Remove", "danger", () => {
        if (addonArmed !== key) return (addonArmed = key), renderAddons();
        addonDo("addons_remove", { kind: x.kind, name: x.name }, `Removing ${x.title}…`);
      });
    } else if (x.listed) button("Install", "on", () => addonDo("addons_install", { kind: x.kind, name: x.name }, `Installing ${x.title}…`));
    list.append(row);
  }
  if (!shown.length) {
    const kind = KIND_NAMES[addonKind];
    list.innerHTML = `<p class="note">${!addonCat ? "Loading…"
      : q ? "No addon matches."
      : addonShow === "updates" ? "Everything installed is up to date."
      : addonShow === "installed" ? `No ${kind} addons installed yet.${addonKind === "xi" ? "" : " Pick one from Popular,"} or install one from a folder or .zip (⋮).`
      : addonKind === "xi" ? "XI on Anything's own addons have no registry yet: install one from a folder or .zip (⋮)."
      : "The registry could not be loaded."}</p>`;
  }
  const srcs = (addonCat?.sources || []).filter((x) => x.kind === addonKind && x.commit);
  $("#addons-note").textContent = addonBusy || addonSaid || addonCat?.note ||
    (srcs.length ? srcs.map((x) => `${x.repo} @ ${x.branch}`).join(" · ") + `, checked ${ago(Math.min(...srcs.map((x) => x.fetched)))}` : "");
  const updates = ofKind.filter((x) => x.update);
  $("#addons-update-all").hidden = !updates.length || busy;
  $("#addons-update-all").textContent = `Update all (${updates.length})`;
}
document.querySelectorAll("#addon-kinds [data-kind]").forEach((b) => b.addEventListener("click", () => ((addonKind = b.dataset.kind), (addonArmed = ""), renderAddons())));
document.querySelectorAll("#addon-show [data-show]").forEach((b) =>
  b.addEventListener("click", () => {
    addonShow = b.dataset.show;
    addonArmed = "";
    // the registry, when nothing of it is here yet
    if (addonShow !== "installed" && addonCat && !addonCat.addons.some((x) => x.listed)) loadAddons(true);
    else renderAddons();
  })
);
$("#addons-search").addEventListener("input", renderAddons);
$("#addons-update-all").addEventListener("click", async () => {
  const updates = (addonCat?.addons || []).filter((x) => x.kind === addonKind && x.update);
  for (const [i, x] of updates.entries())
    await addonDo("addons_install", { kind: x.kind, name: x.name }, `Updating ${x.title} (${i + 1} of ${updates.length})…`);
});
// the rest: check for updates, install from a folder or a .zip
$("#addons-more").addEventListener("click", () => {
  const body = openSheet(`<div class="sheet-head"><h1>Addons</h1></div>
    <ul class="rows">
      <li><button class="grow" data-act="check"><span class="title">Check for updates</span><span class="sub">Ask the registries again</span></button></li>
      <li><button class="grow" data-act="file"><span class="title">Install from a folder or .zip</span><span class="sub">An addon's folder, or a .zip of it, in this app's storage</span></button></li>
    </ul>`);
  $('[data-act="check"]', body).addEventListener("click", () => (closeSheet(), loadAddons(true)));
  $('[data-act="file"]', body).addEventListener("click", () =>
    askFolder("Install an addon", "Pick the addon's folder, or type the path of a .zip of it.", filesDir(), async (path) => {
      addonBusy = `Installing ${path.split("/").pop()}…`;
      addonSaid = "";
      renderAddons();
      try {
        const r = await invoke("addons_install_file", { account: selected, path, kind: addonKind });
        addonCat = await invoke("addons_catalog", { account: selected, refresh: false });
        const kinds = [...new Set(r.installed.map((k) => k.split("/")[0]))];
        if (kinds.length && !kinds.includes(addonKind)) addonKind = kinds[0];
        addonShow = "installed";
        addonSaid = [r.installed.length && `Installed ${r.installed.map((k) => k.split("/")[1]).join(", ")}.`, r.note].filter(Boolean).join(" ");
      } catch (err) {
        addonSaid = String(err);
      }
      addonBusy = "";
      renderAddons();
    })
  );
});
listen("addons-progress", ({ payload }) => {
  if (addonBusy) addonBusy = payload;
  $("#addons-note").textContent = payload;
});

// --- Settings -------------------------------------------------------------------------------------------
// The desktop window's settings (settings-data.js), less what a phone has no use for: the window
// and its resolution (the phone sizes the game to its screen), a mouse cursor, the occlusion probe,
// the Mac's Command key and the PC's paths; and fx.txt's rows, the modern renderer's, which the
// phone's renderer does not have (its effects are off). The same stores as the desktop's.
const PHONE_SKIP = new Set(["window_mode", "window_width", "hardware_mouse", "gpu_probe", "cmd_ctrl", "gfx"]);
const phoneRow = (r) => r.head || (r.src !== "fx" && !rowKeys(r).some((k) => PHONE_SKIP.has(k)));
function phoneSections() {
  return SECTIONS.map((s) => {
    const rows = s.rows.filter(phoneRow);
    // a heading with nothing under it goes too
    return { ...s, rows: rows.filter((r, i) => !r.head || (rows[i + 1] && !rows[i + 1].head)) };
  }).filter((s) => s.rows.some((r) => !r.head));
}
let gameDefaults = null; // game_defaults: GameSettings::default(), each row's default and reset

function renderSettings() {
  const box = $("#settings-body");
  const sections = gameDefaults ? phoneSections() : [];
  const changed = (s) => s.rows.some(rowChanged);
  box.innerHTML = `
    <h2>Game</h2>
    <ul class="rows">${sections
      .map((s) => `<li><button class="grow" data-section="${s.id}"><span class="title">${esc(s.title)}${changed(s) ? ' <span class="changed-dot"></span>' : ""}</span><span class="sub">${esc(s.rows.filter((r) => !r.head).map((r) => r.label).join(", "))}</span></button><svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></li>`)
      .join("")}</ul>
    ${sections.some(changed) ? '<button class="secondary" data-act="reset-all" style="margin-top:12px">Reset all game settings</button>' : ""}
    <h2>About</h2>
    <ul class="rows">
      <li><a class="grow" href="https://github.com/ff-on-anything/xi-on-anything"><span class="title">XI on Anything</span><span class="sub">Launcher ${esc(about?.version || "")} · GitHub</span></a></li>
      <li><a class="grow" href="https://discord.gg/4vUKPgyvEp"><span class="title">Join the Discord</span><span class="sub">Questions, help and news</span></a></li>
    </ul>`;
  // the phone's web view drops links to other sites: the system opens them
  box.querySelectorAll("a[href]").forEach((a) =>
    a.addEventListener("click", (e) => {
      e.preventDefault();
      invoke("plugin:opener|open_url", { url: a.href }).catch((err) => oops(String(err)));
    })
  );
  box.querySelectorAll("[data-section]").forEach((b) => b.addEventListener("click", () => openSection(b.dataset.section)));
  $('[data-act="reset-all"]', box)?.addEventListener("click", async () => {
    if (!(await ask("Put every game setting back to its default?", "Reset"))) return;
    for (const s of sections) for (const r of s.rows) if (!r.head && rowChanged(r)) await resetRow(r);
    renderSettings();
  });
}

// one section in a sheet, its rows drawn again after each change
async function openSection(id) {
  adv = await invoke("advanced_read").catch(() => ({ fx: {}, modern: {} }));
  const draw = () => {
    const sec = phoneSections().find((s) => s.id === id);
    const body = openSheet(`
      <div class="sheet-head"><h1>${esc(sec.title)}</h1><button class="chip" data-act="done">Done</button></div>
      ${sec.note ? `<p class="note">${esc(sec.note)}</p>` : ""}
      <div class="set-rows"></div>
      <div class="sheet-actions"><button class="secondary" data-act="reset" ${sec.rows.some(rowChanged) ? "" : "disabled"}>Reset this section</button></div>`);
    const rows = $(".set-rows", body);
    for (const r of sec.rows) rows.append(r.head ? Object.assign(document.createElement("h2"), { textContent: r.head }) : phoneSettingRow(r, draw));
    $('[data-act="done"]', body).addEventListener("click", () => (closeSheet(), renderSettings()));
    $('[data-act="reset"]', body).addEventListener("click", async () => {
      for (const r of sec.rows) if (!r.head && rowChanged(r)) await resetRow(r);
      draw();
    });
  };
  draw();
}

async function setGame(values) {
  Object.assign(cfg.game, values);
  await save();
}
// fx.txt or modern.cfg lines: {key: value, or null for the default}
async function setFile(src, values) {
  for (const [k, v] of Object.entries(values)) {
    await invoke("advanced_set", { file: src, key: k, value: v === null ? null : String(v) });
    if (v === null) delete adv[src][k];
    else adv[src][k] = String(v);
  }
}
// as the desktop window's setRow (main.js), without drawing
async function setRow(r, v) {
  if (!r.src) return setGame({ [r.key]: v });
  if (r.type === "fps") {
    if (cfg.game.fps_divisor !== 1) await setGame({ fps_divisor: 1 }); // the old setting's copy stays out of the way
    await setFile("modern", v === 60 ? { fps_divisor: null, fps_limit: null } : v === 30 ? { fps_divisor: 2, fps_limit: null } : { fps_divisor: 0, fps_limit: v });
  } else if (r.type === "hidebit") {
    const h = (parseInt(adv.modern.hide ?? "0", 10) & ~(1 << r.bit)) | (v ? 1 << r.bit : 0);
    await setFile("modern", { hide: h || null });
  } else await setFile(r.src, { [r.key]: v === null || near(v, r.def) ? null : r.pair ? `${v}x${v}` : v });
}
function resetRow(r) {
  if (!r.src) return setGame(Object.fromEntries(rowKeys(r).map((k) => [k, gameDefaults[k]])));
  return setRow(r, r.type === "fps" ? 60 : r.type === "hidebit" ? 0 : null);
}

// a row: its label, control and reset, then its hint and default
function phoneSettingRow(r, redraw) {
  const row = document.createElement("div");
  row.className = "set-row" + (rowChanged(r) ? " changed" : "");
  row.innerHTML = `<div class="set-top"><span class="set-label"></span><span class="set-ctl"></span><button class="set-reset" aria-label="Back to the default">↺</button></div><p class="set-hint"></p>`;
  $(".set-label", row).textContent = r.label;
  $(".set-hint", row).textContent = (r.hint ? r.hint + " " : "") + `Default: ${defaultText(r)}.`;
  $(".set-reset", row).addEventListener("click", async () => (await resetRow(r), redraw()));
  const ctl = $(".set-ctl", row);
  const v = r.src ? fileValue(r) : cfg.game[r.key];
  const apply = async (val) => (await setRow(r, val), redraw());
  if (r.type === "toggle" || r.type === "hidebit") {
    const on = r.type === "hidebit" ? !v : !!v; // a menu item's switch: on is shown
    ctl.innerHTML = `<button class="switch ${on ? "on" : ""}" aria-label="${esc(r.label)}"></button>`;
    $(".switch", ctl).addEventListener("click", () => apply(r.type === "hidebit" ? (on ? 1 : 0) : r.src ? (on ? 0 : 1) : !on));
  } else if (r.type === "select" || r.type === "fps") {
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", r.label);
    r.options.forEach(([, text], i) => sel.add(new Option(text, i)));
    const i = r.options.findIndex((o) => near(o[0], v));
    if (i < 0) (sel.add(new Option(String(v), "other")), (sel.value = "other"));
    else sel.value = i;
    sel.addEventListener("change", () => sel.value !== "other" && apply(r.options[sel.value][0]));
    ctl.append(sel);
  } else if (r.type === "range") {
    row.classList.add("wide");
    ctl.innerHTML = `<span class="range"><input type="range" min="${r.min}" max="${r.max}" step="${r.step}"><output class="mono"></output></span>`;
    const inp = $("input", ctl), out = $("output", ctl);
    const show = () => (out.textContent = String(+(+inp.value).toFixed(r.step === 1 ? 0 : 2)));
    inp.value = rowUnset(r, v) ? r.min : v;
    if (rowUnset(r, v)) out.textContent = r.unset;
    else show();
    inp.setAttribute("aria-label", r.label);
    inp.addEventListener("input", show);
    inp.addEventListener("change", () => apply(r.src ? +(+inp.value).toFixed(r.max - r.min < 1 ? 3 : 2) : parseInt(inp.value, 10)));
  } else if (r.type === "size") {
    row.classList.add("wide");
    const [kw, kh] = r.keys;
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", r.label);
    r.sizes.forEach((s, i) => sel.add(new Option(sizeLabel(s), i)));
    sel.add(new Option("Custom…", "custom"));
    const i = r.sizes.findIndex((s) => s[0] === cfg.game[kw] && s[1] === cfg.game[kh]);
    sel.value = i >= 0 ? i : "custom";
    const custom = document.createElement("span");
    custom.className = "pair";
    custom.innerHTML = '<input type="number" inputmode="numeric" min="0" max="16384" class="mono"><span>×</span><input type="number" inputmode="numeric" min="0" max="16384" class="mono">';
    custom.hidden = i >= 0;
    const [w, h] = custom.querySelectorAll("input");
    w.value = cfg.game[kw];
    h.value = cfg.game[kh];
    sel.addEventListener("change", async () => {
      if (sel.value === "custom") return (custom.hidden = false), w.focus();
      const s = r.sizes[sel.value];
      await setGame({ [kw]: s[0], [kh]: s[1] });
      redraw();
    });
    const commit = async () => {
      const nw = parseInt(w.value, 10), nh = parseInt(h.value, 10);
      if (nw >= 0 && nh >= 0) (await setGame({ [kw]: nw, [kh]: nh }), redraw());
    };
    w.addEventListener("change", commit);
    h.addEventListener("change", commit);
    ctl.append(sel, custom);
  }
  return row;
}

// --- start ----------------------------------------------------------------------------------------------
async function start() {
  cfg = await invoke("get_config");
  invoke("list_art", { folder: "wallpapers" }).then((files) => {
    walls = [DEFAULT_WALL, ...files.filter((f) => f !== DEFAULT_WALL)].map(wallInfo).sort((x, y) => x.order - y.order);
  }).catch(() => {});
  invoke("portrait_groups").then((g) => (portraitGroups = g)).catch(() => {});
  about = await invoke("get_defaults").catch(() => null);
  gameDefaults = await invoke("game_defaults").catch(() => null);
  gameDefs = await invoke("game_files_defaults").catch(() => null);
  await PROV.ready;
  selected = cfg.accounts.some((a) => a.id === cfg.last_account) ? cfg.last_account : cfg.accounts[0]?.id ?? null;
  // an install already in this app's folder (a copy, an earlier install): every account without
  // one of its own plays it
  if (gameDefs?.game && (await refreshInstall(gameDefs.game))?.found) {
    let changed = false;
    for (const a of cfg.accounts) if (!a.game_path) ((a.game_path = gameDefs.game), (changed = true));
    if (changed) await save();
  }
  await ensureInstalls();
  const a = account();
  if (a) await refreshInstall(gamePath(a));
  render();
  if (a) loadAddons(false);
  if (!a) openEditor(null);
  // a test run on a device no one can tap (XI_AUTOPLAY_PASSWORD at launch): Play at once
  const auto = await invoke("autoplay").catch(() => null);
  if (auto != null && a) play(a, { password: auto });
}
start().catch((err) => setError(String(err)));
