/**
 * tnil: one command over depgraph, the lint aggregator and arch-agent.
 *
 *   tnil check [directory] [options]   analyse a repository and print what to fix first
 *   tnil agent-skill [options]         print or install the SKILL.md for coding agents
 *   tnil help [command]                show usage
 *
 * `main` dispatches and returns the exit code; `bin/tnil.mjs` sets it as the process exit code. The command
 * modules are imported lazily, so `help` and `--version` load no analysis code.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { TnilError, type Io } from './contract.ts';
import { CHECK_USAGE, USAGE, usage } from './commands/help.ts';

export function version(): string {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
    return pkg.version;
}

/** A yes/no question on the terminal (stdin and stderr): y or yes is yes, anything else no. */
function terminalConfirm(question: string): Promise<boolean> {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        rl.question(`${question} [y/N] `, (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
    });
}

function processIo(): Io {
    const io: Io = { stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() };
    if (process.stdin.isTTY && process.stderr.isTTY) io.confirm = terminalConfirm;
    return io;
}

export async function main(argv: string[], io: Io = processIo()): Promise<number> {
    const [command, ...rest] = argv;
    const usageError = (message: string, text: string): number => {
        io.stderr.write(`tnil: ${message}\n\n${text}`);
        return 2;
    };

    try {
        switch (command) {
            case undefined:
                io.stderr.write(USAGE);
                return 2;
            case '-h':
            case '--help':
                if (rest.length > 0) return usageError(`unexpected argument after ${command}: ${rest[0]}`, USAGE);
                io.stdout.write(USAGE);
                return 0;
            case '-V':
            case '--version':
                if (rest.length > 0) return usageError(`unexpected argument after ${command}: ${rest[0]}`, USAGE);
                io.stdout.write(`${version()}\n`);
                return 0;
            case 'help': {
                if (rest.length > 1) return usageError(`help takes at most one command, got: ${rest.join(' ')}`, USAGE);
                const text = usage(rest[0]);
                if (text === undefined) return usageError(`unknown command: ${rest[0]}`, USAGE);
                io.stdout.write(text);
                return 0;
            }
            case 'check': {
                const { check, isHelpRequest } = await import('./commands/check.ts');
                if (isHelpRequest(rest)) {
                    io.stdout.write(CHECK_USAGE);
                    return 0;
                }
                const [pipeline, recommend, render, preview] = await Promise.all([
                    import('./analysis/pipeline.ts'),
                    import('./analysis/recommend.ts'),
                    import('./analysis/render.ts'),
                    import('./preview.ts'),
                ]);
                return await check(rest, io, {
                    runAnalysis: pipeline.runAnalysis,
                    select: recommend.select,
                    buildReport: render.buildReport,
                    renderText: render.renderText,
                    renderJson: render.renderJson,
                    startPreview: preview.startPreview,
                });
            }
            case 'agent-skill': {
                const { agentSkill } = await import('./commands/agent-skill.ts');
                return await agentSkill(rest, io);
            }
            default:
                return usageError(command.startsWith('-') ? `unknown option: ${command}` : `unknown command: ${command}`, USAGE);
        }
    } catch (e) {
        if (e instanceof TnilError) {
            io.stderr.write(`tnil: ${e.message}\n`);
            return e.exitCode;
        }
        io.stderr.write(`tnil: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
        return 1;
    }
}

// `tsx src/cli.ts ...` (npm run tnil): run directly rather than through bin/tnil.mjs.
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
    process.exitCode = await main(process.argv.slice(2));
}
