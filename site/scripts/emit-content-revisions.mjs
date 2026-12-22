import { finalizeRevisionManifest, prepareRevisionDates } from "./revisionDates.ts";

const args = process.argv.slice(2);
if (args.length !== 1 || (args[0] !== "--prepare" && args[0] !== "--finalize")) {
  console.error("Usage: bun scripts/emit-content-revisions.mjs <--prepare|--finalize>");
  process.exit(1);
}

if (args[0] === "--prepare") {
  const dates = prepareRevisionDates();
  console.log(
    `Prepared content revision dates (landing=${dates.landing}, sitemap=${dates.sitemap})`,
  );
} else {
  const manifest = finalizeRevisionManifest();
  console.log(
    `Emitted content revision manifest (landing=${manifest.landing.hash.slice(0, 12)}, html=${manifest.landingHtml.hash.slice(0, 12)})`,
  );
}
