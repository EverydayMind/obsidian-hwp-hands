import type { HwpDocument } from '@rhwp/core';
import { HwpHandsError, type Command, type Json, type ParagraphProperties } from './api';
import { integer } from './engine-common';

type Apply = Extract<Command, { type: 'applyParagraphFormat' }>;
type ShapeRun = { startOffset: number; endOffset: number; charShapeId: number };

export function applyParagraphFormat(d: HwpDocument, command: Apply, checked: (raw: string) => Record<string, Json>) {
  const { section, index, styleId, paraShapeId, charShapeId } = command;
  integer(section, 'section', d.getSectionCount() - 1);
  integer(index, 'index', d.getParagraphCount(section) - 1);
  integer(styleId, 'styleId');
  integer(paraShapeId, 'paraShapeId', 0xffff);
  integer(charShapeId, 'charShapeId', 0xffffffff);
  const styles = JSON.parse(d.getStyleList()) as { id: number }[];
  if (!styles.some((s) => s.id === styleId))
    throw new HwpHandsError('INVALID_ARGUMENT', 'styleId is not defined in this document.');

  const length = d.getParagraphLength(section, index);
  const original = d.getTextRange(section, index, 0, length);
  const properties = () => JSON.parse(d.getParaPropertiesAt(section, index)) as ParagraphProperties;
  checked(d.applyStyle(section, index, styleId));
  // RHWP validates shape IDs against its definition tables in each setter.
  // The immutable paragraph shape defines all three list properties.
  checked(d.setParaShapeId(section, index, paraShapeId));
  const expected = properties();
  const result = checked(
    length
      ? d.setCharShapeRuns(
          section,
          index,
          0,
          length,
          JSON.stringify([{ startOffset: 0, endOffset: length, charShapeId }]),
        )
      : d.setCharShapeId(section, index, 0, 0, charShapeId),
  );

  const actual = properties();
  const runs = length ? (JSON.parse(d.getCharShapeRuns(section, index, 0, length)) as ShapeRun[]) : [];
  const matched = length
    ? runs.length === 1 &&
      runs[0].startOffset === 0 &&
      runs[0].endOffset === length &&
      runs[0].charShapeId === charShapeId
    : (JSON.parse(d.getCharPropertiesAt(section, index, 0)) as { charShapeId: number }).charShapeId === charShapeId;
  if (
    !matched ||
    d.getParagraphLength(section, index) !== length ||
    d.getTextRange(section, index, 0, length) !== original ||
    (JSON.parse(d.getStyleAt(section, index)) as { id: number }).id !== styleId ||
    actual.paraShapeId !== paraShapeId ||
    !expected.headType ||
    expected.paraLevel === undefined ||
    expected.numberingId === undefined ||
    actual.headType !== expected.headType ||
    actual.paraLevel !== expected.paraLevel ||
    actual.numberingId !== expected.numberingId
  )
    throw new HwpHandsError(
      'VERIFY_FAILED',
      'Paragraph text or formatting did not match after applying the shape definitions.',
    );
  return result;
}
