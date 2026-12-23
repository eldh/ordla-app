// Publishes a notarized build to our AltStore PAL source.
//
//   yarn release:altstore <ADP ID | unpacked ADP directory> ["What's new"]
//
// The ADP ID is in App Store Connect: the app > History > the version.
// The ADP files are hosted on a GitHub release. Pushing docs/altstore.json is
// what makes the version live.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const REPO = "eldh/ordla-app";
const API = "https://api.altstore.io/adps";
const SOURCE = new URL("../docs/altstore.json", import.meta.url);
const POLL_MS = 30_000;
const MAX_POLLS = 120;

const [input, notes] = process.argv.slice(2);
if (!input) {
  console.error('Usage: yarn release:altstore <ADP ID | directory> ["notes"]');
  process.exit(1);
}

const adp = findAdp(existsSync(input) ? input : await downloadAdp(input));
const manifest = JSON.parse(readFileSync(join(adp, "manifest.json"), "utf8"));
const source = JSON.parse(readFileSync(SOURCE, "utf8"));
const app = source.apps.find((a) => a.bundleIdentifier === manifest.bundleId);
if (!app) {
  throw new Error(`${manifest.bundleId} is not an app in docs/altstore.json`);
}

const { shortVersionString: version, bundleVersion: buildVersion } = manifest;
const variants = manifest.variants.map((v) => join(adp, v.assetPath));
// Update packages from earlier versions; the first version has none.
const deltas = (manifest.deltas ?? []).map((d) => join(adp, d.assetPath));
const files = [
  join(adp, "manifest.json"),
  join(adp, "signature"),
  ...variants,
  ...deltas,
];
const missing = files.filter((f) => !existsSync(f));
if (missing.length > 0) {
  throw new Error(`The ADP is incomplete, missing:\n${missing.join("\n")}`);
}

const tag = `altstore-${version}-${buildVersion}`;
uploadRelease();

const assetURL = (file) =>
  `https://github.com/${REPO}/releases/download/${tag}/${basename(file)}`;

app.marketplaceID = manifest.appleItemId;
app.versions = [
  {
    version,
    buildVersion,
    date: new Date().toISOString(),
    localizedDescription: notes,
    downloadURL: assetURL("manifest.json"),
    size: Math.max(...variants.map((f) => statSync(f).size)),
    minOSVersion: manifest.minimumSystemVersions.ios,
    // Release assets are flat, so AltStore needs the URL of each file.
    assetURLs: Object.fromEntries(
      files.map((f) => [parse(f).name, assetURL(f)])
    ),
  },
  ...app.versions.filter(
    (v) => v.version !== version || v.buildVersion !== buildVersion
  ),
];
writeFileSync(SOURCE, JSON.stringify(source, null, 2) + "\n");
console.log(
  `Added ${version} (${buildVersion}). Commit and push docs/altstore.json to publish it.`
);

async function downloadAdp(id) {
  const url = await waitForDownloadURL(id);
  const dir = mkdtempSync(join(tmpdir(), "ordla-adp-"));
  const zip = join(dir, "adp.zip");
  execFileSync("curl", ["-fsSL", url, "-o", zip], { stdio: "inherit" });
  execFileSync("unzip", ["-q", zip, "-d", dir], { stdio: "inherit" });
  return dir;
}

async function waitForDownloadURL(id) {
  for (let i = 0; i < MAX_POLLS; i++) {
    const res = await fetch(`${API}/${encodeURIComponent(id)}`);
    if (res.ok) {
      const { downloadURL, status } = await res.json();
      if (downloadURL) {
        return downloadURL;
      }
      console.log(`AltStore status: ${status}`);
    } else if (res.status === 404 && i === 0) {
      console.log("AltStore has not seen this ADP yet, requesting processing");
      await requestProcessing(id);
    } else if (res.status !== 404) {
      throw new Error(`AltStore: ${res.status} ${await res.text()}`);
    }
    await sleep(POLL_MS);
  }
  throw new Error("AltStore did not finish processing the ADP in time");
}

async function requestProcessing(adpID) {
  const res = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ adpID }),
  });
  if (!res.ok) {
    throw new Error(`AltStore: ${res.status} ${await res.text()}`);
  }
}

/** The directory with manifest.json, which may be nested in the archive. */
function findAdp(root) {
  const path = readdirSync(root, { recursive: true }).find(
    (p) => basename(p) === "manifest.json"
  );
  if (!path) {
    throw new Error(`No manifest.json in ${root}`);
  }
  return dirname(join(root, path));
}

function uploadRelease() {
  const gh = (...args) =>
    execFileSync("gh", ["release", ...args, "--repo", REPO], {
      stdio: ["ignore", "inherit", "inherit"],
    });
  const existing = JSON.parse(
    execFileSync(
      "gh",
      ["release", "list", "--repo", REPO, "--limit", "100", "--json", "tagName"],
      { encoding: "utf8" }
    )
  );
  if (existing.some((r) => r.tagName === tag)) {
    gh("upload", tag, ...files, "--clobber");
  } else {
    const title = `Ordla ${version} (${buildVersion}) for AltStore PAL`;
    gh("create", tag, ...files, "--title", title, "--notes", notes ?? "");
  }
}
