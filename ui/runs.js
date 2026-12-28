// The Runs, Review, Bugs and Cost screens, and switching between screens. Uses the helpers in index.html.

// ---------------- Screens ----------------
const VIEWS = ["test", "cases", "runs", "review", "bugs", "cost", "settings"];
const OWNER_VIEWS = ["review", "cost", "settings"];
const hashParts = () => location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
const currentView = () => (VIEWS.includes(hashParts()[0]) ? hashParts()[0] : "test");

function showView() {
  let view = currentView();
  if (OWNER_VIEWS.includes(view) && whoami.role !== "admin") view = "test";
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("hidden", v.dataset.view !== view));
  $("main").classList.toggle("one", view !== "test");
  document.querySelectorAll("#nav a").forEach((a) => {
    const on = a.hash === `#/${view === "review" ? "runs" : view}`;
    on ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  });
  if (view === "review") openReview(hashParts()[1], hashParts()[2]);
  if (view === "cost") loadCost();
  if (view === "runs") loadRuns();
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", showView);

const filesOf = (r, file) => `/${r.source === "claude" ? "claude-runs" : "reports"}/${encodeURIComponent(r.run ?? r.id)}/${file.split(/[\\/]/).map(encodeURIComponent).join("/")}`;
const reviewUrl = (r) => `#/review/${r.source}/${encodeURIComponent(r.run ?? r.id)}`;

// ---------------- Runs ----------------
let allRuns = [];

async function loadRuns() {
  try {
    const res = await serverFetch("/api/runs");
    if (!res.ok) throw new Error();
    allRuns = await res.json();
    renderRuns();
  } catch {
    $("history").innerHTML = `<tr><td colspan="6" class="muted">Could not load the runs.</td></tr>`;
  }
}

function renderRuns() {
  const owner = whoami.role === "admin";
  const waiting = allRuns.filter((r) => r.review === "needed" && !r.hidden).length;
  $("navReview").textContent = waiting;
  $("navReview").classList.toggle("hidden", !owner || !waiting);
  const q = $("runSearch").value.trim().toLowerCase();
  const list = allRuns.filter((r) =>
    (!r.hidden || $("runHidden").checked) && (!$("runPanel").value || r.panel === $("runPanel").value) &&
    (!$("runSource").value || r.source === $("runSource").value) && (!$("runReview").value || r.review === $("runReview").value) &&
    (!q || [r.title, r.module, r.id].join(" ").toLowerCase().includes(q)));
  $("history").innerHTML = list.map((r) => {
    const counts = [["pass", r.pass, "passed"], ["fail", r.fail, "failed"], ["blocked", r.blocked, "blocked"], ["idle", r.notABug, "not a bug"]].filter(([, n]) => n);
    const dl = `/api/reports/${encodeURIComponent(r.id)}/download?source=${r.source}&as=`;
    return `<tr data-id="${esc(r.id)}" data-source="${r.source}">
      <td class="muted nowrap">${esc(when(r.startedAt))}</td>
      <td><strong>${esc(r.title)}</strong>${r.hidden ? ` <span class="tag">hidden</span>` : ""}<br><span class="muted">${esc(r.panel)} · ${r.source === "claude" ? "Claude Code" : "this app"}${r.documents ? ` · ${r.documents} document(s)` : ""}${owner && r.costUsd ? ` · $${r.costUsd.toFixed(2)}` : ""}</span></td>
      <td>${counts.map(([s, n, t]) => `<span class="st-${s} nowrap">${n} ${t}</span>`).join(" · ")}</td>
      <td>${r.findings} <span class="muted">found</span></td>
      <td>${r.review === "done" ? `<span class="tag ok">Reviewed</span>` : r.review === "needed" ? `<span class="tag need">Needs review</span>` : ""}${owner && r.review !== "none" ? ` <a href="${reviewUrl(r)}">${r.review === "done" ? "Change" : "Review"}</a>` : ""}</td>
      <td class="links"><a href="${filesOf(r, "report.html")}" target="_blank" rel="noopener">Report</a> · <a href="${dl}pdf">PDF</a> · <a href="${dl}html">HTML</a> · <a href="#" class="mail">Email</a>${r.log ? ` · <a href="${filesOf(r, "activity.log")}" target="_blank" rel="noopener">Log</a>` : ""}${owner ? ` · <a href="#" class="hide">${r.hidden ? "Unhide" : "Hide"}</a>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="6" class="muted">${allRuns.length ? "No runs match these filters." : "No runs yet."}</td></tr>`;
}
for (const id of ["runSearch", "runPanel", "runSource", "runReview", "runHidden"]) $(id).addEventListener("input", renderRuns);

$("history").addEventListener("click", async (ev) => {
  const a = ev.target.closest(".mail, .hide");
  if (!a) return;
  ev.preventDefault();
  const row = a.closest("tr");
  const run = allRuns.find((r) => r.id === row.dataset.id && r.source === row.dataset.source);
  if (a.matches(".hide")) {
    try {
      await aiPost("/api/runs/hide", { source: run.source, id: run.id, hidden: !run.hidden });
      loadRuns();
      loadBugs();
    } catch (e) { alert(e.message); }
    return;
  }
  if (!mailState.ready) { alert(whoami.role === "admin" ? "Set up email first: Settings > Email." : "Email is not set up on this QA Agent yet."); return; }
  const to = window.prompt(`${run.review === "needed" ? "The findings of this run are NOT REVIEWED yet.\n\n" : ""}Email this report to (comma-separated):`, $("emailTo").value || mailState.defaultTo);
  if (!to) return;
  a.textContent = "Sending…";
  try {
    a.title = (await aiPost(`/api/reports/${encodeURIComponent(run.id)}/email?source=${run.source}`, { to })).message;
    a.textContent = "Sent ✓";
  } catch (e) {
    a.textContent = "Email";
    alert(`Email failed: ${e.message}`);
  }
});

// ---------------- Bugs ----------------
function renderBugs() {
  const q = $("bugSearch").value.trim().toLowerCase();
  const sev = $("bugSeverity").value, panel = $("bugPanel").value, mod = $("bugModule").value, state = $("bugState").value;
  const inScope = allBugs.filter((b) =>
    (!panel || b.panel === panel) && (!mod || b.module === mod) && (!state || b.confirmed === (state === "yes")) &&
    (!q || [b.title, b.module, b.step, b.expected, b.actual, b.test].join(" ").toLowerCase().includes(q)));
  const list = inScope.filter((b) => !sev || b.severity === sev);
  $("counts").innerHTML = ["critical", "major", "minor", "trivial"].map((s) => `<span class="count"><b class="sev-${s}">${inScope.filter((b) => b.severity === s).length}</b>${s}</span>`).join("");
  $("bugs").innerHTML = list.map((b) => `
    <details class="bug">
      <summary>
        <span><span class="sev sev-${esc(b.severity)}">${esc(b.severity)}</span></span>
        <span><span class="t">${esc(b.title)}</span><br><span class="sub">${esc(b.module)} · ${esc(b.panel)} panel · ${esc(b.kind)}${b.seen > 1 ? ` · in ${b.seen} runs since ${esc(when(b.firstFound))}` : ""}</span></span>
        <span class="sub"><span class="tag ${b.confirmed ? "ok" : "need"}">${b.confirmed ? "Confirmed" : "Not reviewed"}</span> ${esc(when(b.foundAt))}</span>
      </summary>
      <div class="body">
        <dl>
          <dt>Step</dt><dd>${esc(b.step)}</dd>
          <dt>Expected</dt><dd>${esc(b.expected)}</dd>
          <dt>Actual</dt><dd>${esc(b.actual)}</dd>
          <dt>Test</dt><dd>${esc(b.test)}</dd>
          <dt>Report</dt><dd><a href="${filesOf(b, "report.html")}" target="_blank" rel="noopener">Open full report</a>${whoami.role === "admin" ? ` · <a href="${reviewUrl(b)}">${b.confirmed ? "Change the review" : "Review this run"}</a>` : ""}</dd>
        </dl>
        <div class="ev">${b.evidence ? `<a href="${filesOf(b, b.evidence)}" target="_blank" rel="noopener"><img src="${filesOf(b, b.evidence)}" alt="Evidence screenshot" loading="lazy"></a>` : `<span class="muted">No screenshot attached.</span>`}</div>
      </div>
    </details>`).join("") || `<p class="muted">${allBugs.length ? "No bugs match these filters." : "No bugs found yet."}</p>`;
}
for (const id of ["bugSearch", "bugSeverity", "bugPanel", "bugModule", "bugState"]) $(id).addEventListener("input", renderBugs);

async function loadBugs() {
  try {
    const res = await serverFetch("/api/bugs");
    if (!res.ok) throw new Error();
    allBugs = await res.json();
    const current = $("bugModule").value;
    $("bugModule").innerHTML = `<option value="">All modules</option>` + [...new Set(allBugs.map((b) => b.module))].sort().map((m) => `<option ${m === current ? "selected" : ""}>${esc(m)}</option>`).join("");
    renderBugs();
  } catch {
    $("bugs").innerHTML = `<p class="muted">Could not load bugs.</p>`;
  }
}

// ---------------- Review ----------------
let review = null;
const draftKey = () => `qa-agent-review-${review.source}-${review.id}`;

async function openReview(source, id) {
  const box = $("review");
  // Coming back to the page already open keeps what was ticked.
  if (review && review.source === source && review.id === id && box.dataset.open === "1") return;
  box.dataset.open = "";
  box.innerHTML = `<p class="muted">Loading the findings…</p>`;
  try {
    const res = await serverFetch(`/api/review/${encodeURIComponent(source)}/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (hashParts()[2] !== id) return;
    review = data;
  } catch (e) {
    box.innerHTML = `<p class="err-msg">${esc(e.message)}</p><a href="#/runs">Back to runs</a>`;
    return;
  }
  let draft = null;
  try { draft = JSON.parse(localStorage.getItem(draftKey())); } catch {}
  if (draft) {
    for (const d of review.items) Object.assign(d, draft.decisions.find((x) => x.id === d.id));
    for (const c of review.blocked) Object.assign(c, draft.blocked.cases.find((x) => x.case === c.case));
    for (const c of review.failed) c.core = draft.core.includes(c.case);
    review.showBlocked = draft.blocked.show;
  }
  renderReview(Boolean(draft));
  box.dataset.open = "1";
}

function renderReview(fromDraft) {
  const r = review;
  $("review").innerHTML = `
    <a href="#/runs">← Runs</a>
    <h2 style="margin:10px 0 2px;font-size:18px;text-transform:none;letter-spacing:0;color:var(--fg)">Review: ${esc(r.title)}</h2>
    <p class="muted" style="margin:0">${esc(r.panel)} panel · ${esc(when(r.startedAt))} · <a href="${filesOf(r, "report.html")}" target="_blank" rel="noopener">current report</a>${r.reviewedAt ? ` · last reviewed ${esc(when(r.reviewedAt))}` : ""}${fromDraft ? " · your unsaved choices are back" : ""}</p>
    <p>Untick every finding that is not a real bug. It is left out of the final report completely.</p>
    ${r.items.map((d) => `
      <div class="rev" data-id="${esc(d.id)}">
        <div class="row"><label class="keep"><input type="checkbox" class="k" ${d.keep ? "checked" : ""}> Real bug</label>
          <span><span class="sev sev-${esc(d.original)}">${esc(d.original)}</span> <span class="tag">${esc(d.kind)}</span></span></div>
        <div class="rt">${esc(d.title)}</div>
        <div class="muted" style="font-size:12px;margin-bottom:6px">${esc(d.caseTitle)}</div>
        <div class="cols"><div><span class="muted">Expected</span><p>${esc(d.expected)}</p></div><div><span class="muted">Actual</span><p>${esc(d.actual)}</p></div></div>
        ${d.details ? `<p><strong>Details:</strong> ${esc(d.details)}</p>` : ""}${d.impact ? `<p><strong>Impact:</strong> ${esc(d.impact)}</p>` : ""}
        ${d.memory.length ? `<div class="mem"><strong>Earlier reviews of something similar</strong> (a reminder; you decide)<ul>${d.memory.map((n) => `<li>${n.confirmed ? "Kept as a bug" : "Rejected, not a bug"} on ${esc(n.date)}: ${esc(n.title)}${n.note ? ` (${esc(n.note)})` : ""}</li>`).join("")}</ul></div>` : ""}
        ${d.image ? `<details><summary class="muted" style="cursor:pointer">Screenshot</summary><a href="${filesOf(r, d.image)}" target="_blank" rel="noopener"><img loading="lazy" src="${filesOf(r, d.image)}" alt="Evidence: ${esc(d.evidence)}"></a></details>` : `<p class="note">No screenshot attached.</p>`}
        <div class="edit"><label>Severity<select class="s">${["critical", "major", "minor", "trivial"].map((s) => `<option ${s === d.severity ? "selected" : ""}>${s}</option>`).join("")}</select></label>
          <label>Note <span class="hint">optional</span><input type="text" class="n" maxlength="1000" value="${esc(d.note)}" placeholder="e.g. correct by a business rule"></label></div>
      </div>`).join("") || `<p class="muted">This run has no findings.</p>`}
    ${r.blocked.length ? `<h3>Blocked cases (${r.blocked.length})</h3>
      <label class="core"><input type="checkbox" id="showBlocked" ${r.showBlocked ? "checked" : ""}> Show blocked cases in the final report</label>
      <div id="blockedList">${r.blocked.map((c) => `<div class="rev" data-case="${c.case}"><label class="keep"><input type="checkbox" class="bk" ${c.keep ? "checked" : ""}> ${esc(c.title)}</label>
        <label>Reason shown in the report<input type="text" class="br" maxlength="1000" value="${esc(c.reason)}"></label></div>`).join("")}</div>` : ""}
    ${r.failed.length ? `<h3>Core functionality (${r.failed.length} failed case${r.failed.length > 1 ? "s" : ""})</h3>
      <p class="note">Tick a failed case only if it is a main business function. One tick makes the whole run FAILED, even at 90% or more.</p>
      ${r.failed.map((c) => `<label class="core"><input type="checkbox" class="ck" value="${c.case}" ${c.core ? "checked" : ""}> ${esc(c.title)}</label>`).join("")}` : ""}
    <div class="save-bar"><button type="button" class="primary" id="saveReview">Save and build the final report</button><span id="reviewMsg" class="muted" role="status"></span></div>`;
  $("saveReview").addEventListener("click", saveReview);
  updateReview();
}

const reviewState = () => ({
  decisions: [...document.querySelectorAll("#review .rev[data-id]")].map((c) => ({ id: c.dataset.id, keep: c.querySelector(".k").checked, severity: c.querySelector(".s").value, note: c.querySelector(".n").value })),
  blocked: { show: $("showBlocked")?.checked ?? true, cases: [...document.querySelectorAll("#review .rev[data-case]")].map((c) => ({ case: Number(c.dataset.case), keep: c.querySelector(".bk").checked, reason: c.querySelector(".br").value })) },
  core: [...document.querySelectorAll("#review .ck:checked")].map((c) => Number(c.value)),
});
function updateReview() {
  const s = reviewState();
  document.querySelectorAll("#review .rev").forEach((c) => c.classList.toggle("off", !c.querySelector(".k, .bk").checked));
  $("blockedList")?.classList.toggle("hidden", !s.blocked.show);
  $("reviewMsg").classList.remove("err-msg");
  $("reviewMsg").textContent = `${s.decisions.filter((d) => d.keep).length} of ${s.decisions.length} kept as bugs`;
}
$("review").addEventListener("input", (ev) => {
  if (!ev.target.closest(".rev, .core")) return;
  updateReview();
  try { localStorage.setItem(draftKey(), JSON.stringify(reviewState())); } catch {}
});

async function saveReview() {
  const btn = $("saveReview"), msg = $("reviewMsg"), key = draftKey(), { source, id } = review;
  btn.disabled = true;
  msg.classList.remove("err-msg");
  msg.innerHTML = `<span class="spinner" style="display:inline-block"></span> Building the final report. Large runs take a minute or two.`;
  try {
    const run = await aiPost(`/api/review/${encodeURIComponent(source)}/${encodeURIComponent(id)}`, reviewState());
    try { localStorage.removeItem(key); } catch {}
    loadRuns();
    loadBugs();
    if (review.id !== id) return;
    $("review").dataset.open = "";
    const dl = `/api/reports/${encodeURIComponent(id)}/download?source=${source}&as=`;
    $("review").innerHTML = `<div class="done-banner"><div><strong>✓ The final report is ready</strong><div class="sub">${run.findings} confirmed bug(s) · ${run.pass} passed · ${run.fail} failed · ${run.blocked} blocked${run.notABug ? ` · ${run.notABug} not a bug` : ""}</div></div>
      <div class="share-row"><a class="dl" href="${filesOf(run, "report.html")}" target="_blank" rel="noopener">Open</a><a class="dl" href="${dl}pdf">⬇ PDF</a><a class="dl" href="${dl}html">⬇ HTML</a></div></div><a href="#/runs">Back to runs</a>`;
    review = null;
  } catch (e) {
    if (!btn.isConnected) return alert(e.message);
    msg.textContent = e.message;
    msg.classList.add("err-msg");
    btn.disabled = false;
  }
}

// ---------------- Cost ----------------
async function loadCost() {
  const month = $("costMonth").value || new Date().toISOString().slice(0, 7);
  $("costMonth").value = month;
  try {
    const res = await serverFetch(`/api/cost?month=${month}`);
    const c = await res.json();
    if (!res.ok) throw new Error(c.error);
    const table = (title, rows) => `<h3>${title}</h3><div class="table-wrap"><table><thead><tr><th></th><th>Calls</th><th>Tokens</th><th>From cache</th><th>Cost</th></tr></thead><tbody>${rows.map((r) =>
      `<tr><td>${esc(r.name)}</td><td>${r.calls}</td><td>${r.tokens.toLocaleString()}</td><td>${r.tokens ? Math.round((r.cached / r.tokens) * 100) : 0}%</td><td>${r.unpriced === r.calls ? "price unknown" : `$${r.usd.toFixed(2)}`}</td></tr>`).join("")}</tbody></table></div>`;
    $("cost").innerHTML = c.calls
      ? `<div class="big-num">$${c.usd.toFixed(2)}</div><p class="muted">${c.calls} AI calls${c.unpriced ? `, ${c.unpriced} of them on a model without a known price (not in the total)` : ""}. Claude Code runs use your subscription and are not counted here.</p>${table("By job and model", c.byRole)}${table("By run", c.byRun)}`
      : `<p class="muted">No AI calls by this app in this month. Claude Code runs use your subscription and are not counted here.</p>`;
  } catch (e) {
    $("cost").innerHTML = `<p class="err-msg">${esc(e.message)}</p>`;
  }
}
$("costMonth").addEventListener("change", loadCost);
