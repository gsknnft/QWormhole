import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { BatchFramer } from '@gsknnft/qwormhole';

const required = createRequire(import.meta.url)('@gsknnft/qwormhole');
for (const Framer of [BatchFramer, required.BatchFramer]) {
  const framer = new Framer();
  const received = [];
  framer.on('message', b => received.push(b.toString()));
  framer.push(framer.encode(Buffer.from('test')));
  assert.deepEqual(received, ['test']);
  framer.reset();
}
console.log('Node import and require framing passed');
