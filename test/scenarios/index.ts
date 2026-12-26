// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/** Every scenario of the test vectors */

import { scenarios as axes } from './axes.js';
import { scenarios as blocks } from './blocks.js';
import { scenarios as checks } from './checks.js';
import type { Scenario } from './common.js';
import { scenarios as del } from './delete.js';
import { scenarios as dimensions } from './dimensions.js';
import { scenarios as ids } from './ids.js';
import { scenarios as many } from './many.js';
import { scenarios as misc } from './misc.js';
import { scenarios as offline } from './offline.js';
import { scenarios as seen } from './seen.js';
import { scenarios as shapes } from './shapes.js';
import { scenarios as texts } from './texts.js';
import { scenarios as undo } from './undo.js';

export const allScenarios: Scenario[] = [
  ...seen,
  ...checks,
  ...del,
  ...undo,
  ...ids,
  ...blocks,
  ...offline,
  ...shapes,
  ...texts,
  ...misc,
  ...dimensions,
  ...axes,
  ...many,
];
