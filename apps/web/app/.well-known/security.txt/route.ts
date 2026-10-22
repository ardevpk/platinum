import { securityTxt } from '@/lib/security-txt';

export const dynamic = 'force-static';

const HEADERS = {
  'content-type': 'text/plain; charset=utf-8',
  // Immutable for a day; the Expires inside is a year out and only changes on
  // a deploy, so a longer cache would be fine but hides a contact change.
  'cache-control': 'public, max-age=86400',
};

export function GET() {
  return new Response(securityTxt(), { headers: HEADERS });
}

export function HEAD() {
  return new Response(null, { headers: HEADERS });
}
