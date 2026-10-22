// Article bodies by slug (metadata lives in ../articles.ts).

import type { ComponentType } from 'react';
import ColdStart from './cold-start';
import EgressSecrets from './egress-secrets';
import Inference from './inference-zero-retention';
import Pricing from './pricing';
import SnapshotFork from './snapshot-fork';
import Volumes from './volumes';

export const BODIES: Record<string, ComponentType> = {
  volumes: Volumes,
  pricing: Pricing,
  'cold-start': ColdStart,
  'snapshot-fork': SnapshotFork,
  'inference-zero-retention': Inference,
  'egress-secrets': EgressSecrets,
};
