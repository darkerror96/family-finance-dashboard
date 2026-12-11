// "Add statement" on the phone. Loaded by the dashboard's header button (publish.py copies this file
// to update.js in the public repo; it holds code only, no data).
//
// 1. Downloads state.enc from the repo (GitHub API, always the latest) and decrypts it here with the key
//    you signed in with: parser code, config, input CSVs, transactions.csv, statements.csv.
// 2. Runs the parser (finreader, Python) in this page with Pyodide. The PDF is read from your phone into
//    the page's memory and never sent anywhere.
// 3. Shows what was imported and what needs checking. On "Publish" it re-encrypts the dashboard and the
//    data with the same key and commits index.html + state.enc to the repo in one commit.
//
// The GitHub token (fine-grained, this repo only, Contents read/write) is kept in this browser's
// localStorage, encrypted with your dashboard key, so it's only usable while you're signed in.
(() => {
  "use strict";
  const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/";
  const WHEELS = ["pdfminer.six==20260107"];          // pure Python; its deps come with Pyodide
  const NODEPS = ["pdfplumber==0.11.11"];             // without pypdfium2/Pillow: only its image export uses them
  const GH_SLOT = "ffd-github";
  const APP = "/app";
  const te = new TextEncoder(), td = new TextDecoder();
  const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const b64e = u8 => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[c]);

  let py = null;          // Pyodide, loaded once per page
  let sheet = null;
  let job = null;         // {head, tree, files: [{name, kind, candidates, choice, problem}], result, out}

  // ------------------------------------------------------------------ sheet UI
  const CSS = `
  #ffd-sheet { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: flex-end; justify-content: center;
    background: rgba(10,12,20,.45); -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
    overscroll-behavior: contain; touch-action: none; }
  html.ffd-open, html.ffd-open body { overflow: hidden !important; overscroll-behavior: none; }
  @media (min-width: 640px) { #ffd-sheet { align-items: center; } }
  #ffd-sheet .panel { width: min(560px, 100%); max-height: 92vh; max-height: 92dvh; overflow-y: auto; overflow-x: hidden;
    overscroll-behavior: contain; -webkit-overflow-scrolling: touch; touch-action: pan-y; box-sizing: border-box;
    padding: 20px 16px calc(20px + env(safe-area-inset-bottom)); border-radius: 22px 22px 0 0;
    background: var(--surface, #fcfcfb); color: var(--ink, #0b0b0b); box-shadow: 0 -10px 40px -10px rgba(0,0,0,.35);
    font: 14px/1.45 system-ui, -apple-system, sans-serif; }
  @media (min-width: 640px) { #ffd-sheet .panel { border-radius: 22px; padding: 24px; } }
  #ffd-sheet h2 { font-size: 18px; margin: 0 0 4px; letter-spacing: -0.01em; }
  #ffd-sheet p { margin: 6px 0; color: var(--ink-2, #52514e); }
  #ffd-sheet .muted { color: var(--muted, #898781); font-size: 12px; }
  #ffd-sheet label { display: block; font-size: 12px; font-weight: 600; color: var(--ink-2, #52514e); margin: 14px 0 6px; }
  #ffd-sheet input, #ffd-sheet select {
    display: block; width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; margin: 0; font: inherit; font-size: 16px;
    line-height: 1.25; color: inherit; background-color: var(--wash, rgba(0,0,0,.04)); border: 1px solid var(--axis, #c3c2b7);
    border-radius: 12px; padding: 11px 12px; min-height: 46px; -webkit-appearance: none; appearance: none; }
  #ffd-sheet input[type=file] { display: none; }
  #ffd-sheet select { padding-right: 36px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%);
    background-position: calc(100% - 18px) 50%, calc(100% - 13px) 50%; background-size: 5px 5px; background-repeat: no-repeat; }
  #ffd-sheet input[type=month] { text-align: left; }
  #ffd-sheet input[type=month]::-webkit-date-and-time-value { text-align: left; margin: 0; }
  #ffd-sheet .btns { display: flex; gap: 10px; margin-top: 18px; flex-wrap: wrap; }
  #ffd-sheet .btns button { all: unset; box-sizing: border-box; flex: 1 1 140px; text-align: center; cursor: pointer;
    padding: 12px; border-radius: 12px; font-weight: 600; font-size: 15px; border: 1px solid var(--axis, #c3c2b7); }
  #ffd-sheet .btns button.go { color: #fff; border-color: transparent;
    background: linear-gradient(135deg, var(--accent, #2a78d6), var(--accent-2, #6250d6)); }
  #ffd-sheet .btns button[disabled] { opacity: .5; cursor: default; }
  #ffd-sheet .item { padding: 12px 0; border-top: 1px solid var(--grid, #e1e0d9); }
  #ffd-sheet .item:first-of-type { border-top: 0; }
  #ffd-sheet .name { font-weight: 600; word-break: break-all; }
  #ffd-sheet .tag { display: inline-block; font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; margin-right: 6px; }
  #ffd-sheet .tag.ok { background: color-mix(in srgb, var(--good, #006300) 14%, transparent); color: var(--good, #006300); }
  #ffd-sheet .tag.bad { background: color-mix(in srgb, var(--bad, #d03b3b) 14%, transparent); color: var(--bad, #d03b3b); }
  #ffd-sheet .bad { color: var(--bad, #d03b3b); }
  #ffd-sheet ul { margin: 6px 0; padding-left: 18px; color: var(--ink-2, #52514e); }
  #ffd-sheet .spin { display: inline-block; width: 14px; height: 14px; border-radius: 50%; vertical-align: -2px; margin-right: 8px;
    border: 2px solid var(--axis, #c3c2b7); border-top-color: var(--accent, #2a78d6); animation: ffdspin .8s linear infinite; }
  @keyframes ffdspin { to { transform: rotate(360deg); } }
  #ffd-sheet ol { padding-left: 20px; color: var(--ink-2, #52514e); } #ffd-sheet ol li { margin: 4px 0; }
  #ffd-sheet .menu { display: grid; gap: 10px; margin-top: 14px; }
  #ffd-sheet .menu button { all: unset; box-sizing: border-box; cursor: pointer; padding: 14px; border-radius: 14px;
    border: 1px solid var(--axis, #c3c2b7); }
  #ffd-sheet .menu b { display: block; font-size: 15px; } #ffd-sheet .menu span { font-size: 12px; color: var(--ink-2, #52514e); }
  /* labelled fields: one column on phones, two side by side when there's room */
  #ffd-sheet .fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-top: 10px; }
  @media (min-width: 440px) { #ffd-sheet .fields { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
    #ffd-sheet .fields .wide { grid-column: 1 / -1; } }
  #ffd-sheet .f { display: block; min-width: 0; margin: 0; }
  #ffd-sheet .f > span { display: block; font-size: 12px; font-weight: 600; color: var(--ink-2, #52514e); margin: 0 0 5px; }
  #ffd-sheet .card { border: 1px solid var(--grid, #e1e0d9); border-radius: 14px; padding: 12px; margin-top: 8px; }
  #ffd-sheet .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  #ffd-sheet .head .name { min-width: 0; word-break: normal; overflow-wrap: anywhere; }
  #ffd-sheet .head .link { flex: none; }
  /* balances: account name (and last month) on the left, the box on the right */
  #ffd-sheet .bal { display: grid; grid-template-columns: minmax(0, 1fr) minmax(112px, 42%); gap: 2px 12px; align-items: center;
    padding: 10px 0; border-top: 1px solid var(--grid, #e1e0d9); }
  #ffd-sheet .bal label { margin: 0; font-size: 14px; color: inherit; overflow-wrap: anywhere; }
  #ffd-sheet .bal .muted { grid-column: 1; margin: 0; }
  #ffd-sheet .bal input { grid-column: 2; grid-row: 1 / span 2; text-align: right; }
  /* Save / Cancel stay at the bottom of the sheet while its content scrolls */
  #ffd-sheet .btns.foot { position: sticky; bottom: calc(-20px - env(safe-area-inset-bottom)); z-index: 1;
    margin: 18px -16px calc(-20px - env(safe-area-inset-bottom)); padding: 12px 16px calc(12px + env(safe-area-inset-bottom));
    background: var(--surface, #fcfcfb); border-top: 1px solid var(--grid, #e1e0d9); }
  @media (min-width: 640px) { #ffd-sheet .btns.foot { bottom: -24px; margin: 18px -24px -24px; padding: 12px 24px 24px;
    border-radius: 0 0 22px 22px; } }
  #ffd-sheet h3 { font-size: 15px; margin: 18px 0 0; }
  #ffd-sheet .link { all: unset; cursor: pointer; color: var(--accent, #2a78d6); font-size: 13px; font-weight: 600; padding: 4px 0; }
  #ffd-sheet .tag.miss { background: color-mix(in srgb, var(--warn, #c98500) 18%, transparent); color: var(--warn, #a86a00); }`;

  function show(html) {
    if (!sheet || !document.body.contains(sheet)) {
      if (!document.getElementById("ffd-css")) {
        const st = document.createElement("style"); st.id = "ffd-css"; st.textContent = CSS; document.head.appendChild(st);
      }
      sheet = document.createElement("div"); sheet.id = "ffd-sheet";
      sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true"); sheet.setAttribute("aria-label", "Update");
      document.body.appendChild(sheet);
    }
    lockPage();
    sheet.innerHTML = `<div class="panel">${html}</div>`;
    return sheet.querySelector(".panel");
  }
  const close = () => { sheet?.remove(); sheet = null; unlockPage(); };

  // While the sheet is open only its content scrolls: the page behind it is frozen, and a swipe on the dimmed
  // backdrop (or past either end of the content) doesn't move it.
  const blockTouch = ev => { if (!ev.target.closest?.("#ffd-sheet .panel")) ev.preventDefault(); };
  function lockPage() {
    if (document.documentElement.classList.contains("ffd-open")) return;
    document.documentElement.classList.add("ffd-open");
    document.addEventListener("touchmove", blockTouch, {passive: false});
  }
  function unlockPage() {
    document.documentElement.classList.remove("ffd-open");
    document.removeEventListener("touchmove", blockTouch, {passive: false});
  }
  const busy = (title, step) => show(`<h2>${esc(title)}</h2><p><span class="spin" aria-hidden="true"></span>${esc(step)}</p>`);
  const on = (sel, fn) => sheet.querySelector(sel)?.addEventListener("click", fn);

  function fail(e) {
    console.error(e);
    show(`<h2>Something went wrong</h2><p class="bad">${esc(e?.message || e)}</p>
      <p class="muted">Nothing was published.</p><div class="btns"><button type="button" id="x">Close</button></div>`);
    on("#x", close);
  }

  // ------------------------------------------------------------------ key + crypto
  async function askKey() {
    if (window.__ffd?.k) return window.__ffd;
    const page = await (await fetch(location.href.split("#")[0], {cache: "no-store"})).text();
    const salt = page.match(/"salt":\s*"([^"]+)"/)?.[1], iter = +page.match(/"iter":\s*(\d+)/)?.[1];
    if (!salt || !iter) throw new Error("Couldn't read the sign-in page. Reload and sign in again.");
    const {user, pass} = await new Promise((resolve, reject) => {
      show(`<h2>Confirm it's you</h2><p>Enter your dashboard username and password again to make changes.</p>
        <form id="f"><label for="u">Username</label><input type="text" id="u" autocomplete="username" autocapitalize="none" spellcheck="false" required>
        <label for="p">Password</label><input type="password" id="p" autocomplete="current-password" required>
        <div class="btns"><button type="button" id="x">Cancel</button><button type="submit" class="go">Continue</button></div></form>`);
      on("#x", () => { close(); reject(null); });
      sheet.querySelector("#f").addEventListener("submit", ev => {
        ev.preventDefault();
        resolve({user: sheet.querySelector("#u").value, pass: sheet.querySelector("#p").value});
      });
    });
    busy("Update", "Checking your password…");
    const base = await crypto.subtle.importKey("raw", te.encode(user.trim().toLowerCase() + "\n" + pass), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({name: "PBKDF2", salt: b64d(salt), iterations: iter, hash: "SHA-256"}, base, 256);
    const k = {k: b64e(new Uint8Array(bits)), salt, iter};
    // check it against the page's own payload (AES-GCM fails on a wrong key)
    const P = JSON.parse(page.match(/(?:const|let) P = (\{.*?\});/s)?.[1] || "null");
    if (P) await aes(k, "decrypt", b64d(P.iv), b64d(P.ct), P.aad).catch(() => { throw new Error("Wrong username or password."); });
    window.__ffd = k;
    return k;
  }
  async function aes(k, op, iv, data, aad) {
    const key = await crypto.subtle.importKey("raw", b64d(k.k), "AES-GCM", false, [op]);
    const p = {name: "AES-GCM", iv};
    if (aad) p.additionalData = te.encode(aad);
    return new Uint8Array(await crypto.subtle[op](p, key, data));
  }
  const gunzip = async u8 => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

  // ------------------------------------------------------------------ GitHub settings + API
  function guessRepo() {
    const owner = location.hostname.endsWith(".github.io") ? location.hostname.split(".")[0] : "";
    const name = location.pathname.split("/").filter(Boolean)[0] || (owner ? `${owner}.github.io` : "");
    return owner && name && !name.includes(".html") ? `${owner}/${name}` : "";
  }
  async function loadGitHub(k) {
    let s; try { s = JSON.parse(localStorage.getItem(GH_SLOT) || "null"); } catch (e) { s = null; }
    if (!s || s.salt !== k.salt) return null;     // none yet, or the laptop published with a new password/salt
    try { return {repo: s.repo, branch: s.branch, token: td.decode(await aes(k, "decrypt", b64d(s.iv), b64d(s.ct)))}; }
    catch (e) { return null; }
  }
  async function saveGitHub(k, g) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await aes(k, "encrypt", iv, te.encode(g.token));
    try { localStorage.setItem(GH_SLOT, JSON.stringify({repo: g.repo, branch: g.branch, salt: k.salt, iv: b64e(iv), ct: b64e(ct)})); }
    catch (e) { /* private browsing: it works for this visit only */ }
  }
  async function gh(g, path, opts = {}) {
    const r = await fetch(`https://api.github.com/repos/${g.repo}${path}`, {
      ...opts, cache: "no-store",
      headers: {Authorization: `Bearer ${g.token}`, "X-GitHub-Api-Version": "2022-11-28",
                Accept: opts.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
                ...(opts.body ? {"Content-Type": "application/json"} : {})}});
    if (!r.ok) {
      let msg = ""; try { msg = (await r.json()).message; } catch (e) {}
      const err = new Error(`GitHub ${r.status}: ${msg || r.statusText}`); err.status = r.status; throw err;
    }
    return opts.raw ? r.text() : r.json();
  }
  async function setupGitHub(k, why) {
    let repo0 = guessRepo();
    while (true) {
      const vals = await new Promise((resolve, reject) => {
        show(`<h2>Connect to GitHub</h2>
          <p>${esc(why || "One-time setup on this phone, so it can publish the updated dashboard.")}</p>
          <ol><li>On github.com: Settings → Developer settings → Fine-grained tokens → <b>Generate new token</b>.</li>
              <li>Repository access: <b>Only select repositories</b> → your dashboard repo.</li>
              <li>Permissions → Repository → <b>Contents: Read and write</b>. Generate, then copy it.</li></ol>
          <form id="f"><label for="r">Repository (owner/name)</label>
          <input type="text" id="r" value="${esc(repo0)}" autocapitalize="none" spellcheck="false" required>
          <label for="t">Token</label><input type="password" id="t" autocomplete="off" required>
          <p class="muted">Saved on this phone only, encrypted with your dashboard password.</p>
          <div class="btns"><button type="button" id="x">Cancel</button><button type="submit" class="go">Save</button></div></form>`);
        on("#x", () => { close(); reject(null); });
        sheet.querySelector("#f").addEventListener("submit", ev => {
          ev.preventDefault();
          resolve({repo: sheet.querySelector("#r").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/+$/, ""),
                   token: sheet.querySelector("#t").value.trim()});
        });
      });
      busy("Connect to GitHub", "Checking the token…");
      try {
        const info = await gh(vals, "");
        if (info.permissions && !info.permissions.push) throw new Error("This token can't write to the repo. Give it Contents: Read and write.");
        const g = {...vals, branch: info.default_branch};
        await saveGitHub(k, g);
        return g;
      } catch (e) {
        why = e.status === 401 ? "GitHub didn't accept that token. Check it and try again."
            : e.status === 404 ? `Couldn't find ${vals.repo}, or the token doesn't include it.` : (e.message || String(e));
        repo0 = vals.repo;   // keep what was typed
      }
    }
  }

  // ------------------------------------------------------------------ Python
  async function loadPython(say) {
    if (py) return py;
    say("Loading Python (about 20 MB the first time, then it's cached)…");
    if (!window.loadPyodide) await new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = PYODIDE + "pyodide.js"; s.onload = res;
      s.onerror = () => rej(new Error("Couldn't download Python. Check your connection."));
      document.head.appendChild(s);
    });
    const p = await window.loadPyodide({indexURL: PYODIDE});
    say("Loading the PDF reader…");
    await p.loadPackage(["micropip", "pyyaml", "cryptography"]);
    const mp = p.pyimport("micropip");
    await mp.install(WHEELS);
    await mp.install.callKwargs(NODEPS, {deps: false});
    py = p;
    return py;
  }
  function writeTree(files) {   // files: {relative path: text}
    const FS = py.FS;
    py.runPython(`import shutil, sys\nshutil.rmtree("${APP}", ignore_errors=True)\n` +
                 `for m in [m for m in sys.modules if m == "finreader" or m.startswith("finreader.")]: del sys.modules[m]`);
    for (const [rel, text] of Object.entries(files)) {
      if (rel.startsWith("/") || rel.split("/").includes("..")) throw new Error(`Unexpected path in state.enc: ${rel}`);
      const full = `${APP}/${rel}`;
      FS.mkdirTree(full.slice(0, full.lastIndexOf("/")));
      FS.writeFile(full, text);
    }
    FS.mkdirTree(`${APP}/inbox`);
    py.runPython(`import sys\nif "${APP}" not in sys.path: sys.path.insert(0, "${APP}")`);
  }
  const callPy = (fn, ...args) => {
    py.globals.set("_args", py.toPy(args));
    return JSON.parse(py.runPython(`from finreader import phone\nphone.${fn}(*_args)`));
  };

  // ------------------------------------------------------------------ steps
  async function start() {
    try {
      const k = await askKey();
      let g = await loadGitHub(k);
      if (!g) g = await setupGitHub(k);
      menu(k, g);
    } catch (e) { if (e) fail(e); }
  }

  function menu(k, g) {
    show(`<h2>Update</h2><p>Changes are made on this phone and published encrypted, like the laptop does.</p>
      <div class="menu">
        <button type="button" id="m-st"><b>Add statement</b><span>Statement PDFs or a cardholder CSV</span></button>
        <button type="button" id="m-bi"><b>Bills</b><span>Fill in bills paid outside the statements</span></button>
        <button type="button" id="m-ba"><b>Balances</b><span>Hand-entered account balances for the 1st of a month</span></button>
        <button type="button" id="m-pc"><b>Paycheck</b><span>Tax numbers from a new paystub, for the refund / due estimate</span></button>
      </div>
      <div class="btns"><button type="button" id="x">Close</button></div>
      <p class="muted">Publishing to ${esc(g.repo)} · <a href="#" id="reset">change</a></p>`);
    on("#x", close);
    on("#m-st", () => pick(k, g));
    on("#m-bi", () => bills(k, g).catch(e => { if (e) fail(e); }));
    on("#m-ba", () => balances(k, g).catch(e => { if (e) fail(e); }));
    on("#m-pc", () => paycheck(k, g).catch(e => { if (e) fail(e); }));
    on("#reset", async ev => { ev.preventDefault(); try { menu(k, await setupGitHub(k, "Enter the repo and token to use.")); } catch (e) { if (e) fail(e); } });
  }

  // the latest state.enc from GitHub, decrypted and written into Python's file system
  async function loadState(k, g, say) {
    say("Getting your latest data from GitHub…");
    const ref = await gh(g, `/git/ref/heads/${encodeURIComponent(g.branch)}`);
    const head = ref.object.sha;
    const commit = await gh(g, `/git/commits/${head}`);
    const tree = await gh(g, `/git/trees/${commit.tree.sha}`);
    const entry = tree.tree.find(t => t.path === "state.enc");
    if (!entry) throw new Error("The repo has no state.enc yet. Publish once from the laptop (publish.py) first.");
    const payload = JSON.parse(await gh(g, `/git/blobs/${entry.sha}`, {raw: true}));
    if (payload.salt !== k.salt) throw new Error("The dashboard was re-published with a new password since you signed in. Sign out, sign in again, and retry.");
    say("Decrypting…");
    const files = JSON.parse(td.decode(await gunzip(await aes(k, "decrypt", b64d(payload.iv), b64d(payload.ct), payload.aad)))).files;
    await loadPython(say);
    writeTree(files);
    return head;
  }

  function pick(k, g) {
    const panel = show(`<h2>Add statement</h2>
      <p>Choose statement PDFs (or a card's cardholder CSV export). They're read on this phone and never uploaded:
         only the updated dashboard is published, encrypted.</p>
      <input type="file" id="file" accept=".pdf,.csv,application/pdf,text/csv" multiple hidden>
      <div class="btns"><button type="button" id="x">Back</button><button type="button" class="go" id="choose">Choose files</button></div>`);
    on("#x", () => menu(k, g));
    on("#choose", () => panel.querySelector("#file").click());
    panel.querySelector("#file").addEventListener("change", ev => {
      const files = [...ev.target.files];
      if (files.length) read(k, g, files).catch(e => { if (e) fail(e); });
    });
  }

  async function read(k, g, picked) {
    const say = step => busy("Add statement", step);
    const head = await loadState(k, g, say);
    say("Reading your statements…");
    const items = [], used = new Set();
    for (const f of picked) {
      let name = f.name.replace(/[^\w.\-]+/g, "_") || "file.pdf";
      while (used.has(name)) name = "_" + name;
      used.add(name);
      if (!/\.(pdf|csv)$/i.test(name)) { items.push({name, shown: f.name, candidates: [], choice: null, problem: "not a PDF or CSV"}); continue; }
      py.FS.writeFile(`${APP}/inbox/${name}`, new Uint8Array(await f.arrayBuffer()));
      say(`Reading ${f.name}…`);
      items.push({name, shown: f.name, ...callPy("prepare", name)});
    }
    job = {k, g, head, items};
    confirm();
  }

  function confirm() {
    const rows = job.items.map((it, i) => {
      let body;
      if (!it.candidates.length) body = `<p class="bad">${esc(it.problem || "no matching account")}. It will be skipped.</p>`;
      else if (it.candidates.length === 1) body = `<p>${esc(it.candidates[0].label)}</p>`;
      else body = `<label for="a${i}">${it.choice ? "Account (picked: its totals add up)" : "Which account is this?"}</label>
        <select id="a${i}">${it.choice ? "" : `<option value="">Choose…</option>`}${it.candidates.map(c =>
          `<option value="${esc(c.id)}"${c.id === it.choice ? " selected" : ""}>${esc(c.label)}${c.fits ? "" : " (totals don't add up)"}</option>`).join("")}</select>`;
      return `<div class="item"><div class="name">${esc(it.shown)}</div>${body}</div>`;
    }).join("");
    show(`<h2>Check the accounts</h2>${rows}
      <div class="btns"><button type="button" id="x">Cancel</button><button type="button" class="go" id="go">Import</button></div>`);
    on("#x", close);
    on("#go", async () => {
      const choices = [];
      for (const [i, it] of job.items.entries()) {
        if (!it.candidates.length) continue;
        const id = it.candidates.length === 1 ? it.candidates[0].id : sheet.querySelector(`#a${i}`).value;
        if (!id) { sheet.querySelector(`#a${i}`).focus(); return; }
        choices.push({name: it.name, account: id});
      }
      if (!choices.length) return close();
      try {
        busy("Add statement", "Importing and checking totals…");
        await new Promise(r => setTimeout(r, 30));   // let the spinner paint before Python blocks the page
        job.result = callPy("import_files", JSON.stringify(choices));
        const names = job.result.results.filter(r => r.status === "ok").map(r => `${r.account} ${r.period}`.trim());
        job.msg = `Add statement from phone${names.length ? ": " + names.join(", ") : ""}`;
        review();
      } catch (e) { fail(e); }
    });
  }

  function review() {
    const {results, review: rv} = job.result;
    const okish = s => s === "ok" || s === "skipped";
    const label = {ok: "Imported", failed_checks: "Totals don't match", unknown: "Unknown account", no_parser: "No parser",
                   error: "Error", duplicate: "Duplicate", skipped: "Skipped"};
    const rows = results.map(r => `<div class="item"><div><span class="tag ${okish(r.status) ? "ok" : "bad"}">${esc(label[r.status] || r.status)}</span>
        <span class="name">${esc(r.account || r.file)}</span></div>
        <p>${esc([r.period, r.txns ? `${r.txns} transactions` : ""].filter(Boolean).join(" · "))}</p>
        ${r.message ? `<p class="${okish(r.status) ? "muted" : "bad"}">${esc(r.message)}</p>` : ""}</div>`).join("");
    const accts = new Set(results.map(r => r.account).filter(Boolean));
    const chain = (rv["Statement chain (month to month)"] || []).filter(l => [...accts].some(a => l.startsWith(a)) && !l.startsWith("Every"));
    const count = t => Object.keys(rv).find(s => s.startsWith(t))?.match(/\((\d+)\)/)?.[1] || "0";
    const notes = [
      ...chain.map(l => `<li class="bad">${esc(l)}</li>`),
      +count("Please verify") ? `<li>${count("Please verify")} transaction(s) to verify</li>` : "",
      +count("Uncategorized") ? `<li>${count("Uncategorized")} uncategorized transaction(s)</li>` : "",
      +count("Statements excluded") ? `<li>${count("Statements excluded")} statement(s) kept out of the totals (failed checks)</li>` : "",
    ].filter(Boolean).join("");
    const bad = results.some(r => !okish(r.status));
    show(`<h2>Review</h2>${rows}
      ${notes ? `<p><b>Needs a look</b></p><ul>${notes}</ul>` : ""}
      <p class="muted">${bad ? "A statement whose totals don't match is saved but kept out of the numbers, as on the laptop. " : ""}Nothing is published until you tap Publish.</p>
      <div class="btns"><button type="button" id="x">Discard</button><button type="button" class="go" id="go">Publish</button></div>`);
    on("#x", close);
    on("#go", () => publish().catch(fail));
  }


  // ------------------------------------------------------------------ bills + balances
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthName = m => `${MON[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}`;
  const firstOf = m => `${MON[+m.slice(5, 7) - 1]} 1, ${m.slice(0, 4)}`;
  const thisMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
  const HOW = [["", "Not paid yet"], ["paid", "Paid"], ["cash", "Cash"], ["none", "No bill this month"]];
  const howSel = (id, v) => `<select id="${id}">${HOW.map(([val, t]) => `<option value="${val}"${val === (v || "") ? " selected" : ""}>${t}</option>`).join("")}</select>`;
  const blank = r => !r.amount && r.how !== "none";

  function edited(say, fn, ...args) {   // run a save in Python, then the review screen
    return (async () => {
      busy(say, "Saving and rebuilding the dashboard…");
      await new Promise(r => setTimeout(r, 30));
      return callPy(fn, ...args);
    })();
  }
  function reviewEdits(title, res, back, extra = "") {
    const probs = res.problems.map(p => `<li class="bad">${esc(p)}</li>`).join("");
    const warns = res.warnings.map(w => `<li>${esc(w)}</li>`).join("");
    show(`<h2>${esc(title)}</h2>
      <p>Saved. The dashboard was rebuilt with your changes.</p>${extra}${probs ? `<p><b>Skipped</b> (tap Fix to correct them)</p><ul>${probs}</ul>` : ""}
      ${warns ? `<p><b>Warnings</b></p><ul>${warns}</ul>` : ""}
      <p class="muted">Nothing is published until you tap Publish.</p>
      <div class="btns"><button type="button" id="x">Discard</button>${probs ? `<button type="button" id="b">Fix</button>` : ""}<button type="button" class="go" id="go">Publish</button></div>`);
    on("#x", close);
    on("#b", back);
    on("#go", () => publish().catch(fail));
  }

  async function bills(k, g) {
    const head = await loadState(k, g, step => busy("Bills", step));
    const data = callPy("bills");
    job = {k, g, head, rows: data.rows.map(r => ({...r})), names: data.bills, older: false};
    billsScreen();
  }
  function billsScreen() {
    const rows = job.rows, recent = new Set([...new Set(rows.map(r => r.month))].sort().slice(-2));
    const shown = rows.map((r, i) => [r, i]).filter(([r]) => job.older || blank(r) || recent.has(r.month))
      .sort(([a], [b]) => (blank(b) - blank(a)) || b.month.localeCompare(a.month) || a.bill.localeCompare(b.bill));
    const item = ([r, i]) => `<div class="card"><div class="head"><span class="name">${blank(r) ? `<span class="tag miss">Missing</span>` : ""}${esc(r.bill)} · ${esc(monthName(r.month))}</span>
        <button type="button" class="link" data-del="${i}" aria-label="Remove ${esc(r.bill)} ${esc(monthName(r.month))}">Remove</button></div>
      <div class="fields">
        <label class="f"><span>Amount</span><input id="am${i}" inputmode="decimal" placeholder="0.00" value="${esc(r.amount)}"></label>
        <label class="f"><span>How</span>${howSel(`hw${i}`, r.how)}</label>
        <label class="f wide"><span>Note</span><input id="nt${i}" placeholder="Optional" value="${esc(r.note)}"></label></div></div>`;
    const hidden = rows.length - shown.length;
    show(`<h2>Bills</h2><p>Bills paid outside the statements. Missing ones are first.</p>
      ${shown.map(item).join("") || `<p class="muted">No bills yet.</p>`}
      ${hidden ? `<button type="button" class="link" id="older">Show ${hidden} older</button>` : ""}
      <h3>Add a bill</h3>
      <div class="card"><div class="fields" style="margin-top:0">
        <label class="f"><span>Month</span><input type="month" id="n-mo" value="${thisMonth()}"></label>
        <label class="f"><span>Bill</span><select id="n-bi">${job.names.map(n => `<option>${esc(n)}</option>`).join("")}</select></label>
        <label class="f"><span>Amount</span><input id="n-am" inputmode="decimal" placeholder="0.00"></label>
        <label class="f"><span>How</span>${howSel("n-hw", "paid")}</label>
        <label class="f wide"><span>Note</span><input id="n-nt" placeholder="Optional"></label></div>
      <div class="btns" style="margin-top:12px"><button type="button" id="add">Add to the list</button></div></div>
      <div class="btns foot"><button type="button" id="x">Cancel</button><button type="button" class="go" id="go">Save</button></div>`);
    const $ = s => sheet.querySelector(s);
    const keep = () => shown.forEach(([r, i]) => { r.amount = $(`#am${i}`).value.trim(); r.how = $(`#hw${i}`).value; r.note = $(`#nt${i}`).value.trim(); });
    sheet.querySelectorAll("[data-del]").forEach(b => b.addEventListener("click", () => { keep(); rows.splice(+b.dataset.del, 1); billsScreen(); }));
    on("#older", () => { keep(); job.older = true; billsScreen(); });
    on("#add", () => {
      const r = {month: $("#n-mo").value, bill: $("#n-bi").value, amount: $("#n-am").value.trim(), how: $("#n-hw").value, note: $("#n-nt").value.trim()};
      if (!/^\d{4}-\d{2}$/.test(r.month)) return $("#n-mo").focus();
      keep();
      const same = rows.find(x => x.month === r.month && x.bill === r.bill);
      if (same) Object.assign(same, r); else rows.push(r);
      billsScreen();
    });
    on("#x", close);
    on("#go", async () => {
      keep();
      try {
        const res = await edited("Bills", "save_bills", JSON.stringify(rows));
        job.msg = "Bills from phone";
        reviewEdits("Bills", res, billsScreen);
      } catch (e) { fail(e); }
    });
  }

  async function balances(k, g) {
    const head = await loadState(k, g, step => busy("Balances", step));
    const data = callPy("balances");
    if (!data.months.includes(thisMonth())) data.months.push(thisMonth());
    data.months.sort();
    job = {k, g, head, data, month: data.due};
    balancesScreen();
  }
  function balancesScreen() {
    const {data, month} = job;
    const prev = data.months[data.months.indexOf(month) - 1];
    const live = data.accounts.filter(a => (!a.opened_from || a.opened_from <= month) && (!a.closed_from || month < a.closed_from));
    const money = v => v === "" || v == null ? "—" : (isNaN(+v) ? v : "$" + (+v).toLocaleString("en-US", {maximumFractionDigits: 0}));
    show(`<h2>Balances</h2><p>Balances on the 1st of the month for accounts without statements.</p>
      <label class="f" style="margin:14px 0 6px"><span>Balance on</span><select id="mo">${data.months.slice().reverse().map(m =>
        `<option value="${m}"${m === month ? " selected" : ""}>${firstOf(m)}${m === data.due ? " (due)" : ""}</option>`).join("")}</select></label>
      ${live.map((a, i) => `<div class="bal"><label for="v${i}">${esc(a.label)}</label>
        <input type="text" id="v${i}" inputmode="decimal" value="${esc(a.values[month] || "")}" placeholder="0.00">
        ${a.occasional ? `<p class="muted">Optional: fill in when you check it</p>`
          : prev ? `<p class="muted">${firstOf(prev)}: ${esc(money(a.values[prev]))}</p>` : ""}</div>`).join("")}
      <div class="btns foot"><button type="button" id="x">Cancel</button><button type="button" class="go" id="go">Save</button></div>`);
    const keep = () => live.forEach((a, i) => { a.values[month] = sheet.querySelector(`#v${i}`).value.trim(); });
    sheet.querySelector("#mo").addEventListener("change", ev => { keep(); job.month = ev.target.value; balancesScreen(); });
    on("#x", close);
    on("#go", async () => {
      keep();
      const values = Object.fromEntries(live.map(a => [a.id, a.values[month] || ""]));
      try {
        const res = await edited("Balances", "save_balances", month, JSON.stringify(values));
        job.msg = `Balances for ${firstOf(month)} from phone`;
        reviewEdits("Balances", res, balancesScreen);
      } catch (e) { fail(e); }
    });
  }

  // ------------------------------------------------------------------ paycheck (input/paystubs.csv)
  const PAY = [["gross", "Gross pay"], ["federal_withheld", "Federal tax"], ["nj_withheld", "NJ tax"],
               ["social_security", "Social Security"], ["medicare", "Medicare"], ["pretax_401k", "Pre-tax 401(k)"], ["hsa", "HSA"]];
  const FREQ = {biweekly: "Every 2 weeks", weekly: "Every week", deposits: "Count from bank deposits",
                irregular: "Irregular (no more paychecks counted)", final: "Last paystub of the year"};
  const dollars = v => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", {maximumFractionDigits: 0});
  const dayName = d => d ? `${MON[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}, ${d.slice(0, 4)}` : "";

  async function paycheck(k, g) {
    const head = await loadState(k, g, step => busy("Paycheck", step));
    const data = callPy("paystubs");
    job = {k, g, head, people: data.people, freqs: data.frequencies, who: 0};
    paycheckScreen();
  }
  function paycheckScreen() {
    const p = job.people[job.who];
    const rows = (part, pre) => PAY.map(([f, name]) => `<div class="bal"><label for="${pre}${f}">${name}</label>
        <input type="text" id="${pre}${f}" inputmode="decimal" placeholder="0.00" value="${esc(p[part][f])}"></div>`).join("");
    show(`<h2>Paycheck</h2><p>Copy the numbers from the newest paystub. The Taxes tab's refund / due is worked out from them.</p>
      <div class="fields">
        <label class="f"><span>Whose paycheck</span><select id="who">${job.people.map((x, i) =>
          `<option value="${i}"${i === job.who ? " selected" : ""}>${esc(x.person)}</option>`).join("")}</select></label>
        <label class="f"><span>Pay date</span><input type="date" id="pd" value="${esc(p.pay_date)}"></label>
        <label class="f wide"><span>Paid</span><select id="fq">${job.freqs.map(f =>
          `<option value="${f}"${f === p.frequency ? " selected" : ""}>${esc(FREQ[f] || f)}</option>`).join("")}</select></label></div>
      ${p.pay_date ? `<p class="muted">Last saved: paystub of ${esc(dayName(p.pay_date))}</p>` : ""}
      <h3>Year to date</h3><p class="muted">The YTD column of the paystub.</p>${rows("ytd", "y-")}
      <h3>This paycheck</h3><p class="muted">The current-period column. Used for the paychecks still to come this year.</p>${rows("per_check", "c-")}
      <div class="btns foot"><button type="button" id="x">Cancel</button><button type="button" class="go" id="go">Save</button></div>`);
    const $ = s => sheet.querySelector(s);
    const keep = () => {
      p.pay_date = $("#pd").value; p.frequency = $("#fq").value;
      for (const [f] of PAY) { p.ytd[f] = $(`#y-${f}`).value.trim(); p.per_check[f] = $(`#c-${f}`).value.trim(); }
    };
    $("#who").addEventListener("change", ev => { keep(); job.who = +ev.target.value; paycheckScreen(); });
    on("#x", close);
    on("#go", async () => {
      keep();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.pay_date)) return $("#pd").focus();
      try {
        const res = await edited("Paycheck", "save_paystub", JSON.stringify(p));
        if (!res.saved) return reviewEdits("Paycheck", res, paycheckScreen);
        const t = res.tax;
        const line = (name, v) => `<li>${name}: <b class="${v < 0 ? "bad" : ""}">${v < 0 ? "due " + dollars(-v) : "refund " + dollars(v)}</b></li>`;
        const extra = !t ? `<p class="muted">No tax estimate for ${esc(p.pay_date.slice(0, 4))} yet (its tax tables aren't set up).</p>`
          : !t.ready ? `<p class="muted">${esc(t.household)} ${t.year}: the estimate still needs ${esc(t.missing.map(m => m.person).join(", "))}'s paystub.</p>`
          : `<p><b>${esc(t.household)} · ${t.year} estimate</b></p><ul>${line("Federal", t.federal)}${line("NJ", t.nj)}</ul>`;
        job.msg = `Paycheck for ${p.person} (${p.pay_date}) from phone`;
        reviewEdits("Paycheck", res, paycheckScreen, extra);
      } catch (e) { fail(e); }
    });
  }

  async function publish() {
    busy("Publishing", "Encrypting the dashboard…");
    await new Promise(r => setTimeout(r, 30));
    const {k, g, head} = job;
    const out = callPy("publish", k.k, k.salt, k.iter);
    busy("Publishing", "Uploading to GitHub…");
    const blob = async content => (await gh(g, "/git/blobs", {method: "POST", body: JSON.stringify({content, encoding: "utf-8"})})).sha;
    const [ib, sb] = [await blob(out.index), await blob(out.state)];
    const commit = await gh(g, `/git/commits/${head}`);
    const tree = await gh(g, "/git/trees", {method: "POST", body: JSON.stringify({base_tree: commit.tree.sha, tree: [
      {path: "index.html", mode: "100644", type: "blob", sha: ib}, {path: "state.enc", mode: "100644", type: "blob", sha: sb}]})});
    const c = await gh(g, "/git/commits", {method: "POST", body: JSON.stringify({message: job.msg || "Update from phone", tree: tree.sha, parents: [head]})});
    try {
      await gh(g, `/git/refs/heads/${encodeURIComponent(g.branch)}`, {method: "PATCH", body: JSON.stringify({sha: c.sha, force: false})});
    } catch (e) {
      if (e.status === 422) throw new Error("Something else was published while you were importing (the laptop or another tab). Nothing was overwritten: start again to import on top of it.");
      throw e;
    }
    job = null;
    window.__ffdBuilt = out.built;
    show(`<h2>Published</h2><p>Other devices will see it in about a minute. On this phone you can open it now.</p>
      <div class="btns"><button type="button" class="go" id="go">Show updated dashboard</button></div>`);
    on("#go", () => {   // the sign-in page shows this encrypted copy until GitHub Pages serves it
      try {
        sessionStorage.setItem("ffd-pending", JSON.stringify({p: out.payload, at: Date.now()}));
        sessionStorage.setItem("ffd-once", JSON.stringify({salt: k.salt, k: k.k}));
      } catch (e) {}
      location.reload();
    });
  }

  window.ffdAddStatement = start;
})();
