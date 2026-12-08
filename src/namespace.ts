/**
 * Namespace policy.
 *
 * Every record in the owned collection carries a namespace string. The
 * shape is fixed-prefix to keep filter predicates simple and indexing
 * predictable.
 *
 *   agent=<agent-id>:user=<user-id>[:project=<project-id>[:environment=<env>]]
 *
 * Enforced in the Qdrant query predicate (Qdrant `must` filter), not as a
 * post-filter. Missing namespace on input → fail-closed, no global fallback.
 * Cross-namespace queries are not supported by design.
 */

import type { PluginConfig } from "./config.js";

const VALID_ENVIRONMENTS = new Set(["lab", "dev", "test", "prod"]);

export type NamespaceParts = {
  agent?: string;
  user?: string;
  project?: string;
  environment?: string;
};

export class NamespaceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`namespace.${code}: ${message}`);
    this.name = "NamespaceError";
    this.code = code;
  }
}

/**
 * Parse a namespace string into its components. Returns an error for
 * malformed input rather than guessing — the policy is fail-closed.
 */
export function parseNamespace(raw: string): NamespaceParts {
  if (raw.trim().length === 0) {
    throw new NamespaceError("empty", "namespace must be non-empty");
  }
  const parts: NamespaceParts = {};
  for (const segment of raw.split(":")) {
    if (segment.length === 0) {
      throw new NamespaceError("empty_segment", `empty segment in "${raw}"`);
    }
    const [key, value, extra] = segment.split("=");
    if (value === undefined || extra !== undefined) {
      throw new NamespaceError(
        "malformed",
        `segment "${segment}" is missing "key=value" form`,
      );
    }
    if (value.length === 0) {
      throw new NamespaceError("empty_value", `segment "${segment}" has empty value`);
    }
    if (Object.hasOwn(parts, key) || /\s/.test(value)) {
      throw new NamespaceError("malformed", "duplicate keys and whitespace are not allowed");
    }
    switch (key) {
      case "agent":
        parts.agent = value;
        break;
      case "user":
        parts.user = value;
        break;
      case "project":
        parts.project = value;
        break;
      case "environment":
        if (!VALID_ENVIRONMENTS.has(value)) {
          throw new NamespaceError(
            "invalid_environment",
            `"${value}" not in {${[...VALID_ENVIRONMENTS].join(", ")}}`,
          );
        }
        parts.environment = value;
        break;
      default:
        throw new NamespaceError(
          "unknown_key",
          `unknown key "${key}" — use agent|user|project|environment`,
        );
    }
  }
  return parts;
}

/**
 * Build a namespace string from input parts. Throws on missing required
 * fields when policy requires them.
 */
export function buildNamespace(
  parts: NamespaceParts,
  config: PluginConfig,
): string {
  if (!parts.agent) {
    throw new NamespaceError("missing_agent", "agent is required");
  }
  if (!parts.user) {
    throw new NamespaceError("missing_user", "user is required");
  }
  if (config.scoping.requireNamespace && !parts.environment) {
    parts.environment = config.scoping.defaultEnvironment;
  }
  const segments: string[] = [
    `agent=${parts.agent}`,
    `user=${parts.user}`,
  ];
  if (parts.project) segments.push(`project=${parts.project}`);
  if (parts.environment) segments.push(`environment=${parts.environment}`);
  const namespace = segments.join(":");
  parseNamespace(namespace);
  return namespace;
}

/**
 * Canonicalize a namespace string against policy.
 *
 * Every write path (store, recall, list, update, forget, export) rebuilds its
 * namespace through `buildNamespace`, so a stored record's namespace always
 * carries the policy's default environment. A read path that used the raw
 * operator string instead would filter on a namespace that no record ever
 * carries, and silently match nothing.
 *
 * Use this wherever a namespace arrives from operator configuration (for
 * example `providerOwnerNamespaces`) rather than from a tool call.
 */
export function canonicalizeNamespace(raw: string, config: PluginConfig): string {
  return buildNamespace(parseNamespace(raw), config);
}

/**
 * Validate a namespace string against policy without parsing its parts.
 * Convenience for the Qdrant filter path, where we already have a string
 * and just want to know whether it's safe to push into a filter.
 */
export function isValidNamespace(raw: string, config: PluginConfig): boolean {
  try {
    const parts = parseNamespace(raw);
    // Re-build to apply the default-environment fallback.
    buildNamespace(parts, config);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a Qdrant `must` filter for a namespace. The plugin never sends
 * a query without this filter on the owned collection — that's how
 * cross-namespace leakage is prevented.
 */
export function namespaceFilter(raw: string): {
  key: "must";
  filter: { key: "field"; field: { key: "namespace" }; match: { value: string } }[];
} {
  return {
    key: "must",
    filter: [
      {
        key: "field",
        field: { key: "namespace" },
        match: { value: raw },
      },
    ],
  };
}
