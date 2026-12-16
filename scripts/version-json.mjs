// Schreibt server/VERSION.json: welcher git-Stand das ist (für die Anzeige im Admin-Bereich).
//   node scripts/version-json.mjs <Programmordner> [--pruefsummen]
// Mit --pruefsummen kommen SHA-256-Prüfsummen aller Dateien dazu. Damit prüft der Admin-Bereich
// ein hochgeladenes Update-Paket auf Vollständigkeit und Beschädigung.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(process.argv[2] || repo);
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

const version = { commit: git('rev-parse', 'HEAD'), datum: git('log', '-1', '--format=%cI'), betreff: git('log', '-1', '--format=%s') };
const target = path.join(dir, 'server', 'VERSION.json');

if (process.argv.includes('--pruefsummen')) {
  const dateien = {};
  const walk = (rel) => {
    const abs = path.join(dir, rel);
    if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs).sort()) walk(rel ? `${rel}/${f}` : f);
    else if (rel !== 'server/VERSION.json') dateien[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  };
  walk('');
  version.dateien = dateien;
}
fs.writeFileSync(target, JSON.stringify(version, null, 2) + '\n');
console.log(`Version ${version.commit.slice(0, 7)} vom ${version.datum.slice(0, 10)} → ${path.relative(process.cwd(), target) || target}`);
