/**
 * Placeholder registry: in-process Map<placeholder, secret> plus a reverse
 * index Map<secret, placeholder>, session-scoped, capped at 5000 LRU entries.
 *
 * Lifecycle: created with the extension factory (one closure state per
 * session), dies with the process; no cross-process sharing or persistence
 * (spec #1 Implementation Decisions).
 *
 * Access surface (shared by T3 restoration / T5 judge):
 * - `issue(secret, template)`: issue a placeholder. **First-issuer-wins**
 *   (ticket #21): the first template that issues a secret pins its
 *   placeholder form for the session; later `template` arguments are only
 *   suggestions — one secret must never reach the provider in two different
 *   forms. Re-issuing refreshes the LRU order.
 * - Hash-collision fallback: when the computed placeholder already maps to a
 *   *different* secret, append "x" until free (reference secret_mask.py
 *   `_placeholder` ph+"x" strategy, applied at registry write). The reuse
 *   path never runs collision logic (its form is already pinned).
 * - `has`/`get`: idempotent filtering for the masking layer (skip spans that
 *   are already placeholders) and restoration lookups.
 * - `snapshot()`: placeholder→secret copy (tokens for engine unmaskText).
 *
 * LRU eviction keeps both indexes consistent: evicting a placeholder entry
 * drops its reverse entry too, so a post-eviction re-issue deterministically
 * follows the current template suggestion (no stale-form resurrection).
 */
import { randomBytes } from "node:crypto";
import { makePlaceholder, redactText, type Span } from "../engine/index.ts";

/** Default capacity cap (aligned with the reference implementation 5000 LRU). */
const DEFAULT_LIMIT = 5000;
/** Default placeholder hash length (same default as engine makePlaceholder). */
const DEFAULT_HASH_LENGTH = 12;

/** 注册表条目层级：confirmed（已确认密钥）与 ephemeral（fail_closed 未验证兜底）分池 LRU，
 *  防止海量未验证词元驱逐已确认密钥映射。 */
export type PlaceholderTier = "confirmed" | "ephemeral";

export interface PlaceholderRegistryOptions {
	/** Capacity cap per tier, default 5000; LRU-evicts the oldest writes beyond it. */
	limit?: number;
	/** Placeholder hash length, default 12. */
	hashLength?: number;
	/**
	 * 会话级 HMAC 密钥：缺省（undefined）自动生成每会话独立的 256-bit 随机密钥，
	 * 防低熵密钥离线字典爆破与跨会话指纹关联；传 `null` 显式回退无密钥 SHA-256。
	 */
	hmacKey?: Uint8Array | string | null;
}

export interface PlaceholderRegistry {
	/** Issue a placeholder for a secret (deterministic; "x" suffix on hash
	 *  collision; first-issuer-wins across templates; write refreshes LRU). */
	issue(secret: string, template: string, tier?: PlaceholderTier): string;
	/** Whether the value is already a placeholder in this registry (idempotent filtering). */
	has(placeholder: string): boolean;
	/** Placeholder → secret; undefined when unregistered. */
	get(placeholder: string): string | undefined;
	/** Full placeholder→secret copy (restoration tokens; mutating the copy does not affect the registry). */
	snapshot(): Map<string, string>;
	/** Confirmed-only placeholder→secret copy (excludes ephemeral fail_closed churn; used for last-mile payload scrubbing). */
	confirmedSnapshot(): Map<string, string>;
	/** Per-placeholder minimum truncated-prefix overlap length (guards against static-prefix false restoration). */
	minPrefixLengths(): Map<string, number>;
	/** Current entry count. */
	readonly size: number;
	/** Clear (session end / tests). */
	clear(): void;
}

/** Span 掩码共享尾段：注册表幂等过滤（已是本注册表伪值的 span 跳过，防嵌
 *  套）→ redactText（注入注册表签发器：确定性伪值 + 碰撞兑底 + LRU 写入）。
 *  regex 管线阶段与 judge 层（命中/兑底 span）同形去重；返回应用后的文本
 *  与应用的 span 数（0 = 原样返回）。置于此处供掩码管线与 judge 层共用，
 *  避免两模块经掩码管线 barrel 形成环依赖。 */
export function redactSpansWithRegistry(
	text: string,
	spans: readonly Span[],
	registry: PlaceholderRegistry,
	templates: Map<string, string>,
	tier: PlaceholderTier = "confirmed",
): { text: string; applied: number } {
	const applicable = spans.filter((span) => !registry.has(text.slice(span.start, span.end)));
	if (applicable.length === 0) {
		return { text, applied: 0 };
	}
	return {
		text: redactText(text, applicable, templates, {
			issuePlaceholder: (secret, detector) => registry.issue(secret, templates.get(detector)!, tier),
		}).text,
		applied: applicable.length,
	};
}

/** Create an in-process placeholder registry. */
export function createPlaceholderRegistry(
	options: PlaceholderRegistryOptions = {},
): PlaceholderRegistry {
	const limit = options.limit ?? DEFAULT_LIMIT;
	const hashLength = options.hashLength ?? DEFAULT_HASH_LENGTH;
	const hmacKey: Uint8Array | string | undefined =
		options.hmacKey === null ? undefined : (options.hmacKey ?? randomBytes(32));
	/** Confirmed secrets: placeholder → secret (LRU isolated from fail_closed churn). */
	const confirmed = new Map<string, string>();
	/** Ephemeral fail_closed candidates: placeholder → secret (independent LRU pool). */
	const ephemeral = new Map<string, string>();
	/** secret → { placeholder, tier } (first-issued form; kept in lockstep with both pools). */
	const reverse = new Map<string, { placeholder: string; tier: PlaceholderTier }>();
	/** placeholder → minimum safe truncated-prefix length (covers static prefix + ≥4 hash chars). */
	const prefixMins = new Map<string, number>();

	const poolFor = (tier: PlaceholderTier): Map<string, string> =>
		tier === "confirmed" ? confirmed : ephemeral;

	const lookup = (placeholder: string): string | undefined =>
		confirmed.get(placeholder) ?? ephemeral.get(placeholder);

	const computeMinPrefix = (placeholder: string, template: string): number => {
		const hashIndex = template.indexOf("{hash}");
		if (hashIndex < 0 || hashLength < 4) {
			return placeholder.length; // 无 {hash} 或极短哈希：禁止截断前缀猜测
		}
		const base = Math.min(20, Math.floor(placeholder.length / 2));
		return Math.min(placeholder.length, Math.max(base, hashIndex + Math.min(hashLength, 4)));
	};

	/** Evict the oldest entries beyond the cap in one pool, cleaning their reverse mappings. */
	const evict = (pool: Map<string, string>): void => {
		while (pool.size > limit) {
			const oldest = pool.keys().next().value;
			if (oldest === undefined) break;
			const secret = pool.get(oldest);
			pool.delete(oldest);
			prefixMins.delete(oldest);
			if (secret !== undefined && reverse.get(secret)?.placeholder === oldest) {
				reverse.delete(secret);
			}
		}
	};

	return {
		issue(secret, template, tier = "confirmed") {
			const pinned = reverse.get(secret);
			if (pinned !== undefined) {
				// Promote ephemeral → confirmed in place while preserving first-issued form.
				if (pinned.tier === "ephemeral" && tier === "confirmed") {
					ephemeral.delete(pinned.placeholder);
					confirmed.set(pinned.placeholder, secret);
					reverse.set(secret, { placeholder: pinned.placeholder, tier: "confirmed" });
					evict(confirmed);
					return pinned.placeholder;
				}
				const pool = poolFor(pinned.tier);
				pool.delete(pinned.placeholder);
				pool.set(pinned.placeholder, secret);
				evict(pool);
				return pinned.placeholder;
			}
			let placeholder = makePlaceholder(secret, template, hashLength, hmacKey);
			while (lookup(placeholder) !== undefined && lookup(placeholder) !== secret) {
				placeholder += "x";
			}
			const pool = poolFor(tier);
			pool.delete(placeholder);
			pool.set(placeholder, secret);
			reverse.set(secret, { placeholder, tier });
			prefixMins.set(placeholder, computeMinPrefix(placeholder, template));
			evict(pool);
			return placeholder;
		},
		has(placeholder) {
			return confirmed.has(placeholder) || ephemeral.has(placeholder);
		},
		get(placeholder) {
			return lookup(placeholder);
		},
		snapshot() {
			return new Map([...ephemeral, ...confirmed]);
		},
		confirmedSnapshot() {
			return new Map(confirmed);
		},
		minPrefixLengths() {
			return new Map(prefixMins);
		},
		get size() {
			return confirmed.size + ephemeral.size;
		},
		clear() {
			confirmed.clear();
			ephemeral.clear();
			reverse.clear();
			prefixMins.clear();
		},
	};
}
