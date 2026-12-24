import {
  Kind,
  type DocumentNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValueNode,
  GraphQLError,
} from 'graphql'

/**
 * Centralized cost definitions for expensive GraphQL fields.
 *
 * Only fields that trigger database, cache, aggregate or route computation
 * carry a non-zero cost. Every other field costs zero by design, so the
 * budget below bounds the expensive work a single document can request
 * without penalising ordinary field selection.
 *
 * Add new expensive fields here instead of scattering numeric costs through
 * resolvers, route handlers or tests.
 */
export const GRAPHQL_FIELD_COSTS: Readonly<Record<string, number>> = {
  getPrice: 10,
  getBestRoute: 10,
  getPriceHistory: 10,
}

// Compatibility aliases for callers/tests that use other names.
export const FIELD_COSTS = GRAPHQL_FIELD_COSTS
export const QUERY_FIELD_COSTS = GRAPHQL_FIELD_COSTS
export const GRAPHQL_QUERY_COSTS = GRAPHQL_FIELD_COSTS

/** Default maximum cost (complexity) accepted for one GraphQL document. */
export const DEFAULT_MAX_GRAPHQL_QUERY_COST = 100
export const DEFAULT_MAX_GRAPHQL_QUERY_COMPLEXITY = DEFAULT_MAX_GRAPHQL_QUERY_COST
export const DEFAULT_MAX_QUERY_COST = DEFAULT_MAX_GRAPHQL_QUERY_COST
export const DEFAULT_MAX_QUERY_COMPLEXITY = DEFAULT_MAX_GRAPHQL_QUERY_COST

/**
 * Environment variable names consulted (in order) when reading the budget.
 * The first present, non-empty value wins; an invalid value is a startup error.
 */
const BUDGET_ENV_KEYS = [
  'GRAPHQL_MAX_QUERY_COST',
  'GRAPHQL_MAX_QUERY_COMPLEXITY',
  'GRAPHQL_MAX_QUERY_COST_BUDGET',
  'GRAPHQL_MAX_QUERY_COMPLEXITY_BUDGET',
  'MAX_GRAPHQL_QUERY_COST',
  'MAX_GRAPHQL_QUERY_COMPLEXITY',
  'MAX_QUERY_COST',
  'MAX_QUERY_COMPLEXITY',
]

export function getMaxGraphQLQueryCost(env: Record<string, string | undefined> = process.env): number {
  return readBudget(env)
}

export function getMaxGraphQLQueryComplexity(env: Record<string, string | undefined> = process.env): number {
  return readBudget(env)
}

export function getMaxQueryCost(env: Record<string, string | undefined> = process.env): number {
  return readBudget(env)
}

export function getMaxQueryComplexity(env: Record<string, string | undefined> = process.env): number {
  return readBudget(env)
}

function readBudget(env: Record<string, string | undefined>): number {
  let raw: string | undefined
  for (const key of BUDGET_ENV_KEYS) {
    const value = env?.[key]
    if (value !== undefined && String(value).trim() !== '') {
      raw = String(value).trim()
      break
    }
  }

  if (raw === undefined) return DEFAULT_MAX_GRAPHQL_QUERY_COST

  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error('GRAPHQL_MAX_QUERY_COST must be a positive integer.')
  }

  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new Error('GRAPHQL_MAX_QUERY_COST must be a positive integer.')
  }
  return value
}

function selectedOperation(
  document: DocumentNode,
  operationName?: string | null,
): OperationDefinitionNode | undefined {
  const operations = document.definitions.filter(
    (definition): definition is OperationDefinitionNode => definition.kind === Kind.OPERATION_DEFINITION,
  )

  if (operationName) return operations.find(operation => operation.name?.value === operationName)
  return operations.length === 1 ? operations[0] : undefined
}

function resolveVariableValue(valueNode: ValueNode, variables: Record<string, unknown> | null | undefined): unknown {
  if (!valueNode) return undefined
  switch (valueNode.kind) {
    case Kind.VARIABLE:
      return variables ? variables[valueNode.name.value] : undefined
    case Kind.BOOLEAN:
      return valueNode.value
    case Kind.INT:
      return Number(valueNode.value)
    case Kind.FLOAT:
      return Number(valueNode.value)
    case Kind.STRING:
      return valueNode.value
    case Kind.ENUM:
      return valueNode.value
    case Kind.NULL:
      return null
    case Kind.OBJECT:
    case Kind.LIST:
    default:
      return undefined
  }
}

function directiveIncluded(
  directives: readonly any[] | undefined,
  variables: Record<string, unknown> | null | undefined,
): boolean {
  if (!directives || directives.length === 0) return true

  for (const directive of directives) {
    const name = directive?.name?.value
    if (name === 'include') {
      const ifArg = directive.arguments?.find((arg: any) => arg.name?.value === 'if')
      const value = resolveVariableValue(ifArg?.value, variables)
      if (value !== true) return false
    } else if (name === 'skip') {
      const ifArg = directive.arguments?.find((arg: any) => arg.name?.value === 'if')
      const value = resolveVariableValue(ifArg?.value, variables)
      if (value === true) return false
    }
  }

  return true
}

function fieldCost(name: string): number {
  const value = (GRAPHQL_FIELD_COSTS as Record<string, number>)[name]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function complexityOfSelectionSet(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Record<string, unknown> | null | undefined,
  expandingFragments: ReadonlySet<string>,
): number {
  if (!selectionSet) return 0

  let total = 0

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      if (!directiveIncluded(selection.directives, variables)) continue

      total += fieldCost(selection.name.value)

      if (selection.selectionSet) {
        total += complexityOfSelectionSet(
          selection.selectionSet,
          fragments,
          variables,
          expandingFragments,
        )
      }
      continue
    }

    if (selection.kind === Kind.INLINE_FRAGMENT) {
      if (!directiveIncluded(selection.directives, variables)) continue
      if (selection.selectionSet) {
        total += complexityOfSelectionSet(
          selection.selectionSet,
          fragments,
          variables,
          expandingFragments,
        )
      }
      continue
    }

    if (selection.kind === Kind.FRAGMENT_SPREAD) {
      if (!directiveIncluded(selection.directives, variables)) continue

      const fragment = fragments.get(selection.name.value)
      if (!fragment || !fragment.selectionSet) continue
      if (expandingFragments.has(fragment.name.value)) continue

      const nextExpanding = new Set(expandingFragments)
      nextExpanding.add(fragment.name.value)
      total += complexityOfSelectionSet(
        fragment.selectionSet,
        fragments,
        variables,
        nextExpanding,
      )
      continue
    }
  }

  return total
}

export function calculateQueryComplexity(
  document: DocumentNode,
  operationNameOrVariables?: string | null | Record<string, unknown>,
  variables?: Record<string, unknown> | null,
): number {
  let operationName: string | null | undefined
  let vars: Record<string, unknown> | null | undefined = variables
  if (operationNameOrVariables && typeof operationNameOrVariables === 'object') {
    vars = operationNameOrVariables as Record<string, unknown>
    operationName = (operationNameOrVariables as any)?.operationName
  } else {
    operationName = operationNameOrVariables as string | null | undefined
  }

  const operation = selectedOperation(document, operationName ?? vars?.operationName)
  if (!operation || !operation.selectionSet) return 0

  const fragments = new Map<string, FragmentDefinitionNode>(
    document.definitions
      .filter((definition): definition is FragmentDefinitionNode => definition.kind === Kind.FRAGMENT_DEFINITION)
      .map(fragment => [fragment.name.value, fragment]),
  )

  const resolvedOperationName = operationName ?? vars?.operationName ?? undefined

  const op = resolvedOperationName
    ? document.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION)
        .find(o => o.name?.value === resolvedOperationName) ?? operation
    : operation

  if (!op?.selectionSet) return 0

  return complexityOfSelectionSet(op.selectionSet, fragments, vars ?? null, new Set())
}

// Compatibility aliases.
export const calculateQueryCost = calculateQueryComplexity
export const getQueryComplexity = calculateQueryComplexity
export const getQueryCost = calculateQueryComplexity
export const calculateGraphQLQueryComplexity = calculateQueryComplexity
export const calculateGraphQLQueryCost = calculateQueryComplexity
export const graphqlQueryComplexity = calculateQueryComplexity

export function queryComplexityValidationRules(
  maximumCost: number,
  operationName?: string | null,
): any[] {
  return [
    (context: any) => ({
      Document(node: DocumentNode) {
        if (!selectedOperation(node, operationName)) return false

        const fragments = new Map(
          node.definitions
            .filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION)
            .map(f => [f.name.value, f]),
        )

        const operation = selectedOperation(node, operationName)
        if (!operation?.selectionSet) return false

        // Variables are not available at validation time in this path; evaluate
        // directives with no variable values (literals still work).
        const cost = complexityOfSelectionSet(operation.selectionSet, fragments, null, new Set())
        if (cost > maximumCost) {
          context.reportError(
            new GraphQLError(
              `Query cost ${cost} (complexity ${cost}) exceeds the maximum allowed cost (complexity) of ${maximumCost}.`,
              { nodes: [operation] },
            ),
          )
        }
        return false
      },
    }),
  ]
}

export const queryCostValidationRules = queryComplexityValidationRules
export const complexityValidationRules = queryComplexityValidationRules
export const costValidationRules = queryComplexityValidationRules

// Export a convenience constant listing expensive fields.
export const EXPENSIVE_GRAPHQL_FIELDS = Object.keys(GRAPHQL_FIELD_COSTS)
export const COSTLY_GRAPHQL_FIELDS = EXPENSIVE_GRAPHQL_FIELDS