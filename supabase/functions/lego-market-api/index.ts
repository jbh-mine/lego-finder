import { createHandler, createRpc } from './handler.mjs';
import { createOwlHandler, createOwlRpc } from './brickowl-handler.mjs';

// Public non-personal price reads; each collector write authenticates the existing
// dedicated collector digest. Service credentials never leave this function.
const configuration = { url: Deno.env.get('SUPABASE_URL'), serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') };
const brickLink = createHandler({ rpc: createRpc(configuration) });
const brickOwl = createOwlHandler({ rpc: createOwlRpc(configuration) });
Deno.serve(request => new URL(request.url).pathname.includes('/v1/brickowl/') ? brickOwl(request) : brickLink(request));