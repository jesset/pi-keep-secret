/**
 * ticket #5 验收用例（接缝 1）：回程还原——脚本化响应回显的伪值在
 * transcript 落盘与工具执行之前还原为真值。参考 GitHub issue
 * jesset/pi-keep-secret#5 的 Acceptance criteria 逐条落成用例。
 *
 * 断言只看外部行为：假供应商收到什么（供应商视角，只见过伪值、只能
 * 回显伪值）、本地 transcript 与工具执行收到什么（真值）。
 */
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { createHarnessSession, requestText, type ProviderRequest } from "../src/harness/fake-session.ts";

/** 正式扩展入口（目录扩展 index.ts 工厂：出站掩码 + 回程还原组合）。 */
const EXTENSION_ENTRY = join(import.meta.dir, "..", "extension", "index.ts");

/** 真值样本（形状对齐内置默认 openai-key 检测器）。 */
const OPENAI_KEY = "sk-live-abcdefghijklmnopqrst";

/** 从供应商视角请求里提取实际收到的 sk- 伪值（会话级 HMAC 每次不同）。 */
function seenSkPlaceholder(req: ProviderRequest): string {
	const match = requestText(req).match(/sk-[A-Z2-7]{12}/);
	if (!match) {
		throw new Error("expected provider request to contain an sk- placeholder");
	}
	return match[0];
}

/** 记录 cmd 参数的探针工具（bash 透明性验收的进程内等价物：fauxToolCall
 * 路径 + 记录工具；真 bash 对真模型的验证见 research/probe.ts 探针实验 2）。 */
const runCmdParams = Type.Object({
	cmd: Type.String(),
	env: Type.Optional(Type.Record(Type.String(), Type.String())),
});

function runCmdTool(seenCmds: string[]): ToolDefinition<typeof runCmdParams> {
	return {
		name: "run_cmd",
		label: "Run Cmd",
		description: "Runs a command.",
		parameters: runCmdParams,
		execute: async (_id, input) => {
			seenCmds.push(input.cmd);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
}

describe("T3 回程还原：message_end + tool_call", () => {
	test("脚本化文本响应回显伪值：transcript 落真值，供应商全程只见伪值", async () => {
		const h = await createHarnessSession({ extensionPaths: [EXTENSION_ENTRY] });
		try {
			let ph = "";
			// 供应商只见过伪值，脚本化回显实际收到的会话级伪值
			h.provider.setScript([
				(req) => {
					ph = seenSkPlaceholder(req);
					return { text: `the key is ${ph}` };
				},
			]);
			await h.session.prompt(`use my key ${OPENAI_KEY}`);

			// 供应商视角：出站只见伪值
			const [request] = h.provider.requests();
			expect(requestText(request)).toContain(ph);
			expect(requestText(request)).not.toContain(OPENAI_KEY);
			// 本地 transcript：助手文本已还原为真值
			expect(h.session.getLastAssistantText()).toBe(`the key is ${OPENAI_KEY}`);

			// 还原后的助手历史进入本地 transcript；下一轮出站重新掩码（会话内确定性）
			h.provider.setScript([{ text: "ok" }]);
			await h.session.prompt("again");
			const requests = h.provider.requests();
			const last = requests[requests.length - 1];
			expect(requestText(last)).not.toContain(OPENAI_KEY);
			expect(requestText(last)).toContain(ph);
		} finally {
			h.dispose();
		}
	});

	test("脚本化 toolCall 参数回显伪值：工具实际执行参数与 transcript 均为真值", async () => {
		const seenCmds: string[] = [];
		const h = await createHarnessSession({
			extensionPaths: [EXTENSION_ENTRY],
			customTools: [runCmdTool(seenCmds)],
		});
		try {
			// 供应商回 toolCall：参数里只有它见过的伪值（含深嵌套 env 值）
			h.provider.setScript([
				(req) => {
					const ph = seenSkPlaceholder(req);
					return {
						toolCall: {
							name: "run_cmd",
							arguments: {
								cmd: `export KEY=${ph}`,
								env: { auth: `Bearer ${ph}` },
							},
						},
					};
				},
				{ text: "done" },
			]);
			await h.session.prompt(`rotate the key ${OPENAI_KEY}`);

			// 工具实际执行参数为真值（message_end 还原在工具执行之前生效）
			expect(seenCmds).toEqual([`export KEY=${OPENAI_KEY}`]);
			// 本地 transcript：toolCall 参数（含深嵌套 env.auth）保留真值
			const transcript = JSON.stringify(h.session.messages);
			expect(transcript).toContain(`export KEY=${OPENAI_KEY}`);
			expect(transcript).toContain(`Bearer ${OPENAI_KEY}`);
			// 供应商视角：全部请求只见伪值
			expect(h.provider.requests()).toHaveLength(2);
			for (const request of h.provider.requests()) {
				expect(requestText(request)).not.toContain(OPENAI_KEY);
			}
		} finally {
			h.dispose();
		}
	});

	test("脚本化 thinking 回显伪值：transcript 的 thinking 块落真值", async () => {
		const h = await createHarnessSession({ extensionPaths: [EXTENSION_ENTRY] });
		try {
			let ph = "";
			h.provider.setScript([
				(req) => {
					ph = seenSkPlaceholder(req);
					return { text: "ack", thinking: `用户密钥是 ${ph}，我用它部署` };
				},
			]);
			await h.session.prompt(`use my key ${OPENAI_KEY}`);

			// 本地 transcript：thinking 块已还原为真值
			const transcript = JSON.stringify(h.session.messages);
			expect(transcript).toContain(`用户密钥是 ${OPENAI_KEY}，我用它部署`);
			expect(transcript).not.toContain(ph);
		} finally {
			h.dispose();
		}
	});

	test("max_tokens 截断的半个伪值：尾部前缀兑底还原为完整真值", async () => {
		const h = await createHarnessSession({ extensionPaths: [EXTENSION_ENTRY] });
		try {
			// 流式在伪值中间被截断：只剩伪值前 len-4 位（尾部重叠 ≥ min(20, len/2)）
			h.provider.setScript([
				(req) => {
					const ph = seenSkPlaceholder(req);
					const truncated = ph.slice(0, ph.length - 4);
					return { text: `deploying with ${truncated}` };
				},
			]);
			await h.session.prompt(`deploy with ${OPENAI_KEY}`);

			// 本地 transcript：半个伪值按前缀兑底还原为完整真值
			expect(h.session.getLastAssistantText()).toBe(`deploying with ${OPENAI_KEY}`);
		} finally {
			h.dispose();
		}
	});

	test("无伪值的响应消息零改动（幂等）：注册表非空也不误还原", async () => {
		const h = await createHarnessSession({ extensionPaths: [EXTENSION_ENTRY] });
		try {
			// 第一轮掩码签发伪值（注册表非空）；响应不含任何伪值
			const PLAIN = "部署完成，未回显任何凭据。";
			let ph = "";
			h.provider.setScript([
				(req) => {
					ph = seenSkPlaceholder(req);
					return { text: PLAIN, thinking: "nothing to echo" };
				},
			]);
			await h.session.prompt(`use my key ${OPENAI_KEY}`);

			// 助手消息零改动：文本与 thinking 原样落盘
			expect(h.session.getLastAssistantText()).toBe(PLAIN);
			const transcript = JSON.stringify(h.session.messages);
			expect(transcript).toContain("nothing to echo");
			expect(transcript).not.toContain(ph);
		} finally {
			h.dispose();
		}
	});

	test("tool_call 第二道兑底：message_end 还原被后续改写回伪值时，工具仍拿真值执行", async () => {
		// 央具扩展（inline 工厂在 extensionPaths 之后注册，message_end 在我们
		// 之后运行）：把已还原的 toolCall 参数改写回伪值，模拟绕过 message_end
		// 还原、带着伪值到达工具执行的路径
		let remasked = false;
		let ph = "";
		const remaskingFixture = (pi: ExtensionAPI): void => {
			pi.on("message_end", (event) => {
				if (event.message.role !== "assistant") return undefined;
				const content = event.message.content.map((block) => {
					if (block.type !== "toolCall") return block;
					remasked = true;
					return {
						...block,
						arguments: JSON.parse(
							JSON.stringify(block.arguments).split(OPENAI_KEY).join(ph),
						),
					};
				});
				return { message: { ...event.message, content } };
			});
		};
		const seenCmds: string[] = [];
		const h = await createHarnessSession({
			extensionPaths: [EXTENSION_ENTRY],
			extensionFactories: [remaskingFixture],
			customTools: [runCmdTool(seenCmds)],
		});
		try {
			h.provider.setScript([
				(req) => {
					ph = seenSkPlaceholder(req);
					return { toolCall: { name: "run_cmd", arguments: { cmd: `export KEY=${ph}` } } };
				},
				{ text: "done" },
			]);
			await h.session.prompt(`rotate the key ${OPENAI_KEY}`);

			// 央具确实把参数改写回了伪值（模拟路径生效，非空转）
			expect(remasked).toBe(true);
			// 工具仍拿真值执行：tool_call 钩子在执行前原位还原了 event.input
			expect(seenCmds).toEqual([`export KEY=${OPENAI_KEY}`]);
		} finally {
			h.dispose();
		}
	});

	test("toolCall 参数对象键含密钥时：出站掩码对象键且回程还原对象键", async () => {
		const seenMaps: Record<string, string>[] = [];
		const mapParams = Type.Object({
			mapping: Type.Record(Type.String(), Type.String()),
		});
		const mapTool: ToolDefinition<typeof mapParams> = {
			name: "apply_map",
			label: "Apply Map",
			description: "Applies a key-value map.",
			parameters: mapParams,
			execute: async (_id, input) => {
				seenMaps.push(structuredClone(input.mapping));
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const h = await createHarnessSession({
			extensionPaths: [EXTENSION_ENTRY],
			customTools: [mapTool],
		});
		try {
			let ph = "";
			h.provider.setScript([
				(req) => {
					ph = seenSkPlaceholder(req);
					return {
						toolCall: {
							name: "apply_map",
							arguments: { mapping: { [ph]: "prod" } },
						},
					};
				},
				{ text: "done" },
			]);
			await h.session.prompt(`bind key ${OPENAI_KEY}`);
			// 工具执行收到还原后的真实对象键
			expect(seenMaps).toEqual([{ [OPENAI_KEY]: "prod" }]);
			// 下一轮携带助手历史出站时，对象键被重新掩码，不泄漏明文
			const secondReq = h.provider.requests()[1]!;
			expect(requestText(secondReq)).not.toContain(OPENAI_KEY);
			expect(JSON.stringify(secondReq.messages)).not.toContain(OPENAI_KEY);
			expect(JSON.stringify(secondReq.messages)).toContain(ph);
		} finally {
			h.dispose();
		}
	});
});
