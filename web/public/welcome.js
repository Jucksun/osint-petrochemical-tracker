// Welcome guide: a short tour of the site that opens on a visitor's first visit.
// "Do not show this again" is remembered in localStorage; the Help button in the menu bar reopens it.
// Self-contained (no imports), so it works next to app.js without touching it. Tested in test/welcome.test.mjs.
(() => {
  const KEY = "petrochem.welcome.hide";
  const read = () => { try { return localStorage.getItem(KEY) === "1"; } catch { return false; } };
  const write = (hide) => { try { hide ? localStorage.setItem(KEY, "1") : localStorage.removeItem(KEY); } catch { /* private mode */ } };

  // Copy follows the 2-page quick-start guide (pdf-export/petrochem-tracker-quick-start-guide.pdf).
  const PAGES = [
    { id: "start", title: "Welcome", html: `
      <h2>What is this site?</h2>
      <p>PETROCHEM tracks about <b>4,400 industrial facilities</b> in the US (refineries, chemical plants, pipelines and more)
      linked to <b>11 big oil and chemical companies</b>: Dow, ExxonMobil, Chevron, Shell (US), ConocoPhillips, Marathon Petroleum,
      Phillips 66, Valero, LyondellBasell, Formosa Plastics (US) and Occidental/OxyChem.</p>
      <p>It joins two kinds of public records:</p>
      <ul><li><b>SEC company filings</b>: who owns what, and how much money the company makes.</li>
      <li><b>EPA environmental records</b>: inspections, violations and fines.</li></ul>
      <p>You can click around, or just ask the built-in <b>AI analyst</b> in plain English.
      You don't need to know anything about the industry to start.</p>
      <p class="dim">This guide takes about 2 minutes. Use <b>Next</b>, or pick a topic on the left.
      You can open it again any time with <b>Help</b> in the top menu bar.</p>` },
    { id: "screen", title: "The screen", html: `
      <h2>The screen at a glance</h2>
      <p>The site looks like an old Windows desktop. Each box is a "window" with one job:</p>
      <table class="wg-table">
        <tr><th>Menu bar (top)</th><td><b>Methodology</b> (how the data works), <b>Revenue vs fines</b> (a company's income next to its fines),
          <b>AI report card</b> (how accurate the AI is) and <b>Help</b> (this guide).</td></tr>
        <tr><th>FACILITY MAP</th><td>Every dot is a facility. <b>Click a dot to open it.</b> Bigger dots = bigger fines.
          The colour shows how sure we are about the company link.</td></tr>
        <tr><th>ANALYST</th><td>The AI chat box (the black terminal). Type a question or a command and press <b>SEND</b>.</td></tr>
        <tr><th>FILTERS.EXE</th><td>Narrow the list by company, state, or by typing a name, city or ID.
          Tick boxes turn link types on and off. <b>Export CSV</b> downloads what you see as a spreadsheet.</td></tr>
        <tr><th>DOSSIER.DOC</th><td>The profile of the facility you picked, with three tabs:
          <b>Overview</b>, <b>Representatives</b> and <b>Take action</b>.</td></tr>
      </table>` },
    { id: "colours", title: "Dot colours", html: `
      <h2>What the colours mean</h2>
      <p>Company ownership isn't always written down in one place, so the site shows how confident each link is.
      The colour of each map dot (and the badge in each dossier) means:</p>
      <table class="wg-table">
        <tr><th><i class="wg-dot" style="background:#33ff66"></i>exact</th><td>The facility's name exactly matches a company subsidiary in SEC filings. <b>Strongest.</b></td></tr>
        <tr><th><i class="wg-dot" style="background:#33ccff"></i>GHGRP parent</th><td>The facility itself told the EPA who its parent company is. <b>Strong.</b></td></tr>
        <tr><th><i class="wg-dot" style="background:#ffb000"></i>prefix</th><td>The name starts with a subsidiary's name. Probably right, but <b>needs review</b>.</td></tr>
        <tr><th><i class="wg-dot" style="background:#ff5555"></i>token only</th><td>Only a word like "Chevron" matched. <b>Weak</b> and often unrelated, so it is hidden by default.</td></tr>
      </table>
      <ul><li><b>Penalties</b> are fines reported by government agencies. Some may still be disputed or settled.</li>
      <li><b>AI match check</b> (top of a dossier) is a 0 to 100% score for how likely it is that the facility really belongs to that company.</li>
      <li><b>Map dots are approximate.</b> Most sit in the middle of the facility's ZIP code, not on the plant itself.</li></ul>` },
    { id: "first", title: "First 5 minutes", html: `
      <h2>Your first 5 minutes</h2>
      <ol>
        <li>Pick a company in the <b>FILTERS</b> window (for example ExxonMobil) and watch the map and list update.</li>
        <li>Click any dot on the map or any row in the list. Its <b>dossier</b> opens.</li>
        <li>Read the <b>Overview</b>: address, compliance status, inspections and total penalties.</li>
        <li>Open the <b>Representatives</b> tab to see the senators and House member for that area, and
          <b>Take action</b> for open public comment periods with links to comment.</li>
        <li>Back on Overview, press <b>Flyer / handout</b> for a one-page summary, or <b>Data breakdown</b> for every detail.
          Choose <b>Save as PDF</b> in the print window.</li>
      </ol>` },
    { id: "analyst", title: "The AI analyst", html: `
      <h2>Talk to the AI analyst</h2>
      <p>Click in the black terminal (the line that starts with <code>C:\\PETROCHEM&gt;</code>), type in normal English and press <b>SEND</b>.
      The analyst looks up the real data before it answers, shows numbered sources like <b>[1]</b>, and can move the map,
      open facilities, set filters and make PDFs for you.</p>
      <table class="wg-table">
        <tr><th>Model picker</th><td>Next to SEND. <b>Fast</b> (default) answers in seconds. <b>Thorough</b> thinks first: slower, but better on
          questions with several steps. Thorough has a daily limit.</td></tr>
        <tr><th>Instant commands</th><td>Simple "go there" requests run at once, without the AI:
          <code>open Baytown refinery</code>, <code>show only Texas</code>, <code>filter by Dow</code>, <code>reps for this</code>,
          <code>flyer for this</code>, <code>aerial view of this</code>, <code>clear filters</code>, <code>export csv</code>.</td></tr>
        <tr><th>"this"</th><td>The analyst knows what is on screen, so "this" means the facility you have open.</td></tr>
        <tr><th>help / clear</th><td>Type <code>help</code> to list the commands, <code>clear</code> to empty the terminal.</td></tr>
      </table>` },
    { id: "investigate", title: "Investigations", html: `
      <h2>Run an investigation</h2>
      <p>Press <b>Investigate</b> in a dossier, or type <code>investigate</code> followed by a facility or company
      (for example <code>investigate Dow</code> or <code>investigate this</code>).</p>
      <p>The AI acts like a small research assistant: it plans which lookups to do, runs them (you watch the checklist live),
      may ask a couple of follow-ups, then writes a report: summary, compliance record, fines vs revenue, who is accountable,
      how to take action and open questions.</p>
      <p>Every claim is cited, and a <b>fact box</b> is built straight from the data. Use <b>Investigation report (PDF)</b> to save it.
      It can take up to a minute.</p>` },
    { id: "tools", title: "All the tools", html: `
      <h2>Every tool, in one place</h2>
      <table class="wg-table">
        <tr><th>In a dossier</th><td><b>Investigate</b> (full AI report) · <b>Ask the analyst</b> (starts a chat about this facility) ·
          <b>Aerial view</b> (satellite photo of the area) · <b>PDF: Flyer / handout</b> and <b>Data breakdown</b> ·
          tabs for <b>Representatives</b> and <b>Take action</b> · links to the original <b>EPA ECHO</b> and <b>SEC Exhibit 21</b> records.</td></tr>
        <tr><th>In the filters</th><td>Company and state pickers, a search box, link-type tick boxes,
          "hide links the AI rejects", and <b>Export CSV</b>.</td></tr>
        <tr><th>On the map</th><td>Click a dot to open it, hover for its name, zoom with the +/- buttons.
          After the AI highlights facilities, <b>Clear highlight</b> removes the rings.</td></tr>
        <tr><th>In the menu bar</th><td><b>Revenue vs fines</b> (each company's fines over 5 years next to its revenue) ·
          <b>Methodology</b> (where the data comes from) · <b>AI report card</b> (the AI's test score) · <b>Help</b>.</td></tr>
        <tr><th>In the terminal</th><td>Any question in plain English, the instant commands, <code>investigate ...</code>,
          <code>help</code> and <code>clear</code>. Use the up arrow to repeat an earlier command.</td></tr>
      </table>` },
    { id: "try", title: "Try these", html: `
      <h2>Try these</h2>
      <p>Click one to close this guide and send it to the analyst:</p>
      <div class="wg-try">
        <button type="button" data-try="Investigate Exxon's Baytown refinery">Investigate Exxon's Baytown refinery</button>
        <button type="button" data-try="Which facilities have the highest penalties, broken down by link tier?">Which facilities have the highest penalties, broken down by link tier?</button>
        <button type="button" data-try="Show Michigan facilities on the map">Show Michigan facilities on the map</button>
        <button type="button" data-try="Who represents the facility with the most penalties?">Who represents the facility with the most penalties?</button>
        <button type="button" data-try="How do Dow's fines compare to its revenue?">How do Dow's fines compare to its revenue?</button>
      </div>
      <h3>Good to know</h3>
      <ul><li>Everything on the site comes from public government records (SEC and EPA).</li>
      <li>The AI can make mistakes. Its answers are checked automatically, but double-check anything important using the source links.</li>
      <li>A link to a company is not proof of ownership, especially for <b>prefix</b> and <b>token only</b> matches.</li>
      <li>If the map is blank, a browser extension or network may be blocking it; the list still works.</li></ul>` },
  ];

  let page = 0, dlg = null;

  function build() {
    dlg = document.createElement("dialog");
    dlg.id = "welcome";
    dlg.className = "wg";
    dlg.setAttribute("aria-labelledby", "wg-title");
    dlg.innerHTML = `<div class="win">
      <div class="title"><span id="wg-title">WELCOME.TXT : HOW THIS SITE WORKS</span><button type="button" class="mini" data-wg="close" aria-label="Close the guide">X</button></div>
      <div class="body wg-body">
        <nav class="wg-nav" aria-label="Guide topics">${PAGES.map((p, i) => `<button type="button" data-page="${i}">${i + 1}. ${p.title}</button>`).join("")}</nav>
        <div class="wg-page" tabindex="-1"></div>
      </div>
      <div class="wg-foot">
        <label><input type="checkbox" id="wg-hide"> Do not show this again</label>
        <span class="grow"></span>
        <span class="wg-count dim"></span>
        <button type="button" class="btn" data-wg="back">&lt; Back</button>
        <button type="button" class="btn" data-wg="next">Next &gt;</button>
      </div>
    </div>`;
    document.body.appendChild(dlg);
    dlg.querySelector("#wg-hide").addEventListener("change", (e) => write(e.target.checked));
    dlg.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (e.target === dlg) return close(); // click on the dimmed backdrop
      if (!b) return;
      if (b.dataset.page != null) show(+b.dataset.page);
      else if (b.dataset.wg === "close") close();
      else if (b.dataset.wg === "back") show(page - 1);
      else if (b.dataset.wg === "next") page < PAGES.length - 1 ? show(page + 1) : close();
      else if (b.dataset.try) { close(); runInTerminal(b.dataset.try); }
    });
    dlg.addEventListener("close", () => { const p = document.querySelector("#prompt"); if (p) p.focus(); });
  }

  function show(i) {
    page = Math.max(0, Math.min(PAGES.length - 1, i));
    const box = dlg.querySelector(".wg-page");
    box.innerHTML = PAGES[page].html;
    box.scrollTop = 0;
    dlg.querySelectorAll("[data-page]").forEach((b) => { const on = +b.dataset.page === page; b.classList.toggle("on", on); b.setAttribute("aria-current", on ? "step" : "false"); });
    dlg.querySelector('[data-wg="back"]').disabled = page === 0;
    dlg.querySelector('[data-wg="next"]').textContent = page === PAGES.length - 1 ? "Start exploring" : "Next >";
    dlg.querySelector(".wg-count").textContent = `${page + 1} of ${PAGES.length}`;
  }

  function open(at = 0) {
    if (!dlg) build();
    dlg.querySelector("#wg-hide").checked = read();
    show(at);
    if (!dlg.open) { if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", ""); }
    dlg.querySelector('[data-wg="next"]').focus();
  }

  function close() {
    if (!dlg || !dlg.open) return;
    if (typeof dlg.close === "function") dlg.close(); else dlg.removeAttribute("open");
  }

  // Sends a question through the terminal's own form, exactly as if it had been typed.
  function runInTerminal(text) {
    const p = document.querySelector("#prompt"), f = document.querySelector("#form");
    if (!p || !f) return;
    p.value = text;
    if (typeof f.requestSubmit === "function") f.requestSubmit(); else f.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  }

  function init() {
    const bar = document.querySelector(".menubar");
    if (bar && !document.querySelector("#btn-help")) {
      const b = document.createElement("button");
      b.type = "button"; b.id = "btn-help"; b.textContent = "Help"; b.title = "How this site works";
      b.addEventListener("click", () => open(0));
      bar.appendChild(b);
    }
    if (!read()) open(0);
  }

  window.PetrochemWelcome = { open, close, PAGES, KEY };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
