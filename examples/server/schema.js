// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { checkSchema } from '@sakuzu/tsuzuri-client';

/**
 * A file of JSON in place of what is below, with the schema of the documents of a product
 * (`schema`) and what the server writes first into a new one (`firstOperations`)
 */
const file = process.env.DOCUMENT_FILE;
const given = file
  ? JSON.parse(readFileSync(file, 'utf8'))
  : {
      schema: {
        name: 'example.board',
        version: '1.0',
        kinds: {
          note: { parents: ['$root'], fields: { text: { type: 'string' } } },
        },
      },
    };

/** The schema of the documents, the same for the server and the clients */
export const schema = checkSchema(given.schema);

/** The operations of the first batch of a new document (none: the first batch is of a client) */
export const firstOperations = given.firstOperations ?? [];
