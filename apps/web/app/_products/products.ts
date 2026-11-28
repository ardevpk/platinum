// The five product pages (/sandboxes, /volumes, /runners, /inference, /browsers): one record each, rendered by
// product-page.tsx in the landing's split layout. The left pane's animated stage (product-stage.tsx) and the
// right pane's "How it works" list read the same `steps`, so hovering a step on the right plays it on the left.
//
// Copy rules are BRAND.md's: one fact per sentence, every number with a unit and a place, only the numbers in
// BRAND.md section 5. Examples come from the product docs or the Runners setup screen.

import type { SnippetLang } from '../_landing/highlight';
import type { OgProduct } from '@/lib/og-copy';

export type ProductSlug = OgProduct['slug'];

export type Step = {
  /** Short label shared by the walkthrough and the step list. */
  label: string;
  /** One line under the stage while the step plays. */
  caption: string;
  /** The longer line in the right pane's step list. */
  detail: string;
  /** How long the stage holds this step, ms. */
  ms: number;
};

export type Stat = { value: string; what: string; where: string; method: string };
export type Feature = { title: string; body: string };

export type Product = {
  slug: ProductSlug;
  name: string;
  headline: string;
  lede: string;
  code: { lang: SnippetLang; label: string; text: string };
  steps: Step[];
  stats: Stat[];
  features: Feature[];
  docs: string;
  docsLabel: string;
  measurementHeading: string;
  featuresHeading: string;
};

export const PRODUCT_PAGES: Record<ProductSlug, Product> = {
  sandboxes: {
    slug: 'sandboxes',
    name: 'Sandboxes',
    headline: 'A sandbox for each agent.',
    lede: 'Run each agent in a microVM with its own kernel, disk and network. Stop it, start it again or fork it from the same state.',
    code: {
      lang: 'bash',
      label: 'CLI',
      text: [
        'npm install -g @platinum-dev/cli',
        'pt init',
        'pt sandbox create -t pt-base',
      ].join('\n'),
    },
    steps: [
      { label: 'Create', ms: 3250, caption: 'The template supplies the starting disk.', detail: 'Create a sandbox from a template. Build a template from a Docker image if you need your own tools.' },
      { label: 'Run', ms: 3400, caption: 'Code runs inside the microVM and writes to its disk.', detail: 'Run untrusted code inside its own kernel. Stream the output back.' },
      { label: 'Stop', ms: 3100, caption: 'Compute stops. The files stay on disk.', detail: 'Stop it when the agent waits. Compute billing ends. The disk stays.' },
      { label: 'Start', ms: 3100, caption: 'The sandbox starts again with the same files.', detail: 'Start the sandbox again. Your files and installs are where you left them.' },
      { label: 'Fork', ms: 3650, caption: 'Both copies start from the same state. Each can change independently.', detail: 'Fork a running sandbox. Each copy continues from the same state.' },
    ],
    stats: [
      { value: '0.6 s', what: 'Create to running', where: 'Production p50, 42 creates', method: 'Median time from sandbox creation to running across the production general fleet. The sample excluded the warm pool.' },
      { value: '<300 ms', what: 'Start a stopped sandbox', where: 'Load lane p50, 10 cycles', method: 'Median client timing for starting a stopped sandbox on the load lane.' },
    ],
    features: [
      { title: 'Any Docker image', body: 'Build a template from an image, then create sandboxes from it.' },
      { title: 'Snapshots', body: 'Take a point-in-time disk snapshot. Restore or clone from it.' },
      { title: 'Ports and previews', body: 'Expose a port and share the URL.' },
      { title: 'Per-second billing', body: 'Pay for compute while it runs. Persistent storage is billed separately.' },
    ],
    docs: '/docs/sandboxes',
    docsLabel: 'Read the sandbox docs',
    measurementHeading: 'Sandbox timings',
    featuresHeading: 'Sandbox controls',
  },

  volumes: {
    slug: 'volumes',
    name: 'Volumes',
    headline: 'Keep the disk. Replace the sandbox.',
    lede: 'Keep files on a versioned disk that outlives the sandbox. Mount it in another sandbox or restore an earlier commit.',
    code: {
      lang: 'bash',
      label: 'CLI',
      text: [
        'pt vol log data',
        'pt vol tag data before-migration',
        'pt vol restore data before-migration',
      ].join('\n'),
    },
    steps: [
      { label: 'Write', ms: 3250, caption: 'The sandbox writes to its mounted volume.', detail: 'Mount a volume into a sandbox and write to it like a local disk.' },
      { label: 'Commit', ms: 3100, caption: 'A commit saves this version in object storage.', detail: 'Commit the mount. The version is stored apart from any host.' },
      { label: 'Host lost', ms: 3250, caption: 'The host goes offline. The committed version stays available.', detail: 'The committed version stays available when the sandbox’s host goes offline.' },
      { label: 'Remount', ms: 3100, caption: 'A replacement sandbox mounts the saved version.', detail: 'Mount the same volume in a replacement sandbox.' },
      { label: 'Roll back', ms: 3500, caption: 'Restoring an older version creates a new commit and keeps the history.', detail: 'Restore a commit or a tag. History is kept; the restore is a new commit.' },
    ],
    stats: [
      { value: '9.6 s', what: 'npm install on a volume', where: 'Bench host, 12.6 s on local ext4', method: 'The same npm install workload took 9.6 s on a Platinum volume and 12.6 s on local ext4.' },
      { value: '3 of 3 blocks', what: 'Acknowledged fsync blocks restored', where: 'CI host loss replay test', method: 'The CI recovery test simulated host loss and restored every block acknowledged by fsync.' },
    ],
    features: [
      { title: 'Two types', body: 'sharedfs: one live file system for every mount. block: a copy per mount, shared through commits.' },
      { title: 'Tags and forks', body: 'Tag a commit. Fork a new volume from any commit.' },
      { title: 'Files without a sandbox', body: 'Copy files in and out from the CLI or the API.' },
      { title: 'Read-only mounts', body: 'Mount models or datasets read-only into many sandboxes.' },
    ],
    docs: '/docs/volumes',
    docsLabel: 'Read the volume docs',
    measurementHeading: 'Volume benchmarks',
    featuresHeading: 'Work with volumes',
  },

  runners: {
    slug: 'runners',
    name: 'Runners',
    headline: 'Your GitHub Actions on Platinum.',
    lede: 'Change the runner label in your workflow. Each job gets a fresh microVM that Platinum deletes when the job ends.',
    code: {
      lang: 'yaml',
      label: '.github/workflows/ci.yml',
      text: [
        'runs-on: platinum-2vcpu-ubuntu-2404',
      ].join('\n'),
    },
    steps: [
      { label: 'Push', ms: 2950, caption: 'A push queues the workflow job.', detail: 'Push as usual. GitHub queues the jobs that ask for a platinum label.' },
      { label: 'Dispatch', ms: 2950, caption: 'A fresh runner picks up the job.', detail: 'The runner label sets the size and architecture. Platinum starts a fresh microVM for the job.' },
      { label: 'Run', ms: 3500, caption: 'The runner executes the steps in ci.yml.', detail: 'The runner executes your workflow steps with GitHub’s runner toolchain.' },
      { label: 'Pass', ms: 2950, caption: 'GitHub receives the job result and logs.', detail: 'Check the job result and logs in GitHub Actions.' },
      { label: 'Clean up', ms: 2950, caption: 'The runner is deleted after the job.', detail: 'The microVM is deleted when the job ends. Nothing carries over.' },
    ],
    stats: [
      { value: '73% less', what: 'Price per CI minute at 2 vCPU', where: 'Published runner rates', method: 'The comparison uses the published per-minute list rates for a 2 vCPU runner.' },
    ],
    features: [
      { title: 'One line to switch', body: 'Change runs-on: and keep the rest of the workflow.' },
      { title: 'Fresh per job', body: 'A clean microVM for every job. No state leaks between runs.' },
      { title: 'x64 and arm64', body: 'Use the runner label to pick the Ubuntu image and architecture.' },
      { title: 'Same credits', body: 'Runner minutes come out of the same balance as sandboxes.' },
    ],
    docs: '/dashboard#runners',
    docsLabel: 'Open Runners',
    measurementHeading: 'Runner pricing',
    featuresHeading: 'Runner capabilities',
  },

  inference: {
    slug: 'inference',
    name: 'Inference',
    headline: 'Open models, one endpoint.',
    lede: 'Point your OpenAI client at Platinum to run open models. Pay per token from your existing Platinum credits.',
    code: {
      lang: 'python',
      label: 'Python',
      text: [
        'import os',
        'from openai import OpenAI',
        '',
        'client = OpenAI(',
        '    base_url="https://api.platinum.dev/v1/inference",',
        '    api_key=os.environ["PLATINUM_API_KEY"],',
        ')',
        '',
        'completion = client.chat.completions.create(',
        '    model="deepseek-v4.1-flash",',
        '    messages=[{"role": "user", "content": "What is 2 + 2? Answer with the number only."}],',
        ')',
      ].join('\n'),
    },
    steps: [
      { label: 'Prompt', ms: 3100, caption: 'The client sends a prompt to the model.', detail: 'Point any OpenAI client at the base URL with a key that has the inference scope.' },
      { label: 'First token', ms: 3100, caption: 'The first token arrives while the response is still open.', detail: 'With streaming on, the client can read the first chunk as soon as it arrives.' },
      { label: 'Stream', ms: 3500, caption: 'The client reads each new piece of the answer as it arrives.', detail: 'Function calling on every model. Image input and reasoning_effort where the model lists them.' },
      { label: 'Bill', ms: 3250, caption: 'The completed response includes usage.cost.', detail: 'Every response carries usage.cost. Billed per token from the same credits.' },
    ],
    stats: [
      { value: '174 ms', what: 'First token for Qwen 3.8 27B', where: 'Development median, 10 requests', method: 'Median streamed time to first token for Qwen 3.8 27B through the Development API. The client ran in Belgrade.' },
    ],
    features: [
      { title: 'OpenAI-compatible', body: 'Change the base URL and the key. Keep your client.' },
      { title: 'Zero data retention', body: 'Prompts and outputs are never stored or used for training.' },
      { title: 'One price per model', body: 'Listed in GET /v1/inference/models and on every response.' },
      { title: 'One bill', body: 'Tokens come out of the same credits as sandboxes and volumes.' },
    ],
    docs: '/docs/inference',
    docsLabel: 'Read the inference docs',
    measurementHeading: 'Time to first token',
    featuresHeading: 'Inference capabilities',
  },

  browsers: {
    slug: 'browsers',
    name: 'Browsers',
    headline: 'A browser that stays signed in.',
    lede: 'Drive headless Chromium over CDP with Playwright. Pause between runs and come back to the same browser profile.',
    code: {
      lang: 'bash',
      label: 'CLI',
      text: [
        'pt browser create --name checkout-bot --idle-timeout 15',
      ].join('\n'),
    },
    steps: [
      { label: 'Create', ms: 3100, caption: 'Chromium starts with a new browser context.', detail: 'Create a browser. It returns a private CDP URL when it is ready.' },
      { label: 'Sign in', ms: 3250, caption: 'The profile saves the signed-in session to disk.', detail: 'Sign in once. The profile keeps cookies, including httpOnly ones, and localStorage.' },
      { label: 'Pause', ms: 3100, caption: 'The connection closes. The profile stays on disk.', detail: 'Pause between runs. Every CDP connection closes; the profile on disk is kept.' },
      { label: 'Resume', ms: 3100, caption: 'The browser resumes with a fresh CDP URL.', detail: 'Resume the browser and connect to the fresh CDP URL.' },
      { label: 'Reconnect', ms: 3400, caption: 'The client reconnects to the same signed-in session.', detail: 'Reuse the first context and the session is already there.' },
    ],
    stats: [
      { value: '839 ms', what: 'Resume to CDP ready', where: 'Self-hosted bench median, 4 runs', method: 'Median time from the resume request until CDP answered on a two-host self-hosted stack.' },
    ],
    features: [
      { title: 'Saved profiles', body: 'Save a login under a name. Start later browsers already signed in.' },
      { title: 'Playwright storageState', body: 'Upload a storageState file, or download one.' },
      { title: 'Rotating CDP URLs', body: 'Mint a URL with a TTL. --rotate invalidates every earlier one.' },
      { title: 'Restarts itself', body: 'A Chromium that exits restarts within seconds. The profile is kept.' },
    ],
    docs: '/docs/browsers',
    docsLabel: 'Read the browser docs',
    measurementHeading: 'Browser resume timing',
    featuresHeading: 'Browser controls',
  },
};
