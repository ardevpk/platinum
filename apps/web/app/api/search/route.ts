// Built-in Orama search (self-hosted, free — no external service). Indexes the
// merged guides + API-reference tree from lib/source. Powers the sidebar search
// box; without this route the box renders but returns nothing.
import { source } from '@/lib/source';
import { createFromSource } from 'fumadocs-core/search/server';

export const { GET } = createFromSource(source);
