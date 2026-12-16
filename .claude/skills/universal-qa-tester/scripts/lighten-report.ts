/**
 * Makes a shareable report light enough for any browser to open.
 *
 * The shareable report embeds every screenshot. A run with hundreds of full-size screenshots gives a
 * 20-50 MB page whose images the browser decodes all at once, which can freeze it. This step:
 *   1. re-encodes every embedded screenshot as WebP: step thumbnails 440 px wide, other images 1100 px;
 *      clicking a thumbnail still opens the larger copy;
 *   2. stores each image once, in one JSON block, instead of repeating it in every <img>;
 *   3. sets an image only when it is about to scroll into view (and all of them before printing).
 * The Download button keeps working and saves the same light file.
 *
 * Used by write-report.ts. Run it on its own to lighten an existing report:
 *   npx tsx .claude/skills/universal-qa-tester/scripts/lighten-report.ts <runDir> [--no-pdf]
 * It rewrites <runDir>/report-share.html (and report.pdf from the same smaller images, unless --no-pdf),
 * and adds lazy loading to report.html.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const THUMB = { width: 440, quality: 0.5 };
const FULL = { width: 1100, quality: 0.55 };

type Encoded = { uri: string; w: number; h: number };
export type Lightened = { lazy: string; eager: string; before: number; after: number; images: number };

/** Puts back the images of a report already compacted by the earlier one-copy-per-image helper. */
function expandCompacted(html: string): string {
  const m = html.match(/<script type="application\/json" id="qa-imgs">([\s\S]*?)<\/script>/);
  if (!m) return html;
  const store: string[] = JSON.parse(m[1]);
  let out = html.replace(/ data-qi="(\d+)" src=""/g, (_, k) => ` src="${store[+k]}"`);
  out = out.replace(/<script type="application\/json" id="qa-imgs">[\s\S]*?<\/script><script>window\.__qi=[\s\S]*?<\/script>/, "");
  out = out.replace(
    'var q=document.querySelectorAll("img[data-qi]");q.forEach(function(i){i.removeAttribute("src")});var h=document.documentElement.outerHTML;q.forEach(function(i){i.src=window.__qi[+i.dataset.qi]});var b=new Blob(["<!doctype html>"+h]',
    'var b=new Blob(["<!doctype html>"+document.documentElement.outerHTML]',
  );
  return out;
}

/** Re-encodes data-URI images in a headless browser (canvas, WebP). Never makes an image larger. */
async function encodeAll(jobs: { uri: string; width: number; quality: number; type: string }[]): Promise<Encoded[]> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const out: Encoded[] = [];
    for (let i = 0; i < jobs.length; i += 12) {
      const batch = jobs.slice(i, i + 12);
      const res: Encoded[] = await page.evaluate(async (list) => {
        return Promise.all(list.map(async (j) => {
          const img = new Image();
          img.src = j.uri;
          try { await img.decode(); } catch { return { uri: j.uri, w: 0, h: 0 }; }
          const w = Math.min(j.width, img.naturalWidth);
          const h = Math.round((img.naturalHeight * w) / img.naturalWidth);
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const g = c.getContext("2d")!;
          g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
          g.drawImage(img, 0, 0, w, h);
          // WebP for the HTML (far smaller); JPEG for the PDF (the PDF writer stores WebP uncompressed).
          let uri = c.toDataURL(j.type, j.quality);
          if (!uri.startsWith("data:" + j.type)) uri = c.toDataURL("image/jpeg", j.quality);
          return uri.length < j.uri.length ? { uri, w, h } : { uri: j.uri, w: img.naturalWidth, h: img.naturalHeight };
        }));
      }, batch);
      out.push(...res);
    }
    return out;
  } finally {
    await browser.close();
  }
}

export async function lightenHtml(input: string): Promise<Lightened> {
  const html = expandCompacted(input);
  const imgRe = /<img\b([^>]*?)\ssrc="(data:image\/[a-z+]+;base64,[^"]+)"([^>]*)>/g;

  // Which sizes each distinct image is needed in.
  const need = new Map<string, { thumb: boolean; full: boolean }>();
  for (const m of html.matchAll(imgRe)) {
    const attrs = m[1] + m[3];
    const isThumb = /class="[^"]*\bthumb\b/.test(attrs);
    const n = need.get(m[2]) ?? { thumb: false, full: false };
    if (isThumb) n.thumb = true;
    n.full = true; // thumbnails open the full copy when clicked
    need.set(m[2], n);
  }
  const jobs: { uri: string; width: number; quality: number; type: string; key: string }[] = [];
  for (const [uri, n] of need) {
    if (n.thumb) jobs.push({ uri, ...THUMB, type: "image/webp", key: `t|${uri}` }, { uri, ...THUMB, type: "image/jpeg", key: `tj|${uri}` });
    jobs.push({ uri, ...FULL, type: "image/webp", key: `f|${uri}` }, { uri, ...FULL, type: "image/jpeg", key: `fj|${uri}` });
  }
  const encoded = await encodeAll(jobs);
  const enc = new Map(jobs.map((j, i) => [j.key, encoded[i]]));

  // One store entry per distinct encoded image.
  const store: string[] = [];
  const index = new Map<string, number>();
  const idOf = (uri: string) => {
    let k = index.get(uri);
    if (k === undefined) { k = store.length; index.set(uri, k); store.push(uri); }
    return k;
  };

  const sizeAttrs = (e: Encoded, attrs: string) => (e.w && !/\swidth=/.test(attrs) ? ` width="${e.w}" height="${e.h}"` : "");
  let lazy = html.replace(imgRe, (_m, pre: string, uri: string, post: string) => {
    const attrs = pre + post;
    const isThumb = /class="[^"]*\bthumb\b/.test(attrs);
    const shown = enc.get(`${isThumb ? "t" : "f"}|${uri}`)!;
    const full = enc.get(`f|${uri}`)!;
    const qf = isThumb ? ` data-qf="${idOf(full.uri)}"` : "";
    return `<img${pre} data-qi="${idOf(shown.uri)}"${qf}${sizeAttrs(shown, attrs)} decoding="async"${post}>`;
  });
  let eager = html.replace(imgRe, (_m, pre: string, uri: string, post: string) => {
    const isThumb = /class="[^"]*\bthumb\b/.test(pre + post);
    return `<img${pre} src="${enc.get(`${isThumb ? "tj" : "fj"}|${uri}`)!.uri}"${post}>`;
  });

  // Lightbox: open the full copy for thumbnails.
  lazy = lazy.replace(
    'lb.querySelector("img").src=i.src;',
    'lb.querySelector("img").src=i.dataset.qf?window.__qi[+i.dataset.qf]:(i.getAttribute("src")||window.__qi[+i.dataset.qi]);',
  );
  // Download: save the page without the images set so far (the loader sets them again when opened).
  lazy = lazy.replace(
    '"<!doctype html>"+document.documentElement.outerHTML',
    '"<!doctype html>"+(function(){var q=document.querySelectorAll("img[data-qi]"),s=[];q.forEach(function(i,k){s[k]=i.getAttribute("src");i.removeAttribute("src")});var lb=document.querySelector("#lb img"),ls=lb&&lb.getAttribute("src");if(lb)lb.removeAttribute("src");var h=document.documentElement.outerHTML;q.forEach(function(i,k){if(s[k])i.setAttribute("src",s[k])});if(lb&&ls)lb.setAttribute("src",ls);return h})()',
  );
  const loader =
    `<script type="application/json" id="qa-imgs">${JSON.stringify(store)}</script>` +
    `<script>(function(){var S=JSON.parse(document.getElementById("qa-imgs").textContent);window.__qi=S;` +
    `var q=[].slice.call(document.querySelectorAll("img[data-qi]"));function set(i){if(!i.getAttribute("src"))i.src=S[+i.dataset.qi]}` +
    `if("IntersectionObserver" in window){var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){set(e.target);io.unobserve(e.target)}})},{rootMargin:"900px 0px"});q.forEach(function(i){io.observe(i)})}else q.forEach(set);` +
    `addEventListener("beforeprint",function(){q.forEach(set)})})()</script>`;
  const at = lazy.lastIndexOf("</body>");
  lazy = at >= 0 ? `${lazy.slice(0, at)}${loader}${lazy.slice(at)}` : lazy + loader;

  return { lazy, eager, before: input.length, after: lazy.length, images: store.length };
}

/** Adds native lazy loading to the local report (its images are separate files). */
export function lazyLocal(html: string): string {
  return html.replace(/<img\b(?![^>]*\sloading=)/g, '<img loading="lazy" decoding="async"');
}

/** A4 PDF with the same settings as src/report.ts exportShareable. */
export async function renderPdf(htmlText: string, file: string, feature: string) {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(htmlText, { waitUntil: "load", timeout: 180_000 });
    await page.emulateMedia({ media: "print", colorScheme: "light" });
    await page.pdf({
      path: file,
      format: "A4",
      printBackground: true,
      margin: { top: "14mm", bottom: "16mm", left: "10mm", right: "10mm" },
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="font-size:8px;color:#888;width:100%;padding:0 10mm;display:flex;justify-content:space-between"><span>QA report: ${esc(feature).slice(0, 90)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
    });
  } finally {
    await browser.close();
  }
}

const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: lighten-report.ts <runDir> [--no-pdf]");
  const share = path.join(dir, "report-share.html");
  if (!fs.existsSync(share)) throw new Error(`${share} not found`);
  const res = await lightenHtml(fs.readFileSync(share, "utf8"));
  fs.writeFileSync(share, res.lazy);
  console.log(`report-share.html: ${mb(res.before)} -> ${mb(res.after)}, ${res.images} images, loaded as they scroll into view`);
  const local = path.join(dir, "report.html");
  if (fs.existsSync(local)) fs.writeFileSync(local, lazyLocal(fs.readFileSync(local, "utf8")));
  if (!process.argv.includes("--no-pdf")) {
    const feature = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, "results.json"), "utf8")).feature ?? "QA report"; } catch { return "QA report"; } })();
    const pdfFile = path.join(dir, "report.pdf");
    const old = fs.existsSync(pdfFile) ? fs.statSync(pdfFile).size : 0;
    await renderPdf(res.eager, pdfFile, feature);
    console.log(`report.pdf: ${mb(old)} -> ${mb(fs.statSync(pdfFile).size)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(`ERROR: ${(e as Error).message}`); process.exit(1); });
}
