import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { aiSettings } from "./ai-settings.js";

const root = process.cwd();
/**
 * Where settings (.env files) and results (.qa/) live. The project folder by default; on a server
 * set QA_DATA_DIR to a persistent volume (the Docker image uses /data).
 */
const data = process.env.QA_DATA_DIR ? path.resolve(process.env.QA_DATA_DIR) : root;
const sharedEnvFile = path.join(data, ".env");

// Shared settings (AI provider, limits, UI access) live in .env; each panel's app URL and
// login live in .env.<panel>, so credentials for one panel can never leak into another.
dotenv.config({ path: sharedEnvFile });

/** The Pactap portals, and "others": any other web application, one site at a time. */
export const PANELS = ["admin", "buyer", "supplier", "others"] as const;
export type Panel = (typeof PANELS)[number];

export function parsePanel(value: string): Panel {
  const panel = value.trim().toLowerCase();
  if (!(PANELS as readonly string[]).includes(panel)) {
    throw new Error(`Unknown panel "${value}" (expected one of: ${PANELS.join(", ")})`);
  }
  return panel as Panel;
}

const panelFile = (panel: Panel) => path.join(data, `.env.${panel}`);

function shared(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

/** The login path; from a whole address pasted in its place, only the path is kept. */
function loginPathOf(value = ""): string {
  return value.trim().replace(/^\/*https?:\/\/[^/]*/i, "").replace(/^(?!\/|$)/, "/") || "/login";
}

/** Business rules for the site in "others", written by the QA engineer in Settings. */
const othersRulesFile = path.join(data, ".qa", "others-rules.md");
const MAX_RULES = 10_000;
export const othersRules = () => (fs.existsSync(othersRulesFile) ? fs.readFileSync(othersRulesFile, "utf8").trim() : "");

function build(panel: Panel) {
  const file = panelFile(panel);
  // Panel settings come only from the panel's file, never from .env or the shell.
  const vars = fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)) : {};
  const startPath = vars.START_PATH || "/";
  return {
    panel,
    /** Page every run starts on; only "others" can have one of its own. */
    startPath,
    panelFile: path.relative(data, file) || file,
    /** Empty when the panel file is missing or has no BASE_URL; assertSafeHost reports it. */
    baseUrl: (vars.BASE_URL ?? "").trim().replace(/\/$/, ""),
    /** Exact hostnames (or "*.example.com" wildcards) the agent may touch. */
    allowedHosts: (vars.ALLOWED_HOSTS || "localhost,127.0.0.1")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    login: {
      path: panel === "others" && !vars.LOGIN_PATH ? startPath : loginPathOf(vars.LOGIN_PATH),
      username: vars.QA_USER || "",
      password: vars.QA_PASS || "",
    },
    /** Name of the AI model in use (provider settings live in ai.ts). */
    model: aiSettings().model,
    maxPages: Number(shared("MAX_PAGES", "5")),
    headless: shared("HEADLESS", "true") !== "false",
    paths: {
      root,
      /** Settings and results; see QA_DATA_DIR. */
      data,
      features: path.join(root, "features"),
      explore: path.join(data, ".qa", "explore"),
      plans: path.join(data, ".qa", "plans"),
      reports: path.join(data, ".qa", "reports"),
      generated: path.join(root, "tests", "generated"),
      /** One saved session per panel, so an admin session is never reused as a buyer. */
      authState: path.join(data, ".auth", `${panel}.json`),
    },
  };
}

/** The active panel's settings. PANEL in the environment picks the starting panel (default admin). */
export const config = build(parsePanel(process.env.PANEL || "admin"));

/** Switch every module to another panel's URL, hosts, and login. */
export function usePanel(panel: Panel) {
  Object.assign(config, build(panel));
}

/** A panel's editable settings for the UI. The password is never returned, only whether one is set. */
export function readPanelSettings(panel: Panel) {
  const c = build(panel);
  return {
    panel,
    baseUrl: c.baseUrl,
    startPath: c.startPath,
    rules: panel === "others" ? othersRules() : "",
    loginPath: c.login.path,
    username: c.login.username,
    hasPassword: Boolean(c.login.password),
    allowedHosts: c.allowedHosts.join(","),
    panelFile: c.panelFile,
  };
}

/** Quote a .env value so dotenv reads it back exactly (passwords may contain #, spaces or quotes). */
export function envValue(v: string): string {
  if (/[\r\n]/.test(v)) throw new Error("Values cannot contain line breaks");
  if (v === "" || /^[\w.:/@+,-]+$/.test(v)) return v;
  const quote = ["'", '"', "`"].find((q) => !v.includes(q));
  if (!quote) throw new Error("Value contains all three quote characters (' \" `) and cannot be stored");
  return `${quote}${v}${quote}`;
}

export interface PanelSettingsInput {
  baseUrl: string;
  loginPath?: string;
  username: string;
  /** Leave empty to keep the stored password. */
  password?: string;
  allowedHosts?: string;
  /** "others" only: false for a public site. */
  needsLogin?: boolean;
  /** "others" only: business rules in plain words. */
  rules?: string;
}

/** Write .env.<panel> from the UI. A pasted login URL is split into site root and login path. */
export function writePanelSettings(panel: Panel, input: PanelSettingsInput) {
  let url: URL;
  try {
    url = new URL(input.baseUrl.trim());
  } catch {
    throw new Error("Enter the panel URL, e.g. https://staging.example.com");
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("The panel URL must start with http:// or https://");
  if (panel === "others") return writeOthers(url, input);
  const pastedPath = url.pathname.replace(/\/$/, "");
  const loginPath = loginPathOf(input.loginPath?.trim() || pastedPath);
  const current = build(panel);
  const password = input.password ? input.password : current.login.password;
  const allowedHosts = (input.allowedHosts?.trim() || url.hostname)
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .join(",");

  const text = `# ${panel} panel, saved from the QA Agent UI. Never commit this file.

# App under test (site root, no path)
BASE_URL=${envValue(url.origin)}

# Exact hostnames (or *.example.com) the agent and tests may touch; anything else is refused.
ALLOWED_HOSTS=${envValue(allowedHosts)}

# Login for this panel
LOGIN_PATH=${envValue(loginPath)}
QA_USER=${envValue(input.username.trim())}
QA_PASS=${envValue(password)}
`;
  fs.writeFileSync(panelFile(panel), text, { encoding: "utf8" });
  // Re-read through dotenv to prove the file round-trips exactly.
  const check = dotenv.parse(fs.readFileSync(panelFile(panel)));
  if (check.QA_PASS !== password || check.QA_USER !== input.username.trim()) {
    throw new Error("Saved settings did not read back correctly; please report this");
  }
  if (config.panel === panel) usePanel(panel);
  return readPanelSettings(panel);
}

/** "others" holds one site at a time: with a new address, nothing of the previous site is kept. */
function writeOthers(url: URL, input: PanelSettingsInput) {
  const current = build("others");
  const newSite = url.origin !== current.baseUrl;
  const username = input.needsLogin ? input.username.trim() : "";
  const password = input.needsLogin ? input.password || (newSite ? "" : current.login.password) : "";
  if (input.needsLogin && !(username && password)) throw new Error("Enter the username and password for this site, or untick \"This site needs a login\".");
  let rules = (input.rules ?? "").trim();
  if (rules.length > MAX_RULES) throw new Error(`The rules are too long (${rules.length} characters; at most ${MAX_RULES}).`);
  if (newSite && rules === othersRules()) rules = "";
  let hosts = (input.allowedHosts ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean).join(",");
  if (!hosts || (newSite && hosts === current.allowedHosts.join(","))) hosts = url.hostname;
  const text = `# Any other web application, saved from the QA Agent UI. Never commit this file.
BASE_URL=${envValue(url.origin)}
START_PATH=${envValue(url.pathname + url.search + url.hash)}
ALLOWED_HOSTS=${envValue(hosts)}

# Empty for a public site. An empty LOGIN_PATH means the start page.
LOGIN_PATH=${envValue(input.needsLogin && input.loginPath?.trim() ? loginPathOf(input.loginPath) : "")}
QA_USER=${envValue(username)}
QA_PASS=${envValue(password)}
`;
  fs.mkdirSync(path.dirname(othersRulesFile), { recursive: true });
  fs.writeFileSync(othersRulesFile, rules ? `${rules}\n` : "");
  fs.writeFileSync(panelFile("others"), text, { encoding: "utf8" });
  if (build("others").login.password !== password) throw new Error("Saved settings did not read back correctly; please report this");
  if (config.panel === "others") usePanel("others");
  return readPanelSettings("others");
}

/**
 * Set keys in the shared .env (adding any that are missing) without touching its other lines,
 * and apply them to this process. An empty value removes the key.
 */
export function writeSharedEnv(values: Record<string, string>) {
  const lines = fs.existsSync(sharedEnvFile) ? fs.readFileSync(sharedEnvFile, "utf8").split(/\r?\n/) : [];
  const pending = new Map(Object.entries(values));
  const out: string[] = [];
  for (const line of lines) {
    const key = line.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1];
    if (key && pending.has(key)) {
      const v = pending.get(key)!;
      if (v !== "") out.push(`${key}=${envValue(v)}`);
      pending.delete(key);
    } else out.push(line);
  }
  const added = [...pending].filter(([, v]) => v !== "");
  if (added.length) {
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    out.push("", "# Set from the QA Agent UI", ...added.map(([k, v]) => `${k}=${envValue(v)}`));
  }
  fs.mkdirSync(path.dirname(sharedEnvFile), { recursive: true });
  fs.writeFileSync(sharedEnvFile, out.join("\n").replace(/\n*$/, "\n"), "utf8");
  const check = dotenv.parse(fs.readFileSync(sharedEnvFile));
  for (const [k, v] of Object.entries(values)) {
    if ((check[k] ?? "") !== v) throw new Error("Saved settings did not read back correctly; please report this");
    if (v === "") delete process.env[k];
    else process.env[k] = v;
  }
  usePanel(config.panel); // refresh the model name
}

/** Whether a panel is ready to use, without switching to it. Never exposes credentials. */
export function describePanel(panel: Panel) {
  const c = build(panel);
  const hasLogin = Boolean(c.login.username && c.login.password);
  return { panel, baseUrl: c.baseUrl, hasLogin, ready: Boolean(c.baseUrl && (hasLogin || panel === "others")), panelFile: c.panelFile };
}

/** The site "others" points at now, stored with its cases and saved tests. The Pactap portals need none. */
export const siteOf = (panel: Panel) => (panel === "others" ? build(panel).baseUrl || undefined : undefined);

/** Cases written for one site must not run on another. */
export function assertSameSite(panel: Panel, site?: string) {
  const now = siteOf(panel);
  if (site && now !== site) throw new Error(`These tests were written for ${site}, but Others is set to ${now ?? "no site"}. Change the address in Settings first.`);
}

/** The Pactap portals always need a login; another site only when one was given. */
export const loginNeeded = () => config.panel !== "others" || hasLogin();
export const hasLogin = () => Boolean(config.login.username && config.login.password);

/** Refuse to point the agent or the tests at any host not listed in ALLOWED_HOSTS. */
export function assertSafeHost(url: string = config.baseUrl) {
  if (!url) {
    throw new Error(`No BASE_URL for the ${config.panel} panel: set it in ${config.panelFile}`);
  }
  const host = new URL(url).hostname.toLowerCase();
  const ok = config.allowedHosts.some((h) => h === host || (h.startsWith("*.") && host.endsWith(h.slice(1))));
  if (!ok) {
    throw new Error(
      `Refusing to run against ${host}: not in ALLOWED_HOSTS for the ${config.panel} panel ` +
        `(${config.allowedHosts.join(", ")}; see ${config.panelFile})`,
    );
  }
}

/**
 * Names of controls that change or send real data. Whole words only, so tabs and filters such as "Cancelled",
 * "Deleted", "Payments", "Payment Terms", "Approved Orders" or "Resend OTP" stay usable, while "Cancel Order",
 * "Delete", "Pay Now", "Send RFQ", "Approve PPS" or "Accept" are refused. "Purchase Orders" (a menu link) is
 * not a purchase.
 */
const DESTRUCTIVE =
  /\b(delete|remove|pay|pay ?now|make payment|purchase(?! orders?\b)|send|cancel|log ?out|sign ?out|approve|reject|accept|decline|deactivate|archive|place order|confirm order)\b/i;

/** True if an element name looks destructive and the feature has not explicitly allowed it. */
export function isBlockedAction(name: string, allowed: string[] = []): boolean {
  return DESTRUCTIVE.test(name) && !allowed.some((a) => a.toLowerCase() === name.trim().toLowerCase());
}
