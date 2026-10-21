// PLATINUM Supply: drop 001. Product copy, prices and specs; the pictures
// live in mockups.tsx and prints.ts.

import type { PrintKey } from './prints';

export type Kind = 'tee' | 'hoodie' | 'cap' | 'notebook' | 'stickers';
export type ViewId = 'back' | 'front' | 'side' | 'print' | 'detail' | 'spread';

export type Product = {
  slug: string;
  name: string;
  price: number;
  kind: Kind;
  colorway: string;
  /** garment base colour for the mockup */
  cotton: string;
  sizes: string[];
  views: { id: ViewId; label: string }[];
  /** the view shown on the store grid */
  hero: ViewId;
  blurb: string;
  description: string[];
  specs: [string, string][];
  figs: string[];
  printFile: { key: PrintKey; scale: number; label: string };
};

const APPAREL = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const ONE = ['One size'];

export const PRODUCTS: Product[] = [
  {
    slug: 'specimen-78-hoodie',
    name: 'Specimen 78 Hoodie',
    price: 110,
    kind: 'hoodie',
    colorway: 'Washed Black',
    cotton: '#2c2c2e',
    sizes: APPAREL,
    views: [{ id: 'back', label: 'Back' }, { id: 'front', label: 'Front' }, { id: 'print', label: 'Print artwork' }, { id: 'detail', label: 'Hood detail' }],
    hero: 'back',
    blurb: 'A research collage of the element we are named after.',
    description: [
      'The back is a lab notebook pasted onto cotton: eleven seeded plates from the Platinum image system, a lifecycle grammar, a host-to-process tree and a few lines of field notes on what a crystal has to do with a fleet.',
      'Up the hood runs the structure factor of a face-centred cubic lattice, the reason platinum packs as tightly as it does. The green patch carries element 78.',
    ],
    specs: [
      ['Body', '480 gsm heavyweight brushed-back fleece'],
      ['Wash', 'Garment-dyed, stone-washed black'],
      ['Print', 'Back + sleeve: DTG on pretreated cotton. Hood: water-based screen, ember red'],
      ['Patch', 'Printed twill, edge-stitched'],
      ['Fit', 'Boxy, dropped shoulder. Size down for regular'],
    ],
    figs: ['fig. 1 Dither, seed 31, cobalt', 'fig. 2 Lattice, seed 7, violet', 'fig. 3–7 Lattice, Streaks, Contour, Circuit, Globe', 'Sleeve: Ridges, Lattice, Globe'],
    printFile: { key: 'hoodie-back', scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
  },
  {
    slug: 'isolation-stack-tee',
    name: 'The Isolation Stack Tee',
    price: 48,
    kind: 'tee',
    colorway: 'Faded Black',
    cotton: '#2a2a2b',
    sizes: APPAREL,
    views: [{ id: 'back', label: 'Back' }, { id: 'front', label: 'Front' }, { id: 'print', label: 'Print artwork' }, { id: 'detail', label: 'Detail' }],
    hero: 'back',
    blurb: 'Eight layers between an agent and the metal.',
    description: [
      'A diagram of everything a sandbox stands on, from the kernel to the human who asked for it. The planet in the middle is a point cloud; its green shell is every sandbox in flight.',
      'Each of the eight layers below is a seeded plate, numbered like figures in a paper.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Print', 'Back: DTG. Front: small mark, screen printed'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    figs: ['Globe, seed 41, phosphor (keyed)', 'fig.1–8 Contour, Lattice, Circuit, Streaks, Boot, Ridges, Dither, Globe'],
    printFile: { key: 'stack-back', scale: 3.6, label: 'Back print, PNG 3600 × 5220' },
  },
  {
    slug: 'lattice-tee',
    name: 'Lattice Tee',
    price: 48,
    kind: 'tee',
    colorway: 'Faded Black',
    cotton: '#29292b',
    sizes: APPAREL,
    views: [{ id: 'back', label: 'Back' }, { id: 'front', label: 'Front' }, { id: 'print', label: 'Print artwork' }, { id: 'detail', label: 'Detail' }],
    hero: 'back',
    blurb: 'Four unit cells on a side. Three of them are running.',
    description: [
      'The crystal of platinum, drawn as a point cloud: corners, face centres and the bonds between them. Three cells are lit violet. In the Platinum image system a lit cell is a running sandbox.',
      'On the chest, the face-centred square: the mark, with its centre atom knocked out.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Print', 'Back: DTG. Chest: screen printed, 1 colour'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    figs: ['FIG. 01 Lattice, seed 78, violet (keyed)'],
    printFile: { key: 'lattice-back', scale: 3.6, label: 'Back print, PNG 3600 × 4680' },
  },
  {
    slug: 'cold-start-tee',
    name: 'Cold Start Tee',
    price: 48,
    kind: 'tee',
    colorway: 'Faded Black',
    cotton: '#2b2b2c',
    sizes: APPAREL,
    views: [{ id: 'back', label: 'Back' }, { id: 'front', label: 'Front' }, { id: 'print', label: 'Print artwork' }, { id: 'detail', label: 'Detail' }],
    hero: 'back',
    blurb: 'A field of cells, booting in waves.',
    description: [
      'The boot plate: every square is a sandbox, every wave a batch of cold starts. The green ones are already running.',
      'Underneath, the number. Set in Michroma, the wordmark face.',
    ],
    specs: [
      ['Body', '260 gsm heavyweight jersey, 100% cotton'],
      ['Wash', 'Pigment-dyed, enzyme-washed'],
      ['Print', 'Back: DTG with phosphor-green spot. Chest: screen printed'],
      ['Fit', 'Oversized, dropped shoulder'],
    ],
    figs: ['FIG. 08 Boot, seed 400, phosphor (keyed)'],
    printFile: { key: 'cold-back', scale: 3.6, label: 'Back print, PNG 3600 × 4500' },
  },
  {
    slug: 'cap',
    name: 'PLATINUM Cap',
    price: 36,
    kind: 'cap',
    colorway: 'Black / Platinum thread',
    cotton: '#1d1d1f',
    sizes: ONE,
    views: [{ id: 'front', label: 'Front' }, { id: 'side', label: 'Side' }, { id: 'detail', label: 'Embroidery' }],
    hero: 'front',
    blurb: 'The wordmark, in thread.',
    description: [
      'An unstructured six-panel cap with the PLATINUM wordmark embroidered across the front in platinum-grey thread, and the face-centred square on the left side.',
    ],
    specs: [
      ['Body', 'Washed cotton twill, unstructured six-panel'],
      ['Embroidery', 'Front: Michroma wordmark, 3D flat stitch. Side: mark'],
      ['Closure', 'Brass-buckle strap, adjustable'],
    ],
    figs: ['Wordmark: Michroma, tracked +160'],
    printFile: { key: 'chest-mark', scale: 6, label: 'Side mark, PNG 2400 × 1200' },
  },
  {
    slug: 'unit-cell-notebook',
    name: 'The Unit Cell — Field Notebook',
    price: 24,
    kind: 'notebook',
    colorway: 'Paper white',
    cotton: '#fafaf8',
    sizes: ONE,
    views: [{ id: 'front', label: 'Cover' }, { id: 'spread', label: 'Inside' }, { id: 'print', label: 'Cover artwork' }],
    hero: 'front',
    blurb: 'For the next thing you draw before you build it.',
    description: [
      'A 160-page A5 notebook with a 5 mm dot grid, set in Instrument Serif. The cover drawing is one unit cell of platinum: eight corner atoms and six face centres.',
    ],
    specs: [
      ['Format', 'A5, 160 pages, lay-flat binding'],
      ['Paper', '100 gsm off-white, 5 mm dot grid'],
      ['Cover', '350 gsm uncoated, one-colour letterpress'],
    ],
    figs: ['Cover: isometric FCC unit cell, hand-set'],
    printFile: { key: 'notebook-cover', scale: 3, label: 'Cover artwork, PNG 3000 × 4200' },
  },
  {
    slug: 'plate-stickers',
    name: 'Plate Stickers',
    price: 12,
    kind: 'stickers',
    colorway: 'Sheet 01',
    cotton: '#f7f7f5',
    sizes: ONE,
    views: [{ id: 'front', label: 'Sheet' }, { id: 'detail', label: 'Detail' }],
    hero: 'front',
    blurb: 'All eight plates, and the mark, for your laptop lid.',
    description: [
      'Twelve kiss-cut vinyl stickers: the eight seeded plates of the Platinum image system, the mark in ink and in paper, the element tile, and the wordmark.',
    ],
    specs: [
      ['Material', 'Matte vinyl, kiss-cut on one sheet'],
      ['Size', '6 × 6 cm plates, 9 × 3 cm wordmark'],
    ],
    figs: ['FIG. 01–08 at their default seeds'],
    printFile: { key: 'sticker-sheet', scale: 3, label: 'Sheet, PNG 3600 × 4800' },
  },
];

export const bySlug = (s: string) => PRODUCTS.find((p) => p.slug === s);

export const usd = (n: number) => `$${n.toFixed(2)}`;
