import { createHash, timingSafeEqual } from 'node:crypto';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpHandler } from 'mcp-handler';
import { z } from 'zod';
import { ConnectorError, getWorkbench, readSettings } from './firebase.mjs';
import { INSTRUCTIONS } from './instructions.mjs';
import { listPlaces } from './places.mjs';
import { inputMessages, linkInputs, momInputs, saveLink, saveMom } from './saves.mjs';
import { fileInputs, saveFile } from './files.mjs';
import { findInputs, findItems, readInputs, readInputMessages, readMom } from './reads.mjs';
import { editInputMessage, editInputs, editMom } from './edits.mjs';
import { areaInputMessage, areaInputs, createArea } from './areas.mjs';

const inputs = z.object({ query: z.string().trim().optional().describe('Client, project or topic words; omit to see all places.') });
const saves = {
  save_mom: { schema: momInputs, save: saveMom, label: 'MoM', description: 'Save notes, a summary, written artifact or chat as a MoM. Call list_places first; propose the title and full area/grouping path, and save only after the owner says yes in chat (tool approval is not a yes). Do not ask again if the owner already named the place and form. Supply markdown; date is yyyy-mm-dd, defaulting to today in Asia/Jakarta. Return the saved link; ask before retrying if the answer was lost.\nWhen saving a text or Markdown artifact, pass artifact with its title and its published link if available so it can be synced later.' },
  save_link: { schema: linkInputs, save: saveLink, label: 'link', description: 'Save an existing http or https web address alongside files. Call list_places first; propose the name and full area/grouping path, and save only after the owner says yes in chat (tool approval is not a yes). Do not ask again if the owner already named the place and form. kind is link, slides, pdf, sheet, image or other; omit to infer it from the address. Return the saved link; ask before retrying if the answer was lost.' },
  save_file: { schema: fileInputs, save: saveFile, label: 'file', description: 'Save a file you made or the owner uploaded. Call list_places first; propose the name and full area/grouping path, and save only after the owner says yes in chat (tool approval is not a yes). Do not ask again if the owner already named the place and form. Include the file extension in name. Supply text (md, html, csv, txt, json, svg) or base64, up to 1 MB decoded, or omit both to get a signed uploadUrl and curl line valid for 15 minutes (one file, up to 4 MB). Run curl in the code sandbox; if it cannot reach the address, use base64 under 1 MB or offer a link instead. Return the saved link; ask before retrying if the answer was lost.' },
};
const reads = {
  find_items: { schema: findInputs, read: findItems, description: 'Find visible, unlocked MoMs, files and links by meeting, client or topic words, area (including its children), inclusive Asia/Jakarta dates and kind. Resolve relative dates from today in Asia/Jakarta to yyyy-mm-dd and say the date used; without a year, use the latest date not in the future. Returns at most 20 matches and stored addresses and notes for files and links, not their contents. One MoM match: read_mom; several: list up to five with title, date and path and ask which, never choose yourself; none: ask for company, area or rough date and search again with fewer words.' },
  read_mom: { schema: readInputs, read: readMom, description: 'Read one visible, unlocked MoM as markdown with numbered sections, or text for an old-format note. Call find_items to identify it first; quote what read_mom returns for exact content and say when summarising instead. Read before editing and show the new text for an append or before → after for a section; wait for the owner\'s yes in chat. Sections marked plain: false contain formatting markdown cannot preserve: offer to append instead of replacing them.' },
};
const digest = value => createHash('sha256').update(value).digest();

function rpcError(code, message, id = null, status = 400) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function createHandler({ env = process.env, getContext = getWorkbench, uploadFetch = globalThis.fetch } = {}) {
  return async function handle(request) {
    const url = new URL(request.url);
    let secret;
    try { secret = decodeURIComponent(url.pathname.match(/^\/api\/mcp\/([^/]+)\/?$/)?.[1] || ''); } catch { secret = ''; }
    const expected = env.MCP_SECRET;
    if (!expected?.trim() || !timingSafeEqual(digest(expected), digest(secret))) {
      return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    if (request.method !== 'POST') {
      const response = rpcError(-32000, 'Use POST to send an MCP request. This server does not keep sessions.', null, 405);
      response.headers.set('Allow', 'POST');
      return response;
    }
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return rpcError(-32000, 'Send the request as application/json.', null, 415);
    }
    let body;
    try { body = await request.clone().json(); } catch {
      return rpcError(-32700, 'The request is not valid JSON. Check its punctuation and try again.');
    }
    const parsed = JSONRPCMessageSchema.safeParse(body);
    if (!parsed.success) return rpcError(-32600, 'Send one JSON-RPC 2.0 message with a method and a valid request ID.');
    const rpc = parsed.data;
    const id = 'id' in rpc ? rpc.id : null;
    if ('method' in rpc && rpc.method === 'tools/call') {
      const name = rpc.params?.name;
      if (typeof name !== 'string') return rpcError(-32602, 'Name one Workbench tool to call.', id);
      const schema = name === 'list_places' ? inputs : Object.hasOwn(saves, name) ? saves[name].schema : Object.hasOwn(reads, name) ? reads[name].schema : name === 'edit_mom' ? editInputs : name === 'create_area' ? areaInputs : null;
      if (schema && !schema.safeParse(rpc.params.arguments === undefined ? {} : rpc.params.arguments).success) {
        return rpcError(-32602, name === 'list_places' ? 'Check list_places inputs: query must be text.' : inputMessages[name] || readInputMessages[name] || (name === 'create_area' ? areaInputMessage : editInputMessage), id);
      }
    }
    try {
      const settings = readSettings(env);
      // Strip the secret and query before the adapter sees any URL it might log.
      url.pathname = '/api/mcp';
      url.search = '';
      const handler = createMcpHandler(server => {
        server.registerTool('list_places', {
          description: 'Find visible Workbench areas with full paths, groupings, and up to three recent MoM titles (none for locked areas). Search client, project or topic words; omit query if nothing matches. Pick MoM, link or file, propose title and full path with a reason, and save only after the owner says yes in chat (a tool approval is not a yes); do not ask again if the owner already named place and form. Never invent a place; make a new sub-area only with create_area when the owner asks or agrees. Return its link after saving; ask before retrying a save whose answer was lost.',
          inputSchema: inputs.shape,
          annotations: { readOnlyHint: true, openWorldHint: false },
        }, async args => {
          try {
            const value = await listPlaces(await getContext(settings), args);
            return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
          } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error instanceof ConnectorError ? error.message : 'Could not read Workbench places. Try again shortly.' }] };
          }
        });
        for (const [name, tool] of Object.entries(saves)) {
          server.registerTool(name, {
            description: tool.description, inputSchema: tool.schema.shape,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          }, async args => {
            try {
              const value = await tool.save({ ...await getContext(settings), origin: url.origin, uploadSecret: expected, uploadFetch }, args);
              return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
            } catch (error) {
              return { isError: true, content: [{ type: 'text', text: error instanceof ConnectorError ? error.message : `Could not confirm the ${tool.label} was saved. Check Workbench before retrying; it may have saved.` }] };
            }
          });
        }
        for (const [name, tool] of Object.entries(reads)) {
          server.registerTool(name, {
            description: tool.description, inputSchema: tool.schema.shape,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          }, async args => {
            try {
              const value = await tool.read({ ...await getContext(settings), origin: url.origin }, args);
              return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
            } catch (error) {
              return { isError: true, content: [{ type: 'text', text: error instanceof ConnectorError ? error.message : 'Could not read Workbench items. Try again shortly.' }] };
            }
          });
        }
        server.registerTool('edit_mom', {
          description: 'Edit one visible, unlocked HTML MoM. Call read_mom first; show the new text for an append or before → after for a section, and edit only after the owner says yes in chat (tool approval is not a yes). Supply its exact edited value as expectEdited (null if never edited). Prefer append; use replace_section only when asked to change existing text, replacing one numbered plain section including its heading. If plain is false, explain its formatting would be lost and offer to append instead. Undo restores the last chat edit only while the MoM is unchanged. After editing, give the link and say undo puts it back. On changed since you read it, read again and show the change again; if the answer was lost, read again and ask before retrying because it may have saved.\nSync with replace_all and the full artifact. Pass artifact when its metadata is new or changed. If changedSinceSync is true, warn that sync replaces those edits and offer to append instead.',
          inputSchema: editInputs.shape,
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        }, async args => {
          try {
            const value = await editMom({ ...await getContext(settings), origin: url.origin }, args);
            return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
          } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error instanceof ConnectorError ? error.message : 'Could not confirm the MoM edit was saved. Check Workbench and read the MoM again before retrying; it may have saved.' }] };
          }
        });
        server.registerTool('create_area', {
          description: 'Create a sub-area under an existing visible area, only when the owner asks for a new sub-area or agrees to one. Call list_places to find the parent; if several areas match its name, ask which. Propose the full new path and create only after the owner says yes in chat (tool approval is not a yes); do not ask again if the owner already named the parent and the name. For deeper levels, create each in turn under the id the last call returned, then save into the new area. A visible sub-area with the same name is returned (created: false) instead of a duplicate; say it already existed, and that it is private if private is true. Give the link; if the answer was lost, call list_places and ask before retrying.',
          inputSchema: areaInputs.shape,
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async args => {
          try {
            const value = await createArea({ ...await getContext(settings), origin: url.origin }, args);
            return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
          } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error instanceof ConnectorError ? error.message : 'Could not confirm the area was created. Call list_places to check before retrying; it may have been created.' }] };
          }
        });
      }, {
        serverInfo: { name: 'Workbench', version: '1.0.0' }, instructions: INSTRUCTIONS,
      }, { basePath: '/api', disableSse: true, sessionIdGenerator: undefined, maxDuration: 60 });
      const forwarded = new Request(url, request);
      // The pinned adapter checks this value case sensitively, unlike HTTP media types.
      forwarded.headers.set('Content-Type', 'application/json');
      const response = await handler(forwarded);
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } catch (error) {
      return rpcError(-32603, error instanceof ConnectorError ? error.message : 'Could not handle the Workbench request. Try again shortly.', id, 500);
    }
  };
}
