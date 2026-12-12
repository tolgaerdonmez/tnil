#!/usr/bin/env node
/**
 * postinstall of the released tnil package: installs the dependencies of the tools tnil runs, each from its own
 * lockfile, so an installed tnil resolves the same versions as a checkout after `npm ci`.
 * depgraph is required; the two agents are only needed for rule checks, the LLM stages and --reference, so their failure
 * is a warning.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
// npm passes its own settings (global, prefix, ...) to lifecycle scripts as npm_* variables; a nested `npm ci`
// must not inherit them, or it would act on the global prefix.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));

function install(app, required) {
    const dir = path.join(root, 'apps', app);
    if (!existsSync(path.join(dir, 'package-lock.json'))) return;
    console.error(`tnil: installing the dependencies of ${app}`);
    const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, env, stdio: ['ignore', 2, 2], shell: process.platform === 'win32' });
    if (r.status === 0) return;
    const message = `tnil: npm ci failed in ${dir}`;
    if (required) {
        console.error(message);
        process.exit(1);
    }
    console.error(`${message}; tnil check works without it, rerun npm ci there for rule checks and the LLM stages`);
}

install('depgraph', true);
install('arch-agent', false);
install('arch-reference-agent', false);
