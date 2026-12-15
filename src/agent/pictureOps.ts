import type { FormatIds } from './sampleFormat';
import type { ResolvedEdit } from '../../contracts/agentinterop/edit-plan-v1.3/conflicts';
import { MAX_IMAGE_BYTES } from '../engine-common';
import { createHash } from 'node:crypto';
import type {
  Command,
  FormattingModel,
  Json,
  Paragraph,
  SectionPageSettings,
  State,
  EditableObjectTarget,
  PictureProperties,
} from '../api';
import type { EditEnvironment, EditBridge } from './edit';
import type { Op, Hit } from './planCompiler';
import { addressKey } from './formOps';
import { imageHeader } from './imageHeader';

type Insert = Extract<Command, { type: 'insertPicture' }>;
type Image = {
  path: string;
  sha256: string;
  bytes: number;
  widthPx: number;
  heightPx: number;
  widthMm: number;
  heightMm: number;
  widthBasis: string;
  description?: string;
};
export type Picture = {
  old?: Record<string, Json>;
  object?: EditableObjectTarget;
  offset: number;
  image?: Image;
  placement?: PictureProperties;
};
type Source = NonNullable<EditBridge['pictures']>;
const mm = 25.4 / 7200;
export function pictureSize(
  widthPx: number,
  heightPx: number,
  section?: SectionPageSettings,
  requested?: number,
  previous?: number,
) {
  const p = section?.pageDef,
    c = section?.columns,
    n = Number(c?.columnCount ?? 1);
  const usable =
    (Number(p?.width) -
      Number(p?.marginLeft) -
      Number(p?.marginRight) -
      Number(p?.marginGutter) -
      (n - 1) * Number(c?.spacing ?? 0)) /
    n;
  const body = Number.isFinite(usable) && usable > 0 && (n === 1 || c?.sameWidth !== false);
  const widthMm = requested ?? previous ?? Math.min((widthPx / 96) * 25.4, body ? usable * mm : 150);
  return {
    widthMm,
    heightMm: (widthMm * heightPx) / widthPx,
    widthBasis:
      requested !== undefined ? 'requested' : previous !== undefined ? 'previous' : body ? 'body' : 'fallback',
  };
}
const textOf = (value: unknown) => (typeof value === 'string' ? value : '');

export function picturePath(raw: string, configDir: string) {
  const path = raw.replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  if (
    Array.from(path).some((c) => c === ':' || c.charCodeAt(0) < 0x20) ||
    path
      .split('/')
      .some((s) => !s || s.startsWith('.') || /[. ]$/.test(s) || s.toLowerCase() === configDir.toLowerCase())
  )
    return;
  if (/\.(png|jpe?g|gif|bmp)$/i.test(path)) return path;
}
async function load(source: Source | undefined, raw: string) {
  const path = source && picturePath(raw, source.configDir());
  if (!path || !source) throw Error('image_path');
  const bytes = await source.read(path, MAX_IMAGE_BYTES);
  const dimensions = imageHeader(bytes, path.split('.').pop()!.toLowerCase());
  if ('reason' in dimensions) throw Error(dimensions.reason);
  return {
    bytes,
    facts: { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, ...dimensions },
  };
}
const unsupported = (reason: string): Hit => ({ blocks: [], targets: [], reason });
export async function pictureHits(
  ops: Op[],
  body: Paragraph[],
  env: EditEnvironment,
  state: State,
  format: FormattingModel,
  find: (op: Op, paras: Paragraph[]) => Hit[],
  signal?: AbortSignal,
) {
  const result = new Map<string, Hit[]>();
  const q = env.api.query;
  const objects = format.objects.filter((o) => o.kind === 'picture');
  const controls = objects.length ? await q.controls(state.path) : [];
  for (const op of ops.filter((o) => o.op.endsWith('_picture'))) {
    if (signal?.aborted) {
      result.set(op.id, []);
      continue;
    }
    let hits: Hit[] = [];
    if (op.op === 'insert_picture') {
      hits = find(op, body);
      if (!hits.length) {
        const tree = await q.tree(state.path);
        const inside = [
          ...tree.tables.flatMap((t) => t.cells.flatMap((c) => c.paragraphs)),
          ...tree.stories.flatMap((s) => (s.kind === 'textBox' ? s.paragraphs : [])),
        ];
        if (find(op, inside).length) hits = [unsupported('picture_in_container')];
      }
    } else {
      const selector = op.picture!;
      const anchors = selector.after
        ? find({ ...op, anchor: selector.after }, body).map((h) => body.indexOf(h.targets[0]))
        : undefined;
      const matches = objects.filter((o) =>
        textOf((o.properties as Record<string, Json>)?.description).includes(selector.description_contains ?? ''),
      );
      const roots = matches
        .filter((o) => !o.address.cellPath?.length)
        .map((o) => ({ o, i: body.findIndex((p) => addressKey(p.address) === addressKey(o.address)) }))
        .filter(
          ({ i }) =>
            i >= 0 && (!anchors || anchors.some((a) => a < i && !body.slice(a + 1, i + 1).some((p) => p.text.trim()))),
        )
        .sort((a, b) => a.i - b.i || a.o.controlIndex - b.o.controlIndex);
      if (!roots.length && matches.some((o) => o.address.cellPath?.length))
        hits = [unsupported('picture_in_container')];
      for (const { o, i } of selector.nth ? roots.slice(selector.nth - 1, selector.nth) : roots.slice(0, 6)) {
        const p = body[i],
          props = o.properties as Record<string, Json>;
        const location = 'S' + (o.address.section + 1) + ' P' + (o.address.paragraph + 1) + ' #' + (o.controlIndex + 1);
        const object = { kind: 'picture' as const, address: o.address, controlIndex: o.controlIndex };
        const siblings = controls.filter((c) => addressKey(c.address) === addressKey(o.address));
        const ctrl = siblings.find((c) => c.controlIndex === o.controlIndex);
        if (!ctrl || !props) {
          hits.push(unsupported('picture_position'));
          continue;
        }
        // RHWP positions include the extended HWP controls preceding the object.
        const units =
          ctrl.pos -
          siblings
            .filter((c) => c.pos < ctrl.pos)
            .reduce((n, c) => n + ([2, 3, 4, 8, 9, 11, 15, 16, 17, 18, 21, 22, 23].includes(c.ctrlCh) ? 8 : 1), 0);
        if (units < 0 || units > p.text.length) {
          hits.push(unsupported('picture_position'));
          continue;
        }
        const offset = Array.from(p.text.slice(0, units)).length;
        const resource = await q
          .objectResource(state.path, object, { expectedRevision: state.revision })
          .catch(() => undefined);
        const header = resource && imageHeader(resource.bytes);
        const old = {
          location,
          widthMm: Number(props.width) * mm,
          heightMm: Number(props.height) * mm,
          description: textOf(props.description),
          ...(header && 'widthPx' in header ? header : { widthPx: 0, heightPx: 0 }),
        };
        hits.push({
          targets: [p],
          blocks: [{ p, location, kind: 'paragraph' }],
          picture: {
            old,
            object,
            offset,
            placement: {
              treatAsChar: props.treatAsChar === true,
              ...(typeof props.horzOffset === 'number' ? { horzOffset: props.horzOffset } : {}),
              ...(typeof props.vertOffset === 'number' ? { vertOffset: props.vertOffset } : {}),
              ...(props.textWrap === 'Square' || props.textWrap === 'TopAndBottom' ? { textWrap: props.textWrap } : {}),
            },
          },
          context: [
            body
              .slice(0, i)
              .reverse()
              .find((b) => b.text.trim())
              ?.text.slice(-180),
            body
              .slice(i + 1)
              .find((b) => b.text.trim())
              ?.text.slice(0, 180),
          ].join(' … '),
        });
      }
    }
    if (op.image && hits.some((h) => !h.reason)) {
      try {
        const { facts } = await load(env.bridge.pictures, op.image);
        for (const hit of hits) {
          if (hit.reason) continue;
          const pic = (hit.picture ??= { offset: 0 });
          const section = format.sections.find((s) => s.section === hit.targets[0].address.section);
          const size = pictureSize(
            facts.widthPx,
            facts.heightPx,
            section,
            op.width_mm,
            pic.old?.widthMm as number | undefined,
          );
          const description = op.description ?? (pic.old?.description as string | undefined);
          if (description && description.length > 256) hit.reason = 'description_too_long';
          else if ([size.widthMm, size.heightMm].some((x) => !(x > 0) || Math.round(x / mm) > 1000000))
            hit.reason = 'image_size_limit';
          else pic.image = { ...facts, ...size, ...(description !== undefined ? { description } : {}) };
        }
      } catch (e) {
        const reason =
          e instanceof Error && e.message.startsWith('image_')
            ? e.message
            : (e as { code?: string }).code === 'FILE_CONFLICT'
              ? 'image_too_large'
              : 'image_unreadable';
        hits = [unsupported(reason)];
      }
    }
    result.set(op.id, hits);
  }
  return result;
}

export class PictureCommands {
  private readonly bindings = new Map<Insert, Image>();
  private readonly changes = new Map<string, Picture>();
  register(op: Op, picture: Picture, p: Paragraph, refs: Map<string, Paragraph>, edits: ResolvedEdit[]) {
    const { id } = op,
      target = addressKey(p.address);
    this.changes.set(id, picture);
    if (picture.object) {
      const pictureKey = target + '#' + picture.object.controlIndex;
      refs.set(pictureKey, p);
      edits.push({
        id,
        target: pictureKey,
        kind: op.op === 'delete_picture' ? 'delete_picture' : 'replace_picture',
      });
    } else edits.push({ id, target, kind: 'insert_picture', paragraphs: [''] });
  }
  existing(commands: Command[]) {
    // Removing later controls first keeps the original indices valid.
    for (const pic of [...this.changes.values()]
      .filter((x) => x.object)
      .sort((a, b) => b.object!.controlIndex - a.object!.controlIndex)) {
      const { section, paragraph } = pic.object!.address;
      this.append(commands, pic, section, paragraph);
    }
  }
  insertions(
    commands: Command[], edits: ResolvedEdit[], target: string, section: number, index: number,
    formats: ReadonlyMap<string, FormatIds>,
  ) {
    let next = index;
    for (const e of edits)
      if (e.target === target && 'paragraphs' in e)
        for (const text of e.paragraphs) {
          commands.push({ type: 'insertParagraph', section, index: ++next, text });
          const format = formats.get(e.id);
          if (format) commands.push({ type: 'applyParagraphFormat', section, index: next, ...format });
          if (e.kind === 'insert_picture') this.append(commands, this.changes.get(e.id)!, section, next);
        }
  }
  checkSize(
    commands: Command[],
    rows: { data: Record<string, Json>; receipt: { afterPicture?: Image; status: string } }[],
  ) {
    const transactionBytes = this.size(commands);
    if (transactionBytes > 16 * 1024 * 1024)
      for (const row of rows)
        if (row.receipt.afterPicture) {
          delete row.data.before;
          delete row.data.after;
          Object.assign(row.data, {
            status: 'too_large',
            reason: 'transaction_bytes',
            transactionBytes,
            length: transactionBytes,
            preview: '',
          });
          row.receipt.status = 'unresolved';
        }
  }
  private append(commands: Command[], picture: Picture, section: number, paragraph: number) {
    const { object, image, offset } = picture;
    if (object) commands.push({ type: 'deleteObject', object });
    if (!image) return;
    const target = { section, paragraph };
    const command: Insert = {
      type: 'insertPicture',
      target,
      offset,
      imageBase64: '',
      extension: image.path.split('.').pop()!.toLowerCase() as Insert['extension'],
      width: Math.max(1, Math.round(image.widthMm / mm)),
      height: Math.max(1, Math.round(image.heightMm / mm)),
      naturalWidthPx: image.widthPx,
      naturalHeightPx: image.heightPx,
      ...(image.description !== undefined ? { description: image.description } : {}),
    };
    commands.push(command);
    this.bindings.set(command, image);
    commands.push({
      type: 'setObjectProperties',
      object: object ?? { kind: 'picture', address: { ...target, kind: 'body' }, controlIndex: 0 },
      properties: picture.placement ?? { treatAsChar: true },
    });
  }
  // Base64 uses four unescaped ASCII bytes for each group of up to three bytes.
  size(commands: Command[]) {
    return (
      Buffer.byteLength(JSON.stringify(commands), 'utf8') +
      [...this.bindings.values()].reduce((n, v) => n + 4 * Math.ceil(v.bytes / 3), 0)
    );
  }
  async bind(commands: Command[], source: Source | undefined, signal?: AbortSignal) {
    const bound: Command[] = [];
    for (const command of commands) {
      if (command.type !== 'insertPicture') {
        bound.push(command);
        continue;
      }
      if (signal?.aborted) throw Error();
      const expected = this.bindings.get(command)!;
      const { bytes, facts } = await load(source, expected.path);
      if (facts.sha256 !== expected.sha256 || facts.bytes !== expected.bytes) throw Error();
      bound.push({ ...command, imageBase64: Buffer.from(bytes).toString('base64') });
    }
    return bound;
  }
}
