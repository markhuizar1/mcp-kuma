import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Static guard: the only place in src/ that may call Socket.IO's emit is the body of emitRead in
 * src/kuma/client.ts. Anything else that emits, in any file, fails this test and must go through review.
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const CLIENT = resolve(SRC, 'kuma', 'client.ts');
const EMIT_CALL = /\.emit(?:WithAck)?\s*\(/g;

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return listSourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** Line numbers (1-based) of every emit call in a file. */
function emitLines(text: string): number[] {
  const lines = text.split(/\r?\n/);
  const found: number[] = [];
  lines.forEach((line, index) => {
    EMIT_CALL.lastIndex = 0;
    if (EMIT_CALL.test(line)) found.push(index + 1);
  });
  return found;
}

/** Line range of the emitRead method: from its declaration to the first line that closes it (two-space indent). */
function emitReadRange(text: string): { start: number; end: number } {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {2}emitRead\(/.test(line));
  if (start < 0) throw new Error('emitRead not found in client.ts');
  const close = lines.findIndex((line, index) => index > start && line === '  }');
  return { start: start + 1, end: close + 1 };
}

describe('read-only static guard', () => {
  it('has exactly one emit call in src/, inside emitRead of client.ts', () => {
    const files = listSourceFiles(SRC);
    const occurrences: { file: string; line: number }[] = [];
    for (const file of files) {
      for (const line of emitLines(readFileSync(file, 'utf8'))) {
        occurrences.push({ file: relative(SRC, file), line });
      }
    }

    expect(occurrences).toHaveLength(1);
    expect(occurrences[0].file).toBe(relative(SRC, CLIENT));

    const range = emitReadRange(readFileSync(CLIENT, 'utf8'));
    expect(occurrences[0].line).toBeGreaterThanOrEqual(range.start);
    expect(occurrences[0].line).toBeLessThanOrEqual(range.end);
  });

  it('detects an emit added outside emitRead (the guard itself works)', () => {
    const planted = "export function leak(socket: { emit(e: string): void }) {\n  socket.emit('pauseMonitor');\n}\n";
    expect(emitLines(planted)).toEqual([2]);
    const withAck = 'await socket.emitWithAck("deleteMonitor", 1);';
    expect(emitLines(withAck)).toEqual([1]);
  });
});
