// The launcher window: the "Login Window" design. Everything persistent
// lives in the Rust side's launcher.json and the keychain; this page edits it and saves on change.
//
// Home is the account picker. Sign in runs `login` (an account provider's own sign-in, or a private
// server's auth), Play runs `launch`. What depends on an account's kind asks the provider's hooks
// (provider.js). Accounts are managed on home itself: the "+" card
// adds one, the pencil by the name edits the selected one, the button over its card changes its
// portrait, and a card's right-click menu edits, moves or deletes it. Sheets: the account setup
// (wizard.js), Settings (the game's own settings), Portrait and Background (the account's look),
// Addons, Phone.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const dialog = window.__TAURI__.dialog;

const $ = (s) => document.querySelector(s);
const IS_MAC = /Mac/.test(navigator.userAgent);
if (IS_MAC) document.documentElement.classList.add("mac");

// Portraits are the faces in portraits/faces/, grouped by portraits/portrait_faces.csv
// (art.rs); an account without one shows its initial on a colour. Wallpapers are the pictures in
// wallpapers/, Default.jpeg unless the account picked another. Both are served as art://.
const COLORS = [
  ["Gold", "#d9b86a"], ["Sky", "#8fc3e8"], ["Sage", "#9ad19a"], ["Rose", "#e8a0c0"], ["Sand", "#c9a77c"], ["Amber", "#f0c070"],
  ["Steel", "#90a8d0"], ["Lilac", "#b0a0e0"], ["Clay", "#c07a6a"], ["Teal", "#7ab0c0"], ["Moss", "#90a070"], ["Plum", "#a07090"],
];
// custom schemes: art://localhost on macOS and Linux (WebKit), http://art.localhost on Windows (WebView2)
const ART = /Windows/.test(navigator.userAgent) ? "http://art.localhost/" : "art://localhost/";
const DEFAULT_WALL = "Default.jpeg";
const CEXI_WALL = "CatsEyeXI.jpeg";
// The private servers the launcher knows (config.rs Profile): their own tab in Add / Edit, the
// server prefilled, their DATs folder required, and their wallpaper when the account picks none.
const PRESETS = {
  phoenix: { name: "Phoenix XI", server: "game.phoenix-xi.com", wall: DEFAULT_WALL, dats: "" },
  cexi: { name: "CatsEyeXI", server: "server.catseyexi.com", wall: CEXI_WALL, dats: "its launcher's Ashita/polplugins/DATs" },
};
const preset = (profile) => (profile && profile !== "none" ? PRESETS[profile] : null);
// an account's wallpaper when it has chosen none: its server's, for a server the launcher knows
const defaultWall = (a) => preset(a?.profile)?.wall ?? DEFAULT_WALL;
const wallUrl = (file) => `${ART}wallpapers/${encodeURIComponent(file || DEFAULT_WALL)}`;
// The wallpapers' series, by file name; anything else is "Other".
const WALL_SERIES = [
  ["FINAL FANTASY THE SPIRITS WITHIN", "The Spirits Within"], ["FINAL FANTASY XI", "FINAL FANTASY XI"],
  ["FINAL FANTASY X", "FINAL FANTASY X"], ["Chocobo", "Chocobo"], ["Natsumi", "Natsumi"], ["CatsEyeXI", "CatsEyeXI"],
];
// "FINAL_FANTASY_XI_SCREEN_1.041.jpg" -> { series: "FINAL FANTASY XI", name: "Screen 1", order: 41 }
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
let portraitGroups = []; // [{ title, faces: [{ file, name, credit }] }]
const INITIALS = "Initials";
const DEFAULT_PORTRAIT = "hnf000_0.png"; // a new account's default face
const faceUrl = (file) => `${ART}portraits/faces/${encodeURIComponent(file)}`;

let cfg = null;
let selected = null; // account id
let phase = "select"; // select | otp | busy | ready
let otpFor = "login"; // what the one-time password is for: login | play
let readyLine = "";
let gameDefaults = null;
let paths = null;
const installs = {}; // game_path -> install_info
const runtimes = {}; // game_path -> client_status (the recompiled client's runtime version)
const pending = {}; // account id -> passwords typed in the form but not remembered

// --- accounts ---------------------------------------------------------------------------------------
const account = () => cfg.accounts.find((a) => a.id === selected);
const label = (a) => a.name || a.login || "New account";
const initial = (a) => (label(a).trim()[0] || "?").toUpperCase();
const color = (a) => a.color || COLORS[Math.max(0, cfg.accounts.indexOf(a)) % COLORS.length][1];
// An account's portrait on a 2:3 element: its face, else its initial on its colour.
function paintPortrait(el, a) {
  el.style.background = a.portrait ? `#0d1117 url("${faceUrl(a.portrait)}") center / cover no-repeat` : color(a);
  el.textContent = a.portrait ? "" : initial(a);
}
const kindName = (a) => (isProv(a) ? hook("kindName", a, PROV.label) : preset(a.profile)?.name ?? "Private");
const sub = (a) => (isProv(a) ? hook("sub", a, a.login || "") : `${a.login || "?"} @ ${a.server || "?"}`);
// the provider's second password, when its account has one: { label } or null
const secondPassword = (a) => (isProv(a) ? hook("secondPassword", a, null) : null);

function newId() {
  return "acct-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

async function save() {
  await invoke("save_config", { cfg });
}

// --- motion -----------------------------------------------------------------------------------------
// Most motion is CSS (the end of style.css). An element's entrance animation plays each time it is
// unhidden. The helpers here cover what CSS cannot see: leaving, replays and moves.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const SPRING = "cubic-bezier(.25, 1.25, .4, 1)";

// Runs fn when el's own animation ends, or after ms: a window that is not drawn (minimised,
// hidden) runs no animations, so their end never comes.
function afterAnim(el, ms, fn) {
  let timer = 0;
  const end = (e) => {
    if (e && e.target !== el) return;
    clearTimeout(timer);
    el.removeEventListener("animationend", end);
    fn();
  };
  el.addEventListener("animationend", end);
  timer = setTimeout(end, ms);
}

// Plays a one-shot animation class (shake, pop, swap) again from the start.
function replay(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  afterAnim(el, 600, () => el.classList.remove(cls));
}

// Shows or hides el. Hiding sets `hidden` at once, so state checks stay true, while .leaving keeps
// it drawn for its exit animation.
function setShown(el, on) {
  if (on) {
    el.classList.remove("leaving");
    el.hidden = false;
    return;
  }
  if (el.hidden) return;
  el.hidden = true;
  if (calm.matches) return;
  el.classList.add("leaving");
  afterAnim(el, 400, () => el.hidden && el.classList.remove("leaving"));
}

// render() rebuilds the account cards. These two slide each card from where it was to where it is
// now (FLIP), and fade in the ones that are new.
function cardRects(row) {
  return new Map([...row.querySelectorAll(".avatar")].map((b) => [b.dataset.id, b.getBoundingClientRect()]));
}
function moveCards(row, was) {
  if (calm.matches) return;
  let n = 0;
  for (const b of row.querySelectorAll(".avatar")) {
    const old = was.get(b.dataset.id);
    const now = b.getBoundingClientRect();
    if (!old) {
      const delay = was.size ? 60 : 40 * n++;
      b.animate([{ opacity: 0, transform: "translateY(14px) scale(.9)" }, {}], { duration: 420, delay, easing: SPRING, fill: "backwards" });
      continue;
    }
    const dx = old.left - now.left, dy = old.top - now.top;
    const sx = old.width / now.width, sy = old.height / now.height;
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6 && Math.abs(sx - 1) < 0.02) continue; // a hover lift is 4px
    const from = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
    b.animate([{ transformOrigin: "0 0", transform: from }, { transformOrigin: "0 0", transform: "none" }], { duration: 460, easing: SPRING });
  }
}

// The wallpaper cross-fades: the new picture loads, fades in over the old, and the old goes.
let wallNow = null;
function setWall(url) {
  if (url === wallNow) return;
  wallNow = url;
  const box = $("#wall");
  const show = () => {
    if (wallNow !== url) return; // another pick came first
    const layer = document.createElement("div");
    layer.className = "wall-layer";
    layer.style.backgroundImage = url ? `url("${url}")` : "none";
    box.append(layer);
    const drop = () => [...box.children].forEach((old) => old !== layer && old.remove());
    if (calm.matches || box.children.length === 1) return drop();
    afterAnim(layer, 1200, drop);
  };
  if (!url) return show();
  const img = new Image();
  img.onload = img.onerror = show;
  img.src = url;
}

// --- rendering --------------------------------------------------------------------------------------
// The Mods box (top right): the overlays in the selected account's folders of overlays (XIPivot's
// DATs folder), each with a checkbox; one turned off keeps its path in overlays_off and is left out
// of host64's --dats. Listed again only when the account or its folders change.
let pivotsFor = null;
async function renderPivots(a) {
  const box = $("#pivots");
  const key = a ? a.id + "\n" + a.dats.join("\n") : "";
  setShown(box, a && !PROV.hooks.sideOpen?.() && $("#pivot-list").childElementCount);
  if (key === pivotsFor) return;
  pivotsFor = key;
  const list = $("#pivot-list");
  list.innerHTML = "";
  if (!a) return;
  a.overlays_off ??= [];
  for (const folder of a.dats) {
    const found = await invoke("list_overlays", { folder });
    if (pivotsFor !== key) return; // another account was picked meanwhile
    for (const o of found) {
      const t = document.createElement("label");
      t.className = "check-line";
      t.title = o.path;
      t.innerHTML = '<input type="checkbox"><span class="mono"></span>';
      const check = t.querySelector("input");
      check.checked = !a.overlays_off.includes(o.path);
      t.querySelector("span").textContent = o.name;
      check.addEventListener("change", async () => {
        a.overlays_off = a.overlays_off.filter((p) => p !== o.path);
        if (!check.checked) a.overlays_off.push(o.path);
        await save();
      });
      list.append(t);
    }
  }
  setShown(box, list.childElementCount && !PROV.hooks.sideOpen?.());
}

function render() {
  const a = account();
  renderPivots(a);
  const signed = phase === "ready";
  setWall(wallUrl(a && (a.wallpaper_image || defaultWall(a))));

  // title row
  $("#settings-pill").hidden = !a;
  $("#look-tools").hidden = !a;
  notify("render", a, signed);

  // the picker
  const picking = phase === "select" || phase === "otp";
  // three columns, the selected account alone in the middle one so it stays centred: the accounts
  // before it to its left, the ones after it (and the add button) to its right
  const row = $("#avatars");
  const was = cardRects(row);
  const [before, middle, after] = [0, 1, 2].map(() => document.createElement("div"));
  before.className = "side before";
  middle.className = "middle";
  after.className = "side after";
  row.replaceChildren(before, middle, after);
  let side = before;
  for (const x of cfg.accounts) {
    if (!picking && x.id !== selected) continue;
    const b = document.createElement("button");
    b.className = "avatar" + (x.id === selected ? " on" : "");
    b.dataset.id = x.id;
    paintPortrait(b, x);
    b.title = label(x);
    b.addEventListener("click", () => picking && pick(x.id));
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (picking) openAcctMenu(x.id, e.clientX, e.clientY);
    });
    if (x.id === selected) {
      middle.append(b);
      // its portrait, changed from the button that shows over it on hover (or focus, with a controller)
      if (picking) {
        const pe = document.createElement("button");
        pe.className = "portrait-edit";
        pe.title = "Change portrait";
        pe.innerHTML = '<svg viewBox="0 0 16 16"><path d="M11.2 2.3l2.5 2.5-8.2 8.2-3.1.6.6-3.1z M9.6 3.9l2.5 2.5"/></svg>';
        pe.addEventListener("click", () => openPortrait()); // the settings branch's dialog, for the selected account
        middle.append(pe);
      }
      side = after;
    } else {
      side.append(b);
    }
  }
  if (picking) {
    const add = document.createElement("button");
    add.className = "avatar add";
    add.textContent = "+";
    add.title = "Add account";
    add.dataset.id = "+";
    add.addEventListener("click", () => openEdit(null));
    (middle.childElementCount ? after : middle).append(add);
  }
  moveCards(row, was);
  renderList(a);
  $("#acct-label").textContent = a ? label(a) : "Welcome";
  $("#acct-edit").hidden = !a || phase === "busy";
  $("#acct-kind").textContent = a ? kindName(a) : "";
  $("#acct-sub").textContent = a ? sub(a) : "Add an account to sign in";

  $("#no-accounts").hidden = !!a;
  setShown($("#phase-select"), !!(a && phase === "select"));
  setShown($("#phase-otp"), !!(a && phase === "otp"));
  setShown($("#phase-busy"), !!(a && phase === "busy"));
  setShown($("#phase-ready"), !!(a && phase === "ready"));
  if (phase === "busy") {
    // the sign-in dialog goes at once, so it is never seen over the status dialog
    document.body.classList.remove("signin-open");
    $("#phase-select").classList.remove("leaving");
  }
  if (a && phase === "select") renderSelect(a);
  if (a && phase === "otp") renderOtp(a);
  if (a && phase === "ready") $("#ready-line").textContent = readyLine;
  renderStatus(a);
}

const COG_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6zm5.6 3.6l1.3 1-1.4 2.4-1.5-.6a5 5 0 0 1-1.3.8L10.4 14H7.6l-.3-1.6a5 5 0 0 1-1.3-.8l-1.5.6L3.1 9.8l1.3-1a5 5 0 0 1 0-1.6l-1.3-1L4.5 3.8l1.5.6a5 5 0 0 1 1.3-.8L7.6 2h2.8l.3 1.6a5 5 0 0 1 1.3.8l1.5-.6 1.4 2.4-1.3 1a5 5 0 0 1 0 1.6z" transform="translate(-1.5 0) scale(1.05)"/></svg>';

// the account list in the home panel: one row per account, the selected one banded
function renderList(a) {
  const list = $("#acct-list");
  // a click only moves the band: the rows are rebuilt when an account itself changed
  const sig = cfg.accounts.map((x) => [x.id, label(x), x.portrait, kindName(x)].join("|")).join("\n");
  const same = list.dataset.sig === sig;
  list.dataset.sig = sig;
  if (same) for (const r of list.children) r.classList.toggle("on", r.dataset.id === selected);
  else list.replaceChildren();
  for (const x of same ? [] : cfg.accounts) {
    const r = document.createElement("button");
    r.type = "button";
    r.className = "acct-row" + (x.id === selected ? " on" : "");
    r.dataset.id = x.id;
    r.innerHTML = '<span class="acct-disc"></span><span class="acct-text"><b></b><small></small></span>';
    const disc = r.querySelector(".acct-disc");
    disc.textContent = label(x).trim().charAt(0).toUpperCase();
    if (x.portrait) {
      paintPortrait(disc, x);
      disc.style.backgroundPosition = "center";
      disc.classList.add("face");
    }
    r.querySelector("b").textContent = label(x);
    r.querySelector("small").textContent = kindName(x) || sub(x);
    r.addEventListener("click", () => {
      if (phase !== "select") return;
      for (const o of list.children) o.classList.toggle("on", o === r);
      pick(x.id);
    });
    r.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (phase === "select") openAcctMenu(x.id, e.clientX, e.clientY);
    });
    // a double click or Enter signs in
    const signIn = () => {
      if (phase !== "select") return;
      if (x.id !== selected) pick(x.id);
      $("#acct-signin").click();
    };
    r.addEventListener("dblclick", signIn);
    r.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.target !== r) return;
      e.preventDefault();
      signIn();
    });
    const cog = document.createElement("span");
    cog.className = "acct-cog";
    cog.setAttribute("role", "button");
    cog.title = "Actions";
    cog.innerHTML = COG_SVG;
    cog.addEventListener("click", (e) => {
      e.stopPropagation();
      if (phase !== "select") return;
      openAcctActions(x.id, cog);
    });
    r.append(cog);
    list.append(r);
  }
  $("#acct-add").hidden = false;
  $("#acct-signin").hidden = !a || phase !== "select";
  $("#acct-edit-btn").hidden = !a || phase !== "select";
  $("#dlg-sub").textContent = a ? `${label(a)} · ${kindName(a)}` : "";
  $("#otp-sub").textContent = a ? `${label(a)} · ${kindName(a)}` : "";
  $("#ready-who").textContent = a ? `${label(a)} on ${kindName(a)}` : "";
}

function renderSelect(a) {
  const askPw = !a.password_saved && !pending[a.id]?.password;
  const second = secondPassword(a);
  const askSq = !!second && !a.second_password_saved && !pending[a.id]?.second_password;
  $("#ask-passwords").hidden = !askPw && !askSq;
  $("#ask-password").hidden = !askPw;
  $("#ask-password").placeholder = isProv(a) ? hook("passwordLabel", a, "Password") : "Password";
  $("#ask-second-password").hidden = !askSq;
  if (second) $("#ask-second-password").placeholder = second.label;
  const hint = isProv(a)
    ? hook("selectHint", a, "", { askPw, askSq })
    : "Connects to " + (a.server || "?");
  $("#select-hint").textContent = hint;
}

function renderOtp(a) {
  const v = $("#otp-input").value;
  document.querySelectorAll(".otp-box").forEach((b, i) => {
    if (v[i] && b.textContent !== v[i]) replay(b, "pop");
    b.textContent = v[i] || "";
    b.classList.toggle("cur", i === v.length);
  });
  $("#otp-hint").textContent =
    hook("otpHint", a, `Enter the one-time code for ${a.login}`);
}

function renderStatus(a) {
  const dot = $("#status-dot");
  let text = "";
  if (!a) text = "No account";
  else if (phase === "busy") text = $("#busy-title").textContent;
  else if (phase === "ready") text = "Signed in · " + (isProv(a) ? hook("statusText", a, PROV.label) : a.server);
  else text = isProv(a) ? hook("statusText", a, PROV.label) : a.server || "No server";
  dot.className = "dot " + (phase === "busy" ? "dot-warn" : "dot-ok");
  $("#status-text").textContent = text;
  const info = a && installs[a.game_path];
  const client = info && info.found ? info.version : "—";
  const st = a && !cfg?.host_program && runtimes[a.game_path];
  const runtime = !st ? "" : ` · Runtime ${st.runtime || "—"}`;
  $("#status-right").textContent = `Launcher ${paths?.version ?? ""} · Client ${client}${runtime} · ${IS_MAC ? "macOS" : /Windows/.test(navigator.userAgent) ? "Windows" : document.documentElement.classList.contains("deck") ? "Steam Deck" : "Linux"}`;
}

// Errors on home show as a toast. "" takes it away again, as a new try starts.
function setError(msg) {
  if (msg) {
    toast(msg, { kind: "error", key: "home" });
    // a wrong password or code: the open field shakes and its rim turns red
    for (const f of document.querySelectorAll("#ask-password, #ask-second-password, #otp-input")) {
      if (!f.offsetParent) continue;
      f.classList.add("bad");
      replay(f, "shake");
      f.addEventListener("input", () => f.classList.remove("bad"), { once: true });
    }
  } else {
    toast.dismiss("home");
  }
}

async function refreshInstall(a) {
  if (!a || !a.game_path) return;
  // what was read last time shows at once; the hash of the game's files is read in the background
  const path = a.game_path;
  installs[path] = await invoke("install_info", { gamePath: path });
  render();
  // may ask GitHub for main's runtime.json, so it fills in after
  runtimes[a.game_path] = await invoke("client_status", { gamePath: a.game_path }).catch(() => undefined);
  render();
}

// A launcher left open learns of a newer client when the player comes back to it (the backend asks
// GitHub at most once a minute; Play always asks)
let focusChecked = 0;
window.addEventListener("focus", () => {
  if (phase === "busy" || Date.now() - focusChecked < 60_000) return;
  focusChecked = Date.now();
  refreshInstall(account());
});

async function pick(id) {
  if (phase === "ready" && id !== selected) notify("leave"); // another account: its session goes
  if (id !== selected) replay($(".who"), "swap");
  selected = id;
  phase = "select";
  $("#otp-input").value = "";
  $("#ask-password").value = "";
  $("#ask-second-password").value = "";
  setError("");
  render();
  await refreshInstall(account());
}

// --- signing in and playing -------------------------------------------------------------------------
function busy(title, line) {
  allowCancel(false);
  phase = "busy";
  $("#busy-title").textContent = title;
  $("#busy-right").textContent = "";
  $("#busy-line").textContent = line || "";
  showUpdate(null);
  render();
}

// Stopping a game install: the download stops and what it wrote is deleted (install_game)
function allowCancel(on) {
  const b = $("#busy-cancel");
  b.hidden = !on;
  b.disabled = false;
}
$("#busy-cancel").addEventListener("click", () => {
  $("#busy-cancel").disabled = true;
  $("#busy-line").textContent = "Stopping and removing the files…";
  invoke("install_cancel", { id: null });
});

// An update's two bars: files checked against the patch server's list, then files updated. null
// goes back to the plain busy bar.
const mb = (n) => (n / 1048576).toFixed(1) + " MB";
function showUpdate(p) {
  $("#busy-plain").hidden = !!p;
  $("#busy-update").hidden = !p;
  if (!p) return;
  const pct = (a, b) => (b ? Math.min(100, (100 * a) / b) : 0);
  $("#check-count").textContent = p.to_check ? `${p.checked} of ${p.to_check}` : "";
  $("#check-bar").style.width = pct(p.checked, p.to_check) + "%";
  $("#check-bar").classList.toggle("done", p.to_check > 0 && p.checked >= p.to_check);
  const updating = p.to_check > 0 && p.checked >= p.to_check;
  $("#update-count").textContent = updating ? `${p.updated} of ${p.to_update} · ${mb(p.downloaded)} of ${mb(p.to_download)}` : "waiting";
  // by bytes when there is anything to download, else by files
  $("#update-bar").style.width = (p.to_download ? pct(p.downloaded, p.to_download) : pct(p.updated, p.to_update)) + "%";
  $("#busy-right").textContent = updating && p.to_download ? Math.floor(pct(p.downloaded, p.to_download)) + "%" : "";
}

// the passwords to send: typed on the home screen, else typed in the form this run, else "" (the
// keychain's, on the Rust side)
function typedPasswords(a) {
  return {
    password: $("#ask-password").value || pending[a.id]?.password || "",
    secondPassword: secondPassword(a) ? $("#ask-second-password").value || pending[a.id]?.second_password || "" : "",
  };
}

async function remember(a, saved) {
  a.password_saved = saved.password;
  a.second_password_saved = saved.second_password;
  cfg.last_account = a.id;
  await save();
}

async function signIn(otp) {
  const a = account();
  const pw = typedPasswords(a);
  setError("");
  busy(`Signing in to ${isProv(a) ? hook("statusText", a, PROV.label) : a.server}…`, isProv(a) ? hook("signingNote", a, "") : "Verifying credentials");
  try {
    const done = await invoke("login", { accountId: a.id, ...pw, otp });
    // keep what was typed for Play, which signs in again
    pending[a.id] = { password: pw.password || pending[a.id]?.password, second_password: pw.secondPassword || pending[a.id]?.second_password };
    await remember(a, done.saved);
    readyLine = "Signed in · " + (isProv(a) ? hook("readyNote", a, "") : a.server);
    // the Play screen is skipped when signing in goes straight into the game; showing it for an
    // instant would flash a second dialog over the status one
    if (a.otp_required) phase = "ready";
    notify("signedIn", a);
  } catch (err) {
    phase = "select";
    setError(String(err));
  }
  $("#ask-password").value = "";
  $("#ask-second-password").value = "";
  // signing in starts the game, without showing the ready screen; a one-time code account asks for a
  // fresh code at Play
  if (phase === "busy" && !a.otp_required) return play("");
  render();
  if (phase === "select") replay($("#phase-select"), "shake");
}

async function play(otp) {
  const a = account();
  setError("");
  busy("Starting FINAL FANTASY XI…", hook("playNote", a, ""));
  try {
    const p = pending[a.id] || {};
    const saved = await invoke("launch", { accountId: a.id, password: p.password || "", secondPassword: secondPassword(a) ? p.second_password || "" : "", otp });
    await remember(a, saved);
  } catch (err) {
    phase = "ready";
    setError(String(err));
    render();
  }
}

function startOtp(purpose) {
  otpFor = purpose;
  phase = "otp";
  $("#otp-input").value = "";
  render();
  $("#otp-input").focus();
}

$("#phase-select").addEventListener("submit", (e) => {
  e.preventDefault();
  const a = account();
  if (!a) return;
  if (a.otp_required) startOtp("login");
  else signIn("");
});

$("#otp-input").addEventListener("input", (e) => {
  e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6);
  renderOtp(account());
});
$("#phase-otp").addEventListener("submit", (e) => {
  e.preventDefault();
  const otp = $("#otp-input").value;
  if (otp.length !== 6) return replay($("#phase-otp"), "shake"), setError("The one-time password has 6 digits.");
  if (otpFor === "play") play(otp);
  else signIn(otp);
});
$("#otp-cancel").addEventListener("click", () => {
  phase = otpFor === "play" ? "ready" : "select";
  setError("");
  render();
});

$("#play").addEventListener("click", () => (account().otp_required ? startOtp("play") : play("")));
$("#sign-out").addEventListener("click", () => {
  notify("leave");
  phase = "select";
  setError("");
  render();
});
$("#first-account").addEventListener("click", () => openEdit(null));

// progress from the Rust side: the version check, an update, the sign-in, the game
listen("game-state", ({ payload }) => {
  const a = account();
  if (!a) return;
  if (payload.state === "updating") {
    // an update in progress keeps its bars; only the line under them changes
    if (phase === "busy" && !$("#busy-update").hidden) $("#busy-line").textContent = payload.message;
    else busy("Updating FINAL FANTASY XI", payload.message);
  } else if (payload.state === "signing-in") {
    busy(payload.message, "");
  } else if (payload.state === "installing") {
    if (phase !== "busy") busy("Installing the client", payload.message); // the bars follow install-progress
  } else if (payload.state === "running") {
    busy(payload.message, "The launcher steps aside while the game runs");
  } else if (payload.state === "exited") {
    phase = "select";
    readyLine = payload.message;
    render();
    refreshInstall(a); // Play may have rebuilt the client
  } else if (payload.state === "error") {
    phase = "ready";
    setError(payload.message);
    render();
  }
});

// --- the window's own buttons (no native frame outside macOS) -----------------------------------------
{
  const win = window.__TAURI__.window.getCurrentWindow();
  $("#win-min").addEventListener("click", () => win.minimize());
  $("#win-max").addEventListener("click", () => win.toggleMaximize());
  $("#win-close").addEventListener("click", () => win.close());
}

listen("update-progress", ({ payload }) => {
  if (phase !== "busy") return;
  allowCancel(false);
  $("#busy-title").textContent = "Updating FINAL FANTASY XI";
  $("#busy-line").textContent = payload.message;
  barLabels("Checking files", "Updating files");
  showUpdate(payload);
});

// Installing the recompiled client: the same two bars, as the step of the install and how far
// that step is (indeterminate when the build cannot say)
function barLabels(first, second) {
  const [a, b] = document.querySelectorAll("#busy-update .bar-label");
  a.textContent = first;
  b.textContent = second;
}
listen("install-progress", ({ payload: p }) => showSteps("Installing the client", p));
listen("game-files-progress", ({ payload: p }) => {
  const stopping = phase === "busy" && $("#busy-cancel").disabled;
  showSteps("Installing FINAL FANTASY XI", p);
  if (stopping) return;
  allowCancel(true);
});
function showSteps(title, p) {
  if (phase !== "busy") busy(title, "");
  $("#busy-title").textContent = title;
  $("#busy-plain").hidden = true;
  $("#busy-update").hidden = false;
  barLabels(`Step ${p.step} of ${p.steps}`, p.label);
  $("#check-count").textContent = "";
  $("#check-bar").style.width = (100 * p.step) / p.steps + "%";
  $("#check-bar").classList.toggle("done", p.step >= p.steps && p.fraction != null && p.fraction >= 1);
  $("#update-count").textContent = p.fraction != null ? Math.floor(p.fraction * 100) + "%" : "";
  const bar = $("#update-bar");
  bar.classList.toggle("indeterminate", p.fraction == null);
  bar.style.width = p.fraction != null ? p.fraction * 100 + "%" : "";
  $("#busy-right").textContent = "";
  $("#busy-line").textContent = p.detail || "";
}

// --- sheets -----------------------------------------------------------------------------------------
function openSheet(name) {
  setShown($("#sheet"), true);
  closeAcctMenu();
  for (const s of document.querySelectorAll("#sheet > .card")) s.hidden = s.id !== "sheet-" + name;
}
function closeSheet() {
  setShown($("#sheet"), false);
  render();
}
document.querySelectorAll(".sheet .done").forEach((b) => b.addEventListener("click", closeSheet));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#sheet").hidden && !document.querySelector(".dd-list") && !settingsBack()) closeSheet();
});

// Add / Edit: the account setup, a step at a time, is in wizard.js (openEdit).

// --- account editing on the home screen ----------------------------------------------------------------
// Deleting asks first, with the system's dialog (the page's own confirm() does not wait for an answer
// here); the account's stored passwords go with it (save_config, on the Rust side, when the config is
// saved without it).
async function deleteAccount(id) {
  const a = cfg.accounts.find((x) => x.id === id);
  if (!a) return;
  const sure = await dialog.ask(`Delete ${label(a)}? Its stored passwords go too.`, { title: "Delete account", kind: "warning", okLabel: "Delete", cancelLabel: "Cancel" });
  if (!sure) return;
  cfg.accounts = cfg.accounts.filter((x) => x.id !== id);
  delete pending[id];
  await save();
  closeSheet();
  if (selected === id) await pick(cfg.accounts[0]?.id ?? null);
  else render();
}
// one place left (-1) or right (+1) among the cards
async function moveAccount(id, by) {
  const i = cfg.accounts.findIndex((x) => x.id === id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= cfg.accounts.length) return;
  [cfg.accounts[i], cfg.accounts[j]] = [cfg.accounts[j], cfg.accounts[i]];
  await save();
  render();
}

// The cog on an account row: the same actions as the right-click menu, in the themed list.
function openAcctActions(id, anchor) {
  if (id !== selected) pick(id);
  const i = cfg.accounts.findIndex((a) => a.id === id);
  const last = cfg.accounts.length - 1;
  const move = async (by) => {
    await moveAccount(id, by);
    document.querySelector(`.acct-row[data-id="${id}"]`)?.focus({ preventScroll: false });
  };
  window.openMenu(anchor, [
    { text: "Edit account", run: () => openEdit(id) },
    { text: "Change portrait", run: () => openPortrait() },
    { text: "Move up", disabled: i <= 0, run: () => move(-1) },
    { text: "Move down", disabled: i >= last, run: () => move(1) },
    { text: "Delete account", danger: true, run: () => deleteAccount(id) },
  ]);
}

// A card's right-click menu: edit, portrait, move, delete. Opening it selects the card.
let menuFor = null;
function openAcctMenu(id, x, y) {
  if (id !== selected) pick(id);
  menuFor = id;
  const m = $("#acct-menu");
  const i = cfg.accounts.findIndex((a) => a.id === id);
  m.querySelector('[data-op="earlier"]').disabled = i <= 0;
  m.querySelector('[data-op="later"]').disabled = i >= cfg.accounts.length - 1;
  setShown(m, true);
  // inside the window
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + "px";
  m.style.top = Math.min(y, innerHeight - r.height - 8) + "px";
  m.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
}
function closeAcctMenu() {
  setShown($("#acct-menu"), false);
  menuFor = null;
}
$("#acct-menu").addEventListener("click", (e) => {
  const op = e.target.closest("button")?.dataset.op;
  const id = menuFor;
  if (!op || !id) return;
  closeAcctMenu();
  if (op === "edit") openEdit(id);
  else if (op === "portrait") openPortrait(); // the menu selected its card
  else if (op === "earlier") moveAccount(id, -1);
  else if (op === "later") moveAccount(id, 1);
  else if (op === "delete") deleteAccount(id);
});
document.addEventListener("mousedown", (e) => {
  if (!$("#acct-menu").hidden && !e.target.closest("#acct-menu")) closeAcctMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#acct-menu").hidden) closeAcctMenu();
});
window.addEventListener("blur", closeAcctMenu);
$("#acct-edit").addEventListener("click", () => selected && openEdit(selected));


async function openSettings() {
  adv = await invoke("advanced_read").catch(() => ({ fx: {}, modern: {} }));
  settingsLevel = "list";
  renderSettings();
  openSheet("settings");
  // asks the client itself (host64 --features), so it comes in after the sheet opens
  gfx = await invoke("gfx_backends").catch(() => gfx);
  renderSettings();
}
// the Settings panel has two levels, as in the design: the list of sections, then one section's rows
let settingsLevel = "list";
const SECTION_HINTS = {
  display: "Window, resolution, frame rate",
  quality: "Renderer, anti-aliasing, draw distance",
  upscaling: "Render at fewer pixels, then fill in",
  color: "Tone mapping, grading, saturation",
  shadows: "Sun, moon and lamp shadows",
  lighting: "Light and fog",
  fog: "Distance fog and haze",
  post: "Bloom, depth of field, effects on the whole screen",
  water: "Water, sky and plants",
  graphics: "The game's own graphics options",
  textures: "Texture packs and sharpness",
  audio: "Volume and sound",
  interface: "Menus, text and the HUD",
  menus: "Items of the game's own menus",
  advanced: "The raw settings files",
};
function showSettingsSection(id) {
  settingsSection = id;
  settingsLevel = "section";
  renderSettings();
  replay($("#game-form"), "swap");
  $("#game-form").scrollTop = 0;
}
// the section list again; true when it was in a section
function settingsBack() {
  if ($("#sheet-settings").hidden || settingsLevel === "list") return false;
  settingsLevel = "list";
  renderSettings();
  return true;
}
// the next or previous section, from a controller's shoulder buttons
window.settingsStep = (d) => {
  const at = SECTIONS.findIndex((s) => s.id === settingsSection);
  showSettingsSection(SECTIONS[(at + d + SECTIONS.length) % SECTIONS.length].id);
};
function renderSettings() {
  const nav = $("#settings-nav");
  nav.innerHTML = "";
  for (const s of SECTIONS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "group" + (s.id === settingsSection ? " on" : "");
    b.innerHTML = '<span class="g-text"><b></b><small></small></span><span class="changed" title="Changed from the defaults"></span><i class="g-go"></i>';
    b.querySelector("b").textContent = s.title;
    b.querySelector("small").textContent = SECTION_HINTS[s.id] || "";
    b.querySelector(".changed").hidden = !s.rows.some(rowChanged);
    b.addEventListener("click", () => showSettingsSection(s.id));
    nav.append(b);
  }
  const sec = SECTIONS.find((s) => s.id === settingsSection);
  $("#sheet-settings").dataset.level = settingsLevel;
  $("#settings-title").textContent = settingsLevel === "list" ? "Settings" : sec.title;
  const form = $("#game-form");
  const top = form.scrollTop;
  form.innerHTML = `<h3>${sec.title}</h3>`;
  const back = Object.assign(document.createElement("button"), { type: "button", className: "button set-back", textContent: "‹ Settings" });
  back.addEventListener("click", settingsBack);
  form.prepend(back);
  if (sec.note) form.insertAdjacentHTML("beforeend", `<p class="note set-note">${sec.note}</p>`);
  if (sec.id === "advanced") renderAdvanced(form);
  for (const r of sec.rows) form.append(r.head ? Object.assign(document.createElement("h4"), { textContent: r.head }) : settingRow(r));
  form.scrollTop = top;
  $("#section-defaults").hidden = !sec.rows.length;
  $("#section-defaults").disabled = !sec.rows.some(rowChanged);
  $("#game-defaults").disabled = !SECTIONS.some((s) => s.rows.some(rowChanged));
  $("#settings-note").textContent = `Settings: ${paths.config_dir}`;
}
async function setGame(values) {
  Object.assign(cfg.game, values);
  await save();
  renderSettings();
}
// fx.txt or modern.cfg lines: {key: value or null (the default)}
async function setFile(src, values) {
  for (const [k, v] of Object.entries(values)) {
    await invoke("advanced_set", { file: src, key: k, value: v === null ? null : String(v) });
    if (v === null) delete adv[src][k];
    else adv[src][k] = String(v);
  }
}
async function setRow(r, v) {
  if (!r.src) return setGame({ [r.key]: v });
  if (r.src === "launcher") {
    cfg[r.key] = v ?? r.def;
    await save();
    return renderSettings();
  }
  if (r.type === "fps") {
    if (cfg.game.fps_divisor !== 1) await setGame({ fps_divisor: 1 }); // the old setting's copy at Play (game.rs) stays out of the way
    await setFile("modern", v === 60 ? { fps_divisor: null, fps_limit: null } : v === 30 ? { fps_divisor: 2, fps_limit: null } : { fps_divisor: 0, fps_limit: v });
  } else if (r.type === "hidebit") {
    const h = (parseInt(adv.modern.hide ?? "0", 10) & ~(1 << r.bit)) | (v ? 1 << r.bit : 0);
    await setFile("modern", { hide: h || null });
  } else if (r.type === "quality")
    await setFile("fx", Object.fromEntries([...QUALITY_KEYS.map((k, i) => [k, QUALITY[v][i]]), ...TUNING_KEYS.map((k, i) => [k, TUNING[v][i]]),
      ...Object.entries(CLASSIC_OFF).filter(([, on]) => v === CLASSIC || on).map(([k, on]) => [k, v === CLASSIC ? 0 : on])]
      .map(([k, x]) => [k, near(x, FX_DEFAULTS[k] ?? CLASSIC_OFF[k]) ? null : x])));
  else
    await setFile(r.src, { [r.key]: v === null || near(v, r.def) ? null : r.pair ? `${v}x${v}` : v });
  renderSettings();
}
function resetRow(r) {
  if (!r.src) return setGame(Object.fromEntries(rowKeys(r).map((k) => [k, gameDefaults[k]])));
  return setRow(r, r.type === "fps" ? 60 : r.type === "hidebit" ? 0 : null);
}
function settingRow(r) {
  const row = document.createElement("div");
  row.className = "set-row" + (rowChanged(r) ? " changed" : "");
  row.innerHTML = '<div class="set-text"><span class="set-label"></span><span class="set-hint"></span></div><div class="set-ctl"></div><button type="button" class="set-reset" title="Back to the default">↺</button>';
  row.querySelector(".set-label").textContent = r.label;
  row.querySelector(".set-hint").textContent =
    (r.hint ? r.hint + " " : "") + (r.type === "quality" ? "Custom when the settings are none of these." : `Default: ${defaultText(r)}.`);
  row.querySelector(".set-reset").addEventListener("click", () => resetRow(r));
  const ctl = row.querySelector(".set-ctl");
  const v = r.src ? fileValue(r) : cfg.game[r.key];
  if (r.type === "toggle" || r.type === "hidebit") {
    ctl.innerHTML = '<label class="switch"><input type="checkbox"><span></span></label>';
    const c = ctl.querySelector("input");
    c.checked = r.type === "hidebit" ? !v : !!v; // a menu item's switch: on is shown
    c.setAttribute("aria-label", r.label);
    c.addEventListener("change", () => (r.type === "hidebit" ? setRow(r, c.checked ? 0 : 1) : r.src ? setRow(r, c.checked ? 1 : 0) : setGame({ [r.key]: c.checked })));
  } else if (r.type === "gfx") {
    // Automatic, then every back end this platform has; those the client lacks shown but not picked
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", r.label);
    sel.add(new Option(defaultText(r), ""));
    for (const b of gfx.backends) {
      const o = new Option(b.available ? b.title : `${b.title} (not in this client yet)`, b.id);
      o.disabled = !b.available;
      sel.add(o);
    }
    if (v && !gfx.backends.some((b) => b.id === v)) sel.add(new Option(v, v));
    sel.value = v;
    sel.addEventListener("change", () => setRow(r, sel.value));
    ctl.append(sel);
  } else if (r.type === "select" || r.type === "fps" || r.type === "quality") {
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", r.label);
    r.options.forEach(([, text], i) => sel.add(new Option(text, i)));
    let i = r.options.findIndex((o) => near(o[0], v));
    if (i < 0) {
      sel.add(new Option(r.type === "quality" ? "Custom" : String(v), "other"));
      sel.value = "other";
    } else sel.value = i;
    sel.addEventListener("change", () => {
      if (sel.value === "other") return;
      const val = r.options[sel.value][0];
      r.src ? setRow(r, val) : setGame({ [r.key]: val });
    });
    ctl.append(sel);
  } else if (r.type === "range") {
    ctl.innerHTML = `<span class="range"><input type="range" min="${r.min}" max="${r.max}" step="${r.step}"><output class="mono"></output></span>`;
    const inp = ctl.querySelector("input"), out = ctl.querySelector("output");
    const show = () => (out.textContent = String(+(+inp.value).toFixed(r.step === 1 ? 0 : 2)));
    inp.value = rowUnset(r, v) ? r.min : v;
    if (rowUnset(r, v)) out.textContent = r.unset;
    else show();
    inp.setAttribute("aria-label", r.label);
    inp.addEventListener("input", show);
    inp.addEventListener("change", () => (r.src ? setRow(r, +(+inp.value).toFixed(r.max - r.min < 1 ? 3 : 2)) : setGame({ [r.key]: parseInt(inp.value, 10) })));
  } else if (r.type === "size") {
    const [kw, kh] = r.keys;
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", r.label);
    r.sizes.forEach((s, i) => sel.add(new Option(sizeLabel(s), i)));
    sel.add(new Option("Custom…", "custom"));
    const i = r.sizes.findIndex((s) => s[0] === cfg.game[kw] && s[1] === cfg.game[kh]);
    const custom = document.createElement("span");
    custom.className = "pair";
    custom.innerHTML = '<input type="number" min="0" max="16384" class="mono"><span>×</span><input type="number" min="0" max="16384" class="mono">';
    const [w, h] = custom.querySelectorAll("input");
    w.value = cfg.game[kw];
    h.value = cfg.game[kh];
    w.setAttribute("aria-label", r.label + " width");
    h.setAttribute("aria-label", r.label + " height");
    sel.value = i >= 0 ? i : "custom";
    custom.hidden = i >= 0;
    sel.addEventListener("change", () => {
      if (sel.value === "custom") return (custom.hidden = false), w.focus();
      const s = r.sizes[sel.value];
      setGame({ [kw]: s[0], [kh]: s[1] });
    });
    const commit = () => {
      const nw = parseInt(w.value, 10), nh = parseInt(h.value, 10);
      if (nw >= 0 && nh >= 0) setGame({ [kw]: nw, [kh]: nh });
    };
    w.addEventListener("change", commit);
    h.addEventListener("change", commit);
    ctl.classList.add("col");
    ctl.append(sel, custom);
  }
  return row;
}
// Advanced: which host64 and base registry every account plays with, and where the settings live
function renderAdvanced(form) {
  const rows = [
    ["host-program", "Game program (host64)", "Used for every account; blank for the client built for each.", cfg.host_program, paths.host_program, "host_program"],
    ["base-registry", "Base registry file", "The game's registry before its own saves and these settings; blank for the bundled one.", cfg.base_registry, paths.base_registry, "base_registry"],
  ];
  for (const [id, label, hint, value, placeholder, key] of rows) {
    const row = document.createElement("div");
    row.className = "set-row wide";
    row.innerHTML = `<div class="set-text"><span class="set-label"></span><span class="set-hint"></span></div><span class="path-row"><input id="${id}" class="mono" spellcheck="false"><button type="button" class="button">Choose…</button><button type="button" class="button" title="Back to the default">Clear</button></span>`;
    row.querySelector(".set-label").textContent = label;
    row.querySelector(".set-hint").textContent = hint;
    const input = row.querySelector("input");
    input.value = value;
    input.placeholder = placeholder;
    const set = async (p) => {
      cfg[key] = p.trim();
      input.value = cfg[key];
      await save();
    };
    input.addEventListener("change", () => set(input.value));
    const [choose, clear] = row.querySelectorAll("button");
    choose.addEventListener("click", async () => {
      const p = await dialog.open({ directory: false, multiple: false });
      if (p) set(p);
    });
    clear.addEventListener("click", () => set(""));
    form.append(row);
  }
  const p = document.createElement("p");
  p.className = "note";
  p.textContent = `Logs: ${paths.log_dir} · Renderer settings: ${adv.fx_file || "fx.txt"} · Host settings: ${adv.modern_file || "modern.cfg"}`;
  form.append(p);
}
$("#settings-pill").addEventListener("click", openSettings);
$("#section-defaults").addEventListener("click", async () => {
  const sec = SECTIONS.find((s) => s.id === settingsSection);
  const rows = sec.rows.filter(rowChanged);
  for (const r of rows.filter((r) => r.src)) await resetRow(r);
  const game = rows.filter((r) => !r.src);
  if (game.length) setGame(Object.fromEntries(game.flatMap(rowKeys).map((k) => [k, gameDefaults[k]])));
  else renderSettings();
});
$("#game-defaults").addEventListener("click", async () => {
  if (!confirm("Put every setting back to its default? This includes the game's Config > Advanced settings.")) return;
  for (const r of SECTIONS.flatMap((s) => s.rows).filter(rowChanged).filter((r) => r.src)) await resetRow(r);
  setGame({ ...gameDefaults });
});

// Portrait and Background: the selected account's, each in its own dialog (the buttons beside the
// picker); saved as soon as one is picked.
function openPortrait() {
  const a = account();
  if (!a) return;
  $("#portrait-acct").textContent = label(a);
  $("#portrait-note").textContent = hook("portraitNote", a, "Saved per account. The portrait shows on the sign-in screen.");
  renderPortraits(a);
  openSheet("portrait");
  $("#portrait-picker .choice.on")?.scrollIntoView({ block: "center" });
}
function openWallpaper() {
  const a = account();
  if (!a) return;
  $("#wallpaper-acct").textContent = label(a);
  renderWallpapers(a);
  openSheet("wallpaper");
  $("#wallpaper-picker .choice.on")?.scrollIntoView({ block: "center" });
}
$("#portrait-tool").addEventListener("click", openPortrait);
$("#wallpaper-tool").addEventListener("click", openWallpaper);
// The portrait dialog: every group under its heading, in one list.
function renderPortraits(a) {
  const box = $("#portrait-picker");
  box.innerHTML = "";
  // ~800 faces: each picture loads as it scrolls into view
  const lazy = new IntersectionObserver((seen) => {
    for (const e of seen) {
      if (!e.isIntersecting) continue;
      e.target.style.backgroundImage = `url("${faceUrl(e.target.dataset.face)}")`;
      lazy.unobserve(e.target);
    }
  }, { root: box, rootMargin: "300px 0px" });
  for (const g of [{ title: INITIALS, faces: [] }, ...portraitGroups]) {
    const h = document.createElement("h3");
    h.textContent = g.title;
    const grid = document.createElement("div");
    grid.className = "grid portraits";
    if (g.title === INITIALS) {
      for (const c of COLORS)
        grid.append(choice(c[0], (s) => paintPortrait(s, { ...a, portrait: "", color: c[1] }), !a.portrait && c[1] === color(a), () => {
          a.portrait = "";
          a.color = c[1];
        }));
    } else {
      for (const f of g.faces) {
        const b = choice(f.name, (s) => ((s.dataset.face = f.file), lazy.observe(s)), a.portrait === f.file, () => (a.portrait = f.file));
        if (f.credit) b.title = f.credit;
        grid.append(b);
      }
    }
    box.append(h, grid);
  }
}
// The wallpaper tab: each series under its heading, in the pictures' own order.
function renderWallpapers(a) {
  const box = $("#wallpaper-picker");
  box.innerHTML = "";
  const current = a.wallpaper_image || defaultWall(a);
  for (const series of [...new Set(walls.map((w) => w.series))]) {
    const h = document.createElement("h3");
    h.textContent = series;
    const grid = document.createElement("div");
    grid.className = "grid wallpapers";
    for (const w of walls.filter((w) => w.series === series))
      grid.append(choice(w.name, (s) => (s.style.backgroundImage = `url("${wallUrl(w.file)}")`), w.file === current, () => {
        a.wallpaper_image = w.file === defaultWall(a) ? "" : w.file;
      }));
    box.append(h, grid);
  }
}
// One picture to pick. Choosing it saves and moves the tick within its dialog, keeping the scroll.
function choice(name, paint, on, choose) {
  const b = document.createElement("button");
  b.className = "choice" + (on ? " on" : "");
  b.innerHTML = '<span class="swatch"><span class="tick">✓</span></span><span class="name"></span>';
  paint(b.querySelector(".swatch"));
  b.querySelector(".name").textContent = name;
  b.addEventListener("click", async () => {
    choose();
    b.closest(".portrait-picker, .wall-picker").querySelectorAll(".choice.on").forEach((c) => c.classList.remove("on"));
    b.classList.add("on");
    await save();
    render();
    const acct = account();
    if (!$("#sheet-portrait").hidden && acct) notify("portraitChanged", acct);
  });
  return b;
}


// --- addons -----------------------------------------------------------------------------------------
// Ashita's and Windower's official registries, the launcher's list of popular addons, and .zip files
// or folders dropped on the sheet (addons.rs): install, update, remove, and whether each loads with
// the game (addons.cfg in the folder the game gets as its data folder). A tab for each kind host64
// runs; Installed is where addons are turned on and off.
let addonCat = null;
let addonKind = "ashita";
let addonQuery = "";
let addonShow = "installed";
let addonBusy = ""; // what is under way, said in the footer
let addonArmed = ""; // a Remove clicked once: "kind/name"
let addonSaid = ""; // what the last file install did, until the next action

const dayOf = (secs) => new Date(secs * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const ago = (secs) => {
  if (!secs) return "";
  const m = Math.round((Date.now() / 1000 - secs) / 60);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  return dayOf(secs);
};

async function loadAddons(refresh) {
  addonBusy = refresh ? "Checking for updates…" : "Loading the registries…";
  renderAddons();
  try {
    addonCat = await invoke("addons_catalog", { account: selected, refresh });
  } catch (err) {
    addonCat = { addons: [], sources: [], note: "" };
    toast(err, { kind: "error", title: "Addons" });
  }
  addonBusy = "";
  renderAddons();
}

async function addonDo(cmd, args, what) {
  addonBusy = what;
  addonArmed = "";
  addonSaid = "";
  renderAddons();
  let failed = "";
  try {
    await invoke(cmd, { account: selected, ...args }); // what is on is the account's
  } catch (err) {
    failed = String(err);
  }
  try {
    addonCat = await invoke("addons_catalog", { account: selected, refresh: false });
  } catch (err) {
    failed ||= String(err);
  }
  if (failed) toast(failed, { kind: "error", title: "Addons" });
  addonBusy = "";
  renderAddons();
}

// Installs the addons in .zip files or folders (dropped, or picked); `kind` is the tab they were
// dropped on, for an addon whose file does not say. The sheet then shows them, installed.
async function addonInstallFiles(paths) {
  if (!paths.length || addonBusy) return;
  addonArmed = "";
  addonSaid = "";
  const done = [];
  const notes = [];
  for (const [i, path] of paths.entries()) {
    const file = path.split(/[\\/]/).pop();
    addonBusy = `Installing ${file}${paths.length > 1 ? ` (${i + 1} of ${paths.length})` : ""}…`;
    renderAddons();
    try {
      const r = await invoke("addons_install_file", { account: selected, path, kind: addonKind });
      done.push(...r.installed);
      if (r.note) notes.push(r.note);
    } catch (err) {
      toast(err, { kind: "error", title: `${file} not installed` });
      notes.push(`${file} not installed.`);
    }
  }
  try {
    addonCat = await invoke("addons_catalog", { account: selected, refresh: false });
  } catch (err) {
    toast(err, { kind: "error", title: "Addons" });
  }
  if (done.length) {
    // the tab of what was installed, showing it
    const kinds = [...new Set(done.map((k) => k.split("/")[0]))];
    if (!kinds.includes(addonKind)) addonKind = kinds[0];
    addonShow = "installed";
    addonQuery = "";
    $("#addons-search").value = "";
  }
  const names = done.map((k) => k.split("/")[1]);
  if (names.length) toast(`Installed ${names.join(", ")}.`, { kind: "ok" });
  addonSaid = [names.length && `Installed ${names.join(", ")}.`, ...notes].filter(Boolean).join(" ");
  addonBusy = "";
  renderAddons(new Set(done));
}

const KIND_NAMES = { ashita: "Ashita", windower: "Windower", xi: "XI on Anything" };

// `fresh`: "kind/name" of addons just installed from a file, scrolled to.
function renderAddons(fresh) {
  const ofKind = (addonCat?.addons || []).filter((x) => x.kind === addonKind);
  const has = {
    installed: (x) => x.installed,
    popular: (x) => x.popular,
    all: (x) => x.installed || x.listed,
    updates: (x) => x.update,
  };
  document.querySelectorAll("#sheet-addons [data-kind]").forEach((b) => {
    b.classList.toggle("on", b.dataset.kind === addonKind);
    const n = (addonCat?.addons || []).filter((x) => x.kind === b.dataset.kind && x.installed).length;
    b.innerHTML = "";
    b.append(KIND_NAMES[b.dataset.kind]);
    if (n) b.insertAdjacentHTML("beforeend", `<span class="count">${n}</span>`);
  });
  document.querySelectorAll("#sheet-addons [data-show]").forEach((b) => {
    const s = b.dataset.show;
    b.classList.toggle("on", s === addonShow);
    const n = ofKind.filter(has[s]).length;
    b.innerHTML = "";
    b.append(s[0].toUpperCase() + s.slice(1));
    if (n && s !== "all") b.insertAdjacentHTML("beforeend", `<span class="count">${n}</span>`);
    b.hidden = s === "updates" && !n && addonShow !== "updates";
  });
  const updates = ofKind.filter((x) => x.update);
  const q = addonQuery.trim().toLowerCase();
  const shown = ofKind.filter((x) =>
    has[addonShow](x) &&
    (!q || [x.title, x.name, x.author, x.description, x.repo].some((t) => t.toLowerCase().includes(q))));
  // installed: the ones on first; otherwise popular first
  shown.sort((a, b) =>
    addonShow === "installed" ? b.enabled - a.enabled : addonShow === "all" ? b.popular - a.popular : 0);
  const busy = !!addonBusy;

  const list = $("#addon-list");
  list.innerHTML = "";
  for (const x of shown) {
    const key = `${x.kind}/${x.name}`;
    const row = document.createElement("div");
    row.className = "addon" + (x.installed ? " installed" : "") + (x.installed && !x.enabled ? " off" : "");
    row.innerHTML = '<div class="addon-text"><span class="addon-name"></span><span class="addon-by"></span><span class="addon-desc"></span></div><div class="addon-actions"></div>';
    const name = row.querySelector(".addon-name");
    name.textContent = x.title;
    const tag = (text, cls, title) => {
      const t = document.createElement("span");
      t.className = "addon-tag " + cls;
      t.textContent = text;
      if (title) t.title = title;
      name.append(t);
    };
    if (x.popular && addonShow !== "popular") tag("Popular", "popular");
    if (x.origin) tag("From file", "file", `Installed from ${x.origin}`);
    if (x.update && addonShow !== "updates") tag("Update", "update");
    const by = [
      x.version && `v${x.version}`,
      x.author && `by ${x.author}`,
      x.repo && `github.com/${x.repo}`,
      x.origin ? `from ${x.origin}` : x.installed && !x.listed && "installed by hand",
    ].filter(Boolean).join(" · ");
    row.querySelector(".addon-by").textContent = by;
    if (fresh?.has(key)) row.dataset.fresh = "1";
    row.querySelector(".addon-desc").textContent = x.description;
    if (x.link) row.querySelector(".addon-text").title = x.link;
    const acts = row.querySelector(".addon-actions");
    const button = (label, cls, fn) => {
      const b = document.createElement("button");
      b.className = cls;
      b.textContent = label;
      b.disabled = busy;
      b.addEventListener("click", fn);
      acts.append(b);
      return b;
    };
    if (x.installed) {
      const sw = document.createElement("label");
      sw.className = "switch addon-on";
      sw.innerHTML = '<input type="checkbox"><span></span>';
      sw.title = `Loads with ${account() ? label(account()) + "'s" : "the"} game`;
      const box = sw.querySelector("input");
      box.checked = x.enabled;
      box.disabled = busy;
      box.addEventListener("change", () => addonDo("addons_enable", { name: x.name, on: box.checked }, ""));
      acts.append(sw);
      const open = (settings) => invoke("addons_open_folder", { kind: x.kind, name: x.name, settings })
        .catch((err) => toast(err, { kind: "error", title: "Addons" }));
      // the rest of the actions sit in a list under a cog
      const cog = document.createElement("button");
      cog.type = "button";
      cog.className = "addon-cog";
      cog.title = "Actions";
      cog.setAttribute("aria-label", `Actions for ${x.title}`);
      cog.disabled = busy;
      cog.innerHTML = COG_SVG;
      cog.addEventListener("click", () => {
        const rows = [];
        if (x.update) rows.push({ text: "Update", run: () => addonDo("addons_install", { kind: x.kind, name: x.name }, `Updating ${x.title}…`) });
        rows.push({ text: "Open its folder", run: () => open(false) });
        if (x.settings) rows.push({ text: "Open its settings", run: () => open(true) });
        rows.push({ text: "Remove", danger: true, confirm: "Remove it?", run: () => {
          // the row folds away while the removal runs
          row.style.height = row.offsetHeight + "px";
          row.getBoundingClientRect();
          row.classList.add("going");
          row.style.height = "0px";
          addonDo("addons_remove", { kind: x.kind, name: x.name }, `Removing ${x.title}…`);
        } });
        window.openMenu(cog, rows);
      });
      acts.append(cog);
    } else if (x.listed) {
      button("Install", "button", () => addonDo("addons_install", { kind: x.kind, name: x.name }, `Installing ${x.title}…`));
    }
    list.append(row);
  }
  if (!shown.length && !addonCat) {
    // the registries are still loading: grey rows pulse where the addons will be
    for (let i = 0; i < 5; i++) {
      const sk = document.createElement("div");
      sk.className = "addon skel";
      sk.innerHTML = '<div class="addon-text"><span class="skel-bar w1"></span><span class="skel-bar w2"></span><span class="skel-bar w3"></span></div><span class="skel-bar sw"></span>';
      list.append(sk);
    }
  } else if (!shown.length) {
    const empty = document.createElement("p");
    empty.className = "addon-empty";
    const kind = KIND_NAMES[addonKind];
    empty.textContent = !addonCat ? ""
      : q ? "No addon matches."
      : addonShow === "updates" ? "Everything installed is up to date."
      : addonShow === "installed" ? `No ${kind} addons installed yet. Drop a .zip or a folder here${addonKind === "xi" ? "." : ", or pick one from Popular."}`
      : addonKind === "xi" ? "XI on Anything's own addons have no registry yet: drop a .zip or a folder here to install one."
      : "The registry could not be loaded.";
    list.append(empty);
  }
  list.querySelector("[data-fresh]")?.scrollIntoView({ block: "nearest" });

  const srcs = (addonCat?.sources || []).filter((x) => x.kind === addonKind && x.commit);
  let status = addonBusy || addonSaid;
  if (!status && addonCat?.note) status = addonCat.note;
  if (!status && srcs.length) {
    status = srcs.map((x) => `${x.repo} @ ${x.branch}`).join(" · ") + `, checked ${ago(Math.min(...srcs.map((x) => x.fetched)))}`;
  }
  if (!status) status = "Drop a .zip or an addon's folder here to install it.";
  $("#addons-status").textContent = status;
  $("#addons-status").classList.toggle("bad", !addonBusy && !addonSaid && !!addonCat?.note);
  $("#addons-update-all").hidden = !updates.length;
  $("#addons-update-all").textContent = `Update all (${updates.length})`;
  $("#addons-update-all").disabled = $("#addons-check").disabled = $("#addons-file").disabled = busy;
}

async function openAddons() {
  const a = account();
  $("#addons-sub").textContent = a
    ? `Lua addons for the game; plugins (DLLs) don't run on it. On and off are ${label(a)}'s.`
    : "Lua addons for the game; plugins (DLLs) don't run on it.";
  openSheet("addons");
  addonArmed = "";
  renderAddons();
  await loadAddons(false);
}

$("#addons-pill").addEventListener("click", openAddons);

// --- the launcher's own updates (selfupdate.rs) -----------------------------------------------------
// A newer release shows as a pill; taking it downloads the release, quits, and the new app opens.
let launcherTag = null;
async function checkLauncher() {
  launcherTag = await invoke("launcher_update").catch(() => null);
  $("#update-pill").hidden = !launcherTag;
  if (launcherTag) $("#update-pill").textContent = `Update to ${launcherTag}`;
}
$("#update-pill").addEventListener("click", async () => {
  if (!launcherTag || phase === "busy") return;
  const back = phase;
  setError("");
  busy(`Updating XI on Anything to ${launcherTag}…`, "The launcher opens again when it is done");
  const off = await listen("launcher-update-progress", (e) => ($("#busy-line").textContent = e.payload));
  try {
    await invoke("update_launcher", { tag: launcherTag });
  } catch (err) {
    off();
    phase = back;
    setError(String(err));
    render();
  }
});
listen("addons-progress", ({ payload }) => {
  if (addonBusy) {
    addonBusy = payload;
    renderAddons();
  }
});
document.querySelectorAll("#sheet-addons [data-kind]").forEach((b) =>
  b.addEventListener("click", () => {
    addonKind = b.dataset.kind;
    addonArmed = "";
    renderAddons();
    replay($("#addon-list"), "swap");
  }));
document.querySelectorAll("#sheet-addons [data-show]").forEach((b) =>
  b.addEventListener("click", () => {
    addonShow = b.dataset.show;
    renderAddons();
    replay($("#addon-list"), "swap");
  }));
$("#addons-search").addEventListener("input", (e) => {
  addonQuery = e.target.value;
  renderAddons();
});
$("#addons-check").addEventListener("click", () => loadAddons(true));
$("#addons-update-all").addEventListener("click", async () => {
  const todo = (addonCat?.addons || []).filter((x) => x.kind === addonKind && x.update);
  for (const [i, x] of todo.entries()) await addonDo("addons_install", { kind: x.kind, name: x.name }, `Updating ${x.title} (${i + 1} of ${todo.length})…`);
});
$("#addons-file").addEventListener("click", async () => {
  const picked = await dialog.open({ multiple: true, directory: false, filters: [{ name: "Addon", extensions: ["zip"] }] });
  if (picked) addonInstallFiles([].concat(picked));
});
// Files dropped on the window go to the Addons sheet while it is open (the webview gets no DOM drop
// events for them: Tauri takes the drop and hands over the paths).
window.__TAURI__.webview.getCurrentWebview().onDragDropEvent(({ payload }) => {
  const open = !$("#sheet-addons").hidden;
  const drop = $("#addons-drop");
  if (payload.type === "enter" || payload.type === "over") drop.hidden = !open || !!addonBusy;
  else drop.hidden = true;
  if (payload.type === "drop" && open) addonInstallFiles(payload.paths || []);
});
// --- start ------------------------------------------------------------------------------------------
(async () => {
  cfg = await invoke("get_config");
  paths = await invoke("get_defaults");
  gameDefaults = await invoke("game_defaults");
  const files = await invoke("list_art", { folder: "wallpapers" });
  walls = [DEFAULT_WALL, ...files.filter((f) => f !== DEFAULT_WALL)].map(wallInfo).sort((x, y) => x.order - y.order);
  portraitGroups = await invoke("portrait_groups");
  await PROV.ready;
  if (await invoke("is_running")) busy("FINAL FANTASY XI is running…");
  const first = cfg.accounts.some((a) => a.id === cfg.last_account) ? cfg.last_account : cfg.accounts[0]?.id ?? null;
  if (first) await pick(first);
  else render();
  // a session the provider still holds (the window was reloaded): back to signed in
  const held = await PROV.hooks.heldSession?.();
  if (held && cfg.accounts.some((x) => x.id === held.account_id) && phase === "select") {
    await pick(held.account_id);
    phase = "ready";
    readyLine = "Signed in · " + (held.line || "");
    render();
  }
  const a = account();
  if (a && !a.game_path) openEdit(a.id);
  checkLauncher();
})();

// --- iPhone and iPad, Android ------------------------------------------------------------------------
// phone.rs (iPhone and iPad, macOS only) and android.rs: what a build needs (with what to do about
// each), the devices this computer sees, then Build and install (tools/build_ios.py install or
// tools/build_android.py install), Copy game files, Update game files and Send to phone. Both sides
// answer in the same shapes; the commands are phone_* or android_*.
let phoneBusy = false;
let phoneStatus = null;
const PHONE_BUNDLE = "phone-bundle-id";
const PHONE_KIND = "phone-kind";
let phoneKind = "ios"; // "ios" or "android"
let phoneLocationFor = null; // the device whose storages the Game location list has
let phoneKinds = ["ios", "android"]; // what this computer can build for (iPhone only on a Mac)
const pcmd = (name) => (phoneKind === "android" ? "android_" : "phone_") + name;
const here = () => (phoneKind === "android" ? "This computer" : "This Mac");
const storeGet = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
const storeSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

// A failure shows in full in a toast (the tool's last lines say why) and stays noted below until
// the next try.
let phoneFailed = false;
function phoneNote(text, bad) {
  phoneFailed = !!bad;
  if (bad) toast(text, { kind: "error", key: "phone", title: "That didn't work" });
  $("#phone-note").textContent = bad ? "That didn't work." : text || "";
  $("#phone-note").classList.toggle("bad", !!bad);
}

function renderPhone() {
  const st = phoneStatus;
  const list = $("#phone-checks");
  list.innerHTML = "";
  for (const c of st?.checks || []) {
    const row = document.createElement("div");
    row.className = "phone-check";
    row.innerHTML = '<span class="dot"></span><span class="title"></span><span></span><span class="what"></span>';
    row.querySelector(".dot").classList.add(c.ok ? "dot-ok" : "dot-warn");
    row.querySelector(".title").textContent = c.title;
    row.querySelector(".what").textContent = c.detail;
    // a link to open (the App Store, the Android SDK License) and something the launcher does itself
    const act = document.createElement("span");
    act.className = "act";
    if (c.link && !c.ok) {
      const b = document.createElement("button");
      b.className = "link";
      b.textContent = "Open";
      b.addEventListener("click", () => invoke("phone_open_link", { url: c.link }).catch((e) => phoneNote(String(e), true)));
      act.appendChild(b);
    }
    if (c.action) {
      const [command, text] = c.action;
      const b = document.createElement("button");
      b.className = c.ok ? "link" : "button primary";
      b.textContent = text;
      b.disabled = phoneBusy;
      b.addEventListener("click", () =>
        command === "android_get_tools"
          ? phoneRun(command, {}, "Getting the Android tools: about a gigabyte, once.")
          : invoke(command).catch((e) => phoneNote(String(e), true)),
      );
      act.appendChild(b);
    }
    row.children[2].replaceWith(act);
    list.appendChild(row);
  }
  const ids = st?.bundle_ids || [];
  $("#phone-bundles").innerHTML = ids.map((id) => `<option value="${id}">`).join("");
  $("#phone-bundle").placeholder = ids[0] || "com.yourname.xionanything";
  const sel = $("#phone-device");
  const was = sel.value;
  sel.innerHTML = "";
  for (const d of st?.devices || []) {
    const o = document.createElement("option");
    o.value = d.id;
    o.dataset.name = d.name;
    o.textContent =
      phoneKind === "android"
        ? `${d.name} (${d.connected ? `Android ${d.os}` : d.model})` // model: why it isn't ready, when it isn't
        : `${d.name} (${d.model}, iOS ${d.os})${d.connected ? "" : " – not connected"}`;
    sel.appendChild(o);
  }
  if (!sel.options.length)
    sel.innerHTML = phoneKind === "android" ? "<option value=''>No Android device found</option>" : "<option value=''>No iPhone or iPad paired</option>";
  if ([...sel.options].some((o) => o.value === was)) sel.value = was;
  const dev = (st?.devices || []).find((d) => d.id === sel.value);
  const a = account();
  const ps = dev?.connected ? phoneState : null;
  const box = $("#phone-state");
  box.hidden = !ps;
  if (ps) {
    box.className = "phone-state" + (ps.needs_install ? "" : " current");
    box.textContent = ps.verdict;
  }
  const install = $("#phone-install");
  install.textContent = ps && !ps.needs_install ? "Rebuild anyway" : "Build and install";
  install.classList.toggle("primary", !ps || ps.needs_install);
  install.disabled = phoneBusy || !st?.ready || !dev?.connected;
  // the game's files go over once; after that the phone's own sign-in keeps them up to date
  $("#phone-copy").hidden = !ps || ps.has_game || !ps.app_version;
  // where they go (Android): chosen before the copy; once there, where they are
  if (phoneKind === "android") {
    const choosing = !$("#phone-copy").hidden;
    $("#phone-location").disabled = phoneBusy || !choosing;
    $("#phone-location-row").hidden = !ps?.app_version;
    $("#phone-location-note").textContent = ps?.has_game
      ? `The game's files are in ${ps.game_dir || "the app's own folder"}.`
      : "Where Copy game files puts the game. Internal storage or an SD card keeps it when the app is removed, and file managers see it; the app asks for All files access the first time it opens, to read it there.";
    if (dev?.connected && phoneLocationFor !== dev.id) loadLocations(dev.id, ps?.game_dir || "");
  }
  $("#phone-copy").disabled = phoneBusy || !dev?.connected || !a?.game_path;
  // the app has to be there (its data folder) for its addons
  $("#phone-addons").hidden = !ps?.app_version;
  $("#phone-addons").disabled = phoneBusy || !dev?.connected;
  // behind the newest: this Mac sends what changed, as the retail update would
  $("#phone-sync").hidden = !ps || !ps.has_game || ps.game_current !== false;
  $("#phone-sync").disabled = phoneBusy || !dev?.connected || !a?.game_path;
  $("#phone-sync").classList.toggle("primary", !!ps && !ps.needs_install && ps.game_current === false);
  $("#phone-refresh").disabled = phoneBusy;
  $("#phone-pair").disabled = phoneBusy || !$("#phone-wifi-addr").value.trim();
  const acct = $("#phone-account");
  const pick = acct.value || selected;
  acct.innerHTML = "";
  for (const x of cfg.accounts) {
    const o = document.createElement("option");
    o.value = x.id;
    o.textContent = `${label(x)} (${isProv(x) ? kindName(x) : x.server || "private server"})`;
    acct.appendChild(o);
  }
  if ([...acct.options].some((o) => o.value === pick)) acct.value = pick;
  $("#phone-send").disabled = phoneBusy || !dev?.connected || !ps?.app_version || !acct.value;
  if (!phoneBusy && st && !phoneFailed) {
    phoneNote(
      st.ready
        ? `${here()} builds the app for the game build ${st.game_build}${st.provider ? `, with the ${PROV.label} sign-in` : " (LandSandBoat servers only)"}.`
        : "Finish the steps above; this page checks again as you go.",
    );
  }
}

let phoneState = null; // what is on the selected device (phone_state)
async function refreshPhone() {
  if (!phoneBusy && !phoneFailed) phoneNote("Checking…");
  try {
    phoneStatus = await invoke(pcmd("status"));
  } catch (err) {
    phoneStatus = null;
    phoneNote(String(err), true);
  }
  renderPhone();
  await refreshPhoneState();
}

// What is on the selected device: whether Build and install has anything to do, and its game files.
async function refreshPhoneState() {
  const dev = (phoneStatus?.devices || []).find((d) => d.id === $("#phone-device").value);
  if (!dev?.connected) {
    phoneState = null;
    renderPhone();
    return;
  }
  const box = $("#phone-state");
  if (!phoneState) {
    box.hidden = false;
    box.className = "phone-state";
    box.textContent = `Looking at what is on ${dev.name}…`;
  }
  const asked = phoneKind;
  const ps = await invoke(pcmd("state"), { deviceId: dev.id, bundleId: $("#phone-bundle").value }).catch(() => null);
  if (asked !== phoneKind) return; // the sheet switched sides meanwhile
  phoneState = ps;
  renderPhone();
}

// While the sheet shows, the devices are asked for every few seconds; a device plugged in, unplugged
// or unlocked runs the whole check again.
let phoneTimer = 0;
const deviceKey = (ds) => (ds || []).map((d) => `${d.id}:${d.connected}:${d.developer_mode}:${phoneKind === "android" ? d.model : ""}`).join("|");
async function pollPhone() {
  if ($("#sheet").hidden || $("#sheet-phone").hidden) {
    clearInterval(phoneTimer);
    phoneTimer = 0;
    return;
  }
  if (phoneBusy) return;
  const ds = await invoke(pcmd("devices")).catch(() => null);
  if (ds && deviceKey(ds) !== deviceKey(phoneStatus?.devices)) await refreshPhone();
}

function setPhoneKind(kind) {
  phoneKind = phoneKinds.includes(kind) ? kind : phoneKinds[0];
  storeSet(PHONE_KIND, phoneKind);
  $("#sheet-phone").dataset.kind = phoneKind;
  $("#phone-title").textContent = phoneKind === "android" ? "Android" : "iPhone and iPad";
  $("#phone-kinds").hidden = phoneKinds.length < 2;
  for (const b of document.querySelectorAll(".phone-kind")) b.classList.toggle("on", b.dataset.kind === phoneKind);
  $("#phone-copy").title =
    phoneKind === "android"
      ? "The account's game folder (and the folders that go with it) into the app's files, once: after that the phone updates them itself"
      : "The account's game folder (and the folders that go with it) into the app, once: after that the phone updates them itself";
}

async function openPhone() {
  $("#phone-bundle").value = storeGet(PHONE_BUNDLE);
  setPhoneKind(storeGet(PHONE_KIND) || phoneKinds[0]);
  openSheet("phone");
  renderPhone();
  await refreshPhone();
  if (!phoneTimer) phoneTimer = setInterval(pollPhone, 3000);
}

listen("phone-progress", ({ payload: p }) => {
  $("#phone-progress").hidden = false;
  $("#phone-step").textContent = `Step ${p.step} of ${p.steps}: ${p.label}`;
  $("#phone-pct").textContent = p.fraction != null ? Math.floor(p.fraction * 100) + "%" : "";
  const bar = $("#phone-bar");
  bar.classList.toggle("indeterminate", p.fraction == null);
  bar.style.width = p.fraction != null ? p.fraction * 100 + "%" : "";
  $("#phone-detail").textContent = p.detail || "";
});

// A run: the bar while it goes, then a banner that stays (what was done, when) or the error box.
async function phoneRun(what, args, start) {
  phoneBusy = true;
  $("#phone-done").hidden = true;
  phoneNote(start);
  renderPhone();
  $("#phone-progress").hidden = false;
  let done = null;
  try {
    done = await invoke(what, args);
  } catch (err) {
    phoneNote(String(err), true);
  }
  phoneBusy = false;
  $("#phone-progress").hidden = true;
  if (done) {
    const b = $("#phone-done");
    b.hidden = false;
    b.textContent = "✓ " + done;
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    b.appendChild(when);
    phoneNote("");
  }
  phoneState = null;
  renderPhone();
  // Android's checks change with what was done (the tools fetched, the signing key made)
  if (phoneKind === "android") await refreshPhone();
  else await refreshPhoneState();
}

$("#phone-pill").addEventListener("click", openPhone);
for (const b of document.querySelectorAll(".phone-kind"))
  b.addEventListener("click", () => {
    if (phoneBusy || b.dataset.kind === phoneKind) return;
    setPhoneKind(b.dataset.kind);
    phoneStatus = null;
    phoneState = null;
    $("#phone-done").hidden = true;
    phoneNote("");
    renderPhone();
    refreshPhone();
  });
$("#phone-wifi-addr").addEventListener("input", renderPhone);
$("#phone-pair").addEventListener("click", async () => {
  phoneBusy = true;
  phoneNote("Pairing…");
  renderPhone();
  try {
    phoneNote(await invoke("android_pair", { address: $("#phone-wifi-addr").value, code: $("#phone-wifi-code").value }));
    $("#phone-wifi-code").value = "";
  } catch (err) {
    phoneNote(String(err), true);
  }
  phoneBusy = false;
  await refreshPhone();
});
$("#phone-refresh").addEventListener("click", refreshPhone);
$("#phone-device").addEventListener("change", () => {
  phoneLocationFor = null;
  phoneState = null;
  refreshPhoneState();
});
$("#phone-send").addEventListener("click", () => {
  const o = $("#phone-device").selectedOptions[0];
  phoneRun(pcmd("send_account"), { deviceId: $("#phone-device").value, bundleId: $("#phone-bundle").value, accountId: $("#phone-account").value }, `Sending the account to ${o?.dataset.name}…`);
});
$("#phone-bundle").addEventListener("change", () => storeSet(PHONE_BUNDLE, $("#phone-bundle").value.trim()));
$("#phone-install").addEventListener("click", () => {
  const o = $("#phone-device").selectedOptions[0];
  phoneRun(
    pcmd("install"),
    // the addons of the account picked under "Sign in as" (else the selected one) go over with it
    { device: o?.dataset.name || "", deviceId: $("#phone-device").value, bundleId: $("#phone-bundle").value, accountId: $("#phone-account").value || selected || null },
    `Building for ${o?.dataset.name}: this takes a few minutes${phoneKind === "android" ? " (longer the first time: it builds SDL and the shader compiler too)" : " the first time"}.`,
  );
});
$("#phone-addons").addEventListener("click", () => {
  const o = $("#phone-device").selectedOptions[0];
  phoneRun(pcmd("sync_addons"), { deviceId: $("#phone-device").value, bundleId: $("#phone-bundle").value, accountId: $("#phone-account").value || selected || null }, `Copying the addons to ${o?.dataset.name}…`);
});
$("#phone-sync").addEventListener("click", () => {
  const a = account();
  const o = $("#phone-device").selectedOptions[0];
  phoneRun(pcmd("sync_game"), { deviceId: $("#phone-device").value, bundleId: $("#phone-bundle").value, gamePath: a?.game_path || "" }, `Updating the game files on ${o?.dataset.name} from ${a?.game_path}…`);
});
// the device's storages for Game Location (android_storages); the one it uses, or internal
async function loadLocations(deviceId, current) {
  phoneLocationFor = deviceId;
  const list = await invoke("android_storages", { deviceId }).catch(() => []);
  const sel = $("#phone-location");
  sel.innerHTML = "";
  for (const s of list) {
    const o = document.createElement("option");
    o.value = s.path;
    o.textContent = s.path ? `${s.label}: ${s.path}` : s.label;
    sel.append(o);
  }
  sel.value = current || (list[1]?.path ?? "");
}

$("#phone-copy").addEventListener("click", () => {
  const a = account();
  const args = { deviceId: $("#phone-device").value, bundleId: $("#phone-bundle").value, gamePath: a?.game_path || "" };
  if (phoneKind === "android") args.location = $("#phone-location").value || null; // null: the app's own folder
  const to = phoneKind === "android" && args.location ? ` to ${args.location}` : "";
  phoneRun(pcmd("copy_game"), args, `Copying ${a?.game_path}${to}…`);
});
invoke("platform_info")
  .then((p) => {
    // iPhone builds need Xcode (a Mac); Android ones run on macOS, Linux and Windows
    phoneKinds = p.os === "macos" ? ["ios", "android"] : ["android"];
    $("#phone-pill").hidden = false;
  })
  .catch(() => {});

document.addEventListener("click", (e) => {
  const a = e.target.closest("a.ext");
  if (!a) return;
  e.preventDefault();
  invoke("phone_open_link", { url: a.dataset.url }).catch(() => {});
});
