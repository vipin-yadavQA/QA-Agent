import fs from "node:fs/promises";
import path from "node:path";
import nodemailer from "nodemailer";
import { config } from "./config.js";
import { exportShareable, shareName, type RunReport } from "./report.js";

/**
 * Emails a finished run's report: a short summary in the message body, with the shareable PDF and
 * single-file HTML report attached. SMTP settings live in the shared .env (set from Settings → Email).
 */

export interface MailSettings {
  host: string;
  port: number;
  /** true = TLS from the start (port 465); false = STARTTLS upgrade (port 587/25). */
  secure: boolean;
  user: string;
  pass: string;
  /** Sender shown to recipients, e.g. "QA Agent <qa@company.com>"; defaults to the username. */
  from: string;
  /** Recipients pre-filled in the UI for every run. */
  defaultTo: string[];
}

export function mailSettings(env: NodeJS.ProcessEnv = process.env): MailSettings {
  const port = Number(env.SMTP_PORT || 587);
  return {
    host: (env.SMTP_HOST || "").trim(),
    port,
    secure: env.SMTP_SECURE ? env.SMTP_SECURE === "true" : port === 465,
    user: (env.SMTP_USER || "").trim(),
    pass: env.SMTP_PASS || "",
    from: (env.MAIL_FROM || "").trim(),
    defaultTo: parseEmails(env.REPORT_EMAILS || ""),
  };
}

export const mailReady = (s = mailSettings()) => Boolean(s.host && (s.from || s.user));

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;
const MAX_RECIPIENTS = 25;
/** Most providers refuse messages over ~25 MB once encoded; base64 adds a third. */
const MAX_ATTACH_BYTES = 17 * 1024 * 1024;

/** "a@x.com, b@y.com; c@z.com" -> ["a@x.com", ...]; throws on anything that is not an address. */
export function parseEmails(value: unknown): string[] {
  const list = String(value ?? "")
    .split(/[\s,;]+/)
    .map((s) => s.trim().replace(/^<|>$/g, ""))
    .filter(Boolean);
  const bad = list.filter((e) => !EMAIL.test(e));
  if (bad.length) throw Object.assign(new Error(`Not a valid email address: ${bad.slice(0, 3).join(", ")}`), { status: 400 });
  const unique = [...new Set(list.map((e) => e.toLowerCase()))];
  if (unique.length > MAX_RECIPIENTS) throw Object.assign(new Error(`At most ${MAX_RECIPIENTS} email addresses`), { status: 400 });
  return unique;
}

function transport(s: MailSettings) {
  if (!mailReady(s)) throw new Error("Email is not set up: open Settings → Email and add the SMTP server");
  return nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: s.user ? { user: s.user, pass: s.pass } : undefined,
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
  });
}

const sender = (s: MailSettings) => s.from || `QA Agent <${s.user}>`;

/**
 * Hand one message to the SMTP server and record exactly what it answered, in .qa/mail.log (and the
 * report's activity.log when given). "Sent" only means the server accepted it: any refused recipient is
 * an error, and the server's own reply is kept so a message that never arrives can be traced.
 */
async function deliver(t: nodemailer.Transporter, s: MailSettings, msg: nodemailer.SendMailOptions, logFiles: string[] = []): Promise<string> {
  const to = ([] as unknown[]).concat(msg.to ?? []).map(String);
  const line = (text: string) => `[${new Date().toISOString().replace("T", " ").slice(0, 19)}] EMAIL    ${text}
`;
  const record = async (text: string) => {
    console.log(`  email: ${text}`);
    for (const f of [path.join(config.paths.data, ".qa", "mail.log"), ...logFiles]) {
      await fs.mkdir(path.dirname(f), { recursive: true }).catch(() => {});
      await fs.appendFile(f, line(text)).catch(() => {});
    }
  };
  let info: { accepted?: unknown[]; rejected?: unknown[]; response?: string; messageId?: string };
  try {
    info = await t.sendMail({ ...msg, from: sender(s), replyTo: msg.replyTo ?? (s.user || undefined) });
  } catch (e) {
    const err = friendly(e as Error);
    await record(`FAILED "${msg.subject}" to ${to.join(", ")}: ${err}`);
    throw new Error(err);
  }
  const accepted = (info.accepted ?? []).map(String);
  const rejected = (info.rejected ?? []).map(String);
  await record(`"${msg.subject}" to ${to.join(", ")} via ${s.host}: accepted [${accepted.join(", ")}] rejected [${rejected.join(", ")}] server said "${info.response ?? ""}" id ${info.messageId ?? "?"}`);
  if (!accepted.length) throw new Error(`${s.host} refused every recipient (${rejected.join(", ")}): ${info.response ?? "no reason given"}`);
  const refused = rejected.length ? ` Refused: ${rejected.join(", ")}.` : "";
  return `${s.host} accepted the email for ${accepted.join(", ")}.${refused} If it does not arrive within a few minutes, check the Spam and Promotions folders.`;
}

/** Send a one-line message to check the SMTP settings. */
export async function sendTestMail(s: MailSettings, to: string[]): Promise<string> {
  if (!to.length) throw new Error("Enter at least one address to send the test email to");
  const t = transport(s);
  try {
    await t.verify();
  } catch (e) {
    throw new Error(`Could not sign in to ${s.host}:${s.port}: ${friendly(e as Error)}`);
  }
  return deliver(t, s, {
    to,
    subject: "QA Agent: test email",
    text: `Email is set up. QA Agent will send test reports from ${s.from || s.user}.

Sent ${new Date().toLocaleString("en-GB")}.`,
    html: `<p>Email is set up. QA Agent will send test reports from <b>${esc(s.from || s.user)}</b>.</p><p style="color:#888">Sent ${esc(new Date().toLocaleString("en-GB"))}.</p>`,
  });
}

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const COLOR: Record<string, string> = { pass: "#15803d", fail: "#b91c1c", blocked: "#b45309", critical: "#b91c1c", major: "#c2410c", minor: "#a16207", trivial: "#6b7280" };

/** Email one report folder's report to `to`. Builds the PDF/HTML copies first if they are missing. */
export async function sendReportEmail(outDir: string, to: string[]): Promise<string> {
  const s = mailSettings();
  if (!to.length) throw new Error("No email addresses given");
  const t = transport(s);
  const report: RunReport = JSON.parse(await fs.readFile(path.join(outDir, "results.json"), "utf8"));
  const pdf = path.join(outDir, "report.pdf");
  const html = path.join(outDir, "report-share.html");
  const exists = async (f: string) => fs.stat(f).then((st) => st.size, () => -1);
  let pdfError = "";
  const htmlSize = await exists(html);
  // Very large reports (every screenshot embedded) crash Chromium's PDF step and cannot be emailed anyway.
  if (htmlSize < 0 || ((await exists(pdf)) < 0 && htmlSize < 50 * 1024 * 1024)) {
    // A failed PDF must not stop the email: the HTML copy, or the summary and evidence, still go out.
    await exportShareable(outDir).catch((e: Error) => (pdfError = e.message.split(/\r?\n/)[0].trim()));
  }

  // Attach the PDF, then the HTML, as long as they fit; say in the body what was left out.
  const attachments: { filename: string; path: string }[] = [];
  const left: string[] = [];
  let size = 0;
  const attach = async (file: string, filename: string, label?: string) => {
    const n = await exists(file);
    if (n < 0) return false;
    if (size + n > MAX_ATTACH_BYTES) {
      if (label) left.push(`${label} (${(n / 1024 / 1024).toFixed(1)} MB)`);
      return false;
    }
    attachments.push({ filename, path: file });
    size += n;
    return true;
  };
  const hasPdf = await attach(pdf, shareName(report, "pdf"), "PDF report");
  const hasHtml = await attach(html, shareName(report, "html"), "HTML report");
  await attach(path.join(outDir, "discrepancies.csv"), shareName(report, "csv").replace(/\.csv$/, " - discrepancies.csv"));
  // Without a full report attached, send the screenshot behind each discrepancy so the email stands alone.
  let evidence = 0;
  if (!hasPdf && !hasHtml) {
    for (const r of report.results ?? []) {
      for (const d of r.discrepancies ?? []) {
        const shot = d.evidence ? r.screenshots?.find((x) => x.label === d.evidence) : undefined;
        if (!shot || evidence >= 15) continue;
        if (await attach(path.join(outDir, shot.file), `evidence ${++evidence} - ${d.title.replace(/[^\w -]+/g, " ").slice(0, 60).trim()}${path.extname(shot.file)}`)) continue;
        evidence--;
      }
    }
  }

  const results = report.results ?? [];
  const count = (st: string) => results.filter((r) => r.status === st).length;
  const bugs = results.flatMap((r) => (r.discrepancies ?? []).map((d) => ({ ...d, test: r.title })));
  const order = ["critical", "major", "minor", "trivial"];
  bugs.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const overall = report.error ? "blocked" : count("fail") ? "fail" : count("blocked") ? "blocked" : results.length ? "pass" : "blocked";
  const what = report.module || report.feature;
  const subject = `QA Report: ${what} (${report.panel}) - ${overall.toUpperCase()}${bugs.length ? `, ${bugs.length} discrepanc${bugs.length === 1 ? "y" : "ies"}` : ""}`;

  const cell = "padding:6px 10px;border:1px solid #e5e7eb;vertical-align:top;text-align:left";
  const shown = bugs.slice(0, 30);
  const body = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111;max-width:900px">
<h2 style="margin:0 0 4px">QA report: ${esc(what)}</h2>
<p style="margin:0 0 12px;color:#555">Panel <b>${esc(report.panel)}</b> · ${esc(report.baseUrl)} · ${esc(new Date(report.startedAt).toLocaleString("en-GB"))}</p>
<p style="font-size:16px;margin:0 0 12px">Result: <b style="color:${COLOR[overall]}">${overall.toUpperCase()}</b> &nbsp;·&nbsp;
${results.length} test(s): <span style="color:${COLOR.pass}">${count("pass")} passed</span>, <span style="color:${COLOR.fail}">${count("fail")} failed</span>, <span style="color:${COLOR.blocked}">${count("blocked")} blocked</span> &nbsp;·&nbsp; ${bugs.length} discrepanc${bugs.length === 1 ? "y" : "ies"}</p>
${report.error ? `<p style="color:${COLOR.fail}"><b>The run stopped early:</b> ${esc(report.error)}</p>` : ""}
${results.length > 1 ? `<table style="border-collapse:collapse;margin:0 0 16px"><tr><th style="${cell}">Test</th><th style="${cell}">Status</th><th style="${cell}">Discrepancies</th></tr>
${results.map((r) => `<tr><td style="${cell}">${esc(r.title)}</td><td style="${cell};color:${COLOR[r.status]};font-weight:600">${esc(r.status)}</td><td style="${cell}">${(r.discrepancies ?? []).length}</td></tr>`).join("")}</table>` : ""}
${shown.length ? `<h3 style="margin:16px 0 6px">Discrepancies</h3><table style="border-collapse:collapse"><tr><th style="${cell}">Severity</th><th style="${cell}">Issue</th><th style="${cell}">Expected</th><th style="${cell}">Actual</th></tr>
${shown.map((d) => `<tr><td style="${cell};color:${COLOR[d.severity] ?? "#111"};font-weight:600">${esc(d.severity)}</td><td style="${cell}">${esc(d.title)}${results.length > 1 ? `<br><span style="color:#666;font-size:12px">${esc(d.test)}</span>` : ""}</td><td style="${cell}">${esc(d.expected)}</td><td style="${cell}">${esc(d.actual)}</td></tr>`).join("")}</table>
${bugs.length > shown.length ? `<p style="color:#555">…and ${bugs.length - shown.length} more in the attached report.</p>` : ""}` : results.length && !report.error ? `<p>No discrepancies found.</p>` : ""}
<p style="color:#555;margin-top:16px">${hasPdf || hasHtml ? `The full report with every step and screenshot is attached (${[hasPdf && "PDF", hasHtml && "HTML"].filter(Boolean).join(" and ")}), with the discrepancy list as CSV.` : ""}
${left.length ? ` Too large to attach: ${left.join(", ")}; ask the sender for it.` : ""}
${pdfError && !hasPdf ? " The PDF copy could not be made for this run." : ""}
${evidence ? ` Attached: the discrepancy list (CSV) and ${evidence} evidence screenshot(s).` : ""}</p>
<p style="color:#999;font-size:12px">Sent by QA Agent.</p></div>`;

  // A plain-text copy too: HTML-only mail with attachments is more often filed as spam.
  const text = [
    `QA report: ${what}`,
    `Panel ${report.panel} · ${report.baseUrl} · ${new Date(report.startedAt).toLocaleString("en-GB")}`,
    `Result: ${overall.toUpperCase()} · ${results.length} test(s): ${count("pass")} passed, ${count("fail")} failed, ${count("blocked")} blocked · ${bugs.length} discrepancies`,
    report.error ? `The run stopped early: ${report.error}` : "",
    ...shown.map((d, i) => `
${i + 1}. [${d.severity}] ${d.title}
   Expected: ${d.expected}
   Actual: ${d.actual}`),
    bugs.length > shown.length ? `
...and ${bugs.length - shown.length} more in the attached report.` : "",
    `
${attachments.length ? `Attached: ${attachments.map((a) => a.filename).join("; ")}` : ""}`,
    "\nSent by QA Agent.",
  ].filter(Boolean).join("\n");
  const msg = await deliver(t, s, { to, subject, text, html: body, attachments }, [path.join(outDir, "activity.log")]);
  return `Report emailed. ${msg}`;
}

/** SMTP errors in words a QA engineer can act on. */
function friendly(e: Error & { code?: string; responseCode?: number }): string {
  const m = e.message.split("\n")[0];
  if (e.code === "EAUTH" || e.responseCode === 535) return `the server refused the username or password (${m}). For Gmail or Outlook use an app password, not your normal password.`;
  if (e.code === "ESOCKET" || e.code === "ECONNECTION" || e.code === "ETIMEDOUT") return `could not reach the server (${m}). Check the host, the port, and the SSL setting (465 = SSL on, 587 = SSL off).`;
  if (e.code === "EENVELOPE") return `a recipient was refused (${m})`;
  return m;
}
