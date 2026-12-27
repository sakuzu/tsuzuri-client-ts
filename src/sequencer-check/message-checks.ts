// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** The checks of messages the sequencer does not know or cannot read */

import type { Check } from './run.js';

export const MESSAGE_CHECKS: readonly Check[] = [
  {
    id: 'message.unknownType',
    sections: ['11.1'],
    run: async (t) => {
      const c = await t.connect();
      c.send({ type: 'sequencerCheckUnknown' });
      await t.write(c);
    },
  },
  {
    id: 'message.unreadable',
    sections: ['11.1'],
    run: async (t) => {
      const c = await t.connect();
      c.mayEnd = true;
      c.sendBytes(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
      await t.until(
        () => {
          // It may tell why before it ends the connection, whatever the reason
          for (const m of c.received) if (m.type === 'closing') c.handled.add(m);
          return c.state === 'closed' ? true : undefined;
        },
        'the end of the connection',
        () => 'the connection stayed open',
      );
    },
  },
];
