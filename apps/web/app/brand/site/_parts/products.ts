// What the homepage concept sells, in one place: the three products, their
// lights (one colour each, as on /brand), the mega-menu entries, the
// picker's summary, and the inference lineup. Model facts come from
// apps/api/src/inferenceModels.ts and docs/inference.md on main.

import type { GenId } from '../../_kit/gen';

export type ProductId = 'sandboxes' | 'volumes' | 'inference';

export type Product = {
  id: ProductId;
  ix: string;
  name: string;
  light: string;
  lightName: string;
  line: string;
  menu: { label: string; note: string; href: string }[];
  pick: { title: string; points: string[]; code: string[]; file: string; g: GenId; seed: number };
};

export const PRODUCTS: Product[] = [
  {
    id: 'sandboxes', ix: '01', name: 'Sandboxes', light: '#8b7bff', lightName: 'Ion Violet',
    line: 'MicroVMs for agents that boot in 400 ms.',
    menu: [
      { label: 'Boot in 400 ms', note: 'A Cloud Hypervisor microVM, its own kernel', href: '#sandboxes' },
      { label: 'Snapshot & fork', note: 'One state, a hundred agents', href: '#swarms' },
      { label: 'Egress & secrets', note: 'Allowlists; secrets bound to one sandbox', href: '#sandboxes' },
    ],
    pick: {
      title: 'A computer per agent.',
      points: ['Its own microVM and kernel, running in 400 ms', 'Stop, resume, snapshot and fork at any time', 'Billed by the second while it runs'],
      code: ['npm install -g @platinum-dev/cli', 'pt init', 'pt sandbox create -t pt-base'],
      file: 'terminal', g: 'rocket', seed: 4,
    },
  },
  {
    id: 'volumes', ix: '02', name: 'Volumes', light: '#3d6bff', lightName: 'Cobalt',
    line: 'One filesystem, mounted into any sandbox.',
    menu: [
      { label: 'Mount anywhere', note: 'Every sandbox sees the same files', href: '#volumes' },
      { label: 'Commit & pull', note: 'Merged per file, last writer wins', href: '#volumes' },
      { label: 'No sandbox needed', note: 'Read and write straight from the API', href: '#volumes' },
    ],
    pick: {
      title: 'Files that outlive the box.',
      points: ['Mount the same volume into any sandbox', 'Commit what changed; pull what others did', 'Copy files in and out with nothing running'],
      code: ['pt vol create data', 'pt sandbox create -t pt-base -v data:/data', 'pt vol log data'],
      file: 'terminal', g: 'contour', seed: 12,
    },
  },
  {
    id: 'inference', ix: '03', name: 'Inference', light: '#4dff9a', lightName: 'Phosphor',
    line: 'Models from China, with zero data retention.',
    menu: [
      { label: 'DeepSeek V4.1 Flash', note: '1M context · $0.30 / $1.20 per 1M', href: '#model-deepseek' },
      { label: 'GLM 5.3 Flash', note: '1M context · $0.15 / $0.50 per 1M', href: '#model-glm' },
      { label: 'Zero data retention', note: 'Never stored, never trained on', href: '#inference' },
    ],
    pick: {
      title: 'Two models, one API.',
      points: ['Point any OpenAI client at Platinum', 'Zero data retention on every request', 'One price per model, at every hour'],
      code: ['client = OpenAI(', '  base_url="https://api.platinum.dev/v1/inference",', '  api_key=os.environ["PLATINUM_API_KEY"])'],
      file: 'agent.py', g: 'globe', seed: 5,
    },
  },
];

export const product = (id: ProductId) => PRODUCTS.find((p) => p.id === id)!;

export type Model = {
  id: string; anchor: string; name: string; maker: string; mono: string;
  context: string; maxOut: string; vision: boolean; efforts: string[];
  price: { input: string; cached: string; output: string };
};

export const MODELS: Model[] = [
  {
    id: 'deepseek-v4.1-flash', anchor: 'model-deepseek', name: 'DeepSeek V4.1 Flash', maker: 'DeepSeek', mono: 'DS',
    context: '1M', maxOut: '65,536', vision: true, efforts: ['none', 'low', 'high', 'max'],
    price: { input: '0.30', cached: '0.006', output: '1.20' },
  },
  {
    id: 'glm-5.3-flash', anchor: 'model-glm', name: 'GLM 5.3 Flash', maker: 'Z.ai', mono: 'Z',
    context: '1M', maxOut: '65,536', vision: true, efforts: ['low', 'high', 'max'],
    price: { input: '0.15', cached: '0.03', output: '0.50' },
  },
];
