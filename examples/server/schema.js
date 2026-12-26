// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { checkSchema } from '@sakuzu/tsuzuri-client';

/** The schema of the documents, the same for the server and the clients */
export const schema = checkSchema({
  name: 'example.board',
  version: '1.0',
  kinds: {
    note: { parents: ['$root'], fields: { text: { type: 'string' } } },
  },
});
