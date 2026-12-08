import { PersistenceLane } from '../../PersistenceLane.ts';
import { appendFileSync } from 'node:fs';
const file = process.argv[2];
const lane = new PersistenceLane(value => appendFileSync(file, JSON.stringify(value) + '\n'), error => { throw error; });
await lane.barrier(['admission-incomplete']);
for (let i = 0; i < 32; i++) lane.ordinary(() => ['ordinary-committed', i]);
await lane.flush();
lane.ordinary(() => ['ordinary-before-barrier']);
await lane.barrier(['admission-incomplete', 'ordinary-before-barrier', 'receipt']);
if (process.argv[3] === 'time') {
  lane.ordinary(() => ['time-committed']);
  await new Promise(resolve => setTimeout(resolve, 250));
  await lane.flush();
} else if (process.argv[3] === 'count') {
  for (let i = 0; i < 32; i++) lane.ordinary(() => ['count-committed', i]);
  await lane.flush();
}
lane.ordinary(() => ['unflushed']);
process.send('ready');
setInterval(() => {}, 1000);
