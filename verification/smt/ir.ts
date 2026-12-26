/**
 * Normalized Constraint IR for openEHR Archetypes & Operational Templates.
 *
 * Pure TypeScript, zero WASM dependency. Extracted by {@link extractConstraintIr}
 * from parsed AOM2 `OPERATIONAL_TEMPLATE` or `ARCHETYPE` trees and consumed by
 * the SMT-LIB2 emitter, design-time checks, instance materializer, and
 * subsumption checker.
 */

import type { RuleStatement } from "../../validation/expression_ast.ts";

export type AssumptionKind =
  | "bounded-multiplicity"
  | "terminology-open"
  | "terminology-non-required"
  | "regex-overapproximated"
  | "rule-unsupported"
  | "rule-unresolved-path"
  | "bmm-invariant-skipped"
  | "real-vs-float64"
  | "safe-json-int-bounds"
  | "ucum-uninterpreted"
  | "temporal-approximate"
  | "max-depth-truncated"
  | "tuple-unsupported-cell";

export interface IrAssumption {
  kind: AssumptionKind;
  path: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface IrInterval<T = number | string> {
  lower?: T;
  upper?: T;
  lowerIncluded: boolean;
  upperIncluded: boolean;
  lowerUnbounded: boolean;
  upperUnbounded: boolean;
}

export interface IrMultiplicity {
  min: number;
  max?: number;
  unbounded: boolean;
}

export type IrPrimitiveConstraint =
  | {
    kind: "integer";
    list?: number[];
    range?: IrInterval<number>;
    assumedValue?: number;
  }
  | {
    kind: "real";
    list?: number[];
    range?: IrInterval<number>;
    assumedValue?: number;
  }
  | {
    kind: "boolean";
    trueValid: boolean;
    falseValid: boolean;
    assumedValue?: boolean;
  }
  | {
    kind: "string";
    list?: string[];
    listOpen?: boolean;
    pattern?: string;
    assumedValue?: string;
  }
  | IrTemporalConstraint;

export type IrTemporalKind = "date" | "time" | "date_time" | "duration";

export interface IrTemporalConstraint {
  kind: "temporal";
  temporalKind: IrTemporalKind;
  pattern?: string;
  range?: IrInterval<string>;
  assumedValue?: string;
}

export interface IrTerminologyConstraint {
  terminologyId?: string;
  allowedCodes: string[];
  /** Bound external codes (e.g. `openehr::433` bound from `local::at9000`). */
  boundCodes?: Record<string, string[]>;
  /** True when the constraint is an unexpanded `acNNNN` value set or empty list. */
  isOpen: boolean;
  /** ADL2 constraint_status: 0=required (default), 1=extensible, 2=preferred, 3=example. */
  constraintStatus: number;
  /** Original `acNNNN` or single constraint code if present. */
  rawConstraint?: string;
  assumedCode?: string;
  defaultCode?: string;
}

export interface IrQuantityItem {
  units?: string;
  magnitude?: IrInterval<number>;
  precision?: IrInterval<number>;
}

export interface IrOrdinalItem {
  value?: number;
  symbolCode?: string;
  symbolTerminologyId?: string;
}

export interface IrTupleCellConstraint {
  column: string;
  kind: "string" | "integer" | "real" | "terminology" | "interval" | "any";
  allowedStrings?: string[];
  range?: IrInterval<number>;
  point?: number;
  terminologyId?: string;
  allowedCodes?: string[];
}

export interface IrAttributeTuple {
  columns: string[];
  rows: IrTupleCellConstraint[][];
}

export interface IrRuleAssertion {
  id: string;
  archetypeId: string;
  mountPath: string;
  mountNodeKey: string;
  tag?: string;
  raw: string;
  statement?: RuleStatement;
  parseError?: string;
}

export type IrObjectKind =
  | "complex"
  | "archetype_root"
  | "primitive"
  | "terminology_code"
  | "coded_text"
  | "quantity"
  | "ordinal"
  | "scale"
  | "slot";

export interface IrObjectNode {
  /** Stable unique identifier within this IR (`n0`, `n1`, ...). */
  key: string;
  /** Canonical AOM path from root (e.g. `/data[id2]/events[id3]/data[id4]/items[id5]`). */
  aomPath: string;
  /** Canonical path normalized to at-codes for cross-template alignment (ADL1.4 vs ADL2). */
  normalizedPath: string;
  /** RM JSON path template (e.g. `/data/events[0]/data/items[0]`). */
  rmPath: string;
  /** Parent attribute key, if not root. */
  parentAttrKey?: string;
  /** Owning node key (parent complex object), if not root. */
  parentNodeKey?: string;
  /** Slot index if this node is expanded into multiple bounded instances (always 0..slotCount-1). */
  slotCount: number;
  /** Index among sibling choices / children under the parent attribute. */
  siblingIndex: number;
  /** Object kind. */
  kind: IrObjectKind;
  rmTypeName: string;
  nodeId?: string;
  archetypeRef?: string;
  /** True for OPT 1.4 archetype roots where RM `archetype_node_id` carries `archetype_ref` (#334). */
  useArchetypeRefAsNodeId: boolean;
  /** Term scope for rubric lookup (#334, #338). */
  termScope?: string;
  label?: string;
  occurrences: IrMultiplicity;
  /** True if explicitly prohibited (`occurrences.max === 0`). */
  excluded: boolean;
  /** True if `occurrences.min === 0` and not excluded. */
  optional: boolean;
  /** True if part of a `C_SINGLE_ATTRIBUTE` choice (`children.length > 1`). */
  isChoiceAlternative: boolean;
  primitive?: IrPrimitiveConstraint;
  terminology?: IrTerminologyConstraint;
  quantityList?: IrQuantityItem[];
  quantityAssumed?: { magnitude?: number; units?: string; precision?: number };
  ordinalList?: IrOrdinalItem[];
  attributeTuples?: IrAttributeTuple[];
  /** Fixed string name/value constraint if declared (helps align repeated siblings). */
  fixedNameValue?: string;
  attributes: IrAttributeNode[];
}

export interface IrAttributeNode {
  key: string;
  ownerNodeKey: string;
  rmAttributeName: string;
  aomPath: string;
  normalizedPath: string;
  isMultiple: boolean;
  existence: IrMultiplicity;
  cardinality?: IrMultiplicity;
  excluded: boolean;
  children: IrObjectNode[];
}

export interface ExtractIrOptions {
  /** Maximum bounded instance slots for repeating nodes/containers (default 2). */
  maxMultiplicity?: number;
  /** Maximum AST traversal depth (default 40). */
  maxDepth?: number;
  /** Language code for human labels (defaults to template original language or `"en"`). */
  language?: string;
  /** Include RM/BMM specification constraints in IR (default true). */
  includeRmConstraints?: boolean;
  /** Include archetype BEOM `rules` (default true). */
  includeRules?: boolean;
  /** Optional archetype resolver for parent/component rule inheritance. */
  componentArchetypes?: unknown[];
}

export interface TemplateConstraintIr {
  templateId: string;
  archetypeId: string;
  language: string;
  root: IrObjectNode;
  nodesByKey: Map<string, IrObjectNode>;
  nodesByPath: Map<string, IrObjectNode[]>;
  attrsByKey: Map<string, IrAttributeNode>;
  rules: IrRuleAssertion[];
  assumptions: IrAssumption[];
  /** All optional non-excluded nodes eligible for reachability checks. */
  optionalNodeKeys: string[];
  /** All choice alternatives under multi-child single attributes. */
  choiceNodeKeys: string[];
  /** All explicitly prohibited (0..0) nodes. */
  excludedNodeKeys: string[];
  /** Options used for extraction. */
  options: {
    maxMultiplicity: number;
    maxDepth: number;
    language: string;
    includeRmConstraints: boolean;
    includeRules: boolean;
  };
}
