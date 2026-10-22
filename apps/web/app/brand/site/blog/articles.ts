// The long-form articles on the log: metadata only. Bodies live in
// ./content/<slug>.tsx and are written from this repo's docs and source
// (docs/volumes.md, billing.md, snapshots.md, networking.md, inference.md,
// LIMITATIONS.md, FEATURES.md; app/_landing/economics.tsx;
// apps/api/src/config.ts and inferenceModels.ts). Drafts, not published.

import type { GenId } from '../../_kit/gen';

export type Product = 'Sandboxes' | 'Volumes' | 'Inference';

export type Article = {
  slug: string;
  title: string;
  dek: string;
  /** short, for the cover's viewfinder */
  cover: string;
  tag: Product | 'Pricing';
  date: string;
  minutes: number;
  gen: GenId;
  seed: number;
  light: string;
  sections: { id: string; title: string }[];
};

const V = '#8b7bff', C = '#3d6bff', P = '#4dff9a', METAL = '#e8e8ec';

export const ARTICLES: Article[] = [
  {
    slug: 'volumes', title: 'Volumes, explained', cover: 'Volumes, explained',
    dek: 'A named, persistent disk any sandbox can mount, with file access from anywhere and every version kept. Create, mount, the two sync modes, the CLI and the limits.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 8, gen: 'lattice', seed: 1268, light: C,
    sections: [
      { id: 'what', title: 'What a volume is' },
      { id: 'create', title: 'Create, open and delete' },
      { id: 'mount', title: 'Mount it into sandboxes' },
      { id: 'modes', title: 'Two ways mounts stay in step' },
      { id: 'files', title: 'Files without a sandbox' },
      { id: 'in-vm', title: 'Commands inside the sandbox' },
      { id: 'limits', title: 'Limits worth knowing' },
      { id: 'fit', title: 'What volumes are for' },
    ],
  },
  {
    slug: 'volumes-under-the-hood', title: 'One volume, hundreds of sandboxes: under the hood', cover: 'Under the hood',
    dek: 'Every mount is a private local disk; the sharing happens in content-addressed storage, commits, one merge per volume and a change log. What it took to fan out, measured on production.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 9, gen: 'circuit', seed: 1653, light: C,
    sections: [
      { id: 'problem', title: 'The problem with sharing a disk' },
      { id: 'layers', title: 'Every mount is its own disk' },
      { id: 'commit', title: 'How a write becomes a version' },
      { id: 'fanout', title: 'How changes reach the other mounts' },
      { id: 'hundreds', title: 'What it took to fan out' },
      { id: 'next', title: 'What is behind a flag' },
      { id: 'limits', title: 'Where it still hurts' },
    ],
  },
  {
    slug: 'volumes-shared-state', title: 'Shared state: always in sync, or commit and pull', cover: 'Shared state',
    dek: 'Two ways to share a volume: always in sync, where every mount sees one state within seconds and a conflict keeps both versions; or commit and pull, with private working copies merged per file. Exactly what each does, with production timings.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 9, gen: 'swarm', seed: 1304, light: C,
    sections: [
      { id: 'question', title: 'The question every shared folder answers' },
      { id: 'drive', title: 'Always in sync (drive mode): every mount, one state' },
      { id: 'drive-conflicts', title: 'Drive mode conflicts: nothing is lost' },
      { id: 'git', title: 'Commit and pull (git mode)' },
      { id: 'readonly', title: 'Read-only mounts' },
      { id: 'guarantees', title: 'What is guaranteed, and what is not' },
      { id: 'choose', title: 'Choosing a mode' },
    ],
  },
  {
    slug: 'volumes-history-branching', title: 'History, tags, restore and branching', cover: 'History and branching',
    dek: 'Every commit is a version of the whole volume. Read the past with at, pin it with a tag, make it current with restore, and branch with an instant fork.',
    tag: 'Volumes', date: 'Oct 22, 2026', minutes: 7, gen: 'contour', seed: 1036, light: C,
    sections: [
      { id: 'versions', title: 'Every commit is a version' },
      { id: 'read-at', title: 'Reading the past' },
      { id: 'tags', title: 'Tags pin a version' },
      { id: 'restore', title: 'Restore, without losing anything' },
      { id: 'fork', title: 'Fork is branching' },
      { id: 'swarms', title: 'Patterns for agent swarms' },
      { id: 'limits', title: 'Limits' },
    ],
  },
  {
    slug: 'pricing', title: 'How Platinum prices compute, and where it can still get better', cover: 'How we price compute',
    dek: 'Per-second rates for vCPU and memory, an hourly rate for disk, nothing for a stopped box’s CPU. The arithmetic, a worked fleet, the comparison, and what we want to fix next.',
    tag: 'Pricing', date: 'Oct 21, 2026', minutes: 9, gen: 'boot', seed: 909, light: METAL,
    sections: [
      { id: 'units', title: 'Three units, one bill' },
      { id: 'states', title: 'What each state costs' },
      { id: 'example', title: 'A worked fleet' },
      { id: 'compare', title: 'Against the other sandbox clouds' },
      { id: 'credits', title: 'Credits, limits and zero balance' },
      { id: 'read', title: 'Reading the bill' },
      { id: 'better', title: 'Where pricing can still improve' },
    ],
  },
  {
    slug: 'cold-start', title: 'Booting a microVM in 400 ms', cover: 'Zero to running',
    dek: 'A sandbox is a Cloud Hypervisor microVM with its own kernel. Here is the path from a create call to a running machine, and why most creates never boot a kernel at all.',
    tag: 'Sandboxes', date: 'Oct 20, 2026', minutes: 8, gen: 'rocket', seed: 400, light: V,
    sections: [
      { id: 'what', title: 'What a sandbox is' },
      { id: 'warm', title: 'The warm path: claim, don’t boot' },
      { id: 'cold', title: 'The cold path' },
      { id: 'stateful', title: 'Templates that start warm' },
      { id: 'measure', title: 'How we measure' },
      { id: 'first', title: 'The first command' },
      { id: 'after', title: 'After the first boot' },
      { id: 'limits', title: 'Where the cliff is' },
    ],
  },
  {
    slug: 'snapshot-fork', title: 'Snapshot & fork: one state into many agents', cover: 'One state, many agents',
    dek: 'Snapshot a sandbox once, then restore, clone or fork it. What each operation keeps, what it drops, and how to fan a prepared machine out to a fleet.',
    tag: 'Sandboxes', date: 'Oct 18, 2026', minutes: 8, gen: 'swarm', seed: 1773, light: V,
    sections: [
      { id: 'snapshot', title: 'A snapshot is a disk at an instant' },
      { id: 'four', title: 'Restore, clone, fork, backup' },
      { id: 'scrub', title: 'Scrub secrets before you share' },
      { id: 'fanout', title: 'Fanning out' },
      { id: 'undo', title: 'Checkpoints as undo' },
      { id: 'eval', title: 'A worked example: an evaluation fleet' },
      { id: 'survives', title: 'What survives what' },
      { id: 'memory', title: 'Memory: what carries over' },
      { id: 'volumes', title: 'Snapshots and volumes' },
    ],
  },
  {
    slug: 'inference-zero-retention', title: 'Inference: models from China, with zero data retention', cover: 'Zero retention',
    dek: 'DeepSeek V4.1 Flash and GLM 5.3 Flash behind one OpenAI-compatible API, next to your sandboxes. One fixed price per model, at every hour, and nothing stored.',
    tag: 'Inference', date: 'Oct 22, 2026', minutes: 8, gen: 'streaks', seed: 1839, light: P,
    sections: [
      { id: 'why', title: 'Why inference, here' },
      { id: 'models', title: 'The two models' },
      { id: 'retention', title: 'Zero data retention' },
      { id: 'price', title: 'One price, every hour' },
      { id: 'use', title: 'Using it' },
      { id: 'stream', title: 'Streaming and tools' },
      { id: 'choose', title: 'Choosing between them' },
      { id: 'usage', title: 'Watching usage' },
      { id: 'inside', title: 'Calling it from inside a sandbox' },
      { id: 'access', title: 'Billing and limits' },
    ],
  },
  { slug:'egress-architecture', title:'How traffic leaves a sandbox', cover:'How egress works', dek:'Three layers between an agent and the internet: an address chain on every packet, a proxy that reads names in the clear, and isolation underneath.', tag:'Sandboxes', date:'Oct 22, 2026', minutes:8, gen:'circuit', seed:1773, light:V, sections:[{id:'path',title:'Three layers'},{id:'chain',title:'The sandbox’s own chain'},{id:'proxy',title:'The proxy, and when it is in the path'},{id:'resolve',title:'Resolve, check, dial'},{id:'allow',title:'Writing an allow-list'},{id:'live',title:'Changing a live policy'},{id:'isolation',title:'Isolation and spoofing'},{id:'blocked',title:'What blocked looks like'}] },
  { slug:'egress-ca-secrets', title:'The per-sandbox CA, and secrets a sandbox spends but never holds', cover:'Spend, never hold', dek:'Why a sandbox gets its own certificate authority, how commands inside trust it, and how a bound credential reaches one exact host.', tag:'Sandboxes', date:'Oct 22, 2026', minutes:8, gen:'lattice', seed:1640, light:V, sections:[{id:'why',title:'Why its own CA'},{id:'trust',title:'How commands trust it'},{id:'per-destination',title:'Terminate only where a credential goes'},{id:'secrets',title:'Spend, never hold'},{id:'lease',title:'Leases'},{id:'rotate',title:'Rotation and revocation'},{id:'echo',title:'When a host echoes it back'},{id:'limits',title:'Failure modes and limits'}] },
  { slug:'egress-recipes', title:'Egress recipes for agent fleets', cover:'Fence the agent', dek:'Keys as bound secrets, install then fence, offline eval fleets, tenant headers, auditing and the way back in.', tag:'Sandboxes', date:'Oct 22, 2026', minutes:7, gen:'swarm', seed:1652, light:V, sections:[{id:'shape',title:'The shape of a fenced agent'},{id:'model-key',title:'The model key as a secret'},{id:'lockdown',title:'Install open, then lock down'},{id:'fleet',title:'One declared credential set'},{id:'offline',title:'An eval fleet with no route out'},{id:'tenant',title:'A header per tenant'},{id:'observe',title:'What it can do, what changed'},{id:'inbound',title:'The way back in'},{id:'limits',title:'Limits'}] },
  {
    slug: 'egress-secrets', title: 'Egress control, and a secret bound to one sandbox', cover: 'Bound secrets',
    dek: 'Every sandbox can reach the internet by default. Here is how to narrow that to a list of hosts, and how a credential reaches exactly one host without ever being readable inside the box.',
    tag: 'Sandboxes', date: 'Oct 19, 2026', minutes: 8, gen: 'circuit', seed: 1640, light: V,
    sections: [
      { id: 'default', title: 'Open by default' },
      { id: 'allow', title: 'Allow only some destinations' },
      { id: 'headers', title: 'Headers, and the per-sandbox CA' },
      { id: 'secrets', title: 'Secrets bound to one sandbox' },
      { id: 'boundary', title: 'Where the boundary is' },
      { id: 'live', title: 'Changing a live policy' },
      { id: 'preview', title: 'The inbound side: preview URLs' },
    ],
  },
];

export const TAGS = ['Sandboxes', 'Volumes', 'Inference', 'Pricing'] as const;
export const TAG_LIGHT: Record<string, string> = { Sandboxes: V, Volumes: C, Inference: P, Pricing: METAL };

export function article(slug: string) {
  return ARTICLES.find((a) => a.slug === slug);
}
