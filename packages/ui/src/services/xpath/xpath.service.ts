import { IToken } from 'chevrotain';

import { IField, PrimitiveDocument } from '../../models/datamapper/document';
import { IFunctionDefinition } from '../../models/datamapper/mapping';
import { Types } from '../../models/datamapper/types';
import {
  PathExpression,
  PathSegment,
  Predicate,
  PredicateOperator,
  PredicateOperatorSymbol,
  XPathOutputKind,
} from '../../models/datamapper/xpath';
import { DocumentUtilService } from '../document/document-util.service';
import { getPrefixForNamespaceURI } from '../namespace-util';
import { XPATH_2_0_FUNCTIONS } from './2.0/xpath-2.0-functions';
import { XPath2Parser } from './2.0/xpath-2.0-parser';
import { XPathFunctionCatalogService } from './catalog/xpath-function-catalog.service';
import { CstVisitor } from './syntaxtree/xpath-syntaxtree-cst-visitor';
import {
  ComparisonExprNode,
  ExprNode,
  ExprSingleNode,
  FilterExprNode,
  ForBinding,
  ForExprNode,
  FunctionCallNode,
  LiteralNode,
  ParenthesizedExprNode,
  PathExprNode,
  PredicateNode,
  StepExprNode,
  VarRefNode,
  XPathNode,
  XPathNodeType,
} from './syntaxtree/xpath-syntaxtree-model';
import { XPathUtil } from './syntaxtree/xpath-syntaxtree-util';
import { FunctionGroup, ValidatedXPathParseResult, XPathParserResult } from './xpath-model';

/**
 * The catalog return types a function step may still name a field through. `item()` is included because it
 * covers nodes as well as atomic values — `current()`, `current-group()` and `reverse()` are all declared
 * `item()` — and a step that *might* name a field must not be disqualified from naming one.
 */
const NODE_RETURNING_TYPES: ReadonlySet<Types> = new Set([
  Types.Item,
  Types.Node,
  Types.Element,
  Types.DocumentNode,
  Types.AnyType,
]);

/**
 * State held constant across one path resolution, as opposed to the context a particular node is read
 * against, which changes at every step.
 *
 * `ambientContextItemKind` plays the same role on the output-kind side ({@link XPathService.getContextBeforeNode}):
 * a `for` binding's relative `inExpr` depends on where its `for` keyword is written, not on the focus the
 * recursion happened to arrive with, so the fallback for a binding that no path step encloses has to be the
 * context the whole resolution started from. Keeping that separate from the per-node context is what makes
 * localizing a node idempotent — resolve a path twice through different routes and it lands in the same
 * place, rather than accumulating a prefix per route.
 */
interface PathResolutionContext {
  /** The context the whole resolution started from. Set once at the entry point, never reassigned. */
  readonly ambientContextPath?: PathExpression;
  /** The bindings currently on the resolution stack, for cycle detection. Mutated as the recursion descends. */
  readonly visited: Set<ForBinding>;
}

/**
 * What a path names and what it reads — the same distinction {@link XPathService.extractOutputFieldPaths} and
 * {@link XPathService.extractReferencedFieldPaths} were split apart to express.
 *
 * They diverge whenever the final step doesn't name nodes: `/A/($i)` with `$i` ranging over `1 to 3`, or
 * `$i/string(.)`, return atomic values and so identify no field, but both read the fields their earlier steps
 * name. Reporting the prefix as the identity would point a mapping at a field the expression never returns;
 * dropping it entirely would lose a real source dependency.
 */
interface PathOutcome {
  /**
   * The field the path names, when the service can name it. Absent when the expression returns something
   * other than nodes, or when its head is something no field corresponds to — `reverse(…)`,
   * `current-group()`, a literal, a union.
   *
   * This is the answer a `for` binding needs, and the only one it may have: a binding appends its own
   * variable's trailing steps to whatever its input resolved to, so handing it a mere position invents a
   * field the expression never mentions.
   */
  readonly identity?: PathExpression;
  /**
   * Where the path's result sits, when that is not the same as the field it names. A parenthesized group is
   * a step with no node test, so `(/C)/Sub` read under `/Z` leaves its result at `/Z/Sub` while naming
   * `/C/Sub`; an atomic tail leaves it at the element the value was read from while naming nothing.
   *
   * This is the answer a *select* is given, and it is deliberately the one this service has always given:
   * a loop body really does sit where the result sits, and the editor's existing selects are anchored on
   * it. Set only when it differs from `identity`, so a reader that wants the field cannot pick it up by
   * accident — the two are different questions with different names rather than one answer and a flag
   * saying which question it happens to be answering.
   */
  readonly position?: PathExpression;
  /**
   * The field the path reads when it identifies none. Only ever set in place of an absent `identity`, and
   * so not a complete account of what the path reads: `for $i in /X return /A/$i` identifies `/X` through
   * its trailing variable and never reports the `/A` it also evaluates. Widening it to every read would
   * mean resolving each step of every path, which no caller needs today.
   */
  readonly dependency?: PathExpression;
}

/**
 * The collection of logic to parse/unparse XPath expressions.
 * The parse() method parses the XPath string and returns a syntax tree representation.
 * The other methods are used to introspect the parsed syntax tree and convert between
 * XPath expressions and DataMapper mapping model objects.
 */
export class XPathService {
  static readonly parser = new XPath2Parser();

  /**
   * Parses an XPath expression string into a parser result
   * @param xpath XPath expression string to parse
   * @returns parser result with CST, errors, and expression node
   */
  static parse(xpath: string): XPathParserResult {
    const cstResult = XPathService.parser.parseXPath(xpath);
    const exprNode = cstResult.cst ? CstVisitor.visit(cstResult.cst) : undefined;
    return { ...cstResult, exprNode };
  }

  /**
   * Validates an XPath expression and returns validation results
   * @param xpath XPath expression string to validate
   * @returns validation result with errors and warnings
   */
  static validate(xpath: string): ValidatedXPathParseResult {
    if (!xpath) {
      const answer = new ValidatedXPathParseResult();
      answer.warnings.push('Empty Expression');
      return answer;
    }
    const parserResult = XPathService.parse(xpath);
    const validationResult = new ValidatedXPathParseResult(parserResult);
    const exprNode = parserResult.exprNode;
    if (!exprNode) return validationResult;

    try {
      XPathService.extractReferencedFieldPathsFromExprNode(exprNode);
    } catch (error) {
      const errorString =
        'DataMapper internal error: failed to render a mapping line from a valid XPath expression: ' +
        (error instanceof Error ? error.message : String(error));
      validationResult.dataMapperErrors.push(errorString);
    }
    return validationResult;
  }

  /**
   * Checks whether an XPath expression string is a simple path (a single PathExpr with no functions,
   * operators, arithmetic, or predicates on any of its steps) — except a step may carry exactly one
   * `[@key='literal']` predicate, which {@link isJsonKeyPredicate} recognizes as JSON Schema's
   * deterministic field-addressing convention (every `fn:map`/`fn:string`/etc. step generated for a
   * JSON field carries one) rather than an arbitrary, potentially ambiguous filter.
   * @param expression XPath expression string to check
   */
  static isSimplePath(expression: string): boolean {
    if (!expression?.trim()) return false;
    const parsed = XPathService.parse(expression);
    if (parsed.lexErrors.length > 0 || parsed.parseErrors.length > 0 || !parsed.exprNode) return false;
    if (parsed.exprNode.expressions.length !== 1) return false;

    // A union/intersect/except combination parses to a CombineExpr, so this one check also
    // rejects `/a | /b` without having to inspect the raw CST for operator tokens.
    const singleExpr = parsed.exprNode.expressions[0];
    if (singleExpr.type !== XPathNodeType.PathExpr) return false;

    const pathNode = singleExpr as PathExprNode;
    if (pathNode.steps.length === 0) return false;

    return pathNode.steps.every(
      (step) =>
        (!step.axis || step.axis === 'child' || step.axis === 'attribute') &&
        (!step.reverseStep || step.reverseStep.isParentReference) &&
        !XPathService.isWildcardStep(step) &&
        XPathService.hasOnlyAllowedPredicates(step) &&
        XPathService.hasValidFilterExpr(step),
    );
  }

  /**
   * Whether the step tests names with a wildcard: `*`, `@*`, `ns:*` or `*:name`. The parser leaves the local
   * name of such a step empty; a `*` in the name or the prefix is recognized as well.
   */
  static isWildcardStep(step: StepExprNode): boolean {
    if (!step.nodeTest) return false;
    const { prefix, localName } = step.nodeTest;
    return !localName || localName === PathSegment.WILDCARD || prefix === PathSegment.WILDCARD;
  }

  /**
   * A step may carry no predicates, or exactly one `[@key='literal']` JSON key predicate
   * (see {@link isJsonKeyPredicate}); anything else disqualifies {@link isSimplePath}.
   */
  private static hasOnlyAllowedPredicates(step: StepExprNode): boolean {
    if (!step.predicates?.length) return true;
    return step.predicates.length === 1 && XPathService.isJsonKeyPredicate(step.predicates[0]);
  }

  /**
   * A step's filter expression (if any) must have no predicates of its own and must be
   * a bare variable reference or context item (e.g. `$var[...]` or `.[...]`).
   */
  private static hasValidFilterExpr(step: StepExprNode): boolean {
    if (!step.filterExpr) return true;
    if (step.filterExpr.predicates?.length) return false;

    return (
      step.filterExpr.primary.type === XPathNodeType.VarRef ||
      step.filterExpr.primary.type === XPathNodeType.ContextItemExpr
    );
  }

  /**
   * Recognizes a `[@key='literal']` predicate — the shape every JSON Schema field step carries
   * (see `JsonSchemaField`'s constructor), used only to address an `fn:map` entry by key, not to
   * filter among several candidates. Anything else (a non-literal RHS, a non-`key` attribute, a
   * non-equality operator) is treated as a real filter and left to disqualify {@link isSimplePath}.
   */
  private static isJsonKeyPredicate(predicate: PredicateNode): boolean {
    if (predicate.expr.expressions.length !== 1) return false;
    const expr = predicate.expr.expressions[0];
    if (expr.type !== XPathNodeType.ComparisonExpr) return false;
    const comparison = expr as ComparisonExprNode;
    if (comparison.operator !== PredicateOperator.Equal && comparison.operator !== PredicateOperator.Eq) return false;

    const left = comparison.left;
    if (left.type !== XPathNodeType.PathExpr) return false;
    if (left.steps.length !== 1) return false;
    const onlyStep = left.steps[0];
    if (!onlyStep.isAttribute || onlyStep.predicates.length > 0) return false;
    if (onlyStep.nodeTest?.localName !== 'key' || onlyStep.nodeTest.prefix) return false;

    return (
      comparison.right?.type === XPathNodeType.Literal && (comparison.right as LiteralNode).literalType === 'string'
    );
  }

  /**
   * Whether the result of `expression` writes attributes, children, both, or nothing into the element that
   * receives it, which decides where an `xsl:copy-of` of it may go (XTDE0410: attributes must precede children).
   * Only the parts that become the result are looked at ({@link XPathUtil.getResultExpressions}), and each path is
   * judged by its last step, so `Item[@type = 'a']` and `string(@id)` write children while `@*`, `attribute::*`
   * and `@node()` write attributes, and so do namespace nodes (`namespace::*`), which XTDE0410 also requires
   * before any child. Anything that isn't a path writes children, including an operator that turns a path into
   * atomic values (`-@a`, `@a cast as xs:string`, `@a instance of attribute()`, `@a to 7`). A lex or parse
   * error gives `CHILDREN`.
   *
   * Known gaps, which only a hand-edited expression reaches, all reading as `CHILDREN`:
   * - variables and function calls, whose result can't be known statically;
   * - an `attribute()` or `namespace-node()` kind test without an axis, because the syntax tree drops kind tests;
   * - `ancestor-or-self::` / `descendant-or-self::` applied to an attribute step.
   * @param expression - the XPath expression, typically an `xsl:copy-of` `select`
   * @param getContextItemKind - the kind of the context item `.`, for example through an enclosing
   * `xsl:for-each`; without it, `.` is treated as writing children
   */
  static getOutputKind(expression: string, getContextItemKind?: () => XPathOutputKind): XPathOutputKind {
    const parsed = XPathService.parse(expression);
    if (parsed.lexErrors.length > 0 || parsed.parseErrors.length > 0 || !parsed.exprNode) {
      return XPathOutputKind.CHILDREN;
    }
    const ambientContextItemKind = getContextItemKind ?? (() => XPathOutputKind.CHILDREN);
    return XPathService.getResultsOutputKind(parsed.exprNode, getContextItemKind, ambientContextItemKind);
  }

  /**
   * Combines the kinds of the parts that together make up one result, such as the operands of a union or the
   * children of an `xsl:if`. Empty parts are ignored, so a result with no other part is `EMPTY`. Any
   * `ATTRIBUTES_AND_CHILDREN`, or `ATTRIBUTES` together with `CHILDREN`, gives `ATTRIBUTES_AND_CHILDREN`.
   * Otherwise the single remaining kind wins.
   * @param kinds - the kinds of the parts, in any order
   */
  static combineOutputKinds(kinds: XPathOutputKind[]): XPathOutputKind {
    let hasAttributes = false;
    let hasChildren = false;
    for (const kind of kinds) {
      if (kind === XPathOutputKind.ATTRIBUTES_AND_CHILDREN) return XPathOutputKind.ATTRIBUTES_AND_CHILDREN;
      if (kind === XPathOutputKind.ATTRIBUTES) hasAttributes = true;
      if (kind === XPathOutputKind.CHILDREN) hasChildren = true;
    }
    if (hasAttributes && hasChildren) return XPathOutputKind.ATTRIBUTES_AND_CHILDREN;
    if (hasAttributes) return XPathOutputKind.ATTRIBUTES;
    if (hasChildren) return XPathOutputKind.CHILDREN;
    return XPathOutputKind.EMPTY;
  }

  private static getResultsOutputKind(
    node: ExprNode | ExprSingleNode,
    getContextItemKind?: () => XPathOutputKind,
    ambientContextItemKind?: () => XPathOutputKind,
  ): XPathOutputKind {
    const kinds: XPathOutputKind[] = [];
    for (const result of XPathUtil.getResultExpressions(node)) {
      kinds.push(XPathService.getResultOutputKind(result, getContextItemKind, ambientContextItemKind));
    }
    return XPathService.combineOutputKinds(kinds);
  }

  private static getResultOutputKind(
    result: ExprSingleNode,
    getContextItemKind?: () => XPathOutputKind,
    ambientContextItemKind?: () => XPathOutputKind,
  ): XPathOutputKind {
    if (result.type === XPathNodeType.ParenthesizedExpr && !result.expr) return XPathOutputKind.EMPTY;
    if (result.type !== XPathNodeType.PathExpr) return XPathOutputKind.CHILDREN;
    if (result.steps.length === 0) return XPathOutputKind.CHILDREN;
    return XPathService.getStepOutputKind(result, result.steps.length - 1, getContextItemKind, ambientContextItemKind);
  }

  /**
   * `getContextItemKind` is the kind immediately preceding `path.steps[index]`, overwritten on every
   * recursive descent (e.g. to the kind preceding a parenthesized step, once its own content is entered).
   * `ambientContextItemKind` is the opposite: the kind at the very top of the whole expression, forwarded
   * unchanged through every call. A range variable's `for $x in EXPR` is resolved with
   * {@link getContextBeforeNode}, which recomputes the kind at `EXPR`'s own lexical position from scratch;
   * passing it the live (overwritten) `getContextItemKind` instead would leak whatever step a sibling or
   * nested `for` happened to be entered through onto an unrelated outer binding.
   */
  private static getStepOutputKind(
    path: PathExprNode,
    index: number,
    getContextItemKind?: () => XPathOutputKind,
    ambientContextItemKind?: () => XPathOutputKind,
  ): XPathOutputKind {
    const step = path.steps[index];
    if (step.reverseStep) return XPathOutputKind.CHILDREN;
    if (step.isAttribute || step.axis === 'namespace') return XPathOutputKind.ATTRIBUTES;
    if (XPathService.isSelfStep(step)) {
      return XPathService.getPrecedingStepKind(path, index, getContextItemKind, ambientContextItemKind);
    }
    const primary = step.filterExpr?.primary;
    if (primary?.type === XPathNodeType.VarRef) {
      const binding = XPathService.resolveRangeVariableBinding(primary);
      if (binding) {
        const owningForExpr = binding.variable.parent as ForExprNode;
        const bindingContext = XPathService.getContextBeforeNode(owningForExpr, ambientContextItemKind);
        return XPathService.getResultsOutputKind(binding.inExpr, bindingContext, ambientContextItemKind);
      }
    }
    if (primary?.type !== XPathNodeType.ParenthesizedExpr) return XPathOutputKind.CHILDREN;
    if (!primary.expr) return XPathOutputKind.EMPTY;
    const getPrecedingKind = () =>
      XPathService.getPrecedingStepKind(path, index, getContextItemKind, ambientContextItemKind);
    return XPathService.getResultsOutputKind(primary.expr, getPrecedingKind, ambientContextItemKind);
  }

  private static getPrecedingStepKind(
    path: PathExprNode,
    index: number,
    getContextItemKind?: () => XPathOutputKind,
    ambientContextItemKind?: () => XPathOutputKind,
  ): XPathOutputKind {
    if (index > 0) return XPathService.getStepOutputKind(path, index - 1, getContextItemKind, ambientContextItemKind);
    if (path.isAbsolute || !getContextItemKind) return XPathOutputKind.CHILDREN;
    return getContextItemKind();
  }

  /**
   * The output kind immediately preceding `node`'s own lexical position, recomputed from `node.parent` rather
   * than from whatever `getContextItemKind` the caller's recursion happens to be carrying. Used to resolve a
   * `for` binding's own `.`, which depends on where the binding's `for` keyword is written, not on where the
   * variable happens to be referenced. Walks up through everything that doesn't change the context item
   * (`for`/`if`/predicates/parentheses/the `Expr` wrapper) until it either finds the step the walk started
   * inside — the kind right before that step — or runs out of ancestors, in which case the context item is
   * whatever it was at the top of the whole expression.
   */
  private static getContextBeforeNode(
    node: XPathNode,
    ambientContextItemKind?: () => XPathOutputKind,
  ): () => XPathOutputKind {
    let current = node;
    while (current.parent) {
      const parent = current.parent;
      if (parent.type === XPathNodeType.FilterExpr) {
        const stepNode = parent.parent as StepExprNode;
        const pathNode = stepNode.parent as PathExprNode;
        const index = pathNode.steps.indexOf(stepNode);
        return () =>
          XPathService.getPrecedingStepKind(
            pathNode,
            index,
            XPathService.getContextBeforeNode(pathNode, ambientContextItemKind),
            ambientContextItemKind,
          );
      }
      current = parent;
    }
    return ambientContextItemKind ?? (() => XPathOutputKind.CHILDREN);
  }

  private static isSelfStep(step: StepExprNode): boolean {
    return step.axis === 'self' || step.filterExpr?.primary.type === XPathNodeType.ContextItemExpr;
  }

  /**
   * Gets all XPath function definitions grouped by function category
   * @returns record of function definitions organized by function group
   */
  static getXPathFunctionDefinitions(): Partial<Record<FunctionGroup, IFunctionDefinition[]>> {
    return XPathFunctionCatalogService.getCatalog() ?? XPATH_2_0_FUNCTIONS;
  }

  /**
   * Extracts PathExpression objects representing all source field paths referenced in the XPath expression.
   * This is used to find all the source fields referred from the expression so that the mapping
   * lines in the DataMapper UI could be drawn and stale dependencies tracked.
   * When the contextPath argument is passed in, relative paths are read against the context path.
   * @param expression XPath expression string to parse
   * @param contextPath Optional context path for relative path generation
   */
  static extractReferencedFieldPaths(expression: string, contextPath?: PathExpression): PathExpression[] {
    const parsed = XPathService.parse(expression);
    if (!parsed.exprNode) {
      return [];
    }
    return XPathService.extractReferencedFieldPathsFromExprNode(parsed.exprNode, contextPath);
  }

  /**
   * Extracts the field paths that make up the evaluated result / output of the expression
   * (e.g. from the `return` clause of a `for` expression, branches of `if`, sequences, or single paths).
   * @param expression XPath expression string to parse
   * @param contextPath Optional context path for relative path generation
   */
  static extractOutputFieldPaths(expression: string, contextPath?: PathExpression): PathExpression[] {
    if (!expression?.trim()) return [];
    const parsed = XPathService.parse(expression);
    if (parsed.lexErrors.length > 0 || parsed.parseErrors.length > 0 || !parsed.exprNode) return [];

    const paths: PathExpression[] = [];
    for (const result of XPathUtil.getResultExpressions(parsed.exprNode)) {
      if (result.type === XPathNodeType.PathExpr && !XPathService.shouldSkipPath(result)) {
        XPathService.tryAddUniquePath(paths, result, contextPath, 'identity');
      }
    }
    return paths;
  }

  /**
   * Resolves the loop context path for an `xsl:for-each` or `xsl:for-each-group` select expression.
   * If the select is a top-level `for` expression, evaluates its `return` path relative to `contextPath`.
   * Otherwise, returns the first field path that is not contained inside any `ForExpr` (preserving
   * loop context for `reverse(...)`, `distinct-values(...)`, `current-group()`, union, etc.). A path
   * *written* with no steps is treated as naming no field path here, unlike {@link shouldSkipPath}'s other
   * callers: `expression` can be one `toPathExpression` generated for a field that resolved to no segments
   * (e.g. one filtered out of the field stack as a wrapper), which then serializes to a bare `/` that names
   * nothing, rather than a deliberate reference to the document root. The guard reads the syntax, not the
   * result, so a path that has steps but resolves to no segments — `/.` and `/(.)`, both the document node
   * — still yields a truthy zero-segment answer and anchors the body at the root.
   * @param expression - the loop select expression
   * @param contextPath - parent context path
   */
  static getLoopContextPath(expression: string, contextPath?: PathExpression): PathExpression | undefined {
    if (!expression?.trim()) return undefined;
    const parsed = XPathService.parse(expression);
    if (parsed.lexErrors.length > 0 || parsed.parseErrors.length > 0 || !parsed.exprNode) return undefined;

    if (parsed.exprNode.expressions.length === 1 && XPathService.isTopLevelForExpr(parsed.exprNode.expressions[0])) {
      const outputPaths = XPathService.extractOutputFieldPaths(expression, contextPath);
      return outputPaths.length > 0 ? outputPaths[0] : undefined;
    }

    // A path nested inside one already judged to name no field is not a second candidate: it is a part of
    // that same answer — the `.` inside `/A/string(.)`, or a branch of the union in `(/A | /B)/Item`.
    // Reading one on its own reports a field the select never returns, and for a relative one that field
    // is simply the caller's own context, which silently relocates the loop body.
    const rejected = new Set<XPathNode>();
    const allPaths = XPathUtil.getAllNodesOfType(parsed.exprNode, XPathNodeType.PathExpr);
    for (const pathNode of allPaths) {
      if (pathNode.steps.length === 0) continue;
      if (XPathService.shouldSkipPath(pathNode)) continue;
      if (XPathService.isInsideForExpr(pathNode)) continue;
      if (XPathService.hasRejectedAncestor(pathNode, rejected)) continue;
      const extracted = XPathService.extractPathExpression(pathNode, contextPath);
      if (extracted) return extracted;
      rejected.add(pathNode);
    }

    return undefined;
  }

  private static hasRejectedAncestor(node: XPathNode, rejected: Set<XPathNode>): boolean {
    let current: XPathNode | undefined = node.parent;
    while (current) {
      if (rejected.has(current)) return true;
      current = current.parent;
    }
    return false;
  }

  /**
   * Whether `node` is a `for` expression once transparent grouping parentheses are unwrapped, e.g.
   * `(for $i in /A return $i)`, however many layers deep. `distinct-values(for …)` is not: a function call
   * isn't transparent grouping, so it's left for {@link getLoopContextPath}'s own fallback scan rather than
   * read as if its argument were the whole select.
   */
  private static isTopLevelForExpr(node: ExprSingleNode): boolean {
    if (node.type === XPathNodeType.ForExpr) return true;
    if (node.type !== XPathNodeType.PathExpr) return false;
    const primary = XPathUtil.getParenthesizedPrimary(node);
    if (primary?.expr?.expressions.length !== 1) return false;
    return XPathService.isTopLevelForExpr(primary.expr.expressions[0]);
  }

  private static isInsideForExpr(node: XPathNode): boolean {
    let current: XPathNode | undefined = node.parent;
    while (current) {
      if (current.type === XPathNodeType.ForExpr) return true;
      current = current.parent;
    }
    return false;
  }

  /**
   * Extracts all variable names referenced in an XPath expression.
   * Free stylesheet variable references are read from the syntax tree; range variables bound by `for` expressions
   * are excluded. An expression with a syntax error (for example XPath 3.0 syntax, valid in XSLT 3.0 stylesheets
   * but rejected by the 2.0 grammar) also contributes the names of its `$name` tokens. A path read against
   * `contextPath` counts as a reference to the variable `contextPath` is rooted at.
   * @param expression XPath expression string to parse
   * @param contextPath Optional context path the relative paths are read against
   * @returns the deduplicated variable names referenced, without `$`; a prefixed name is kept as written (`ns:v`)
   */
  static extractVariableNames(expression: string, contextPath?: PathExpression): string[] {
    const parsed = XPathService.parse(expression);
    const names = new Set<string>();
    if (parsed.exprNode) {
      for (const name of XPathService.extractVariableNamesFromExprNode(parsed.exprNode)) names.add(name);
      for (const name of XPathService.extractContextVariableNames(parsed.exprNode, contextPath)) names.add(name);
    }
    if (parsed.lexErrors.length > 0 || parsed.parseErrors.length > 0) {
      for (const name of XPathService.extractVariableNamesFromTokens(expression)) names.add(name);
    }
    return Array.from(names);
  }

  private static extractVariableNamesFromExprNode(exprNode: ExprNode): string[] {
    const names: string[] = [];
    for (const varRef of XPathUtil.getAllNodesOfType(exprNode, XPathNodeType.VarRef)) {
      if (XPathService.isRangeVariable(varRef)) continue;
      names.push(varRef.prefix ? `${varRef.prefix}:${varRef.localName}` : varRef.localName);
    }
    return names;
  }

  private static isRangeVariable(varRef: VarRefNode): boolean {
    if (varRef.parent?.type === XPathNodeType.ForExpr) {
      const forExpr = varRef.parent as ForExprNode;
      if (forExpr.bindings.some((b) => b.variable === varRef)) return true;
    }
    return !!XPathService.resolveRangeVariableBinding(varRef);
  }

  private static extractContextVariableNames(exprNode: ExprNode, contextPath?: PathExpression): string[] {
    const names: string[] = [];
    for (const pathNode of XPathUtil.getAllNodesOfType(exprNode, XPathNodeType.PathExpr)) {
      if (XPathService.shouldSkipPath(pathNode)) continue;
      const filterExpr = pathNode.steps[0]?.filterExpr;
      if (filterExpr && XPathService.extractVarRefFromFilterExpr(filterExpr)) continue;
      const pathExpr = XPathService.extractPathExpression(pathNode, contextPath);
      const name = pathExpr?.documentReferenceName;
      if (name) names.push(name);
    }
    return names;
  }

  private static extractVariableNamesFromTokens(expression: string): string[] {
    const tokens = XPath2Parser.lexer.tokenize(expression).tokens;
    const names: string[] = [];
    for (let i = 0; i < tokens.length - 1; i++) {
      if (tokens[i].tokenType.name !== 'Dollar' || !XPathService.isNameToken(tokens[i + 1])) continue;
      const localOrPrefix = tokens[i + 1].image;
      const colon = tokens[i + 2];
      const localName = tokens[i + 3];
      if (colon?.tokenType.name === 'Colon' && localName && XPathService.isNameToken(localName)) {
        names.push(`${localOrPrefix}:${localName.image}`);
      } else {
        names.push(localOrPrefix);
      }
    }
    return names;
  }

  private static isNameToken(token: IToken): boolean {
    if (token.tokenType.name === 'NCName') return true;
    const longerAlt = token.tokenType.LONGER_ALT;
    if (!longerAlt) return false;
    const alternatives = Array.isArray(longerAlt) ? longerAlt : [longerAlt];
    return alternatives.some((alternative) => alternative.name === 'NCName');
  }

  /**
   * A parenthesized primary with a predicate, e.g. `($i)[@key='name']`, is kept as a meaningful result in
   * its own right rather than treated as a non-relevant grouping, the same way
   * {@link XPathUtil.getParenthesizedPrimary} keeps it from being unwrapped away as a result expression.
   */
  private static isNonRelevantFilterExpr(pathNode: PathExprNode): boolean {
    if (pathNode.steps.length !== 1) return false;
    const step = pathNode.steps[0];
    const filterExpr = step.filterExpr;
    if (!filterExpr) return false;
    if (filterExpr.primary.type === XPathNodeType.ParenthesizedExpr) {
      // Deferred to the one recognizer for transparent grouping rather than re-deriving it: the result
      // walker keeps a rooted `/(.)` as a result in its own right, and a second opinion here would drop the
      // very path it kept.
      return !!XPathUtil.getParenthesizedPrimary(pathNode);
    }
    return XPathService.stepNamesNoFieldOfItsOwn(step);
  }

  /**
   * Starts one resolution: fixes `contextPath` as the ambient context and opens an empty binding stack.
   * The only place a {@link PathResolutionContext} is built, so "the ambient is whatever the caller
   * started from" is a property of the code rather than of every call site remembering it.
   */
  private static newResolution(contextPath?: PathExpression): PathResolutionContext {
    return { ambientContextPath: contextPath, visited: new Set<ForBinding>() };
  }

  /**
   * Whether `step` names no field *of its own* — a literal or any function call, whatever that function
   * returns. {@link addSegmentsFromSteps} contributes no segment for such a step because it carries no node
   * test, so the field a path like `reverse(/ns0:ShipOrder/Item)` names, if any, is named inside the step
   * rather than by it. Callers that scan for a field therefore skip such a path and look within it.
   *
   * Deliberately *not* {@link isAtomicStep}. These are two questions that happen to agree on `string(.)`:
   * "does this step name a field itself?" (no, for `reverse(...)` too) and "does this step yield atomic
   * values?" (no, `reverse(...)` yields nodes). Answering the first with the second makes
   * `getLoopContextPath` resolve `reverse(/ns0:ShipOrder/Item)` to the empty path instead of descending
   * into it, losing the loop context its own TSDoc promises to preserve.
   */
  private static stepNamesNoFieldOfItsOwn(step: StepExprNode): boolean {
    const primaryType = XPathService.unwrapStepGrouping(step)?.primary.type;
    return primaryType === XPathNodeType.Literal || primaryType === XPathNodeType.FunctionCall;
  }

  /**
   * Whether `step` yields atomic values rather than nodes — a literal, or a function the catalog says
   * returns no nodes, such as the `string(.)` ending `/ns0:Order/ShipTo/string(.)`. A path ending in such a
   * step resolves to whatever its *preceding* steps name, which is the right answer for a read dependency
   * (`ShipTo` really is read) but the wrong one for the identity of what the path returns, so the callers
   * that need the latter — {@link handleRangeVariablePath} for a binding, and
   * {@link extractPathExpressionInternal} for a path's own final step — ask this before trusting it.
   * `/A/current-group()` returns nodes, so it still names `/A`; `/A/string(.)` does not, so it names nothing.
   *
   * Not the same question as {@link getStepOutputKind} either, which answers "attributes or children?" and
   * has no atomic member to return: `string(.)` writes text, so `CHILDREN` is right there and "names no
   * field" is right here. Three neighbouring questions, three recognizers, none of them interchangeable.
   */
  private static isAtomicStep(step: StepExprNode): boolean {
    const primary = XPathService.unwrapStepGrouping(step)?.primary;
    if (!primary) return false;
    if (primary.type === XPathNodeType.Literal) return true;
    return primary.type === XPathNodeType.FunctionCall && !XPathService.functionMayReturnNodes(primary);
  }

  /**
   * Whether the catalog says `call` can return nodes, i.e. that a step calling it may still name a field.
   * `current()`, `current-group()`, `key()`, `document()`, `root()`, `id()` and `reverse()` all can;
   * `string()`, `number()` and `upper-case()` cannot.
   *
   * An unresolved function is reported as *not* returning nodes. The catalog is loaded from
   * `@kaoto/camel-catalog` at startup and {@link XPATH_2_0_FUNCTIONS} stands in until it arrives; that
   * fallback models `root`, `id` and `reverse` but not `string`, `current`, `current-group`, `key` or
   * `document`. Defaulting an unresolved name to "returns nodes" would therefore stop the atomic-tail rule
   * firing for `string(.)` — the case it exists for — whenever the catalog is late or absent.
   *
   * Defaulting the other way is not free: while only the fallback is in play, `/A/current()`,
   * `/A/current-group()`, `/A/key(…)` and `/A/document(…)` are read as atomic-tailed and answer `undefined`
   * where they answer `/A` once the catalog is loaded. That window is startup-only and closes by itself,
   * whereas misreading `string(.)` would persist for as long as the fallback is in use, so the trade is
   * deliberate rather than merely safe.
   */
  private static functionMayReturnNodes(call: FunctionCallNode): boolean {
    const definitions = Object.values(XPathService.getXPathFunctionDefinitions()).flat();
    const definition = definitions.find((candidate) => candidate.name === call.localName);
    return !!definition && NODE_RETURNING_TYPES.has(definition.returnType);
  }

  /**
   * Whether `pathNode` is nothing but a single step that names no field of its own
   * ({@link stepNamesNoFieldOfItsOwn}), e.g. the `current()` {@link unwrapParenthesizedPath} leaves as the
   * base of `(current())/Item`. The question is about naming, not about atomicity: `current()` returns a
   * node and still names no field, which is exactly why the suffix after it has to be reported instead.
   */
  private static namesNoFieldOfItsOwn(pathNode: PathExprNode): boolean {
    return pathNode.steps.length === 1 && XPathService.stepNamesNoFieldOfItsOwn(pathNode.steps[0]);
  }

  /**
   * Whether `pathNode` is a single step whose value is the caller's own context item — `.` or `current()`.
   * Narrower than {@link namesNoFieldOfItsOwn} on purpose: both name no field, but only these two make a
   * trailing step read from the context the caller supplied, which is what lets `(current())/Item` be
   * reported as `<context>/Item`. `current-group()` and `reverse(…)` also name no field and are *not* the
   * context item, so the same reading would invent a field for them.
   */
  private static headIsContextItem(pathNode: PathExprNode): boolean {
    if (pathNode.steps.length !== 1) return false;
    const primary = XPathService.unwrapStepGrouping(pathNode.steps[0])?.primary;
    if (!primary) return false;
    if (primary.type === XPathNodeType.ContextItemExpr) return true;
    return primary.type === XPathNodeType.FunctionCall && primary.localName === 'current' && !primary.prefix;
  }

  private static shouldSkipPath(pathNode: PathExprNode): boolean {
    return (
      (pathNode.steps.length === 0 && !pathNode.isAbsolute) ||
      XPathService.isPathInsidePredicate(pathNode) ||
      XPathService.isNonRelevantFilterExpr(pathNode)
    );
  }

  /**
   * Adds `pathNode`'s resolved path to `paths` unless an equivalent one is already there, reading it relative
   * to its own lexical position ({@link getContextPathBeforeNode}) rather than the external `contextPath`,
   * since that position — not wherever the overall scan started from — is what a relative reference there
   * actually means.
   *
   * Localizing unconditionally is safe because {@link PathResolutionContext.ambientContextPath} keeps the
   * scan's own starting context available to the resolution independently of this value: a path that
   * resolves through a range-variable binding has its binding read against the ambient, not against what is
   * passed here, so localizing twice is not possible. Before the ambient existed this call had to predict
   * which paths the dispatcher would localize for itself and skip them — a prediction that silently broke
   * every time a new dispatch route to a binding was added.
   *
   * Equivalence is decided on each path's normalized absolute address ({@link toAbsolutePath}), so e.g.
   * `/A/(for $i in Item return $i/Title)` and `/B/(for $j in Item return $j/Title)` are kept as two distinct
   * fields (`/A/Item/Title`, `/B/Item/Title`) even though both resolve to the same relative segments
   * (`Item/Title`) under their own, different, contexts; the path actually pushed keeps its original
   * (possibly relative) representation for the caller.
   *
   * @param wanted - which of the two questions in {@link PathOutcome} the caller is asking
   */
  private static tryAddUniquePath(
    paths: PathExpression[],
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    wanted: 'identity' | 'dependency',
  ): void {
    const resolution = XPathService.newResolution(contextPath);
    const local = XPathService.resolveContextBeforeNode(pathNode, resolution);
    // A `.` sitting under a position that names no field refers to something this service cannot name, so it reports
    // nothing rather than the document root: `for $k in current-group() return $k/Title/string(.)` reads no field
    // through that `.`, and offering `/` would put the whole document in the source list. Asked here because this is
    // where the distinction exists — with no enclosing position at all, a `.` really is the root template's item and
    // still answers `/`.
    if (local.enclosingUnresolved && XPathService.isBareContextItem(pathNode)) return;
    const outcome = XPathService.extractPathExpressionInternal(pathNode, local.path, resolution);
    // Which of the two answers this node is being asked for is decided by its role in the tree, not by the
    // node: the scan resolves every path as though it stood alone. A binding's input is read for the field
    // it names, so it contributes its identity or nothing — reporting a position there would list a field
    // as read while {@link handleRangeVariablePath} reports no context for the same node. Anywhere else a
    // position is what was asked for.
    const position = XPathService.isForBindingInput(pathNode) ? undefined : outcome.position;
    const pathExpr = wanted === 'identity' ? outcome.identity : (outcome.dependency ?? outcome.identity ?? position);
    if (!pathExpr) return;
    const absolute = XPathService.toAbsolutePath(pathExpr);
    if (!paths.some((existing) => XPathService.matchPath(XPathService.toAbsolutePath(existing), absolute))) {
      paths.push(pathExpr);
    }
  }

  /**
   * Whether `pathNode` is written as the `in` expression of a `for` binding, as opposed to anywhere else a
   * path may appear inside a `for` — its `return` clause, or a predicate.
   */
  /**
   * Whether `pathNode` is written as nothing but a context item, `.` or `(.)`. Defers to
   * {@link unwrapStepGrouping} so this reader cannot disagree with the other four about whether
   * parentheses are transparent.
   */

  private static isBareContextItem(pathNode: PathExprNode): boolean {
    if (pathNode.steps.length !== 1 || pathNode.isAbsolute) return false;
    return XPathService.unwrapStepGrouping(pathNode.steps[0])?.primary.type === XPathNodeType.ContextItemExpr;
  }

  private static isForBindingInput(pathNode: PathExprNode): boolean {
    // Walks up rather than reading `pathNode.parent` alone, because the scan resolves every `PathExpr` it finds,
    // including the ones a parenthesis puts *inside* a binding's input. `((/C | /D)/Item)` reaches here as the inner
    // two-step path, whose parent chain is `ParenthesizedExpr → FilterExpr → StepExpr → PathExpr → ForExpr`; asking
    // only the immediate parent would answer "not a binding input" and let one parenthesis reopen the disagreement
    // this check exists to prevent.
    let node: XPathNode | undefined = pathNode;
    while (node) {
      const parent: XPathNode | undefined = node.parent;
      if (parent?.type === XPathNodeType.ForExpr) {
        const current = node;
        if ((parent as ForExprNode).bindings.some((binding) => binding.inExpr === current)) return true;
      }
      node = parent;
    }
    return false;
  }

  private static extractReferencedFieldPathsFromExprNode(
    astNode: ExprNode,
    contextPath?: PathExpression,
  ): PathExpression[] {
    const pathExprNodes = XPathUtil.getAllNodesOfType(astNode, XPathNodeType.PathExpr);
    const paths: PathExpression[] = [];

    for (const pathNode of pathExprNodes) {
      if (XPathService.shouldSkipPath(pathNode)) {
        continue;
      }
      XPathService.tryAddUniquePath(paths, pathNode, contextPath, 'dependency');
    }

    return paths;
  }

  private static isPathInsidePredicate(pathNode: PathExprNode): boolean {
    let current: XPathNode | undefined = pathNode.parent;
    while (current) {
      if (current.type === XPathNodeType.Predicate) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  private static handleEmptyPath(isRelative: boolean, contextPath?: PathExpression): PathExpression {
    return new PathExpression(isRelative ? contextPath : undefined, isRelative);
  }

  private static handleVarRefPath(pathNode: PathExprNode, varRef: string): PathExpression {
    const answer = new PathExpression();
    answer.isRelative = false;
    answer.documentReferenceName = varRef;
    XPathService.addSegmentsFromSteps(answer, pathNode.steps, 1);
    return answer;
  }

  private static handleSingleContextItem(contextPath?: PathExpression): PathExpression {
    if (!contextPath) {
      const answer = new PathExpression();
      answer.isRelative = false;
      return answer;
    }
    // Flattened first: `contextPath` itself may be relative to a further parent (e.g. a loop context built
    // from another relative context), and copying its segments directly, as opposed to an already-absolute
    // path, would silently drop everything above it.
    const absoluteContext = XPathService.toAbsolutePath(contextPath);
    const answer = new PathExpression();
    answer.isRelative = false;
    answer.documentReferenceName = absoluteContext.documentReferenceName;
    answer.pathSegments = [...absoluteContext.pathSegments];
    return answer;
  }

  /**
   * A rooted `.` is the document node, not the caller's context item: `/(.)` returns the root however deep
   * the mapper context is, so `contextPath` is withheld when the path carries a leading slash — the same
   * rule {@link handleSimplePath} already applies to a rooted named path by ignoring `contextPath` when
   * `isRelative` is false.
   */
  private static handleContextItemPath(
    pathNode: PathExprNode,
    isRelative: boolean,
    contextPath?: PathExpression,
  ): PathExpression | undefined {
    if (pathNode.steps.length === 1) {
      return XPathService.handleSingleContextItem(isRelative ? contextPath : undefined);
    }
    return XPathService.handleSimplePath(pathNode, isRelative, contextPath, 1);
  }

  private static addSegmentsFromSteps(answer: PathExpression, steps: StepExprNode[], startIndex: number): void {
    for (let i = startIndex; i < steps.length; i++) {
      const stepNode = steps[i];
      if (stepNode.reverseStep?.isParentReference) {
        answer.pathSegments.push(new PathSegment('..', false));
      } else if (stepNode.nodeTest) {
        const segment = XPathService.extractSegmentFromStepExpr(stepNode);
        if (segment) {
          answer.pathSegments.push(segment);
        }
      }
    }
  }

  /**
   * `pathNode`'s own last step read as a reference to a bound range variable, or `undefined` when it isn't
   * one. Recognition goes through {@link extractLeadingVarRef}, the same recognizer every other caller uses,
   * so a parenthesized reference (`($i)`, however many layers) is the same trailing reference a bare `$i` is:
   * a recognizer that accepted only a direct `VarRef` here while {@link extractTrailingVarRefPath} resolved
   * the parenthesized form too would make the two disagree about which paths they even apply to.
   *
   * Returned rather than answered as a boolean so a binding whose own input isn't a path (e.g. `$i` ranging
   * over `1 to 3` in `for $i in 1 to 3 return /A/$i`) is never confused with "the last step isn't a range
   * variable, fall back to the preceding steps": once the last step really is a range-variable reference, it
   * alone decides what the whole path names, even when that identity turns out to be unresolvable — falling
   * back to the steps before it would silently substitute a path the expression never actually returns.
   * Those steps are still reported as a read dependency; see {@link resolvePrefixPath}.
   */
  private static trailingVarRefStep(
    pathNode: PathExprNode,
  ): { varRef: VarRefNode; predicates: PredicateNode[] } | undefined {
    const lastStep = pathNode.steps[pathNode.steps.length - 1];
    const leadingVar = XPathService.extractLeadingVarRef(lastStep);
    if (!leadingVar || !XPathService.resolveRangeVariableBinding(leadingVar.varRef)) return undefined;
    return leadingVar;
  }

  /**
   * Resolves `pathNode` through a trailing range-variable step, e.g. the `$i` in `/A/Item/$i`:
   * {@link addSegmentsFromSteps} silently skips such a step since it has no node test, but the step names
   * the nodes its own `for` binds, which is what the path actually points to — the steps preceding it have
   * no bearing on that identity.
   */
  private static extractTrailingVarRefPath(
    pathNode: PathExprNode,
    trailingVar: { varRef: VarRefNode; predicates: PredicateNode[] },
    resolution: PathResolutionContext,
  ): PathExpression | undefined {
    const lastStep = pathNode.steps[pathNode.steps.length - 1];
    const subPath: PathExprNode = {
      type: XPathNodeType.PathExpr,
      range: lastStep.range,
      isAbsolute: false,
      isDoubleSlash: false,
      steps: [lastStep],
    };
    return XPathService.extractLeadingVarRefPath(subPath, trailingVar, resolution);
  }

  /**
   * The field `pathNode` reads before its final, non-identifying step — the `/A` of `/A/($i)` where `$i`
   * ranges over atomic values, or of `$i/string(.)` where `$i` is bound to `/A`. Resolved by replaying the
   * ordinary dispatch over the steps before the last one, so a prefix that is itself a range-variable
   * reference or a parenthesized group resolves the same way it would on its own.
   *
   * `undefined` when the prefix names nothing either, e.g. a prefix that is itself a range variable bound to
   * atomic values. Only asked once the final step has already disqualified the path from naming a field, so
   * a path of one step never reaches it and the prefix always has at least one step to resolve.
   */
  private static resolvePrefixPath(
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    resolution: PathResolutionContext,
  ): PathExpression | undefined {
    if (pathNode.steps.length < 2) return undefined;
    const prefix: PathExprNode = {
      type: XPathNodeType.PathExpr,
      range: pathNode.range,
      isAbsolute: pathNode.isAbsolute,
      isDoubleSlash: pathNode.isDoubleSlash,
      steps: pathNode.steps.slice(0, -1),
    };
    const outcome = XPathService.extractPathExpressionInternal(prefix, contextPath, resolution);
    return outcome.identity ?? outcome.position ?? outcome.dependency;
  }

  /**
   * Builds a path from the steps of a path expression, starting at `startIndex`: 1 skips a leading `.` or function
   * call step, which names no field.
   */
  private static handleSimplePath(
    pathNode: PathExprNode,
    isRelative: boolean,
    contextPath?: PathExpression,
    startIndex = 0,
  ): PathExpression | undefined {
    const answer = new PathExpression(isRelative ? contextPath : undefined, isRelative);
    XPathService.addSegmentsFromSteps(answer, pathNode.steps, startIndex);
    return answer;
  }

  private static matchVariableBinding(
    bindings: ForBinding[],
    varRef: VarRefNode,
    maxIndexExclusive: number,
  ): ForBinding | undefined {
    const varPrefix = varRef.prefix || '';
    for (let i = maxIndexExclusive - 1; i >= 0; i--) {
      const b = bindings[i];
      if (b.variable.localName === varRef.localName && (b.variable.prefix || '') === varPrefix) {
        return b;
      }
    }
    return undefined;
  }

  private static findMatchingBindingInForExpr(
    forExpr: ForExprNode,
    currentChild: XPathNode,
    varRef: VarRefNode,
  ): ForBinding | undefined {
    if (currentChild === forExpr.returnExpr) {
      return XPathService.matchVariableBinding(forExpr.bindings, varRef, forExpr.bindings.length);
    }
    const bindingIndex = forExpr.bindings.findIndex((b) => b.inExpr === currentChild || b.variable === currentChild);
    if (bindingIndex > 0) {
      return XPathService.matchVariableBinding(forExpr.bindings, varRef, bindingIndex);
    }
    return undefined;
  }

  /**
   * Walks up from `varRef`'s own parent chain, never from a path built to represent it (e.g. the merged
   * path {@link unwrapParenthesizedPath} returns): a synthetic node has no `.parent`, so looking up from
   * one instead of the real `varRef` would make every enclosing binding invisible.
   */
  private static resolveRangeVariableBinding(varRef: VarRefNode): ForBinding | undefined {
    let currentChild: XPathNode = varRef;
    let currentParent: XPathNode | undefined = varRef.parent;

    while (currentParent) {
      if (currentParent.type === XPathNodeType.ForExpr) {
        const binding = XPathService.findMatchingBindingInForExpr(currentParent as ForExprNode, currentChild, varRef);
        if (binding) return binding;
      }
      currentChild = currentParent;
      currentParent = currentParent.parent;
    }
    return undefined;
  }

  /**
   * Unwraps a chain of parenthesized primaries down to the first non-parenthesized path, e.g. `(/A)/Item`
   * down to `/A`, or `($i)/B` down to `$i`. Each layer's own predicates and the steps that followed it are
   * kept separate, outermost layer first, rather than flattened into one merged path and one predicate
   * list: a predicate filters the segment its own layer resolves to (e.g. the second `fn:map` in
   * `(/fn:map/fn:map)[@key='person']/fn:string`), not whatever segment ends up last once every layer's
   * trailing steps have been appended. The layers are applied innermost first,
   * once the fully-unwrapped base has been resolved. `isAbsolute` is accumulated across every layer the
   * descent passes, not read from the outermost node alone: the unwrapped base `A` of `/(A)/Item` is written
   * without a leading slash of its own but is still read from the document root, and a slash can sit at any
   * depth — the one in `(/(A))/Item` belongs to the middle layer, and reading only the outermost node would
   * drop it and leave `A` resolving against the caller's context.
   */
  private static unwrapParenthesizedPath(node: ExprSingleNode):
    | {
        path: PathExprNode;
        isAbsolute: boolean;
        layers: { predicates: PredicateNode[]; trailingSteps: StepExprNode[] }[];
      }
    | undefined {
    let current: ExprSingleNode = node;
    let isAbsolute = false;
    const layers: { predicates: PredicateNode[]; trailingSteps: StepExprNode[] }[] = [];
    while (current.type === XPathNodeType.PathExpr) {
      isAbsolute ||= current.isAbsolute;
      const step = current.steps[0];
      const filterExpr = step?.filterExpr;
      if (filterExpr?.primary.type === XPathNodeType.ParenthesizedExpr) {
        if (filterExpr.primary.expr?.expressions.length !== 1) return undefined;
        layers.push({
          predicates: [...step.predicates, ...filterExpr.predicates],
          trailingSteps: current.steps.slice(1),
        });
        current = filterExpr.primary.expr.expressions[0];
        continue;
      }
      return { path: current, isAbsolute, layers };
    }
    return undefined;
  }

  private static extractNestedParenthesizedFilterExpr(
    primary: ParenthesizedExprNode,
    predicates?: PredicateNode[],
  ): FilterExprNode | undefined {
    if (primary.expr?.expressions.length === 1 && primary.expr.expressions[0].type === XPathNodeType.PathExpr) {
      const innerPath = primary.expr.expressions[0];
      if (innerPath.steps.length === 1 && innerPath.steps[0].filterExpr) {
        predicates?.push(...innerPath.steps[0].predicates);
        return innerPath.steps[0].filterExpr;
      }
    }
    return undefined;
  }

  /**
   * The primary `step` really writes, with single-step parenthesized grouping unwrapped: the primary of
   * `($i)` is the `$i`, and of `(string(.))` the `string(.)`, however many layers deep. `predicates`
   * collects every layer's predicates as the walk descends, since grouping that is seen through must not
   * take its filters with it.
   *
   * Shared by {@link extractLeadingVarRef}, {@link isAtomicStep}, {@link stepNamesNoFieldOfItsOwn} and
   * {@link resolveGroupedForHeadPath}, so however differently those four read a step, none of them can
   * disagree about whether parentheses are transparent. Two of them did: `trailingVarRefStep` recognized
   * `($i)` while the atomic check recognized only a bare `string(.)`, leaving
   * `/ns0:Order/ShipTo/(string(.))` reported as naming `ShipTo`.
   *
   * `predicates` is optional because the two callers that only ask *what kind* of step this is have
   * nowhere to re-attach them; the two that go on to build a path must pass a sink, or a filter written on
   * grouping the walk sees through is silently discarded.
   */
  private static unwrapStepGrouping(step: StepExprNode, predicates?: PredicateNode[]): FilterExprNode | undefined {
    let filterExpr = step.filterExpr;
    predicates?.push(...step.predicates);
    while (filterExpr) {
      predicates?.push(...filterExpr.predicates);
      if (filterExpr.primary.type !== XPathNodeType.ParenthesizedExpr) return filterExpr;
      const nextFilterExpr = XPathService.extractNestedParenthesizedFilterExpr(filterExpr.primary, predicates);
      if (!nextFilterExpr) return filterExpr;
      filterExpr = nextFilterExpr;
    }
    return undefined;
  }

  private static extractLeadingVarRef(
    step: StepExprNode,
  ): { varRef: VarRefNode; predicates: PredicateNode[] } | undefined {
    const predicates: PredicateNode[] = [];
    const filterExpr = XPathService.unwrapStepGrouping(step, predicates);
    if (filterExpr?.primary.type !== XPathNodeType.VarRef) return undefined;
    return { varRef: filterExpr.primary, predicates };
  }

  /**
   * Whether `step`, taken alone, denotes a reference to a range variable — a bare `$i` or a predicated
   * `($i)[1]` — as opposed to any other filterExpr-based step: a function call (`string(.)`), a parenthesized
   * expression that isn't itself a variable, or a context item. Exposed for
   * `CopyOfPlacementService.resolvePathField`, which resolves a trailing step in isolation via
   * {@link extractPathExpression} and must reject a step that isn't really a variable reference before
   * treating the resolved path as the identity of the node the copy-of returns: `extractPathExpression` itself
   * correctly resolves other parenthesized content, e.g. the nested path in `(/ns0:Order/ShipTo)`, which is
   * right for every other caller but would make that group look to the copy-of resolver like a variable whose
   * binding it should follow.
   */
  static isVariableReferenceStep(step: StepExprNode): boolean {
    return !!XPathService.extractLeadingVarRef(step);
  }

  /**
   * Attaches `predicates` to the last segment of `answer`, in place. Returns `false` (attaching nothing)
   * only when there are predicates to attach but no segment to attach them to, e.g. `$doc` in
   * `for $i in $doc return $i[@key='name']/child`, where `$doc` resolves to a zero-segment reference:
   * silently dropping the predicate there would under-filter the result instead of correctly reporting
   * that the whole expression names no field path.
   */
  private static attachPredicatesToLastSegment(answer: PathExpression, predicates: PredicateNode[]): boolean {
    if (predicates.length === 0) return true;
    if (answer.pathSegments.length === 0) return false;
    const lastIndex = answer.pathSegments.length - 1;
    const lastSegment = answer.pathSegments[lastIndex];
    const extraPreds = predicates.map((p) => XPathService.extractPredicate(p));
    answer.pathSegments[lastIndex] = new PathSegment(lastSegment.name, lastSegment.isAttribute, lastSegment.prefix, [
      ...lastSegment.predicates,
      ...extraPreds,
    ]);
    return true;
  }

  /**
   * The contextPath a relative reference at `node`'s own lexical position should be read against:
   * the ambient context when nothing encloses `node` in a path step of its own (e.g. a top-level `for`
   * binding), the resolved path of the steps preceding the nearest enclosing parenthesized step otherwise,
   * e.g. `/A` for the `Item` binding in `/A/(for $i in Item return $i/Title)`. The path-extraction
   * counterpart of {@link getContextBeforeNode}: a binding's own `inExpr` depends on where its `for` keyword
   * is written, not on the focus the recursion arrived with. The walk therefore bottoms out at
   * {@link PathResolutionContext.ambientContextPath}, never at a caller-supplied local context — a binding
   * that no path step encloses is read against where the whole resolution started, so resolving the same
   * node through a second route lands it in the same place instead of stacking another prefix on it.
   */
  private static getContextPathBeforeNode(
    node: XPathNode,
    resolution: PathResolutionContext,
  ): PathExpression | undefined {
    return XPathService.resolveContextBeforeNode(node, resolution).path;
  }

  /**
   * The context `node` is read against, together with whether an enclosing position existed but could not
   * be resolved. Those are two different facts and only this walk knows both: an absent `path` means either
   * "there is no enclosing position" — a `select="."` with no mapper context, whose `.` really is the root
   * template's item — or "there is one and it named no field", where a `.` refers to something this service
   * cannot name and reporting the document root would offer the whole document as a source. Collapsing them
   * into one return value is what made the caller re-guess the difference from an unrelated field.
   */
  private static resolveContextBeforeNode(
    node: XPathNode,
    resolution: PathResolutionContext,
  ): { path?: PathExpression; enclosingUnresolved: boolean } {
    let current = node;
    while (current.parent) {
      const parent = current.parent;
      if (parent.type === XPathNodeType.FilterExpr) {
        const stepNode = parent.parent as StepExprNode;
        const pathNode = stepNode.parent as PathExprNode;
        const index = pathNode.steps.indexOf(stepNode);
        const outerContext = XPathService.getContextPathBeforeNode(pathNode, resolution);
        const prefix: PathExprNode = {
          type: XPathNodeType.PathExpr,
          range: pathNode.range,
          isAbsolute: pathNode.isAbsolute,
          isDoubleSlash: pathNode.isDoubleSlash,
          steps: pathNode.steps.slice(0, index),
        };
        const prefixOutcome = XPathService.extractPathExpressionInternal(prefix, outerContext, resolution);
        // A context is a position, so the position is the right reading here when the two differ.
        const path = prefixOutcome.position ?? prefixOutcome.identity;
        return { path, enclosingUnresolved: index > 0 && !path };
      }
      current = parent;
    }
    return { path: resolution.ambientContextPath, enclosingUnresolved: false };
  }

  /**
   * Resolves `pathNode` through the `for` binding its leading step references: the binding's `inExpr` is
   * resolved at the `for` keyword's own lexical position, then `pathNode`'s remaining steps are appended.
   *
   * The `inExpr` goes through {@link extractPathExpressionInternal} — the same dispatcher every other path
   * uses — rather than a private unwrap of its own, so that a shape resolves the same whether it is read as
   * a select or wrapped in a `for`: `(for $i in Item return $i)/Sub` cannot answer one way here and another
   * way there.
   *
   * Position is most of what this function supplies, but not all of it: a binding *consumes* its input as
   * an iteration item where a select only names it, and a result that is merely positionally related to
   * the context is useless once `$i`'s own trailing steps are appended to it. Two things follow, and both
   * produce a deliberate select/binding disagreement:
   *
   * - An input naming no field of its own ({@link namesNoFieldOfItsOwn}) is declined here. `reverse(/A/Item)`
   *   is a legitimate select answering `/A/Item`, but binds `$i` to something no suffix can hang off, and
   *   without the guard `$i/Title` came back as `<context>/Title` — a field the expression never mentions.
   * - The dispatcher's suffix fallback for a head naming several fields is withheld, via
   *   {@link PathResolutionContext.consumedAsIterationItem}, for the same reason.
   */
  private static handleRangeVariablePath(
    pathNode: PathExprNode,
    binding: ForBinding,
    resolution: PathResolutionContext,
    varPredicates: PredicateNode[] = [],
  ): PathExpression | undefined {
    const visited = resolution.visited;
    if (visited.has(binding)) return undefined;
    visited.add(binding);
    // `visited` is an active recursion stack, not a once-ever-seen set: a binding referenced twice in
    // sequence (e.g. `$a` resolved once for `$b`'s own `inExpr`, then again for the outer `$a/Item` path) is
    // two independent resolutions, not a cycle, so the binding is released in `finally` once this call —
    // the only one actually on the stack for it — completes, including on every early return above.
    try {
      const inExpr = binding.inExpr;
      if (inExpr.type !== XPathNodeType.PathExpr) return undefined;
      const lastStep = inExpr.steps[inExpr.steps.length - 1];
      if (!lastStep || XPathService.isAtomicStep(lastStep)) return undefined;
      if (XPathService.namesNoFieldOfItsOwn(inExpr)) return undefined;

      const owningForExpr = binding.variable.parent as ForExprNode;
      const bindingContext = XPathService.getContextPathBeforeNode(owningForExpr, resolution);
      const outcome = XPathService.extractPathExpressionInternal(inExpr, bindingContext, resolution);
      const bound = outcome.identity;
      if (!bound) return undefined;

      // Copied rather than mutated: the predicates and trailing steps below belong to this reference, not
      // to the binding, and the same binding is resolved afresh for every reference to it.
      const answer = new PathExpression();
      answer.isRelative = bound.isRelative;
      answer.documentReferenceName = bound.documentReferenceName;
      answer.contextPath = bound.contextPath;
      answer.pathSegments = [...bound.pathSegments];
      if (!XPathService.attachPredicatesToLastSegment(answer, varPredicates)) return undefined;

      XPathService.addSegmentsFromSteps(answer, pathNode.steps, 1);
      return answer;
    } finally {
      visited.delete(binding);
    }
  }

  /**
   * Resolves `pathNode` to a {@link PathExpression}, following a leading range-variable reference through its
   * `for` binding. Takes an already-parsed node directly, unlike {@link extractOutputFieldPaths} and
   * {@link extractReferencedFieldPaths}, which parse a string; use this when the caller already holds a node,
   * e.g. one produced by {@link XPathUtil.getResultExpressions}.
   * @param pathNode - the path to resolve
   * @param contextPath - the path a relative `pathNode` is read against
   */
  static extractPathExpression(pathNode: PathExprNode, contextPath?: PathExpression): PathExpression | undefined {
    const resolution = XPathService.newResolution(contextPath);
    const outcome = XPathService.extractPathExpressionInternal(pathNode, contextPath, resolution);
    // Where the result sits, preferred over the field named, because both callers want a position: this is
    // {@link getLoopContextPath}'s fallback scan, which anchors a loop body, and copy-of placement, which
    // asks about a node it has already chosen. A caller wanting the field must read the outcome itself.
    return outcome.position ?? outcome.identity;
  }

  private static extractLeadingVarRefPath(
    pathNode: PathExprNode,
    leadingVar: { varRef: VarRefNode; predicates: PredicateNode[] },
    resolution: PathResolutionContext,
  ): PathExpression | undefined {
    const { varRef: varRefNode, predicates: varPredicates } = leadingVar;
    const binding = XPathService.resolveRangeVariableBinding(varRefNode);
    if (binding) {
      return XPathService.handleRangeVariablePath(pathNode, binding, resolution, varPredicates);
    }
    const varRef = varRefNode.prefix ? `${varRefNode.prefix}:${varRefNode.localName}` : varRefNode.localName;
    return XPathService.handleVarRefPath(pathNode, varRef);
  }

  /**
   * Resolves a path whose first step is a parenthesized group, e.g. `(/C)/Sub` or `((current())/Item)`.
   *
   * Both answers come out of here, because this is the one shape where they differ. A group is a step with
   * no node test, so the suffix after one is *read* from the caller's context — `(/C)/Sub` under `/Z` sits
   * at `/Z/Sub`, which is what this service has always reported and what the editor's selects are anchored
   * on — while the field it actually names is `/C/Sub`, which is what a binding over it must be given.
   * Reporting one of those for both questions is what this whole class of defects was: resolving the head
   * for selects relocated existing loop bodies, and withholding it from bindings invented fields.
   *
   * A head that *is* the caller's context item, `.` or `current()`, is the degenerate case where the two
   * coincide, so only an identity is set. A head naming no field of its own — `reverse(…)`,
   * `current-group()`, a literal — has only a position; the field such a head reads is reported from its
   * own argument, which the scan reaches directly.
   */
  private static extractParenthesizedLeadingPath(
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    resolution: PathResolutionContext,
  ): PathOutcome {
    // A `for` head is the feature's own syntax and has no pre-existing answer to preserve.
    const forHead = XPathService.resolveGroupedForHeadPath(pathNode, contextPath, resolution);
    if (forHead) return forHead;

    const unwrapped = XPathService.unwrapParenthesizedPath(pathNode);
    if (!unwrapped) {
      if (pathNode.steps.length < 2) return {};
      return XPathService.positionAfterHead(pathNode, contextPath, pathNode.steps.slice(1));
    }

    // The suffix may sit inside the parentheses as well as after them, and it is read at the level it is
    // written: `((/C)/Sub)` sits at `/Z/Sub`, while `((/C)/Sub)/Deep` sits at `/Z/Deep` and leaves the
    // inner `/Z/Sub` to the scan. Layers run outermost-first, so the last one carrying trailing steps is
    // the innermost suffix.
    let innerSuffix: StepExprNode[] | undefined;
    for (let i = unwrapped.layers.length - 1; i >= 0; i--) {
      if (unwrapped.layers[i].trailingSteps.length > 0) {
        innerSuffix = unwrapped.layers[i].trailingSteps;
        break;
      }
    }

    // An atomic tail written inside the parentheses names no field either, at any depth: `((/A)/string(.))`
    // returns a string, so there is a position but no identity. The outermost step list cannot see such a
    // tail, which is why {@link endsInAtomicStep} asks about the unwrapped structure instead.
    //
    // A context-item head is asked about first, because `current()` is a function call and the built-in
    // catalog cannot say it returns nodes: `(current())` would otherwise name nothing, and it is exactly
    // what `(current())/(for $i in Item return …)` resolves its binding against.
    const headIsContext = XPathService.headIsContextItem(unwrapped.path);
    const identity =
      !headIsContext && XPathService.endsInAtomicStep(unwrapped)
        ? undefined
        : XPathService.resolveUnwrappedPath(unwrapped, contextPath, resolution);
    if (pathNode.steps.length < 2 && !innerSuffix) {
      // Nothing follows the group, so there is no suffix to have been read from elsewhere: the group names
      // what it contains and sits where it names — unless a filter is written on the group itself. Such a
      // filter belongs on the field, because a binding over `(/C/Item)[@k='v']` iterates the filtered
      // nodes; but this service has always reported the *unfiltered* field as where the result sits, and
      // existing selects are anchored on that, so the two answers part company here too.
      if (!unwrapped.layers.some((layer) => layer.predicates.length > 0)) {
        if (identity) return { identity };
        // `(current())` names the context item just as `(.)` does, and the two must not diverge: the general path
        // resolution declines a lone function-call step, so the context-item reading is applied directly here. It is
        // also the prefix `(current())/(for $i in Item return …)` resolves its binding against.
        if (!headIsContext) return {};
        const context = XPathService.handleContextItemPath(unwrapped.path, !unwrapped.path.isAbsolute, contextPath);
        return context ? { identity: context } : {};
      }
      const inner =
        unwrapped.isAbsolute && !unwrapped.path.isAbsolute ? { ...unwrapped.path, isAbsolute: true } : unwrapped.path;
      if (!identity) return {};
      const unfiltered = XPathService.extractPathExpressionInternal(inner, contextPath, resolution);
      const position = unfiltered.position ?? unfiltered.identity;
      return position ? { identity, position } : { identity };
    }
    const trailing = pathNode.steps.length > 1 ? pathNode.steps.slice(1) : (innerSuffix ?? []);
    const position = XPathService.positionAfterHead(pathNode, contextPath, trailing);
    // A context-item head *is* the caller's context, so the suffix is read from a field the expression
    // really names and the two answers coincide: whichever of them could be built is an identity, and the
    // shape resolves in binding position too. `(current())[@k='v']/Sub` needs the fallback — the filter
    // has no segment of the head's own to land on — and dropping it would relocate a loop body that has
    // always been anchored at `<context>/Sub`.
    if (headIsContext) {
      const named = identity ?? position.position;
      return named ? { identity: named } : {};
    }
    return identity ? { ...position, identity } : position;
  }

  /**
   * Where a path leaves its result when its head is a step that names no field: the steps after the head,
   * read from the caller's own context. Never an identity — no part of such an expression names that path.
   */
  private static positionAfterHead(
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    trailing: StepExprNode[],
  ): PathOutcome {
    const position = XPathService.handleSimplePath({ ...pathNode, steps: trailing }, !pathNode.isAbsolute, contextPath);
    return position ? { position } : {};
  }

  /**
   * Resolves the fully-unwrapped base of {@link unwrapParenthesizedPath}'s result and re-attaches its
   * layers, innermost first: each layer's own predicates land on the last segment resolved so far, then
   * its trailing steps are appended, before the next (more outer) layer's predicates are considered. This
   * keeps a predicate on the segment its own parenthesized primary resolves to, e.g. `person` on the
   * second `fn:map` in `(/fn:map/fn:map)[@key='person']/fn:string`, rather than on whatever the last
   * segment happens to be once every layer's steps are appended. When `isAbsolute` is set but `inExpr`
   * itself isn't (e.g. the unwrapped `A` of `/(A)/Item`), `contextPath` is ignored for the base: the
   * outer `/` already pins it to the document root regardless of what a caller supplied.
   */
  private static resolveUnwrappedPath(
    unwrapped: {
      path: PathExprNode;
      isAbsolute: boolean;
      layers: { predicates: PredicateNode[]; trailingSteps: StepExprNode[] }[];
    },
    contextPath: PathExpression | undefined,
    resolution: PathResolutionContext,
  ): PathExpression | undefined {
    const { path: inExpr, isAbsolute, layers } = unwrapped;
    if (XPathService.shouldSkipPath(inExpr)) return undefined;

    const effectiveInExpr = isAbsolute && !inExpr.isAbsolute ? { ...inExpr, isAbsolute: true } : inExpr;
    const baseResolved = XPathService.extractPathExpressionInternal(effectiveInExpr, contextPath, resolution).identity;
    if (!baseResolved) return undefined;

    const answer = new PathExpression();
    answer.isRelative = baseResolved.isRelative;
    answer.documentReferenceName = baseResolved.documentReferenceName;
    answer.contextPath = baseResolved.contextPath;
    answer.pathSegments = [...baseResolved.pathSegments];

    for (let i = layers.length - 1; i >= 0; i--) {
      if (!XPathService.attachPredicatesToLastSegment(answer, layers[i].predicates)) return undefined;
      XPathService.addSegmentsFromSteps(answer, layers[i].trailingSteps, 0);
    }
    return answer;
  }

  /**
   * Whether the last step {@link resolveUnwrappedPath} would resolve for `unwrapped` is an atomic one
   * ({@link isAtomicStep}) — the step that decides what the whole expression returns, as opposed to what it
   * reads along the way. Found by walking the layers in the order their trailing steps are appended
   * (innermost first, so the outermost layer's own trailing steps land last) and falling back to the
   * unwrapped base when no layer contributes a step of its own: `for $i in /A/ShipTo/string(.)` and
   * `for $i in (/A)/string(.)` both bind `$i` to a string, however faithfully `ShipTo` and `/A` are
   * resolved on the way there.
   */
  private static endsInAtomicStep(unwrapped: {
    path: PathExprNode;
    layers: { predicates: PredicateNode[]; trailingSteps: StepExprNode[] }[];
  }): boolean {
    for (const layer of unwrapped.layers) {
      if (layer.trailingSteps.length > 0) {
        return XPathService.isAtomicStep(layer.trailingSteps[layer.trailingSteps.length - 1]);
      }
    }
    const baseSteps = unwrapped.path.steps;
    return baseSteps.length > 0 && XPathService.isAtomicStep(baseSteps[baseSteps.length - 1]);
  }

  /**
   * The path `(for … return …)/Suffix` names, e.g. `/Z/Item/Sub` for `(for $i in Item return $i)/Sub` read
   * under `/Z`. {@link unwrapParenthesizedPath} cannot model a `for` head — it unwraps grouping around a
   * *path*, and a `for` is not one — but the loop's own result is a path this service already resolves for
   * the suffix-less `(for $i in Item return $i)`, so reporting nothing for the suffixed form would withhold
   * an answer the code holds in parts. Only a head with exactly one path-shaped result qualifies; a `for`
   * returning a union or a sequence names several fields and so names no single context.
   *
   * Three answers, and the caller must tell them apart: `undefined` means this is not a `for` head at all,
   * so the caller should carry on; an empty outcome means it is one and could not be resolved, which is a
   * decision about this path; an outcome with an identity is the resolved answer. Returning `undefined` for
   * both refusals let the caller treat a considered decline as "never mind" and guess instead.
   */
  private static resolveGroupedForHeadPath(
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    resolution: PathResolutionContext,
  ): PathOutcome | undefined {
    const headPredicates: PredicateNode[] = [];
    const filterExpr = XPathService.unwrapStepGrouping(pathNode.steps[0], headPredicates);
    if (filterExpr?.primary.type !== XPathNodeType.ParenthesizedExpr) return undefined;
    const expressions = filterExpr.primary.expr?.expressions;
    if (expressions?.length !== 1 || !XPathService.isTopLevelForExpr(expressions[0])) return undefined;

    const results = XPathUtil.getResultExpressions(expressions[0]);
    if (results.length !== 1 || results[0].type !== XPathNodeType.PathExpr) return {};
    const headOutcome = XPathService.extractPathExpressionInternal(results[0], contextPath, resolution);
    const headPath = headOutcome.identity;
    // The loop names no field — its result is atomic, or several fields at once — so there is no answer at all.
    // Appending the suffix to the caller's context instead would invent one: `(for $i in /A/Item return
    // $i/string(.))/Sub` returns strings, and strings have no `Sub`. Unlike every other group, a `for` head is one
    // this service resolves rather than steps over, so a failed resolution is a refusal and not a reason to fall
    // back; falling back would also drop any predicate written on the group.
    if (!headPath) return {};

    const answer = new PathExpression();
    answer.isRelative = headPath.isRelative;
    answer.documentReferenceName = headPath.documentReferenceName;
    answer.contextPath = headPath.contextPath;
    answer.pathSegments = [...headPath.pathSegments];
    // A filter written on the group filters the loop's results, so it belongs on the last segment the loop
    // named — the same rule `(Item)[@k='v']/Sub` follows. Refusing when there is no segment to carry it is
    // the other half of that rule: dropping it would report an unfiltered field as the select's answer.
    if (!XPathService.attachPredicatesToLastSegment(answer, headPredicates)) return {};
    XPathService.addSegmentsFromSteps(answer, pathNode.steps, 1);
    return { identity: answer };
  }

  /**
   * Resolves what `pathNode` names and what it reads. A final step that doesn't name nodes — an atomic step,
   * or a range-variable reference whose own binding resolves to no field — is handled before any other
   * dispatch and decides the whole path on its own: the steps before it are what the expression *reads*, not
   * what it *returns*, so they are reported as {@link PathOutcome.dependency} and never as the identity.
   */
  private static extractPathExpressionInternal(
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    resolution: PathResolutionContext,
  ): PathOutcome {
    const isRelative = !pathNode.isAbsolute;

    if (pathNode.steps.length === 0) {
      return { identity: XPathService.handleEmptyPath(isRelative, contextPath) };
    }

    // Checked before any other dispatch, including a leading range-variable or parenthesized step: whatever
    // the rest of `pathNode` looks like, a trailing range-variable reference alone decides what the whole
    // path names, e.g. the `$i` in `$a/Item/$i` or `(/A)/($i)` — see `trailingVarRefStep`.
    const trailingVar = XPathService.trailingVarRefStep(pathNode);
    if (trailingVar) {
      const identity = XPathService.extractTrailingVarRefPath(pathNode, trailingVar, resolution);
      return identity
        ? { identity }
        : { dependency: XPathService.resolvePrefixPath(pathNode, contextPath, resolution) };
    }

    // A final step that yields atomic values, e.g. the `string(.)` ending `$i/string(.)`, contributes no segment, so
    // the dispatch below answers the element the value was read *from*. That is a position and never an identity: a
    // select keeps the answer it has always had, while a binding, which may use only an identity, declines the shape.
    // The prefix is kept as a dependency, since it is still read on the way to the value.
    //
    // A path that is *only* an atomic step is excluded: it has no prefix to have been read from, and the public
    // {@link extractPathExpression} is handed exactly such a step and wants the context item it resolves to. This
    // rule sees the outermost step list only.
    if (pathNode.steps.length > 1 && XPathService.isAtomicStep(pathNode.steps[pathNode.steps.length - 1])) {
      const outcome = XPathService.dispatchPathExpression(pathNode, contextPath, resolution);
      return {
        position: outcome.position ?? outcome.identity,
        dependency: outcome.dependency ?? XPathService.resolvePrefixPath(pathNode, contextPath, resolution),
      };
    }

    return XPathService.dispatchPathExpression(pathNode, contextPath, resolution);
  }

  /**
   * The per-shape dispatch: which of the leading-step forms `pathNode` is, and what that form names. Split
   * from {@link extractPathExpressionInternal} so the rules that apply to a path *whatever* its leading step
   * — a trailing range variable, an atomic tail — are decided in one place and cannot disagree with it.
   */
  private static dispatchPathExpression(
    pathNode: PathExprNode,
    contextPath: PathExpression | undefined,
    resolution: PathResolutionContext,
  ): PathOutcome {
    const isRelative = !pathNode.isAbsolute;
    const firstStep = pathNode.steps[0];
    const filterExpr = firstStep.filterExpr;
    if (!filterExpr) {
      return { identity: XPathService.handleSimplePath(pathNode, isRelative, contextPath) };
    }

    const leadingVar = XPathService.extractLeadingVarRef(firstStep);
    if (leadingVar) {
      return { identity: XPathService.extractLeadingVarRefPath(pathNode, leadingVar, resolution) };
    }

    if (filterExpr.primary.type === XPathNodeType.ParenthesizedExpr) {
      return XPathService.extractParenthesizedLeadingPath(pathNode, contextPath, resolution);
    }

    const isContextItem = filterExpr.primary.type === XPathNodeType.ContextItemExpr;
    if (isContextItem) {
      return {
        identity: XPathService.handleContextItemPath(pathNode, isRelative, contextPath),
      };
    }

    const isFunctionCall = filterExpr.primary.type === XPathNodeType.FunctionCall;
    if (isFunctionCall && pathNode.steps.length > 1) {
      return { identity: XPathService.handleSimplePath(pathNode, isRelative, contextPath, 1) };
    }

    return { identity: XPathService.handleSimplePath(pathNode, isRelative, contextPath) };
  }

  private static extractVarRefFromFilterExpr(filterExpr: FilterExprNode): string | undefined {
    if (filterExpr.primary.type === XPathNodeType.VarRef) {
      return filterExpr.primary.localName;
    }
    return undefined;
  }

  private static extractSegmentFromStepExpr(stepNode: StepExprNode): PathSegment | undefined {
    if (!stepNode.nodeTest) return undefined;

    const predicates = stepNode.predicates.map((predNode) => XPathService.extractPredicate(predNode));

    return new PathSegment(
      stepNode.nodeTest.localName || PathSegment.WILDCARD,
      stepNode.isAttribute,
      stepNode.nodeTest.prefix || '',
      predicates,
    );
  }

  private static extractPredicate(predicateNode: PredicateNode): Predicate {
    const comparisonNodes = XPathUtil.getAllNodesOfType(predicateNode, XPathNodeType.ComparisonExpr);

    if (comparisonNodes.length > 0) {
      const compNode = comparisonNodes[0];
      const left = XPathService.extractOperand(compNode.left);
      const right = compNode.right ? XPathService.extractOperand(compNode.right) : '';

      return new Predicate(left, compNode.operator, right);
    }

    return new Predicate('', PredicateOperator.Unknown, '');
  }

  /**
   * Any operand other than a path or a literal yields `''`, like a variable reference does: a predicate comparing
   * against a union of sequences, an arithmetic result or `@id cast as xs:integer` has no single
   * {@link PathExpression} to report.
   */
  private static extractOperand(operand: ExprSingleNode): PathExpression | string {
    if ('steps' in operand) {
      return XPathService.extractPathExpression(operand) ?? '';
    }

    if (operand.type === XPathNodeType.Literal) {
      return String(operand.value);
    }

    return '';
  }

  private static matchPath(path1: PathExpression, path2: PathExpression): boolean {
    if (
      path1.isRelative !== path2.isRelative ||
      path1.documentReferenceName !== path2.documentReferenceName ||
      path1.pathSegments.length !== path2.pathSegments.length
    ) {
      return false;
    }

    return !path1.pathSegments.some((path1Segment, index) => {
      const path2Segment = path2.pathSegments[index];
      if (
        path1Segment.name !== path2Segment.name ||
        path1Segment.prefix !== path2Segment.prefix ||
        path1Segment.isAttribute !== path2Segment.isAttribute ||
        path1Segment.predicates.length !== path2Segment.predicates.length
      ) {
        return true;
      }

      return path1Segment.predicates.find((path1Predicate, predicateIndex) => {
        const path2Predicate = path2Segment.predicates[predicateIndex];
        if (!path2Predicate) return false;

        return !XPathService.matchPredicate(path1Predicate, path2Predicate);
      });
    });
  }

  private static matchPredicate(predicate1: Predicate, predicate2: Predicate): boolean {
    if (predicate1.operator !== predicate2.operator) {
      return false;
    }

    let left1Match: boolean;
    if (typeof predicate1.left === 'string') {
      left1Match =
        (typeof predicate2.left === 'string' && predicate1.left === predicate2.left) ||
        (typeof predicate2.right === 'string' && predicate1.left === predicate2.right);
    } else {
      left1Match =
        (predicate2.left instanceof PathExpression && XPathService.matchPath(predicate1.left, predicate2.left)) ||
        (predicate2.right instanceof PathExpression && XPathService.matchPath(predicate1.left, predicate2.right));
    }

    let right1Match: boolean;
    if (typeof predicate1.right === 'string') {
      right1Match =
        (typeof predicate2.left === 'string' && predicate1.right === predicate2.left) ||
        (typeof predicate2.right === 'string' && predicate1.right === predicate2.right);
    } else {
      right1Match =
        (predicate2.left instanceof PathExpression && XPathService.matchPath(predicate1.right, predicate2.left)) ||
        (predicate2.right instanceof PathExpression && XPathService.matchPath(predicate1.right, predicate2.right));
    }

    return left1Match && right1Match;
  }

  /**
   * Tests if the field matches with the passed in PathSegment.
   * @param namespaces Namespace prefix to URI mapping
   * @param field Field to test
   * @param segment PathSegment to match against
   */
  static matchSegment(namespaces: { [p: string]: string }, field: IField, segment: PathSegment): boolean {
    const hasNamespace = !!segment.prefix;
    const namespaceUri = namespaces[segment.prefix];
    if ((hasNamespace && field.namespaceURI !== namespaceUri) || field.name !== segment.name) {
      return false;
    }

    return field.predicates.every((fieldPredicate) => {
      return segment.predicates.find((segmentPredicate) =>
        XPathService.matchPredicate(fieldPredicate, segmentPredicate),
      );
    });
  }

  /**
   * Generates PathExpression object representing the passed in document or field.
   * If contextPath is specified, this will return a relative path from the context path.
   * @param namespaceMap Namespace prefix to URI mapping
   * @param source Document or field to convert to path expression
   * @param contextPath Optional context path for relative path generation
   */
  static toPathExpression(
    namespaceMap: { [p: string]: string },
    source: PrimitiveDocument | IField,
    contextPath?: PathExpression,
  ): PathExpression {
    const doc = source.ownerDocument;
    const answer = new PathExpression(contextPath);
    answer.documentReferenceName = doc.getReferenceId(namespaceMap) || undefined;

    const parentAbsPath = contextPath && XPathService.toAbsolutePath(contextPath);
    const fieldStack = DocumentUtilService.getFieldStack(source, true)
      .reverse()
      .filter((f) => !f.wrapperKind);

    if (!parentAbsPath) {
      return fieldStack.reduce((acc, field) => {
        const segment = XPathService.extractSegmentFromField(namespaceMap, field);
        acc.pathSegments.push(segment);
        return acc;
      }, answer);
    }

    const sourceAbsPath = new PathExpression();
    sourceAbsPath.documentReferenceName = answer.documentReferenceName;
    for (const field of fieldStack) {
      const segment = XPathService.extractSegmentFromField(namespaceMap, field);
      sourceAbsPath.pathSegments.push(segment);
    }

    if (parentAbsPath.documentReferenceName !== sourceAbsPath.documentReferenceName) {
      answer.isRelative = false;
      answer.pathSegments = sourceAbsPath.pathSegments;
      return answer;
    }

    const contextSegments = parentAbsPath.pathSegments;
    const sourceSegments = sourceAbsPath.pathSegments;

    let commonLength = 0;
    while (
      commonLength < Math.min(contextSegments.length, sourceSegments.length) &&
      contextSegments[commonLength].name === sourceSegments[commonLength].name
    ) {
      commonLength++;
    }

    const parentRefsNeeded = contextSegments.length - commonLength;
    for (let i = 0; i < parentRefsNeeded; i++) {
      answer.pathSegments.push(new PathSegment('..', false));
    }

    for (let i = commonLength; i < sourceSegments.length; i++) {
      answer.pathSegments.push(sourceSegments[i]);
    }

    return answer;
  }

  private static extractSegmentFromField(namespaceMap: { [p: string]: string }, field: IField): PathSegment {
    return new PathSegment(
      field.name,
      field.isAttribute,
      getPrefixForNamespaceURI(field.namespaceURI, namespaceMap),
      field.predicates,
    );
  }

  /**
   * Generates XPath string representation from the passed in PathExpression object.
   * This is used when drag and drop is performed in UI, so that the source field could be added into the XPath
   * expression. The ability to handle predicates is currently limited to supporting string literals.
   * @param pathExpression PathExpression object to convert to XPath string
   */
  static toXPathString(pathExpression: PathExpression): string {
    if (pathExpression.isRelative && pathExpression.pathSegments.length === 0) {
      return '.';
    }

    let prefix = '';
    if (!pathExpression.isRelative) {
      prefix = pathExpression.documentReferenceName ? `$${pathExpression.documentReferenceName}` : '/';
    }

    return pathExpression.pathSegments.reduce((acc, segment, index) => {
      const segmentString = XPathService.segmentToXPathString(segment);
      const addSeparator =
        index !== 0 || (index === 0 && !pathExpression.isRelative && pathExpression.documentReferenceName);
      const separator = addSeparator ? '/' : '';
      return `${acc}${separator}${segmentString}`;
    }, prefix);
  }

  private static segmentToXPathString(segment: PathSegment): string {
    const qName = segment.prefix ? `${segment.prefix}:${segment.name}` : segment.name;
    const namePart = segment.isAttribute ? `@${qName}` : qName;

    const predicatesPart = segment.predicates.reduce((acc, predicate) => {
      const prefix = acc ? `${acc} and ` : '';
      const leftString =
        predicate.left instanceof PathExpression ? XPathService.toXPathString(predicate.left) : `'${predicate.left}'`;
      const operatorString = PredicateOperatorSymbol[predicate.operator as keyof typeof PredicateOperatorSymbol];
      const rightString =
        predicate.right instanceof PathExpression
          ? XPathService.toXPathString(predicate.right)
          : `'${predicate.right}'`;

      return `${prefix}${leftString}${operatorString}${rightString}`;
    }, '');

    return predicatesPart ? `${namePart}[${predicatesPart}]` : namePart;
  }

  /**
   * Adds a source field represented with the passed in PathExpression object into the expression.
   * For now it just adds it with a leading comma.
   * @param expression Existing XPath expression string
   * @param source PathExpression to add to the expression
   */
  static addSource(expression: string, source: PathExpression): string {
    const sourceString = XPathService.toXPathString(source);
    return expression ? `${expression}, ${sourceString}` : sourceString;
  }

  /**
   * Converts a relative path to an absolute path by resolving context paths, and normalizes its `..` steps.
   * A relative path without a context path is relative to the document root. An absolute path without `..`
   * steps is returned as is.
   * @param relativePath PathExpression to convert to absolute
   * @returns absolute PathExpression
   */
  static toAbsolutePath(relativePath: PathExpression): PathExpression {
    if (!relativePath.isRelative && !relativePath.pathSegments.some((segment) => segment.name === '..')) {
      return relativePath;
    }

    const answer = new PathExpression();
    answer.documentReferenceName = relativePath.documentReferenceName;
    answer.pathSegments = [...relativePath.pathSegments];

    let targetParentPath: PathExpression | undefined = relativePath.contextPath;
    while (targetParentPath) {
      answer.documentReferenceName = targetParentPath.documentReferenceName;
      answer.pathSegments.unshift(...targetParentPath.pathSegments);
      targetParentPath = targetParentPath.contextPath;
    }

    answer.pathSegments = XPathService.handleParentReferences(answer.pathSegments);

    return answer;
  }

  private static handleParentReferences(pathSegments: PathSegment[]): PathSegment[] {
    const processedSegments: PathSegment[] = [];
    for (const segment of pathSegments) {
      if (segment.name === '..') {
        if (processedSegments.length > 0) {
          processedSegments.pop();
        }
      } else {
        processedSegments.push(segment);
      }
    }
    return processedSegments;
  }
}
