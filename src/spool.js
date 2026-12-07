// The spool: status readings the tap could not deliver, one JSON per line, in the data folder.
import fs from 'node:fs';
import { ensureHome, file } from './paths.js';

export function spoolReading(reading) {
  ensureHome();
  fs.appendFileSync(file('spool.jsonl'), JSON.stringify(reading) + '\n', { mode: 0o600 });
}

/**
 * Moves the spool aside and hands its readings to `sink`. The rename makes this safe when the tap and
 * the server drain at the same time: only one of them gets the file. Returns the readings handed over.
 */
export async function drainSpool(sink) {
  const spool = file('spool.jsonl');
  const taken = `${spool}.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(spool, taken);
  } catch {
    return 0;
  }
  const readings = [];
  for (const line of fs.readFileSync(taken, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      readings.push(JSON.parse(line));
    } catch {
      /* a line cut short by a crash */
    }
  }
  try {
    await sink(readings);
    fs.rmSync(taken, { force: true });
    return readings.length;
  } catch (e) {
    // Put them back for next time.
    fs.appendFileSync(spool, readings.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
    fs.rmSync(taken, { force: true });
    throw e;
  }
}
