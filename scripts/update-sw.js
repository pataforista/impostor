// Stamps sw.js with a hash of everything the site serves. The browser only installs a
// new service worker when sw.js itself changes, so run this before every release.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const VERSION = /const VERSION = '([^']*)';/;

export function currentVersion() {
    return readFileSync(new URL("sw.js", root), "utf8").match(VERSION)[1];
}

export function expectedVersion() {
    const sw = readFileSync(new URL("sw.js", root), "utf8");
    const precached = [...sw.match(/const ASSETS = \[([\s\S]*?)\];/)[1].matchAll(/'\.\/([^']+)'/g)].map(m => m[1]);
    const assets = readdirSync(new URL("assets/", root), { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => `${entry.parentPath}/${entry.name}`.replaceAll("\\", "/").replace(/^.*?(?=assets\/)/, ""));
    const hash = createHash("sha256").update(sw.replace(VERSION, ""));
    for (const file of [...new Set(["index.html", ...precached, ...assets])].sort()) {
        const data = readFileSync(new URL(file, root));
        // Ignore line endings in text files, so Windows checkouts give the same hash.
        const text = /\.(html|css|js|json|svg|txt)$/.test(file);
        hash.update(file).update(text ? data.toString("utf8").replaceAll("\r\n", "\n") : data);
    }
    return hash.digest("hex").slice(0, 10);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const url = new URL("sw.js", root);
    const version = expectedVersion();
    writeFileSync(url, readFileSync(url, "utf8").replace(VERSION, `const VERSION = '${version}';`));
    console.log(`sw.js: ${version}`);
}
