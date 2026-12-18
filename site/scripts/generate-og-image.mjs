import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const siteDir = join(import.meta.dirname, "..");
const fontDir = join(siteDir, "assets", "fonts");
const outPath = join(siteDir, "public", "og-image.png");

const fontConfigDir = join(tmpdir(), "pr-agent-og-fontconfig");
mkdirSync(fontConfigDir, { recursive: true });
writeFileSync(
  join(fontConfigDir, "fonts.conf"),
  `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${fontDir}</dir>
  <cachedir>${join(fontConfigDir, "cache")}</cachedir>
</fontconfig>
`,
);
process.env.FONTCONFIG_FILE = join(fontConfigDir, "fonts.conf");
const sharp = (await import("sharp")).default;

const WIDTH = 1200;
const HEIGHT = 630;
const EDGE = 64;

const lightPrimitives = {
  paper: "#ffffff",
  paperRaised: "#f5f7fa",
  rule: "#e4e7ec",
  ink: "#0d1320",
  inkSecondary: "#475266",
  inkTertiary: "#687286",
  royal: "#1e69e9",
  royalInk: "#1858cc",
  green: "#1a7f37",
  greenTint: "#e6f6eb",
  red: "#c9262f",
  redTint: "#ffecea",
};

const sans = "Allo Variable";
const mono = "Geist Mono";

const esc = (s) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const text = (x, y, content, opts = {}) => {
  const { size = 16, weight = 400, fill = lightPrimitives.ink, family = sans, spacing } = opts;
  const tracking = spacing === undefined ? "" : ` letter-spacing="${spacing}"`;
  return `<text x="${x}" y="${y}" font-family="${family}" font-size="${size}" font-weight="${weight}" fill="${fill}"${tracking} xml:space="preserve">${esc(content)}</text>`;
};

const rect = (x, y, w, h, { r = 0, fill = "none", stroke } = {}) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"${
    stroke === undefined ? "" : ` stroke="${stroke}" stroke-width="1"`
  }/>`;

const logoData = `data:image/png;base64,${readFileSync(join(siteDir, "public", "logo.png")).toString("base64")}`;
const logo = (x, y, size, clip) =>
  `<image href="${logoData}" x="${x}" y="${y}" width="${size}" height="${size}" clip-path="url(#${clip})"/>`;

const headline = { size: 76, spacing: -3.4 };
const win = { x: EDGE, y: 318, w: WIDTH - EDGE * 2, h: 340, r: 14, bar: 52 };
const row = { top: win.y + win.bar + 10, height: 30, size: 19 };

const LINES = [
  { n: 148, code: "  const item = toWorkItem(delivery);" },
  { n: 149, code: "  void withRetry(() => dispatch(item), {" },
  { n: 150, code: "    attempts: 3," },
  { n: 151, code: "  });" },
  { n: 152, code: "  await ack(id);" },
];

const defs = `
  <defs>
    <clipPath id="windowClip">${rect(win.x, win.y, win.w, win.h, { r: win.r })}</clipPath>
    <clipPath id="logoBrand">${rect(EDGE, 48, 40, 40, { r: 9 })}</clipPath>
    <clipPath id="logoComment">${rect(win.x + 72, 0, 28, 28, { r: 6 })}</clipPath>
    <filter id="drop" x="-10%" y="-10%" width="120%" height="140%">
      <feDropShadow dx="0" dy="12" stdDeviation="16" flood-color="${lightPrimitives.ink}" flood-opacity="0.08"/>
    </filter>
  </defs>`;

const brand = [
  logo(EDGE, 48, 40, "logoBrand"),
  text(EDGE + 54, 78, "PR Agent", { size: 26, weight: 600 }),
];

const heading = [
  text(EDGE - 4, 192, "Every pull request gets a", {
    size: headline.size,
    weight: 500,
    spacing: headline.spacing,
  }),
  `<text x="${EDGE - 4}" y="270" xml:space="preserve" font-family="${sans}" font-size="${headline.size}" font-weight="500" letter-spacing="${headline.spacing}"><tspan fill="${lightPrimitives.royalInk}">reviewer</tspan><tspan fill="${lightPrimitives.ink}"> you host</tspan></text>`,
];

const diffRows = LINES.flatMap((line, i) => {
  const y = row.top + i * row.height;
  const base = y + 21;
  return [
    rect(win.x, y, win.w, row.height, { fill: lightPrimitives.greenTint }),
    rect(win.x, y, 5, row.height, { fill: lightPrimitives.royal }),
    text(win.x + 64, base, String(line.n), {
      size: row.size,
      family: mono,
      fill: lightPrimitives.inkTertiary,
    }),
    text(win.x + 112, base, "+", { size: row.size, family: mono, fill: lightPrimitives.green }),
    text(win.x + 140, base, line.code, { size: row.size, family: mono }),
  ];
});

const commentTop = row.top + LINES.length * row.height + 12;
const comment = [
  rect(win.x + 56, commentTop, win.w - 88, 74, {
    r: 10,
    fill: lightPrimitives.paper,
    stroke: lightPrimitives.rule,
  }),
  `<g transform="translate(0 ${commentTop + 14})">${logo(win.x + 72, 0, 28, "logoComment")}</g>`,
  text(win.x + 112, commentTop + 35, "pr-agent", { size: 19, weight: 600 }),
  rect(win.x + 206, commentTop + 15, 74, 26, { r: 13, fill: lightPrimitives.redTint }),
  text(win.x + 220, commentTop + 34, "P1 · c4", {
    size: 16,
    weight: 600,
    fill: lightPrimitives.red,
  }),
  text(win.x + 294, commentTop + 34, "lines 148–152", {
    size: 17,
    fill: lightPrimitives.inkTertiary,
  }),
  text(win.x + 112, commentTop + 62, "Webhook ack can race the durable write", {
    size: 20,
    weight: 500,
  }),
];

const prWindow = [
  `<g filter="url(#drop)">${rect(win.x, win.y, win.w, win.h, { r: win.r, fill: lightPrimitives.paper })}</g>`,
  `<g clip-path="url(#windowClip)">`,
  rect(win.x, win.y, win.w, win.bar, { fill: lightPrimitives.paperRaised }),
  rect(win.x, win.y + win.bar - 1, win.w, 1, { fill: lightPrimitives.rule }),
  text(win.x + 24, win.y + 33, "Files changed", { size: 19, weight: 600 }),
  text(win.x + 168, win.y + 33, "src/webhooks/intake.ts", {
    size: 17,
    family: mono,
    fill: lightPrimitives.inkTertiary,
  }),
  ...diffRows,
  ...comment,
  `</g>`,
  rect(win.x + 0.5, win.y + 0.5, win.w - 1, win.h, { r: win.r, stroke: lightPrimitives.rule }),
];

const svg = `<svg width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
  ${defs}
  ${rect(0, 0, WIDTH, HEIGHT, { fill: lightPrimitives.paper })}
  ${brand.join("\n  ")}
  ${heading.join("\n  ")}
  ${prWindow.join("\n  ")}
</svg>`;

await sharp(Buffer.from(svg), { density: 144 })
  .resize(WIDTH, HEIGHT, { kernel: "lanczos3" })
  .png({ compressionLevel: 9 })
  .toFile(outPath);

console.log(`Wrote ${outPath}`);
