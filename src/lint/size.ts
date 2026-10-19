import { type Message, message } from "../i18n/messages.ts";
import { type FieldType, type Model, type ModelCollection, type ModelField } from "../lang/model.ts";

/**
 * How big is a document going to be?
 *
 * This is the question a document modeller actually needs answered, because
 * MongoDB stops at 16MB per document and the usual way to reach that ceiling
 * is an array that only ever grows. Finding out in production is expensive;
 * finding out while drawing the model is free.
 *
 * The numbers are BSON's, and they are estimates by design. The two things a
 * document model does not say are how long a string is and how many elements
 * an array holds, so each has an assumption, and each has an annotation that
 * replaces it: `@length(n)` and `@count(n)`.
 *
 * The assumptions matter more than they look. Measured against a real export,
 * 85% of the strings in it were shorter than the assumed 32 bytes and one was
 * 2474 — an autobiography stored beside a marital status. No single number
 * serves both, which is why the model is allowed to say, and why the fallback
 * stays a fallback.
 *
 * What is deliberately not estimated away: an optional field is counted as if
 * it were there. Nothing in the model says how often one is filled, and the
 * question being answered is whether a document can reach the ceiling, so the
 * estimate leans towards the ceiling rather than away from it.
 */

export const DOCUMENT_LIMIT = 16 * 1024 * 1024;

/** What a string is assumed to hold when `@length` does not say. */
const ASSUMED_STRING = 32;

/** The same, for a blob of bytes. */
const ASSUMED_BINARY = 64;

/** What an array is assumed to hold when `@count` does not say. */
const ASSUMED_COUNT = 10;

/** BSON overhead: 4 bytes of length plus a terminator, per document. */
const DOCUMENT_OVERHEAD = 5;

/** Per element: a type byte, the key, and its terminator. */
const FIELD_OVERHEAD = 2;

/**
 * The fixed width types. `string` and `binary` are not here: what they cost
 * depends on `@length`, so they are worked out per field rather than looked up.
 */
const SCALAR_BYTES: Readonly<Record<string, number>> = {
  int: 4,
  long: 8,
  double: 8,
  decimal: 16,
  bool: 1,
  date: 8,
  timestamp: 8,
  objectId: 12,
  uuid: 16 + 5,
  any: 16,
};

/**
 * A variable length value costs its bytes plus a 4 byte length and a
 * terminator. `@length` is the number of bytes it is expected to hold.
 */
function variableWidth(name: string, length: number | null): number | null {
  if (name === "string") return (length ?? ASSUMED_STRING) + 5;
  if (name === "binary") return (length ?? ASSUMED_BINARY) + 5;
  return null;
}

export interface SizeEstimate {
  readonly bytes: number;
  /** True when any array in the document had no `@count` to go on. */
  readonly assumed: boolean;
}

export function estimateCollection(model: Model, collection: ModelCollection): SizeEstimate {
  let assumed = false;

  /**
   * The collections currently being followed through a reference.
   *
   * A reference costs what the target's key costs, and a key is only ever
   * guessed when there is no `_id` to point at. That guess is the first field,
   * which can be a reference straight back:
   *
   *     users { posts: ref(post)[] }
   *     post  { author: ref(users) }
   *
   * Following that pair costs a stack overflow, which took the editor down as
   * the second collection was typed. A key on the chain already has a size
   * being worked out, so re-entering it means the chain is a cycle, and the
   * honest answer for a key nobody declared is what a key usually is.
   */
  const following = new Set<string>();

  const bytes = DOCUMENT_OVERHEAD + sumFields(collection.fields);
  return { bytes: Math.round(bytes), assumed };

  function sumFields(fields: readonly ModelField[]): number {
    let total = 0;
    for (const field of fields) {
      total += FIELD_OVERHEAD + field.name.length + sizeOf(field.type, field.count, field.length);
    }
    return total;
  }

  /**
   * `count` and `length` are the field's annotations, carried down through the
   * `?` and `[]` wrappers because they are written on the field and spent at
   * the type underneath: `notes: string[] @count(20) @length(200)` is twenty
   * strings of two hundred bytes.
   */
  function sizeOf(type: FieldType, count: number | null, length: number | null): number {
    switch (type.kind) {
      case "optional":
        return sizeOf(type.inner, count, length);

      case "array": {
        if (count === null) assumed = true;
        const elements = count ?? ASSUMED_COUNT;
        const element = sizeOf(type.element, null, length);
        // Each element carries its own index as a key: "0", "1", ... "1234".
        const indexKeys = elements === 0 ? 0 : elements * (String(elements - 1).length + FIELD_OVERHEAD);
        return DOCUMENT_OVERHEAD + elements * element + indexKeys;
      }

      case "embedded":
        return DOCUMENT_OVERHEAD + sumFields(type.fields);

      case "ref": {
        // A reference stores the target's key, so it costs what that key costs.
        const target = model.byName.get(type.target);
        const key = target?.fields.find((f) => f.name === "_id") ?? target?.fields[0];
        if (!key || following.has(type.target)) return SCALAR_BYTES["objectId"]!;

        following.add(type.target);
        const size = sizeOf(key.type, key.count, key.length);
        following.delete(type.target);
        return size;
      }

      case "scalar":
        return variableWidth(type.name, length) ?? SCALAR_BYTES[type.name] ?? 16;
    }
  }
}

/** Every collection's estimate, keyed by name. */
export function estimateAll(model: Model): Map<string, SizeEstimate> {
  return new Map(model.collections.map((c) => [c.name, estimateCollection(model, c)]));
}

/**
 * `1.2 MB`, `840 bytes`. A message rather than a string, because it is read
 * inside a finding and the unit is a word in whatever language that is read in.
 */
export function formatBytes(bytes: number): Message {
  if (bytes < 1024) return message("size.bytes", { amount: bytes });
  if (bytes < 1024 * 1024) return message("size.kilobytes", { amount: (bytes / 1024).toFixed(1) });
  return message("size.megabytes", { amount: (bytes / (1024 * 1024)).toFixed(1) });
}
