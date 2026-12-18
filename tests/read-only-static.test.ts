import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Static guard over src/. The only code allowed to talk to Socket.IO's write path is the body of
 * emitRead in src/kuma/client.ts, and the only file allowed to open a socket is that same client.
 * Anything else that matches a rule below fails this test and must go through review.
 *
 * Express responses (`res.send`) are not Socket.IO writes: the send rule ignores a receiver named `res`,
 * so the HTTP layer can use Express normally while `socket.send` stays forbidden.
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const CLIENT_REL = 'kuma/client.ts';

type Placement =
  /** Only inside the emitRead method of the client. */
  | 'emitRead'
  /** Anywhere in the client module (the connection setup lives there). */
  | 'client'
  /** Not allowed anywhere in src/. */
  | 'nowhere';

interface Rule {
  name: string;
  pattern: RegExp;
  placement: Placement;
  /** Lines matching this are ignored outside client.ts only (Express responses in the HTTP layer). */
  outsideClientExempt?: RegExp;
}

const RULES: Rule[] = [
  { name: 'emit', pattern: /\.emit(?:WithAck)?\s*\(/, placement: 'emitRead' },
  { name: 'timeout', pattern: /\.timeout\s*\(/, placement: 'emitRead' },
  { name: 'send', pattern: /\.send\s*\(/, placement: 'emitRead', outsideClientExempt: /\bres\b.*\.send\s*\(/ },
  { name: 'volatile', pattern: /\.volatile\b/, placement: 'emitRead' },
  { name: 'compress', pattern: /\.compress\s*\(/, placement: 'emitRead' },
  { name: 'io', pattern: /(?<![\w.$])io\s*\(/, placement: 'client' },
  { name: 'socket.io-client', pattern: /socket\.io-client/, placement: 'client' },
];

interface Range {
  start: number;
  end: number;
}

interface Finding {
  file: string;
  line: number;
  rule: string;
  allowed: boolean;
}

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return listSourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** Line range (1-based, inclusive) of the emitRead method: from its declaration to the line closing it. */
function emitReadRange(text: string): Range {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {2}emitRead\(/.test(line));
  if (start < 0) throw new Error('emitRead not found in client.ts');
  const close = lines.findIndex((line, index) => index > start && line === '  }');
  return { start: start + 1, end: close + 1 };
}

/** Every rule hit in one file, marked allowed or not according to where it sits. */
function findingsIn(file: string, text: string, emitRead: Range | null): Finding[] {
  const lines = text.split(/\r?\n/);
  const findings: Finding[] = [];
  for (const rule of RULES) {
    lines.forEach((line, index) => {
      if (!rule.pattern.test(line)) return;
      const lineNo = index + 1;
      const inClient = file === CLIENT_REL;
      if (!inClient && rule.outsideClientExempt?.test(line)) return;
      const inEmitRead = inClient && emitRead !== null && lineNo >= emitRead.start && lineNo <= emitRead.end;
      const allowed =
        rule.placement === 'emitRead' ? inEmitRead : rule.placement === 'client' ? inClient : false;
      findings.push({ file, line: lineNo, rule: rule.name, allowed });
    });
  }
  return findings;
}

function violationsIn(file: string, text: string, emitRead: Range | null = null): string[] {
  return findingsIn(file, text, emitRead)
    .filter((finding) => !finding.allowed)
    .map((finding) => finding.rule);
}

function srcFindings(): Finding[] {
  const clientText = readFileSync(resolve(SRC, CLIENT_REL), 'utf8');
  const range = emitReadRange(clientText);
  return listSourceFiles(SRC).flatMap((path) => {
    const rel = relative(SRC, path).split('\\').join('/');
    return findingsIn(rel, readFileSync(path, 'utf8'), range);
  });
}

describe('read-only static guard', () => {
  it('src/ has exactly one emit call, inside emitRead of client.ts', () => {
    const emits = srcFindings().filter((finding) => finding.rule === 'emit');

    expect(emits).toHaveLength(1);
    expect(emits[0].file).toBe(CLIENT_REL);
    expect(emits[0].allowed).toBe(true);
  });

  it('src/ has no socket write call (emit, send, volatile, compress, timeout) outside emitRead', () => {
    const violations = srcFindings()
      .filter((finding) => !finding.allowed)
      .map((finding) => `${finding.file}:${finding.line} ${finding.rule}`);

    expect(violations).toEqual([]);
  });

  it('src/ opens Socket.IO connections and imports socket.io-client only in client.ts', () => {
    const outsideClient = srcFindings().filter(
      (finding) => (finding.rule === 'io' || finding.rule === 'socket.io-client') && finding.file !== CLIENT_REL,
    );

    expect(outsideClient).toEqual([]);
  });

  it('flags a timeout call outside emitRead, even inside client.ts', () => {
    const text = 'export class X {\n  fire() {\n    socket.timeout(500).emit("pauseMonitor", 1);\n  }\n}\n';
    expect(violationsIn(CLIENT_REL, text, { start: 10, end: 20 })).toEqual(['emit', 'timeout']);
  });

  it('allows the emitRead line itself', () => {
    const text = '  emitRead(event) {\n    socket.timeout(10).emit(event, cb);\n  }\n';
    expect(violationsIn(CLIENT_REL, text, { start: 1, end: 3 })).toEqual([]);
  });

  it('detects planted writes outside emitRead (the guard itself works)', () => {
    expect(violationsIn('tools/leak.ts', "socket.emit('pauseMonitor');")).toEqual(['emit']);
    expect(violationsIn('tools/leak.ts', 'await socket.emitWithAck("deleteMonitor", 1);')).toEqual(['emit']);
    expect(violationsIn('tools/leak.ts', "socket.send('editMonitor', {});")).toEqual(['send']);
    expect(violationsIn('tools/leak.ts', "socket.volatile.emit('add', {});")).toEqual(['emit', 'volatile']);
    expect(violationsIn('tools/leak.ts', "socket.compress(false).emit('x');")).toEqual(['emit', 'compress']);
    expect(violationsIn('tools/leak.ts', "client.send('x');")).toEqual(['send']);
  });

  it('allows Express responses (res.send) outside the client', () => {
    expect(violationsIn('http-server.ts', "res.status(401).send('Unauthorized');")).toEqual([]);
    expect(violationsIn('http-server.ts', 'res.json({ ok: true });')).toEqual([]);
  });

  it('still refuses res.send inside client.ts outside emitRead', () => {
    const text = 'export class X {\n  fire() {\n    res.send("x");\n  }\n}\n';
    expect(violationsIn(CLIENT_REL, text, { start: 10, end: 20 })).toEqual(['send']);
  });

  it('detects a Socket.IO client created or imported outside client.ts', () => {
    expect(violationsIn('tools/leak.ts', "import { io } from 'socket.io-client';\nconst s = io(url);")).toEqual([
      'io',
      'socket.io-client',
    ]);
  });
});
