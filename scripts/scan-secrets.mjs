// Pre-commit secret scan: flags common API-key shapes in tracked source.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SKIP = new Set(["node_modules", "target", "gen", ".git", "dist"]);
const PATTERNS = [
  /sk-[a-zA-Z0-9_-]{20,}/,
  /ghp_[a-zA-Z0-9]{30,}/,
  /github_pat_[a-zA-Z0-9_]{30,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /xox[baprs]-[a-zA-Z0-9-]{10,}/,
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(rs|ts|tsx|js|mjs|json|md|toml|yml|yaml|html|css)$/.test(name))
      out.push(p);
  }
  return out;
}

let hits = 0;
for (const file of walk(ROOT)) {
  const text = readFileSync(file, "utf8");
  for (const re of PATTERNS) {
    const m = text.match(re);
    if (m) {
      console.log(`SECRET? ${relative(ROOT, file)}: ${m[0].slice(0, 12)}…`);
      hits++;
    }
  }
}
console.log(hits === 0 ? "clean: no secret-like strings found" : `${hits} hit(s)`);
process.exit(hits === 0 ? 0 : 1);
