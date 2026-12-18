/**
 * 内置默认 regex 检测器集（出厂默认；T4 起可由 JSON 配置整体替换）。
 * 模式对齐规格 #1 用户故事 2 的已知格式清单，形状保守：定长格式带
 * 尾部断言，避免截断命中破坏数据。
 *
 * T4 补全：PEM 私钥（多行 BEGIN PRIVATE KEY 块，RSA/EC/DSA/OPENSSH/
 * ENCRYPTED 变体）与 JWT（eyJ 三段，每段 ≥10 字符，截断两段不命中）。
 */
import type { RegexDetectorSpec } from "../engine/index.ts";

export const DEFAULT_DETECTOR_SPECS: RegexDetectorSpec[] = [
	{
		name: "openai-key",
		// sk-ant- 由独立的 anthropic-key 检测器覆盖，避免前缀冲突
		pattern: "sk-(?!ant-)[A-Za-z0-9_-]{20,}",
		template: "sk-{hash}",
	},
	{
		name: "anthropic-key",
		pattern: "sk-ant-[A-Za-z0-9_-]{20,}",
		template: "sk-ant-{hash}",
	},
	{
		name: "github-pat",
		pattern: "ghp_[A-Za-z0-9]{36,}(?![A-Za-z0-9])",
		template: "ghp_{hash}",
	},
	{
		name: "github-token",
		pattern: "(?:github_pat_[A-Za-z0-9_]{20,}|gh[ousr]_[A-Za-z0-9]{36,})(?![A-Za-z0-9_])",
		template: "gho_{hash}",
	},
	{
		name: "aws-access-key-id",
		pattern: "AKIA[0-9A-Z]{16}(?![0-9A-Z])",
		template: "AKIA{hash}",
	},
	{
		name: "aws-temp-access-key-id",
		pattern: "ASIA[0-9A-Z]{16}(?![0-9A-Z])",
		template: "ASIA{hash}",
	},
	{
		name: "google-api-key",
		pattern: "AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])",
		template: "AIza{hash}",
	},
	{
		name: "slack-bot-token",
		pattern: "xoxb-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])",
		template: "xoxb-{hash}",
	},
	{
		name: "slack-token",
		pattern: "(?:xox[par]-[A-Za-z0-9-]{10,}|xapp-[0-9]+-[A-Za-z0-9-]+)(?![A-Za-z0-9-])",
		template: "xoxp-{hash}",
	},
	{
		name: "stripe-key",
		pattern: "(?:sk|rk)_live_[A-Za-z0-9]{20,}(?![A-Za-z0-9])",
		template: "sk_live_{hash}",
	},
	{
		name: "gitlab-pat",
		pattern: "glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
		template: "glpat-{hash}",
	},
	{
		name: "npm-token",
		pattern: "npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])",
		template: "npm_{hash}",
	},
	{
		name: "pypi-token",
		pattern: "pypi-[A-Za-z0-9_-]{50,}(?![A-Za-z0-9_-])",
		template: "pypi-{hash}",
	},
	{
		name: "huggingface-token",
		pattern: "hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9])",
		template: "hf_{hash}",
	},
	{
		// 多行 PEM 私钥块（含 RSA/EC/DSA/OPENSSH/ENCRYPTED 标签变体）；
		// [\s\S]*? 跨行非贪婪配对 BEGIN/END，整块替换
		name: "pem-private-key",
		pattern: "-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\\s\\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----",
		// 伪值仍是合法形状的 PEM 块（模型按“一块私钥”对待）
		template: "-----BEGIN PRIVATE KEY-----\n{hash}\n-----END PRIVATE KEY-----",
	},
	{
		name: "pgp-private-key",
		pattern: "-----BEGIN PGP PRIVATE KEY BLOCK-----[\\s\\S]*?-----END PGP PRIVATE KEY BLOCK-----",
		template: "-----BEGIN PGP PRIVATE KEY BLOCK-----\n{hash}\n-----END PGP PRIVATE KEY BLOCK-----",
	},
	{
		// JWT：eyJ 起头的三段 base64url（header.payload.signature），
		// 每段 ≥10 字符，两段截断不命中
		name: "jwt",
		pattern: "eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}",
		// 三段 {hash} 均替换为同一哈希段，保持三段 JWT 形状
		template: "eyJ{hash}.{hash}.{hash}",
	},
	{
		// URI Basic Auth / 数据库连接串密码（scheme://user:password@host），仅替换密码段
		name: "uri-basic-auth",
		pattern: "(?<=\\b[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\\/\\/[^\\s:@/]{0,64}:)[^\\s@/]{4,}(?=@[^\\s/:]+)",
		template: "{hash}",
	},
];
