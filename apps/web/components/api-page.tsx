'use client';

import { createOpenAPIPage } from 'fumadocs-openapi/ui';

// The interactive reference page (schema tables, code samples, and the live
// "send request" playground). Client component by design — playground state
// (auth, params, responses) lives in the browser.
export const OpenAPIPage = createOpenAPIPage();
