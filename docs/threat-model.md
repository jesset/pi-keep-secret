# Threat Model

How pi-keep-secret reasons about secrets in pi coding-agent sessions: what
is worth protecting, from whom, what the extension covers, and — as
importantly — what it deliberately does not.

The user-facing summary lives in the
[README](../README.md#threat-model--limitations); this document is the full
framework.

## Assets

- **Credentials that appear inside a session.** API keys pasted into a
  prompt (deliberately or accidentally), tokens and passwords read out of
  files by tools and echoed into tool results, secrets embedded in logs or
  config fragments the agent inspects, private key material and JWTs the
  session happens to process.
- **The session context itself.** Once a secret enters the conversation
  history, every subsequent model request would re-ship it — including
  re-projections such as compaction summaries and branch summaries — unless
  something rewrites it on the way out. That "every subsequent request"
  property is why per-request, in-process masking (rather than a one-time
  scrub) is the design center.

## Adversaries

- **Primary: the model provider and its logging surfaces.** Anyone who can
  read what the provider receives or records: request logs, abuse-review
  queues, analytics pipelines, third-party subprocessors, or a compromised
  provider account. The extension's contract with this adversary is simple:
  everything that arrives contains placeholders only.
- **Secondary: exfiltration of session artifacts.** A party that obtains
  session transcripts or exports. **This adversary is explicitly out of
  scope**: transcripts keep real values by design (below).

## Covered

Every outbound model request leaving the pi process:

- **The main chain** — every turn of the conversation, re-masked every
  round (assistant history containing restored real values is masked again
  on the way out).
- **Cache warming.** Provider-side context cache population goes through
  the same egress hook; warmed content carries placeholders only.
- **Compaction summaries.** pi's built-in compaction is replaced entirely
  by a masked variant: the summarization request's input — conversation
  messages, the previous summary, custom instructions — is masked
  (judge-first, then regex) before it is serialized into the summary
  prompt; the stored summary is restored to real values locally.
- **Branch summaries.** The same masking chain covers branch-summary
  inputs and outputs.

Detection layers and their failure semantics:

- **Two chained layers.** An optional System One judge (classifier model)
  runs first — it needs the original text — followed by the regex pipeline,
  which idempotently skips already-issued placeholders. Either layer's hit
  issues a placeholder from the shared registry; one secret keeps one
  placeholder form for the session regardless of which layer detected it.
- **fail_closed everywhere a verdict is missing.** Judge classify errors,
  unanswered candidates, a missing classifier model (default policy), and
  candidates dropped by the batch-size guardrail are all masked as
  unverified. A down judge never means an unmasked request.
- **Compaction failure never falls back.** If the summarization call fails
  after retries, the compaction is cancelled — the session continues
  un-compacted — rather than falling back to pi's unmasked default
  compaction.
- **No stale-clean shortcuts.** Texts that were ever hit (or fail-closed,
  or degraded) are tombstoned in the clean cache and re-examined every
  round; the clean verdict requires both layers to pass.

## Explicitly not covered

- **Local disk.** Session transcripts, and everything the tools read and
  write, keep real values — that is the product's transparency contract.
  Local-disk protection (disk encryption, file permissions, endpoint
  compromise) is a separate concern.
- **Streaming display transient.** While an assistant response streams,
  the terminal briefly renders placeholder text; restoration happens when
  the message completes. A shoulder-surfer during streaming sees
  placeholders (not real values) — the exposure here is cosmetic, not a
  leak.
- **`before_agent_start` forced system prompts (partial last-mile coverage).** pi projects a forced system prompt *after* `context_with_system`. `pi-keep-secret` runs a synchronous `before_provider_request` scrubbing pass that masks regex-detectable secrets and already-confirmed session secrets in the final payload, covering forced prompts and post-loaded `context_with_system` extensions. Novel low-entropy passwords that appear only in a forced prompt do not go through the async judge layer.
- **Out-of-band model calls.** Direct `ctx.modelRegistry.*` calls from other extensions (including `codemode` model calls) or isolated subprocess sessions launched without this extension bypass `context_with_system` and `before_provider_request`.
- **Images and encoded credentials.** `ImageContent.data` is exempted byte-for-byte to avoid corrupting binary payloads, so secrets visible in pasted screenshots are not masked. Credentials transformed into Base64, hex, or URL-encoded forms (for example `kubectl get secret -o yaml`) are not decoded before detection.
- **Tool-layer exfiltration after transparent ingress restoration.** Because real values are restored before `tool_call` executes, an untrusted prompt injection that steers a tool to transmit or encode a secret externally is not blocked by this extension. Pair with tool-approval or outbound network controls in untrusted repositories.
- **`judge.onMissing: "regex_only"` degradation.** The one informed gap:
  with the judge configured but its classifier model missing, the default
  is fail-closed masking; the explicit `regex_only` choice degrades to the
  regex layer only, and low-entropy, regex-invisible secrets can then
  egress (including into compaction summary inputs). The degradation is
  visible: one-time notification, status-bar marker, `/keep-secret`
  counters, and the self-test reporting the password sample as failing.

## Known behavioral trade-offs

- **Model awareness.** The model may notice consistent placeholders and
  comment on them. No leak is implied — the provider only ever sees
  placeholders.
- **Restoration illusion.** When the assistant appears to quote a real
  key, the model actually emitted a placeholder; the ingress restoration
  layer produced the real text locally. Transparency by design.
- **Form unification.** One secret, one placeholder form per session —
  chosen by whichever layer issued it first. Cost: a fail-closed turn can
  pin the judge's template shape for a secret a regex detector would have
  shaped differently, and detector-template fidelity yields to model-side
  coherence. Executing tools always receive the restored real value
  regardless.

## Trust boundaries

- **The judge provider must be as trusted as the main provider.** Judge
  questions carry the *candidate-bearing message text* to the classifier
  endpoint (System One / OpenAI Decisions wire). That is by construction:
  judging requires the original text. Point the judge at a provider inside
  the same trust boundary as your main session model — e.g. a gateway you
  operate. If no such endpoint exists, run regex-only (omit the `judge`
  section) rather than sending text to a less-trusted party.
- **A local judge turns that trust requirement into a structural
  guarantee.** Deploying the classifier inside the local domain — llama.cpp
  on the same machine (every chat model doubles as a `llama-cpp-classify`
  classifier) or a LiteLLM gateway / protocol-compatible endpoint on the
  LAN — keeps the candidate-bearing text of judge calls from ever crossing
  the local boundary. The only traffic that still leaves is the main
  conversation and its re-projections, which carry placeholders only. Real
  values then exist solely in local processes (pi and the local judge) and
  on local disk (session files). This does not shrink the scope above: a
  compromised local machine or readable local disk stays out of scope —
  the guarantee is about network topology, not endpoint security.
- **The extension itself runs in-process with full session access.** It is
  code you install into pi; review it like any other extension. It makes
  no network calls of its own — only the session's existing model requests
  (plus judge questions when configured).
- **Placeholders are derived with a per-session random HMAC key.** By default, each session's `PlaceholderRegistry` generates an ephemeral 256-bit random key and derives placeholder hash segments via `base32(HMAC-SHA256(sessionKey, secret))`. Within a session, the same secret maps deterministically to the same placeholder so prompt-cache prefixes stay stable. Across sessions, placeholders are unlinkable and low-entropy secrets (short passwords or PINs) cannot be brute-forced offline from provider logs. Placeholders still reveal the secret's *shape class* (for example `sk-` or `key-`), and any secret pasted into a model session should still be rotated according to your security policy.
