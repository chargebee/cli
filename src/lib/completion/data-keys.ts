import { getOperation, type MinimalParamInfo } from "@chargebee/code-sample-generator/node";

import { docsOperationIds } from "../../commands/generated/docs-operations.js";
import type { Candidate } from "./types.js";

type ParamMap = Record<string, MinimalParamInfo>;

/** Child params of a node: an object's properties, or the item object's for an array of objects. */
function childrenOf(node: MinimalParamInfo): ParamMap | undefined {
  if (node.t === "obj") return node.p as ParamMap | undefined;
  if (node.t === "arr" && node.i?.t === "obj") return node.i.p as ParamMap | undefined;
  return undefined;
}

function isLeaf(node: MinimalParamInfo): boolean {
  return node.t !== "obj" && node.t !== "arr";
}

/**
 * Request params for a generated operation (`customer create`), offline. Same
 * lookup order as `resolveOperationParams`: the PC2 operation id first, then
 * PC1; keys from both are merged so either catalog version completes.
 */
export function operationParams(resource: string, operation: string): ParamMap | undefined {
  const ids = docsOperationIds[resource]?.[operation];
  if (!ids || (!ids.v1 && !ids.v2)) return undefined;
  const merged: ParamMap = {};
  const lookups: Array<["v2-pcv2" | "v2-pcv1", string]> = [
    ["v2-pcv2", ids.v2 || ids.v1],
    ["v2-pcv1", ids.v1 || ids.v2],
  ];
  for (const [version, id] of lookups) {
    const other = version === "v2-pcv2" ? "v2-pcv1" : "v2-pcv2";
    const params = (getOperation(version, id) ?? getOperation(other, id))?.params as ParamMap | undefined;
    for (const [key, info] of Object.entries(params ?? {})) merged[key] ??= info;
  }
  return Object.keys(merged).length ? merged : undefined;
}

function describe(node: MinimalParamInfo): string {
  const parts: string[] = [];
  if (node.r) parts.push("required");
  if (node.e?.length) {
    const shown = node.e.slice(0, 6).join("|");
    parts.push(node.e.length > 6 ? `${shown}|…` : shown);
  } else if (node.t === "arr") {
    parts.push(node.i?.t === "obj" ? "list of objects" : "list");
  } else if (node.t === "obj") {
    parts.push(node.f ? "filter" : "object");
  } else {
    parts.push({ str: "string", int: "integer", long: "integer", num: "number", bool: "true|false" }[node.t] ?? node.t);
  }
  return parts.join(", ");
}

/**
 * Where a partially typed key points in the schema. `segments` are the
 * completed parts (`subscription_items[item_price_id][` → ["subscription_items",
 * "item_price_id"]); `indexNext` marks Chargebee's field-first array form,
 * where the next part must be an index (`[0]`).
 */
interface KeyState {
  children?: ParamMap;
  node?: MinimalParamInfo;
  indexNext: boolean;
}

function walk(params: ParamMap, segments: string[]): KeyState | null {
  let node: MinimalParamInfo | undefined = params[segments[0]!];
  if (!node) return null;
  let indexNext = false;
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i]!;
    if (indexNext) {
      if (!/^\d+$/.test(segment)) return null;
      indexNext = false;
      continue;
    }
    if (node.t === "arr" && /^\d+$/.test(segment)) {
      node = node.i;
      if (!node) return null;
      continue;
    }
    const children = childrenOf(node);
    const wasArray = node.t === "arr";
    node = children?.[segment];
    if (!node) return null;
    if (wasArray) indexNext = true;
  }
  return { node, children: childrenOf(node), indexNext };
}

/** Enum or boolean values for a complete key (`auto_collection` → on, off). */
function valuesFor(node: MinimalParamInfo | undefined): string[] {
  if (!node) return [];
  if (node.e?.length) return node.e;
  if (node.t === "bool") return ["true", "false"];
  return [];
}

export interface DataCompletion {
  candidates: Candidate[];
  /** True when every candidate is a key prefix (`name=`, `addr[`), so the shell must not add a space. */
  noSpace: boolean;
}

/**
 * Complete one `-d` word. Before `=`: the keys at the current depth, each
 * ending in `=` (a value comes next) or `[` (more key parts). After `=`: enum
 * values, as whole words (`auto_collection=on`).
 */
export function completeDataWord(params: ParamMap, word: string): DataCompletion {
  const eq = word.indexOf("=");
  if (eq !== -1) {
    const key = word.slice(0, eq);
    const segments = /^([^\[\]=]+)((?:\[[^\[\]]+\])*)$/.exec(key);
    if (!segments) return { candidates: [], noSpace: false };
    const parts = [segments[1]!, ...[...segments[2]!.matchAll(/\[([^\[\]]+)\]/g)].map((m) => m[1]!)];
    const state = walk(params, parts);
    const values = state && !state.indexNext ? valuesFor(state.node) : [];
    return { candidates: values.map((value) => ({ value: `${key}=${value}` })), noSpace: false };
  }

  const open = word.lastIndexOf("[");
  if (open === -1) {
    const candidates = Object.entries(params).map(([name, node]) => ({
      value: `${name}${isLeaf(node) ? "=" : "["}`,
      description: describe(node),
    }));
    return { candidates, noSpace: true };
  }

  const base = word.slice(0, open + 1);
  const match = /^([^\[\]=]+)((?:\[[^\[\]]+\])*)\[$/.exec(base);
  if (!match) return { candidates: [], noSpace: false };
  const parts = [match[1]!, ...[...match[2]!.matchAll(/\[([^\[\]]+)\]/g)].map((m) => m[1]!)];
  const state = walk(params, parts);
  if (!state?.node) return { candidates: [], noSpace: false };

  if (state.indexNext) {
    return { candidates: [{ value: `${base}0]=`, description: "index: 0, 1, 2, …" }], noSpace: true };
  }
  if (state.node.t === "arr" && state.node.i?.t !== "obj") {
    return { candidates: [{ value: `${base}0]=`, description: "index: 0, 1, 2, …" }], noSpace: true };
  }
  const fieldFirst = state.node.t === "arr";
  const candidates = Object.entries(state.children ?? {}).map(([name, child]) => ({
    value: `${base}${name}${fieldFirst || !isLeaf(child) ? "][" : "]="}`,
    description: describe(child),
  }));
  return { candidates, noSpace: true };
}
