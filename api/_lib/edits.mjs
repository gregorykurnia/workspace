import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { ConnectorError } from './firebase.mjs';
import { delta, readInputs, splitSections, visiblePlace } from './reads.mjs';
import { artifactInput, hashContent, markdownToHtml, MAX_CONTENT_BYTES } from './saves.mjs';

export const editInputMessage = 'Check edit_mom inputs: give one MoM id, its exact expectEdited value (null if never edited), and mode append, replace_section, replace_all or undo. Append and replace_section need markdown; replace_section also needs a nonnegative section number. Replace_all needs nonblank markdown. An artifact needs a title of 1–200 characters and its optional URL must start with http:// or https://.';
export const editInputs = z.object({
  id: readInputs.shape.id,
  expectEdited: z.union([z.number(), z.string(), z.null()]),
  mode: z.enum(['append', 'replace_section', 'replace_all', 'undo']),
  section: z.number().int().nonnegative().optional(),
  markdown: z.string().optional(),
  artifact: artifactInput,
}).refine(args => {
  if (args.mode === 'undo') return true;
  if (args.markdown === undefined) return false;
  if (args.mode === 'replace_all') return args.markdown.trim().length > 0;
  return args.mode !== 'replace_section' || args.section !== undefined;
});

export async function editMom({ db, owner, origin }, input, now = Date.now()) {
  const parsed = editInputs.safeParse(input);
  if (!parsed.success) throw new ConnectorError(editInputMessage);
  const args = parsed.data;
  const ref = db.collection('moms').doc(args.id);
  // Keep one backup id across Firestore's transaction retries.
  const backup = db.collection('mom_backups').doc();
  const url = new URL(`/#/mom/${encodeURIComponent(args.id)}`, origin).href;
  return db.runTransaction(async transaction => {
    const get = async (collection, id) => {
      const snapshot = await transaction.get(db.collection(collection).doc(id));
      return snapshot.exists ? { ...snapshot.data(), id: snapshot.id } : null;
    };
    const item = await get('moms', args.id);
    if (!await visiblePlace(get, owner.uid, item, 'mom')) {
      throw new ConnectorError('No MoM with that id.');
    }
    const before = typeof item.content === 'string' ? item.content : '';
    if (delta(before)) throw new ConnectorError('This MoM is in the old format: open it in Workbench once, then try again.');
    const previous = item.edited ?? null;
    if (previous !== args.expectEdited) throw new ConnectorError('This MoM changed since you read it: read it again.');

    let content, syncFields;
    if (args.mode === 'undo') {
      // Equality filters need no extra composite index; normally exactly one
      // backup matches because every chat edit gets a distinct version.
      const matches = await transaction.get(db.collection('mom_backups')
        .where('momId', '==', args.id).where('afterEdited', '==', previous));
      const latest = matches.docs.map(doc => doc.data()).sort((a, b) => b.savedAt - a.savedAt)[0];
      if (!latest || typeof latest.content !== 'string') {
        throw new ConnectorError('Nothing to undo: the MoM changed after the last chat edit.');
      }
      content = latest.content;
      // Only edits that changed sync metadata backed it up. Null marks an absent field.
      if (Object.hasOwn(latest, 'syncedHash')) {
        syncFields = {
          syncedHash: latest.syncedHash ?? FieldValue.delete(),
          artifact: latest.artifact ?? FieldValue.delete(),
        };
      }
    } else if (args.mode === 'replace_all') {
      if (!artifactInput.safeParse(item.artifact).data && !(item.source === 'claude-chat' && args.artifact)) {
        throw new ConnectorError("This MoM wasn't saved from chat: append or replace a section instead.");
      }
      content = markdownToHtml(args.markdown);
      // Markdown that is only scripts, styles or comments would sanitize to nothing and wipe the MoM.
      if (!content.trim()) throw new ConnectorError(editInputMessage);
      syncFields = { syncedHash: hashContent(content), ...(args.artifact && { artifact: args.artifact }) };
    } else if (args.mode === 'append') {
      content = before + markdownToHtml(args.markdown);
    } else {
      const sections = splitSections(before);
      const section = sections[args.section];
      if (!section) throw new ConnectorError('No section with that number: read the MoM again.');
      if (!section.plain) throw new ConnectorError('This section has formatting markdown cannot preserve. Append instead.');
      section.html = markdownToHtml(args.markdown);
      content = sections.map(section => section.html).join('');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
      throw new ConnectorError('MoM content is over 500 KB. Shorten it or save it as a file instead.');
    }
    // Match the editor's version chain, including two edits in one millisecond.
    const edited = Math.max(now, typeof previous === 'number' ? previous + 1 : 0);
    if (!Number.isSafeInteger(edited) || edited === previous) {
      throw new ConnectorError('This MoM has an invalid edit version: open it in Workbench once, then try again.');
    }
    transaction.update(ref, {
      content, edited, editedBy: { uid: owner.uid, name: owner.name },
      prevEdited: typeof previous === 'number' ? previous : FieldValue.delete(),
      ...syncFields,
    });
    transaction.create(backup, {
      momId: args.id, content: before, edited: previous, afterEdited: edited, mode: args.mode, savedAt: now,
      ...(syncFields && { syncedHash: item.syncedHash ?? null, artifact: item.artifact ?? null }),
    });
    return { id: args.id, url, edited, backupId: backup.id };
  });
}
