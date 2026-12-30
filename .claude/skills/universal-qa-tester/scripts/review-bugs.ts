/**
 * Review gate: builds <runDir>/review.html, a page listing every discrepancy in results.json with a tick box,
 * so the QA engineer confirms or rejects each finding before the final report is written. No AI calls.
 *
 * Run from the project root:
 *   npx tsx .claude/skills/universal-qa-tester/scripts/review-bugs.ts <runDir>
 *
 * The page (open it in any browser, no server needed):
 *  - one card per finding: severity, kind, test case, expected vs actual, details and the evidence screenshot
 *  - a tick box "Real bug: keep in the final report" (ticked by default), a severity override and a note
 *  - choices are kept in the browser (localStorage) until saved
 *  - "Save decisions" downloads review-decisions-<run folder>.json
 *  - a "Blocked test cases" section: a switch "Show blocked test cases in the final report" (on by default)
 *    and, per blocked case, a "Keep in the report" tick box and its reason (editable). A blocked case that is
 *    switched off is removed from the final report entirely.
 *  - a "Core functionality" section: every FAILED case with a tick box, unticked by default. The QA engineer
 *    ticks the failed cases that are core functionality; any ticked one makes the run FAILED even when it
 *    meets the 90% benchmark, and the report names it. Claude never ticks these.
 * Then run apply-review.ts to write the final report from the kept findings only. Whatever is unticked is
 * removed from the report entirely: it is not mentioned, counted or listed anywhere in it.
 *
 * The findings are read from results-all.json when it exists (the unreviewed master copy apply-review.ts
 * keeps), otherwise from results.json, so the page can be rebuilt and the review redone at any time.
 */
import fs from "node:fs";
import path from "node:path";
import { recallForFindings, siteKey, type MemoryNote } from "../../../../src/memory.js";

interface Disc { title?: string; severity?: string; kind?: string; step?: string; expected?: string; actual?: string; details?: string; impact?: string; reproducibility?: string; evidence?: string }
interface Res { case?: number; title?: string; status?: string; priority?: string; core?: boolean; actual?: string; discrepancies?: Disc[] }

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Finds the screenshot file browser.ts saved for an evidence label: screenshots/NN/SS-<slug>.(jpg|png|webp). */
function evidenceFile(dir: string, caseNo: number | undefined, label: string | undefined): string {
  if (!label || caseNo === undefined) return "";
  const folder = path.join(dir, "screenshots", String(caseNo).padStart(2, "0"));
  if (!fs.existsSync(folder)) return "";
  const want = slug(label);
  const hits = fs.readdirSync(folder).filter((f) => f.replace(/^\d+-/, "").replace(/\.(jpe?g|png|webp)$/i, "") === want).sort();
  return hits.length ? `screenshots/${String(caseNo).padStart(2, "0")}/${hits[hits.length - 1]}` : "";
}

/** What the reviewer decided about similar findings before. A reminder only: it never ticks or unticks anything. */
const memoryNote = (notes: MemoryNote[]) =>
  notes.length
    ? `<div class="mem"><b>From earlier reviews</b> (a reminder; you decide)<ul>${notes
        .map((n) => `<li>${n.confirmed ? "Kept as a bug" : "Rejected, not a bug"} on ${esc(n.date)}: ${esc(n.title)}${n.note ? ` <i>(${esc(n.note)})</i>` : ""}</li>`)
        .join("")}</ul></div>`
    : "";

async function main() {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir)) throw new Error("Usage: review-bugs.ts <runDir>");
  const src = fs.existsSync(path.join(dir, "results-all.json")) ? "results-all.json" : "results.json";
  const raw = JSON.parse(fs.readFileSync(path.join(dir, src), "utf8")) as { module?: string; feature?: string; panel?: string; baseUrl?: string; results?: Res[] };
  const run = path.basename(path.resolve(dir));
  const items: { id: string; caseNo?: number; caseTitle: string; status: string; d: Disc; img: string }[] = [];
  for (const r of raw.results ?? []) (r.discrepancies ?? []).forEach((d, i) => items.push({ id: `${r.case ?? "x"}-${i}`, caseNo: r.case, caseTitle: r.title ?? "", status: r.status ?? "", d, img: evidenceFile(dir, r.case, d.evidence) }));
  const blocked = (raw.results ?? []).filter((r) => r.status === "blocked");
  if (!items.length && !blocked.length && !(raw.results ?? []).length) { console.log("No discrepancies and no blocked cases in " + src + ": nothing to review."); return; }
  const order: Record<string, number> = { critical: 0, major: 1, minor: 2, trivial: 3 };
  items.sort((a, b) => (order[a.d.severity ?? ""] ?? 9) - (order[b.d.severity ?? ""] ?? 9) || (a.caseNo ?? 0) - (b.caseNo ?? 0));

  const notes = await recallForFindings(items.map((it) => ({ title: it.d.title ?? "", expected: it.d.expected, actual: it.d.actual })), { panel: siteKey(raw.panel, raw.baseUrl), module: raw.module ?? raw.feature ?? "unknown", notRun: run });
  const cards = items.map((it, n) => `
<section class="card f" data-id="${esc(it.id)}">
  <div class="head">
    <label class="keep"><input type="checkbox" class="k" checked> <span>Real bug: keep in the final report</span></label>
    <span class="sev ${esc(it.d.severity)}">${esc(it.d.severity)}</span><span class="kind">${esc(it.d.kind)}</span>
    <span class="num">#${n + 1}</span>
  </div>
  <h2>${esc(it.d.title)}</h2>
  <p class="case">Case ${esc(it.caseNo)} · ${esc(it.caseTitle)} · test status: <b>${esc(it.status)}</b></p>
  <div class="grid">
    <div><h3>Expected</h3><p>${esc(it.d.expected)}</p></div>
    <div><h3>Actual</h3><p>${esc(it.d.actual)}</p></div>
  </div>
  ${it.d.details ? `<p><b>Details:</b> ${esc(it.d.details)}</p>` : ""}
  ${it.d.impact ? `<p><b>Impact:</b> ${esc(it.d.impact)}</p>` : ""}
  ${it.d.reproducibility ? `<p><b>Reproducibility:</b> ${esc(it.d.reproducibility)}</p>` : ""}
  ${it.img ? `<details><summary>Evidence screenshot (${esc(it.d.evidence)})</summary><a href="${esc(it.img)}" target="_blank"><img loading="lazy" src="${esc(it.img)}"></a></details>` : ""}
  ${memoryNote(notes[n])}
  <div class="edit">
    <label>Severity <select class="s">${["critical", "major", "minor", "trivial"].map((s) => `<option${s === it.d.severity ? " selected" : ""}>${s}</option>`).join("")}</select></label>
    <label class="note">Reviewer note <input class="n" type="text" placeholder="e.g. correct as per business rule: …"></label>
  </div>
</section>`).join("\n");

  const reason = (r: Res) => String(r.actual ?? "").replace(/^\s*blocked\s*[:.-]\s*/i, "").trim();
  const blockedCards = blocked.map((r) => `
<section class="card b" data-case="${esc(r.case)}">
  <div class="head"><label class="keep"><input type="checkbox" class="bk" checked> <span>Keep this blocked case in the final report</span></label>
  <span class="kind">${esc(r.priority)} priority</span></div>
  <h2>Case ${esc(r.case)} · ${esc(r.title)}</h2>
  <label class="note">Reason it was blocked (shown in the report) <input class="br" type="text" value="${esc(reason(r))}"></label>
</section>`).join("\n");
  const blockedSection = blocked.length ? `
<h2 class="sect">Blocked test cases (${blocked.length})</h2>
<div class="intro"><label class="keep"><input type="checkbox" id="showBlocked" checked> <span>Show blocked test cases in the final report</span></label>
<p class="small">Untick to remove every blocked case from the final report entirely (not listed, not counted). Or untick single cases below. You can reword the reason each one was blocked.</p></div>
<div id="blockedList">${blockedCards}</div>` : "";

  const failed = (raw.results ?? []).filter((r) => r.status === "fail");
  const coreSection = failed.length ? `
<h2 class="sect">Core functionality: your decision (${failed.length} failed case${failed.length === 1 ? "" : "s"})</h2>
<div class="intro"><p class="small" style="margin:0 0 8px">Tick a failed case only if it is <b>core functionality</b> (a main business function).
If you tick any, the final result is <b>FAILED</b> even if the run meets the 90% benchmark, and the report says it failed because of these cases.
Leave all unticked to let the 90% benchmark decide. A case whose findings you untick above is no longer failed, so its tick does not count.</p>
<table class="core"><thead><tr><th>Core</th><th>Failed test case</th><th>Finding(s)</th></tr></thead><tbody>${failed
    .map((r) => `<tr><td><input type="checkbox" class="ck" data-case="${esc(r.case)}"></td><td>${esc(r.title)}</td><td>${esc((r.discrepancies ?? []).map((d) => d.title).join("; "))}</td></tr>`)
    .join("")}</tbody></table></div>` : "";

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Review findings - ${esc(raw.module ?? run)}</title>
<style>
body{font:15px/1.45 system-ui,Segoe UI,Arial,sans-serif;margin:0;background:#f4f6f5;color:#1d2b24}
header{position:sticky;top:0;background:#1f6f4a;color:#fff;padding:12px 20px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;z-index:2}
header h1{font-size:18px;margin:0;flex:1 1 300px} header .count{font-weight:600}
header button{border:0;border-radius:6px;padding:8px 14px;font-weight:600;cursor:pointer;background:#fff;color:#1f6f4a}
header button.primary{background:#ffd24d;color:#222}
main{max-width:1000px;margin:16px auto;padding:0 16px}
.intro{background:#fff;border-radius:8px;padding:12px 16px;margin-bottom:14px;border:1px solid #d6e2db}
.card{background:#fff;border:1px solid #d6e2db;border-left:6px solid #1f6f4a;border-radius:8px;padding:12px 16px;margin-bottom:14px}
.card.rejected{opacity:.55;border-left-color:#999} .card.rejected h2{text-decoration:line-through}
.head{display:flex;gap:10px;align-items:center;flex-wrap:wrap} .keep{font-weight:600;cursor:pointer;flex:1}
.keep input{width:20px;height:20px;vertical-align:middle}
.sev{padding:2px 8px;border-radius:10px;font-size:12px;font-weight:700;text-transform:uppercase;color:#fff;background:#777}
.sev.critical{background:#b00020}.sev.major{background:#d9480f}.sev.minor{background:#c99a00}.sev.trivial{background:#6c757d}
.kind{font-size:12px;color:#555;border:1px solid #ccc;border-radius:10px;padding:1px 8px} .num{color:#777}
h2{font-size:16px;margin:8px 0 2px} h3{font-size:13px;margin:0;color:#555;text-transform:uppercase}
.case{color:#555;margin:0 0 8px;font-size:13px} .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.grid p{margin:4px 0 8px;background:#f7faf8;padding:6px 8px;border-radius:6px}
img{max-width:100%;border:1px solid #ccc;border-radius:6px;margin-top:6px}
table.core{border-collapse:collapse;width:100%;font-size:13px}table.core td,table.core th{border-bottom:1px solid #e3e9e5;padding:4px 6px;text-align:left}
table.core input{width:17px;height:17px}.st.fail{color:#b00020;font-weight:700}.st.pass{color:#1f6f4a}.st.blocked{color:#9a6700}
.sect{font-size:18px;margin:24px 0 10px} .small{font-size:13px;color:#555;margin:6px 0 0}
#blockedList.off{opacity:.45;pointer-events:none} .card.b{border-left-color:#9a6700} .card.b .note{display:block;margin-top:6px;font-size:13px;color:#555}
.card.b input.br{width:100%;padding:5px;box-sizing:border-box;margin-top:3px;font:inherit;color:#1d2b24}
.mem{background:#eef3fb;border:1px solid #c9d6ec;border-radius:6px;padding:6px 10px;font-size:13px;margin-top:8px}.mem ul{margin:4px 0 0;padding-left:18px}
.edit{display:flex;gap:12px;flex-wrap:wrap;margin-top:8px} .edit .note{flex:1} .edit input.n{width:100%;padding:5px;box-sizing:border-box}
@media(max-width:700px){.grid{grid-template-columns:1fr}}
</style></head><body>
<header><h1>Review findings · ${esc(raw.module ?? "")}</h1><span class="count" id="count"></span>
<button id="all">Tick all</button><button id="none">Untick all</button><button class="primary" id="save">Save decisions</button></header>
<main>
<div class="intro"><b>Before the final report:</b> untick every finding that is <b>not</b> a real bug (for example correct by a business rule).
You can change the severity and add a note for each one. Choose whether blocked test cases appear in the report.
Anything you untick is removed from the final report entirely. Click <b>Save decisions</b>: it downloads
<code>review-decisions-${esc(run)}.json</code>. Then tell Claude the review is done; the final report is built from what is ticked only.
Your choices are kept in this browser until you save.</div>
${items.length ? `<h2 class="sect">Findings (${items.length})</h2>${cards}` : ""}
${blockedSection}
${coreSection}
</main>
<script>
const RUN=${JSON.stringify(run)}, KEY="qa-review-"+RUN;
const cards=[...document.querySelectorAll(".card.f")], bcards=[...document.querySelectorAll(".card.b")];
const showB=document.getElementById("showBlocked"), blist=document.getElementById("blockedList");
const saved=JSON.parse(localStorage.getItem(KEY)||"{}");
for(const c of cards){const s=saved[c.dataset.id];if(s){c.querySelector(".k").checked=s.keep;c.querySelector(".s").value=s.severity;c.querySelector(".n").value=s.note||"";}}
const cks=[...document.querySelectorAll(".ck")];
if(Array.isArray(saved.__coreFailed))for(const c of cks)c.checked=saved.__coreFailed.includes(Number(c.dataset.case));
function cstate(){return cks.filter(c=>c.checked).map(c=>Number(c.dataset.case));}
const sb=saved.__blocked;if(sb&&showB){showB.checked=sb.show;for(const c of bcards){const x=(sb.cases||[]).find(y=>String(y.case)===c.dataset.case);if(x){c.querySelector(".bk").checked=x.keep;c.querySelector(".br").value=x.reason;}}}
function bstate(){return{show:showB?showB.checked:true,cases:bcards.map(c=>({case:Number(c.dataset.case),keep:c.querySelector(".bk").checked,reason:c.querySelector(".br").value.trim()}))};}
function state(){const d={};for(const c of cards)d[c.dataset.id]={keep:c.querySelector(".k").checked,severity:c.querySelector(".s").value,note:c.querySelector(".n").value.trim()};return d;}
function refresh(){const d=state();localStorage.setItem(KEY,JSON.stringify({...d,__blocked:bstate(),__coreFailed:cstate()}));let k=0;for(const c of cards){const on=d[c.dataset.id].keep;c.classList.toggle("rejected",!on);if(on)k++;}
const b=bstate();for(const c of bcards)c.classList.toggle("rejected",!c.querySelector(".bk").checked);if(blist)blist.classList.toggle("off",!b.show);
const kb=b.show?b.cases.filter(x=>x.keep).length:0;
document.getElementById("count").textContent=k+" of "+cards.length+" kept as bugs"+(bcards.length?" · "+kb+" of "+bcards.length+" blocked cases shown":"")+(cks.length?" · "+cstate().length+" core failed":"");}
document.addEventListener("input",refresh);document.addEventListener("change",refresh);
document.getElementById("all").onclick=()=>{cards.forEach(c=>c.querySelector(".k").checked=true);refresh();};
document.getElementById("none").onclick=()=>{cards.forEach(c=>c.querySelector(".k").checked=false);refresh();};
document.getElementById("save").onclick=()=>{const d=state();const out={run:RUN,reviewedAt:new Date().toISOString(),decisions:Object.entries(d).map(([id,v])=>({id,...v})),blocked:bstate(),core:cstate()};
const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify(out,null,2)],{type:"application/json"}));a.download="review-decisions-"+RUN+".json";a.click();
alert("Saved "+out.decisions.filter(x=>x.keep).length+" of "+out.decisions.length+" findings as real bugs"+(bcards.length?"; blocked cases "+(out.blocked.show?"shown: "+out.blocked.cases.filter(x=>x.keep).length+" of "+bcards.length:"hidden")+"":"")+".\\nThe file review-decisions-"+RUN+".json is in your Downloads folder. Tell Claude the review is done.");};
refresh();
</script></body></html>`;
  const file = path.join(dir, "review.html");
  fs.writeFileSync(file, html);
  console.log(`REVIEW ${path.resolve(file)}`);
  console.log(`${items.length} finding(s) and ${blocked.length} blocked case(s) to review (from ${src}). Open the page, untick what should not be in the report, click "Save decisions".`);
}
await main();
