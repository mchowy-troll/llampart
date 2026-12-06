/**
 * Cache configuration constants
 */

/**
 * Default TTL (Time-To-Live) for cache entries in milliseconds
 * @default 5 minutes
 */
export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Default maximum number of entries in a cache
 * @default 100
 */
export const DEFAULT_CACHE_MAX_ENTRIES = 100;

/**
 * TTL for model props cache in milliseconds
 * Props don't change frequently, so we can cache them longer
 * @default 10 minutes
 */
export const MODEL_PROPS_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Maximum number of model props to cache
 * @default 50
 */
export const MODEL_PROPS_CACHE_MAX_ENTRIES = 50;

/**
 * Maximum number of MCP resources to cache
 * @default 50
 */
export const MCP_RESOURCE_CACHE_MAX_ENTRIES = 50;

/**
 * TTL for MCP resource cache entries in milliseconds
 * @default 5 minutes
 */
export const MCP_RESOURCE_CACHE_TTL_MS = 5 * 60 * 1000;
