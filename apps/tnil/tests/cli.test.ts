import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { main } from '../src/cli.ts';
import { AGENT_SKILL_USAGE, CHECK_USAGE, USAGE } from '../src/commands/help.ts';
import type { Io } from '../src/contract.ts';

const VERSION = (JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;

async function run(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = '';
    let stderr = '';
    const io: Io = {
        stdout: { write: (s: string) => { stdout += s; }, isTTY: false },
        stderr: { write: (s: string) => { stderr += s; } },
        env: {},
        cwd: process.cwd(),
    };
    const code = await main(argv, io);
    return { code, stdout, stderr };
}

describe('tnil', () => {
    for (const argv of [['help'], ['--help'], ['-h']]) {
        test(`${argv.join(' ')} prints the usage to stdout and exits 0`, async () => {
            assert.deepEqual(await run(...argv), { code: 0, stdout: USAGE, stderr: '' });
        });
    }

    test('the usage lists the commands and global options', () => {
        for (const s of ['check [directory]', 'agent-skill', 'help [command]', '-h, --help', '-V, --version']) assert.ok(USAGE.includes(s), s);
    });

    test('help check and check --help print the usage of check to stdout', async () => {
        assert.deepEqual(await run('help', 'check'), { code: 0, stdout: CHECK_USAGE, stderr: '' });
        assert.deepEqual(await run('check', '--help'), { code: 0, stdout: CHECK_USAGE, stderr: '' });
        assert.deepEqual(await run('check', '-h'), { code: 0, stdout: CHECK_USAGE, stderr: '' });
    });

    test('the usage of check documents every option of the spec', () => {
        for (const s of ['--top', '--min-score', '--no-preview', '--preview', '--port', '--host', '--json', '--lint', '--lint-findings',
            '--no-llm', '--reference', '--no-reference', '--ai-provider', '--model', '--role-model', '--max-parallel-subagents', '--scope', '--budget-usd',
            '--history-months', '--name', '--out', '--verbose', '--quiet', '--no-color', '--help']) {
            assert.ok(CHECK_USAGE.includes(s), s);
        }
        assert.match(CHECK_USAGE, /simplification/);
    });

    test('help agent-skill and help help', async () => {
        assert.deepEqual(await run('help', 'agent-skill'), { code: 0, stdout: AGENT_SKILL_USAGE, stderr: '' });
        assert.deepEqual(await run('help', 'help'), { code: 0, stdout: USAGE, stderr: '' });
    });

    for (const flag of ['--version', '-V']) {
        test(`${flag} prints the version of package.json`, async () => {
            assert.deepEqual(await run(flag), { code: 0, stdout: `${VERSION}\n`, stderr: '' });
        });
    }

    test('no command prints the usage to stderr and exits 2', async () => {
        assert.deepEqual(await run(), { code: 2, stdout: '', stderr: USAGE });
    });

    test('an unknown command is a usage error with the usage on stderr', async () => {
        const r = await run('frobnicate');
        assert.equal(r.code, 2);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /^tnil: unknown command: frobnicate\n/);
        assert.ok(r.stderr.endsWith(USAGE));
    });

    test('an unknown global option is a usage error', async () => {
        const r = await run('--frobnicate');
        assert.equal(r.code, 2);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /^tnil: unknown option: --frobnicate\n/);
    });

    test('help of an unknown command is a usage error', async () => {
        const r = await run('help', 'frobnicate');
        assert.equal(r.code, 2);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /unknown command: frobnicate/);
    });

    test('extra arguments after --version or help <command> are usage errors', async () => {
        assert.equal((await run('--version', 'x')).code, 2);
        assert.equal((await run('help', 'check', 'x')).code, 2);
    });
});
