import { baseFieldType, type FieldType, type Model, type ModelCollection, type ModelField } from "../lang/model.ts";
import type { Span } from "../lang/token.ts";
import {
  BODY_GAP,
  BOX_GAP,
  COLUMN_GAP,
  EMBED_INDENT,
  HEADER_HEIGHT,
  LINE_HEIGHT,
  MARGIN,
  KEY_COLUMN,
  MIN_BOX_WIDTH,
  NAME_TYPE_GAP,
  PADDING_X,
  PADDING_Y,
  ROW_ACTION_WIDTH,
  textWidth,
} from "./measure.ts";

/**
 * Layout turns a Model into pure geometry: numbers only, no DOM, no colors.
 * The renderer takes what comes out of here and does nothing but draw it,
 * which is what lets the hard part be tested with plain assertions.
 *
 * There are two problems to solve, and they are solved in this order.
 *
 * 1. How big is a box? A bottom up recursion, the same shape as the field
 *    tree. An embedded document is a box inside a box, so a parent cannot be
 *    measured until its children are.
 *
 * 2. Where does a box go? Not a layout engine. A collection with `@at` is
 *    pinned exactly there. Everything else is placed by longest path
 *    layering: a collection nothing points at goes in the first column, and
 *    every other collection sits one column to the right of the furthest
 *    thing that points at it. That is the same idea as Graphviz ranks, and
 *    it puts `users -> order -> item` left to right the way a person would
 *    draw it.
 *
 * Coordinates: a box's x and y are absolute. Everything inside a box (rows,
 * nested boxes) is relative to that box, so the renderer can emit one
 * translate per box and forget about the parent.
 *
 * The one option is `unnest`, which changes the answer to the first question
 * for arrays of embedded documents: instead of a box inside a box, the array
 * is lifted out to a box of its own beside its parent, and the field it came
 * from keeps a stub row with a line to it. Nothing about the model changes,
 * only where the geometry puts it, which is why this is an argument to layout
 * and not an annotation in the file.
 */

export interface LayoutOptions {
  /**
   * Draw an array of embedded documents as its own box linked to its parent,
   * rather than nested inside it.
   *
   * Only arrays. A fixed record like `personalData` reads better where it is
   * written; an array is the thing that carries the weight, the risk and, past
   * three or four levels, the indentation nobody can follow.
   */
  readonly unnest?: boolean;
}

export interface LayoutRow {
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
  /** The type as written for display, "" when the row is an embedded document. */
  readonly typeLabel: string;
  readonly unique: boolean;
  readonly indexed: boolean;
  /** Relative to the containing box. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Set when the field is an embedded document, positioned relative to the containing box. */
  readonly nested: LayoutBox | null;
}

export interface LayoutBox {
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
  /** Absolute for a collection, relative to the parent for an embedded document. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rows: readonly LayoutRow[];
  /** True when the position came from `@at` rather than from auto placement. */
  readonly pinned: boolean;
  /**
   * Set when this box was lifted out of a parent by `unnest`.
   *
   * It carries the collection the field belongs to and the path to it, because
   * that pair is what every edit operation addresses a field by. A promoted
   * box is still that collection's text: keeping the pair here is what lets it
   * be edited exactly as it could be while it was nested.
   */
  readonly promoted: { readonly owner: string; readonly path: readonly string[] } | null;
  /** The "add field" strip at the bottom, relative to the box. Always reserved. */
  readonly addRow: { readonly y: number; readonly height: number };
}

export interface LayoutEdge {
  /** `ref` is a reference in the model. `embed` is a box that was unnested. */
  readonly kind: "ref" | "embed";
  readonly from: string;
  readonly to: string;
  readonly fieldName: string;
  readonly span: Span;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  /** A collection that references itself, drawn as a loop rather than a line. */
  readonly selfLoop: boolean;
}

export interface Layout {
  readonly boxes: readonly LayoutBox[];
  readonly edges: readonly LayoutEdge[];
  /**
   * Bounds of the drawing, including the margin.
   *
   * The origin is not always zero. `@at` takes whatever coordinates it is
   * given, and dragging a box up or left produces negative ones, so anything
   * that frames the drawing has to start at `minX, minY` rather than assuming
   * the content begins at the top left corner. Assuming it does is how the
   * top of a model ends up cut off a picture.
   */
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

export function layout(model: Model, options: LayoutOptions = {}): Layout {
  const promotions: Promotion[] = [];
  const sized = model.collections.map((collection) =>
    sizeCollection(collection, Boolean(options.unnest), promotions),
  );
  const placed = place(sized, model);
  const lifted = pack(placed, promotions);
  const boxes = [...placed, ...lifted.map((l) => l.box)];
  const byName = new Map(boxes.map((b) => [b.name, b]));

  const edges: LayoutEdge[] = [];
  for (const edge of model.edges) {
    const from = byName.get(edge.from);
    const to = byName.get(edge.to);
    if (!from || !to) continue;
    edges.push(connect(from, to, edge.fieldName, edge.span));
  }
  for (const item of lifted) {
    const parent = byName.get(item.promotion.parent);
    if (parent) edges.push(anchor(parent, item.box, item.promotion));
  }

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const box of boxes) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }

  // An empty model still has to describe some rectangle.
  if (boxes.length === 0) {
    left = 0;
    top = 0;
    right = 0;
    bottom = 0;
  }

  // A drawing laid out automatically starts at MARGIN, so its origin comes
  // out at zero and nothing changes. Only a dragged box moves it.
  const minX = left - MARGIN;
  const minY = top - MARGIN;
  return { boxes, edges, minX, minY, width: right + MARGIN - minX, height: bottom + MARGIN - minY };
}

// --- sizing ---------------------------------------------------------------

interface Sized {
  readonly box: LayoutBox;
  readonly collection: ModelCollection;
}

/**
 * A box that was lifted out of a parent, with where it came from.
 *
 * `anchorY` is measured down from the top of the top level box being sized,
 * not from the row's immediate container, because the line has to be drawn
 * once the parent has been placed and by then the containers in between are
 * just numbers already added up.
 */
interface Promotion {
  readonly box: LayoutBox;
  /** The box the field was written in: a collection, or another promotion. */
  readonly parent: string;
  readonly anchorY: number;
}

/**
 * What the recursion needs to carry down. It exists because sizing a field is
 * no longer a question about that field alone: whether it becomes a box of its
 * own depends on the option, and the box it becomes has to be able to name
 * itself and be edited, which needs the collection it belongs to and the path
 * to it from there.
 */
interface SizeContext {
  readonly unnest: boolean;
  /** The collection all of this text belongs to, however deep it is written. */
  readonly owner: string;
  /** The name of the top level box being sized, which a promotion links back to. */
  readonly parent: string;
  /** The field path from the collection down to the block being sized. */
  readonly path: readonly string[];
  /** How far the block being sized sits below the top of that top level box. */
  readonly originY: number;
  readonly out: Promotion[];
}

function sizeCollection(collection: ModelCollection, unnest: boolean, out: Promotion[]): Sized {
  const context: SizeContext = {
    unnest,
    owner: collection.name,
    parent: collection.name,
    path: [],
    originY: 0,
    out,
  };
  return {
    box: sizeBox(collection.name, collection.nameSpan, collection.span, collection.fields, false, context),
    collection,
  };
}

/**
 * Measure a box and lay its rows out inside it. Children are measured first,
 * because a parent that contains an embedded document is as wide as that
 * document plus the indent.
 */
function sizeBox(
  title: string,
  nameSpan: Span,
  span: Span,
  fields: readonly ModelField[],
  nestedBox: boolean,
  context: SizeContext,
  promoted: { owner: string; path: readonly string[] } | null = null,
): LayoutBox {
  const rows: LayoutRow[] = [];
  let y = HEADER_HEIGHT + BODY_GAP;
  let contentWidth = textWidth(title);

  for (const field of fields) {
    const base = baseFieldType(field.type);
    const fieldPath = [...context.path, field.name];

    // An array of documents, drawn as a box of its own beside this one. The
    // row stays where it is and keeps the field's type, so the shape of the
    // document is still readable here; only the contents moved.
    if (base.kind === "embedded" && context.unnest && isArray(field.type)) {
      const name = [context.owner, ...fieldPath].join(".") + wrappers(field.type);
      const box = sizeBox(name, field.nameSpan, field.span, base.fields, false, {
        ...context,
        parent: name,
        path: fieldPath,
        originY: 0,
      }, { owner: context.owner, path: fieldPath });
      context.out.push({ box, parent: context.parent, anchorY: context.originY + y + LINE_HEIGHT / 2 });

      const typeLabel = `${labelOf(field.type)} \u2192`;
      const width = KEY_COLUMN + textWidth(field.name) + NAME_TYPE_GAP * textWidth(" ") + textWidth(typeLabel) + badgeWidth(field);
      rows.push({
        name: field.name,
        nameSpan: field.nameSpan,
        span: field.span,
        typeLabel,
        unique: field.unique,
        indexed: field.indexed,
        x: PADDING_X + KEY_COLUMN,
        y,
        width,
        height: LINE_HEIGHT,
        nested: null,
      });
      contentWidth = Math.max(contentWidth, width);
      y += LINE_HEIGHT;
      continue;
    }

    if (base.kind === "embedded") {
      // An embedded document is a box drawn under its field name, indented.
      const nested = sizeBox(
        `${field.name}${wrappers(field.type)}`,
        field.nameSpan,
        field.span,
        base.fields,
        true,
        { ...context, path: fieldPath, originY: context.originY + y + PADDING_Y },
      );
      const height = nested.height + PADDING_Y;
      rows.push({
        name: field.name,
        nameSpan: field.nameSpan,
        span: field.span,
        typeLabel: "",
        unique: field.unique,
        indexed: field.indexed,
        x: PADDING_X + EMBED_INDENT,
        y,
        width: nested.width,
        height,
        nested: { ...nested, x: PADDING_X + EMBED_INDENT, y },
      });
      contentWidth = Math.max(contentWidth, EMBED_INDENT + nested.width);
      y += height;
      continue;
    }

    const typeLabel = labelOf(field.type);
    const width =
      KEY_COLUMN + textWidth(field.name) + NAME_TYPE_GAP * textWidth(" ") + textWidth(typeLabel) + badgeWidth(field);
    rows.push({
      name: field.name,
      nameSpan: field.nameSpan,
      span: field.span,
      typeLabel,
      unique: field.unique,
      indexed: field.indexed,
      x: PADDING_X + KEY_COLUMN,
      y,
      width,
      height: LINE_HEIGHT,
      nested: null,
    });
    contentWidth = Math.max(contentWidth, width);
    y += LINE_HEIGHT;
  }

  return {
    name: title,
    nameSpan,
    span,
    x: 0,
    y: 0,
    width: Math.max(nestedBox ? 0 : MIN_BOX_WIDTH, contentWidth + PADDING_X * 2 + ROW_ACTION_WIDTH),
    height: y + LINE_HEIGHT + PADDING_Y,
    rows,
    pinned: false,
    promoted,
    addRow: { y, height: LINE_HEIGHT },
  };
}

function badgeWidth(field: ModelField): number {
  const badges = (field.unique ? 1 : 0) + (field.indexed ? 1 : 0);
  return badges === 0 ? 0 : textWidth("  ") + badges * textWidth("U ");
}

/** True when the type is an array at any level, ignoring the `?` around it. */
function isArray(type: FieldType): boolean {
  if (type.kind === "array") return true;
  if (type.kind === "optional") return isArray(type.inner);
  return false;
}

/** The `?` and `[]` written after a type, innermost first, as they appear in the source. */
function wrappers(type: FieldType): string {
  if (type.kind === "array") return `${wrappers(type.element)}[]`;
  if (type.kind === "optional") return `${wrappers(type.inner)}?`;
  return "";
}

/** How a type reads on a row: `string?`, `ref(order)[]`. Embedded rows have no label. */
export function labelOf(type: FieldType): string {
  const base = baseFieldType(type);
  const suffix = wrappers(type);
  switch (base.kind) {
    case "scalar":
      return base.name + suffix;
    case "ref":
      return `ref(${base.target})${suffix}`;
    case "embedded":
      return `{ }${suffix}`;
  }
}

// --- placement ------------------------------------------------------------

function place(sized: readonly Sized[], model: Model): LayoutBox[] {
  const pinned: LayoutBox[] = [];
  const flowing: Sized[] = [];

  for (const item of sized) {
    const position = item.collection.position;
    if (position) {
      pinned.push({ ...item.box, x: position.x, y: position.y, pinned: true });
    } else {
      flowing.push(item);
    }
  }

  const layers = assignLayers(
    flowing.map((f) => f.collection.name),
    model,
  );

  // Column x is the running width of every layer to the left, so a layer full
  // of wide boxes pushes the next one further right instead of overlapping it.
  const widthOfLayer = new Map<number, number>();
  for (const item of flowing) {
    const layer = layers.get(item.collection.name) ?? 0;
    widthOfLayer.set(layer, Math.max(widthOfLayer.get(layer) ?? 0, item.box.width));
  }

  const xOfLayer = new Map<number, number>();
  let x = MARGIN;
  for (const layer of [...widthOfLayer.keys()].sort((a, b) => a - b)) {
    xOfLayer.set(layer, x);
    x += widthOfLayer.get(layer)! + COLUMN_GAP;
  }

  const nextY = new Map<number, number>();
  const placed: LayoutBox[] = [];
  for (const item of flowing) {
    const layer = layers.get(item.collection.name) ?? 0;
    const y = nextY.get(layer) ?? MARGIN;
    placed.push({ ...item.box, x: xOfLayer.get(layer) ?? MARGIN, y });
    nextY.set(layer, y + item.box.height + BOX_GAP);
  }

  // Declaration order is preserved so the output is stable and a box does not
  // jump around when an unrelated collection is added.
  const order = new Map(sized.map((s, i) => [s.collection.name, i]));
  return [...placed, ...pinned].sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
}

/**
 * Longest path layering. A node with nothing pointing at it is layer 0, and
 * every other node is one past the furthest node that points at it.
 *
 * Cycles are broken by remembering which nodes are currently being visited: a
 * node that is reached again while it is still on the stack contributes
 * nothing, so `a -> b -> a` lays out instead of recursing forever.
 */
function assignLayers(names: readonly string[], model: Model): Map<string, number> {
  const included = new Set(names);
  const predecessors = new Map<string, string[]>(names.map((n) => [n, []]));

  for (const edge of model.edges) {
    if (edge.from === edge.to) continue; // a self reference cannot rank a node
    if (!included.has(edge.from) || !included.has(edge.to)) continue;
    predecessors.get(edge.to)!.push(edge.from);
  }

  const layers = new Map<string, number>();
  const visiting = new Set<string>();

  const layerOf = (name: string): number => {
    const known = layers.get(name);
    if (known !== undefined) return known;
    if (visiting.has(name)) return 0;

    visiting.add(name);
    let layer = 0;
    for (const predecessor of predecessors.get(name) ?? []) {
      layer = Math.max(layer, layerOf(predecessor) + 1);
    }
    visiting.delete(name);

    layers.set(name, layer);
    return layer;
  };

  for (const name of names) layerOf(name);
  return layers;
}

// --- packing the boxes that were lifted out ------------------------------

interface Lifted {
  readonly box: LayoutBox;
  readonly promotion: Promotion;
}

/**
 * Place every box that was lifted out of a parent.
 *
 * These are not part of the reference graph, so layering has nothing to say
 * about them. What they have instead is a parent that is already somewhere,
 * which is a better anchor than a column: a promoted box goes immediately to
 * the right of the box it came from, level with the row it came from, so the
 * eye follows the line without having to search for the other end.
 *
 * Then it is pushed down past anything already there. That is a rough answer
 * rather than a packing algorithm, and it is the right size of answer: the
 * boxes are readable and nothing lands on top of anything, which is all this
 * view is for. Every box remains draggable if a particular model wants a
 * different arrangement.
 *
 * Parents are placed before their children because a child's path is longer
 * than its parent's, so sorting by path length puts every parent first.
 */
function pack(placed: readonly LayoutBox[], promotions: readonly Promotion[]): Lifted[] {
  const order = [...promotions].sort(
    (a, b) => (a.box.promoted?.path.length ?? 0) - (b.box.promoted?.path.length ?? 0),
  );

  const byName = new Map<string, LayoutBox>(placed.map((b) => [b.name, b]));
  const taken: LayoutBox[] = [...placed];
  const lifted: Lifted[] = [];

  for (const promotion of order) {
    const parent = byName.get(promotion.parent);
    if (!parent) continue;

    const x = parent.x + parent.width + COLUMN_GAP;
    let y = parent.y + promotion.anchorY - HEADER_HEIGHT;

    // Each pass drops the box below one thing it overlapped, so a pass that
    // moves nothing means it is clear. The guard is what makes that a loop
    // with an end rather than a hope.
    for (let pass = 0; pass <= taken.length; pass += 1) {
      let moved = false;
      for (const other of taken) {
        if (!overlaps(x, y, promotion.box, other)) continue;
        y = other.y + other.height + BOX_GAP;
        moved = true;
      }
      if (!moved) break;
    }

    const box = { ...promotion.box, x, y };
    byName.set(box.name, box);
    taken.push(box);
    lifted.push({ box, promotion });
  }

  return lifted;
}

function overlaps(x: number, y: number, box: LayoutBox, other: LayoutBox): boolean {
  return (
    x < other.x + other.width + BOX_GAP &&
    other.x < x + box.width + BOX_GAP &&
    y < other.y + other.height + BOX_GAP &&
    other.y < y + box.height + BOX_GAP
  );
}

// --- edges ----------------------------------------------------------------

/**
 * The line from the row a document was lifted out of to the box holding it.
 *
 * It leaves the right side of the parent at the row's own height rather than
 * at the parent's centre, because with several arrays in one collection the
 * lines would otherwise all start at the same point and the drawing would
 * stop saying which box came from which field.
 */
function anchor(parent: LayoutBox, child: LayoutBox, promotion: Promotion): LayoutEdge {
  const x1 = parent.x + parent.width;
  const y1 = parent.y + promotion.anchorY;
  const end = borderPoint(child, { x: x1, y: y1 });
  return {
    kind: "embed",
    from: parent.name,
    to: child.name,
    fieldName: child.promoted?.path.at(-1) ?? child.name,
    span: child.span,
    x1,
    y1,
    x2: end.x,
    y2: end.y,
    selfLoop: false,
  };
}

function connect(from: LayoutBox, to: LayoutBox, fieldName: string, span: Span): LayoutEdge {
  if (from.name === to.name) {
    return {
      kind: "ref",
      from: from.name,
      to: to.name,
      fieldName,
      span,
      x1: from.x + from.width,
      y1: from.y + HEADER_HEIGHT,
      x2: from.x + from.width,
      y2: from.y + Math.min(from.height, HEADER_HEIGHT + LINE_HEIGHT * 2),
      selfLoop: true,
    };
  }

  const fromCenter = centerOf(from);
  const toCenter = centerOf(to);
  const start = borderPoint(from, toCenter);
  const end = borderPoint(to, fromCenter);

  return {
    kind: "ref",
    from: from.name,
    to: to.name,
    fieldName,
    span,
    x1: start.x,
    y1: start.y,
    x2: end.x,
    y2: end.y,
    selfLoop: false,
  };
}

function centerOf(box: LayoutBox): { x: number; y: number } {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Where the line from the box centre towards `target` crosses the box border.
 *
 * Scaling the direction vector so that it just reaches the nearer of the two
 * sides handles all eight directions with no special cases, which is why the
 * edges do not need to know whether the target is left, right, above or below.
 */
function borderPoint(box: LayoutBox, target: { x: number; y: number }): { x: number; y: number } {
  const center = centerOf(box);
  const dx = target.x - center.x;
  const dy = target.y - center.y;
  if (dx === 0 && dy === 0) return center;

  const halfWidth = box.width / 2;
  const halfHeight = box.height / 2;
  const scaleX = dx === 0 ? Infinity : halfWidth / Math.abs(dx);
  const scaleY = dy === 0 ? Infinity : halfHeight / Math.abs(dy);
  const scale = Math.min(scaleX, scaleY);

  return { x: center.x + dx * scale, y: center.y + dy * scale };
}
