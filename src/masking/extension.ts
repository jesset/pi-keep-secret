/**
 * 出站掩码扩展工厂（ADR-0001：单扩展单次遍历）：注册 `context_with_system`，
 * 对请求本地副本的文本叶调用掩码管线的统一出站入口——配置 judge 时按消息
 * 并发异步掩码（judge 层判定原文 → regex 兜底 → Clean Verdict 一次写入），
 * 未配置 judge 时同步快路径（regex 检测，零 Promise 成本）。原 judge/regex
 * 双 hook 串联与「judge 必须先注册」的顺序契约已随管线内聚消失。
 *
 * 掩码管线（createMaskingPipeline）持有检测器、伪值注册表、clean cache 与
 * judge 层（若接线），会话生命周期状态；回程还原（T3）/掩码压缩（T6）共享
 * 同一管线实例（传 `pipeline` 复用）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	candidateSpans,
	compileRegexDetector,
	detectRegexSpans,
	extractCandidates,
	mergeSpans,
} from "../engine/index.ts";
import { DEFAULT_DETECTOR_SPECS } from "./detectors.ts";
import {
	createMaskingPipeline,
	type AnyMaskingPipeline,
	type MaskingPipelineOptions,
} from "./pipeline.ts";
import { redactSpansWithRegistry } from "./registry.ts";
import { maskMessageTree, maskMessageTreeAsync, maskToolCallArgumentKeys } from "./walk.ts";

const EMERGENCY_DETECTOR = "keep-secret-emergency";
const emergencyDetectors = DEFAULT_DETECTOR_SPECS.map(compileRegexDetector);
const emergencyTemplates = new Map<string, string>([
	...emergencyDetectors.map((d): [string, string] => [d.name, d.template]),
	[EMERGENCY_DETECTOR, "key-{hash}"],
]);

/** 出站钩子未预期异常时的末级本地 fail_closed 兜底，防止宿主 ExtensionRunner.emitContext
 *  吞错后放行明文。 */
function applyEmergencyFailClosed(
	pipeline: AnyMaskingPipeline,
	messages: Parameters<typeof maskMessageTree>[0],
	ctx: ExtensionContext,
	error: unknown,
): { messages: Parameters<typeof maskMessageTree>[0] } {
	maskMessageTree(messages, (text) => {
		const regexHits = detectRegexSpans(emergencyDetectors, text);
		const afterRegex = redactSpansWithRegistry(
			text,
			regexHits,
			pipeline.registry,
			emergencyTemplates,
			"confirmed",
		).text;
		const candidateHits = mergeSpans(candidateSpans(extractCandidates(afterRegex), EMERGENCY_DETECTOR));
		return redactSpansWithRegistry(
			afterRegex,
			candidateHits,
			pipeline.registry,
			emergencyTemplates,
			"ephemeral",
		).text;
	});
	if (ctx.hasUI) {
		const msg = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(
			`pi-keep-secret: unexpected egress masking error, emergency fail_closed fallback applied — ${msg}`,
			"error",
		);
	}
	return { messages };
}

/** before_provider_request 末道清扫中永不触碰的结构/二进制/签名/工具 schema 键。 */
const PAYLOAD_EXEMPT_KEYS = new Set([
	"tools",
	"functions",
	"signature",
	"thinkingSignature",
	"textSignature",
	"thoughtSignature",
	"data",
	"image_url",
	"inlineData",
	"source",
	"model",
	"id",
	"tool_use_id",
	"call_id",
	"type",
	"role",
	"mimeType",
	"media_type",
	"name",
	"betas",
	"cache_control",
	"output_config",
	"fallbacks",
]);

/** 递归清扫供应商序列化载荷中的非豁免文本叶，仅在确实改写时返回新对象（零改动返回 undefined）。 */
function scrubProviderPayload(
	payload: unknown,
	scrub: (text: string) => string,
): unknown | undefined {
	let changed = false;
	const visited = new WeakSet<object>();

	const walk = (node: unknown): unknown => {
		if (typeof node === "string") {
			if (node.startsWith("data:")) {
				return node;
			}
			const next = scrub(node);
			if (next !== node) {
				changed = true;
			}
			return next;
		}
		if (node === null || typeof node !== "object") {
			return node;
		}
		if (visited.has(node)) {
			return node;
		}
		visited.add(node);
		if (Array.isArray(node)) {
			let arrChanged = false;
			const nextArr = node.map((item) => {
				const mapped = walk(item);
				if (mapped !== item) arrChanged = true;
				return mapped;
			});
			return arrChanged ? nextArr : node;
		}
		const record = node as Record<string, unknown>;
		let objChanged = false;
		const nextObj: Record<string, unknown> = {};
		for (const key of Object.keys(record)) {
			const val = record[key];
			if (PAYLOAD_EXEMPT_KEYS.has(key)) {
				nextObj[key] = val;
				continue;
			}
			// Anthropic 顶层 thinking 参数为配置对象，仅在值为字符串（thinking 内容块）时扫描
			if (key === "thinking" && typeof val !== "string") {
				nextObj[key] = val;
				continue;
			}
			const mapped = walk(val);
			if (mapped !== val) objChanged = true;
			nextObj[key] = mapped;
		}
		return objChanged ? nextObj : node;
	};

	const result = walk(payload);
	return changed ? result : undefined;
}

export interface EgressMaskingOptions extends MaskingPipelineOptions {
	/** 复用既有管线（与掩码压缩等扩展共享注册表）；提供时优先于 detectors/judge/registry/cleanCache。 */
	pipeline?: AnyMaskingPipeline;
}

/** 创建出站掩码扩展（ExtensionFactory）。检测器 pattern 非法时抛错（配置加载层上报扩展错误的既定语义）。 */
export function createEgressMaskingExtension(options: EgressMaskingOptions = {}) {
	const { pipeline: shared, ...pipelineOptions } = options;
	const pipeline: AnyMaskingPipeline = shared ?? createMaskingPipeline(pipelineOptions);

	return (pi: ExtensionAPI): void => {
		pi.on("context_with_system", (event, ctx) => {
			if ("mask" in pipeline) {
				// judge 接线：异步完整掩码（入口一次查 clean → judge → regex → 一次写）
				return maskMessageTreeAsync(event.messages, (text) => pipeline.mask(text, ctx))
					.then(() => {
						maskToolCallArgumentKeys(event.messages, pipeline.scrubResidual);
						return { messages: event.messages };
					})
					.catch((error) => applyEmergencyFailClosed(pipeline, event.messages, ctx, error));
			}
			// regex 快路径：同步掩码（clean cache 短路 → 检测 → 写入结论）
			try {
				maskMessageTree(event.messages, pipeline.maskText);
				maskToolCallArgumentKeys(event.messages, pipeline.scrubResidual);
				return { messages: event.messages };
			} catch (error) {
				return applyEmergencyFailClosed(pipeline, event.messages, ctx, error);
			}
		});

		// 末道纵深防线：覆盖 forced systemPrompt 及后置 context_with_system 扩展注入的残余明文
		pi.on("before_provider_request", (event) => {
			try {
				return scrubProviderPayload(event.payload, pipeline.scrubResidual);
			} catch {
				return undefined;
			}
		});
	};
}
