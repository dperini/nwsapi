import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

//#region scripts/lib/paths.mts
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const SOURCE_DIR = path.join(REPO_ROOT, "src");
const CORE_SOURCE_DIR = path.join(SOURCE_DIR, "core");
const REPO_SCRIPT_DIR = path.join(REPO_ROOT, "scripts");
const NAMING_CHECK_PATH = path.join(REPO_ROOT, "scripts/naming/check.mts");
const SVG_CHECK_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/svg/check.mts");
const UNICODE_ES5_CHECK_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/unicode-es5/check.mts");
const SCRIPT_ENTRYPOINT_CHECK_PATH = path.join(REPO_ROOT, "scripts/script-entrypoints/check.mts");
const API_DOC_PATH = path.join(REPO_ROOT, "docs/repo/selector/api.md");
const API_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/gen/api/markdown.mts");
const ENGINE_SOURCE_PATH = path.join(REPO_ROOT, "src/core/initialize/load.mts");
const ENGINE_BUILD_PATH = path.join(REPO_ROOT, "dist/nwsapi.js");
const ADAPTER_BUILD_PATH = path.join(REPO_ROOT, "dist/adapter/dom-selector.js");
const BENCHMARK_CACHE_PATH = path.join(REPO_ROOT, "scripts/bench/cache.bench.mts");
const BENCHMARK_MEMORY_PATH = path.join(REPO_ROOT, "scripts/bench/memory.bench.mts");
const BENCHMARK_SELECTORS_PATH = path.join(REPO_ROOT, "scripts/bench/selectors.bench.mts");
const ADAPTER_SOURCE_PATH = path.join(REPO_ROOT, "src/adapter/dom-selector.mts");
const TRAVERSAL_SOURCE_PATH = path.join(REPO_ROOT, "src/extension/traversal/register.mts");
const WPT_CANDIDATES_PATH = path.join(REPO_ROOT, "scripts/wpt/candidates/check.mts");
const UPSTREAM_HELPER_PATH = path.join(REPO_ROOT, "scripts/git/partial/submodule.mts");
const BROWSER_SETUP_PATH = path.join(REPO_ROOT, "scripts/browser.mts");
const TOOL_SETUP_PATH = path.join(REPO_ROOT, "scripts/setup/tools.mts");
const TAZE_CLI_PATH = path.join(REPO_ROOT, "node_modules/taze/bin/taze.mjs");
const WORKSPACE_PATH = path.join(REPO_ROOT, "pnpm-workspace.yaml");
const LINT_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/lint.mts");
const FORMAT_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/format.mts");
const TSRS_CLI_PATH = path.join(REPO_ROOT, "node_modules/@maschwenk/tsrs/bin/tsrs");
const TSC_CLI_PATH = path.join(REPO_ROOT, "node_modules/@typescript/native-preview/bin/tsgo");
const TYPECHECK_CONFIG_PATH = path.join(REPO_ROOT, ".config/tsconfig.check.json");
const COVERAGE_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/cover.mts");
const COMPILE_CACHE_DIR = path.join(os.tmpdir(), "nwsapi", "compile-cache");
const COVERAGE_SUMMARY_PATH = path.join(REPO_ROOT, "coverage/coverage-summary.json");
const WIN32$1 = process.platform === "win32";

//#endregion
//#region scripts/lib/platform.mts
const WIN32 = process.platform === "win32";

//#endregion
//#region scripts/lib/run-node.mts
function isMainModule(url, entry = process.argv[1]) {
	if (!entry) return false;
	const modulePath = fileURLToPath(url);
	try {
		return realpathSync(entry) === realpathSync(modulePath);
	} catch {
		return entry === modulePath;
	}
}

//#endregion
//#region scripts/codify/intent.mts
const STOP_WORDS = /* @__PURE__ */ new Set([
	"a",
	"all",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"in",
	"into",
	"is",
	"it",
	"my",
	"new",
	"of",
	"on",
	"or",
	"run",
	"that",
	"the",
	"this",
	"to",
	"up",
	"with"
]);
const CHECK_INTENT_TERMS = /* @__PURE__ */ new Set([
	"audit",
	"check",
	"lint",
	"scan",
	"validate",
	"verify"
]);
const UPDATE_INTENT_TERMS = /* @__PURE__ */ new Set([
	"update",
	"upgrade",
	"bump",
	"refresh"
]);
const TEST_INTENT_TERMS = /* @__PURE__ */ new Set([
	"test",
	"spec",
	"suite"
]);
const BENCH_INTENT_TERMS = /* @__PURE__ */ new Set([
	"bench",
	"benchmark",
	"perf",
	"profile"
]);
const BUILD_INTENT_TERMS = /* @__PURE__ */ new Set([
	"build",
	"compile",
	"bundle"
]);
const ALIAS_EXPANSIONS = [
	[/\bcode[-_\s]+(?:as|is)[-_\s]+law\b/g, "codify"],
	[/\bweb\s+platform\s+tests?\b/g, "wpt test"],
	[/\bwebassembly\b/g, "wasm"],
	[/\bpull\s+requests?\b/g, "pr"],
	[/\bclean\s+up\b/g, "clean sweep"],
	[/\bcleanup\b/g, "clean sweep"],
	[/\bnode_modules\b/g, "node_modules deps symlink"],
	[/\bdependencies\b/g, "dependency deps"],
	[/\bdeps\b/g, "deps dependency"]
];
function loadCommandRegistry(root = REPO_ROOT) {
	return JSON.parse(readFileSync(path.join(root, ".config/commands.json"), "utf8"));
}
function normalizeIntentText(text) {
	let normalized = text.toLowerCase().trim();
	for (const [pattern, replacement] of ALIAS_EXPANSIONS) normalized = normalized.replace(pattern, replacement);
	return normalized;
}
function stemIngToken(term) {
	const stem = term.slice(0, -3);
	if (/(?:tt|nn|pp)$/.test(stem)) return stem.slice(0, -1);
	return stem;
}
function stemToken(term) {
	if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
	if (term.length > 4 && /(?:ch|sh|x|z)es$/.test(term)) return term.slice(0, -2);
	if (term.length > 5 && term.endsWith("ing")) return stemIngToken(term);
	if (term.length > 3 && term.endsWith("s") && !/(?:ss|us|is)$/.test(term)) return term.slice(0, -1);
	return term;
}
function tokenizeIntent(text) {
	return normalizeIntentText(text).split(/[^a-z0-9:_-]+/).flatMap((piece) => piece === "node_modules" ? [piece] : piece.split(/[:_-]+/)).filter((term) => term.length > 1 && !STOP_WORDS.has(term)).map(stemToken);
}
function buildDocumentTokens(entry) {
	const nameTokens = new Set(tokenizeIntent(entry.name));
	const keywordTokens = new Set(entry.keywords.flatMap((keyword) => tokenizeIntent(keyword)));
	const intentTokens = new Set((entry.intents ?? []).flatMap((phrase) => tokenizeIntent(phrase)));
	const replaceTokens = new Set((entry.replaces ?? []).flatMap((cmd) => tokenizeIntent(cmd)));
	const categoryTokens = new Set(tokenizeIntent(entry.category));
	const descTokens = new Set(tokenizeIntent(entry.description));
	return {
		entry,
		nameTokens,
		keywordTokens,
		intentTokens,
		replaceTokens,
		categoryTokens,
		descTokens,
		allTokens: /* @__PURE__ */ new Set([
			...nameTokens,
			...keywordTokens,
			...intentTokens,
			...replaceTokens,
			...categoryTokens,
			...descTokens
		])
	};
}
function computeTermScore(term, idf, doc) {
	let score = 0;
	if (doc.nameTokens.has(term)) score += 20 * idf;
	if (doc.intentTokens.has(term)) score += 18 * idf;
	if (doc.keywordTokens.has(term)) score += 14 * idf;
	if (doc.replaceTokens.has(term)) score += 12 * idf;
	if (doc.categoryTokens.has(term)) score += 8 * idf;
	if (doc.descTokens.has(term)) score += 5 * idf;
	return score;
}
const VERB_RULES = [
	{
		terms: CHECK_INTENT_TERMS,
		factor: 1.25,
		matches: (e, n) => e.category === "check" || n.endsWith(":check") || n.startsWith("check:")
	},
	{
		terms: UPDATE_INTENT_TERMS,
		factor: 1.35,
		matches: (_e, n) => n.endsWith(":update") || n.startsWith("update")
	},
	{
		terms: TEST_INTENT_TERMS,
		factor: 1.3,
		matches: (e, n) => e.category === "test" || n.startsWith("test:") || n === "test"
	},
	{
		terms: BENCH_INTENT_TERMS,
		factor: 1.3,
		matches: (e, n) => e.category === "bench" || n.startsWith("bench:") || n === "bench"
	},
	{
		terms: BUILD_INTENT_TERMS,
		factor: 1.3,
		matches: (e, n) => e.category === "build" || n === "build" || n.endsWith(":build")
	}
];
function computeVerbMultiplier(terms, entry) {
	let mult = 1;
	const name = entry.name.toLowerCase();
	for (const rule of VERB_RULES) if (terms.some((t) => rule.terms.has(t)) && rule.matches(entry, name)) mult *= rule.factor;
	return mult;
}
function computePhraseBonus(rawNormalized, entry) {
	let bonus = 0;
	const lowerName = entry.name.toLowerCase();
	if (lowerName === rawNormalized) bonus += 150;
	else if (rawNormalized.length >= 3 && (lowerName.includes(rawNormalized) || rawNormalized.includes(lowerName))) bonus += 45;
	for (const intentPhrase of entry.intents ?? []) {
		const normalizedPhrase = normalizeIntentText(intentPhrase);
		if (normalizedPhrase === rawNormalized) bonus += 130;
		else if (normalizedPhrase.length >= 4 && (rawNormalized.includes(normalizedPhrase) || normalizedPhrase.includes(rawNormalized))) bonus += 55;
	}
	for (const replaced of entry.replaces ?? []) {
		const normalizedReplace = replaced.toLowerCase().trim();
		if (normalizedReplace.length >= 3 && rawNormalized.includes(normalizedReplace)) bonus += 70;
	}
	return bonus;
}
function applyIntentBonuses(baseScore, matchedTerms, terms, normalizedIntent, entry) {
	let score = baseScore + computePhraseBonus(normalizedIntent, entry);
	if (terms.length > 1) score *= 1 + matchedTerms / terms.length * .6;
	if (entry.featured) score *= 1.12;
	score *= computeVerbMultiplier(terms, entry);
	return Math.round(score * 100) / 100;
}
function rankCommandIntent(commands, intent, limit = 8) {
	const normalizedIntent = normalizeIntentText(intent);
	const terms = [...new Set(tokenizeIntent(intent))];
	if (terms.length === 0) return commands.filter((entry) => entry.featured).toSorted((left, right) => left.name.localeCompare(right.name)).slice(0, limit).map((entry) => ({
		name: entry.name,
		invocation: `pnpm run ${entry.name}`,
		category: entry.category,
		description: entry.description,
		mutates: Boolean(entry.mutates),
		dryRun: Boolean(entry.dryRun),
		score: 1
	}));
	const docs = commands.map(buildDocumentTokens);
	const totalDocs = Math.max(docs.length, 1);
	const df = /* @__PURE__ */ new Map();
	for (const term of terms) {
		let count = 0;
		for (const doc of docs) if (doc.allTokens.has(term)) count += 1;
		df.set(term, count);
	}
	const scored = [];
	for (const doc of docs) {
		let baseScore = 0;
		let matchedTerms = 0;
		for (const term of terms) {
			const termScore = computeTermScore(term, Math.log(1 + totalDocs / (1 + (df.get(term) ?? 0))), doc);
			if (termScore > 0) {
				matchedTerms += 1;
				baseScore += termScore;
			}
		}
		const phraseBonus = computePhraseBonus(normalizedIntent, doc.entry);
		if (baseScore === 0 && phraseBonus === 0) continue;
		const score = applyIntentBonuses(baseScore, matchedTerms, terms, normalizedIntent, doc.entry);
		scored.push({
			name: doc.entry.name,
			invocation: `pnpm run ${doc.entry.name}`,
			category: doc.entry.category,
			description: doc.entry.description,
			mutates: Boolean(doc.entry.mutates),
			dryRun: Boolean(doc.entry.dryRun),
			score
		});
	}
	return scored.toSorted((left, right) => right.score - left.score || left.name.localeCompare(right.name)).slice(0, limit);
}

//#endregion
//#region scripts/codify/hooks/payload.mts
const WRITE_TOOLS = /* @__PURE__ */ new Set([
	"apply_patch",
	"create_file",
	"edit",
	"edit_file",
	"multi_replace_file_content",
	"multiedit",
	"replace_file_content",
	"write",
	"write_file",
	"write_to_file"
]);
function pickStringField(record, keys) {
	for (const key of keys) {
		const val = record[key];
		if (typeof val === "string") return val;
	}
	return "";
}
function extractApplyPatchPaths(patchText) {
	const paths = /* @__PURE__ */ new Set();
	for (const match of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gmu)) {
		const candidate = (match[1] ?? match[2] ?? "").trim();
		if (candidate) paths.add(candidate);
	}
	return [...paths];
}
function extractApplyPatchFileAdditions(patchText) {
	const byFile = {};
	let currentFile = "";
	for (const line of patchText.split(/\r?\n/)) {
		const fileMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/u.exec(line);
		if (fileMatch) {
			currentFile = (fileMatch[1] ?? fileMatch[2] ?? "").trim();
			if (currentFile && !byFile[currentFile]) byFile[currentFile] = [];
			continue;
		}
		if (currentFile && line.startsWith("+") && !line.startsWith("+++")) byFile[currentFile].push(line.slice(1));
	}
	return Object.fromEntries(Object.entries(byFile).map(([file, lines]) => [file, lines.join("\n")]));
}
function buildWriteRequest(protocol, toolName, primary, fallback, pathKeys) {
	const patchText = toolName === "apply_patch" ? pickStringField(primary, [
		"input",
		"patch",
		"content"
	]) || pickStringField(fallback, ["input", "patch"]) : "";
	const patchPaths = patchText ? extractApplyPatchPaths(patchText) : [];
	const contentByPath = patchText ? extractApplyPatchFileAdditions(patchText) : void 0;
	const targetPath = pickStringField(primary, pathKeys) || pickStringField(fallback, ["file_path"]) || patchPaths[0] || "";
	const content = toolName === "apply_patch" ? void 0 : pickStringField(primary, [
		"content",
		"Content",
		"new_string",
		"Replacement",
		"ReplacementContent",
		"CodeContent"
	]) || void 0;
	return {
		protocol,
		kind: "write",
		targetPath,
		...patchPaths.length > 0 ? { targetPaths: patchPaths } : {},
		...content ? { content } : {},
		...contentByPath ? { contentByPath } : {}
	};
}
function parseAgentToolCall(call) {
	const name = pickStringField(call, ["name"]).toLowerCase();
	const args = call["args"] ?? {};
	if (WRITE_TOOLS.has(name)) return buildWriteRequest("agents", name, args, {}, [
		"Path",
		"TargetFile",
		"file_path"
	]);
	return {
		protocol: "agents",
		kind: "shell",
		command: pickStringField(args, ["CommandLine", "command"])
	};
}
function parseHookPayload(rawInput) {
	const trimmed = rawInput.trim();
	if (!trimmed.startsWith("{")) return {
		protocol: "raw",
		kind: "shell",
		command: trimmed
	};
	try {
		const payload = JSON.parse(trimmed);
		if (payload["toolCall"] && typeof payload["toolCall"] === "object") return parseAgentToolCall(payload["toolCall"]);
		const toolName = pickStringField(payload, ["tool_name", "tool"]).toLowerCase();
		const input = payload["tool_input"] ?? payload["input"] ?? {};
		const protocol = payload["rollout_path"] !== void 0 || toolName === "exec_command" || toolName === "apply_patch" ? "codex" : "claude";
		if (WRITE_TOOLS.has(toolName)) return buildWriteRequest(protocol, toolName, input, payload, ["file_path", "path"]);
		return {
			protocol,
			kind: "shell",
			command: pickStringField(input, ["command", "cmd"]) || pickStringField(payload, ["command"])
		};
	} catch {
		return {
			protocol: "raw",
			kind: "shell",
			command: trimmed
		};
	}
}

//#endregion
//#region scripts/codify/hooks/write-rules.mts
const TIMELESS_DOC_FORBIDDEN_RE = /\b(?:as of today|currently\s+(?:has|supports|uses|passes|fails)|previously\s+(?:had|used|was)|recently\s+(?:added|fixed|updated)|TODO:)/i;
const HISTORICAL_ARCHIVE_RE = /(?:^|\/)(?:journal\.md|changelog\.md|.*\b202\d-\d{2}-\d{2}\b.*|.*-outcome\.md|.*-plan\.md|.*-review.*\.md)$/i;
const SOURCE_INVARIANT_RULES = [
	{
		pattern: /from\s+['"]node:fs\/promises['"]/u,
		message: "Importing `node:fs/promises` violates repo oxlint policy.",
		guidance: "Use synchronous `node:fs` helpers unless explicitly exempt."
	},
	{
		pattern: /\/\/\s*(?:TODO|FIXME)\b/u,
		message: "TODO/FIXME comments are forbidden by `nwsapi/no-todo-comments`.",
		guidance: "Resolve the work or track it in a formal issue/plan."
	},
	{
		pattern: /\bdebugger\s*;?/u,
		message: "`debugger` statements are forbidden in source and script files.",
		guidance: "Remove the `debugger` statement before writing."
	}
];
function isGeneratedPath(relPath) {
	return /(?:^|\/)[^/]+\.generated\.[^/]+$/u.test(relPath);
}
function matchesOutputDirRule(relPath, rules) {
	const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
	return rules.some((rule) => {
		const prefix = `${rule.dir.replace(/\\/g, "/").replace(/\/$/, "")}/`;
		if (!normalized.startsWith(prefix) || !normalized.endsWith(rule.ext)) return false;
		return rule.recursive || !normalized.slice(prefix.length).includes("/");
	});
}
function evaluateWriteContentRules(normalizedPath, content) {
	if (!content) return [];
	const violations = [];
	if ((normalizedPath === "AGENTS.md" || normalizedPath.startsWith("agents/") || normalizedPath.startsWith(".claude/skills/") || normalizedPath.startsWith("docs/repo/") && normalizedPath.endsWith(".md")) && !HISTORICAL_ARCHIVE_RE.test(normalizedPath) && TIMELESS_DOC_FORBIDDEN_RE.test(content)) violations.push({
		rule: "timeless-docs",
		message: `Temporal phrasing detected in "${normalizedPath}".`,
		guidance: "Write evergreen present-tense documentation without temporal qualifiers (\"as of today\", \"currently\", \"recently added\")."
	});
	if ((normalizedPath.startsWith("src/") || normalizedPath.startsWith("scripts/")) && normalizedPath.endsWith(".mts")) {
		for (const rule of SOURCE_INVARIANT_RULES) if (rule.pattern.test(content)) violations.push({
			rule: "source-invariants",
			message: `${normalizedPath}: ${rule.message}`,
			guidance: rule.guidance
		});
	}
	return violations;
}
function evaluateWriteRules(relPath, scriptOutputs = [], content) {
	const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!normalized) return [];
	const violations = [];
	if (scriptOutputs.includes(normalized) || isGeneratedPath(normalized)) violations.push({
		rule: "script-output-write",
		message: `Direct edit/write to generated output "${normalized}" is blocked.`,
		guidance: "Update its owning .mts generator in .config/script-outputs.json and regenerate it."
	});
	if (content) violations.push(...evaluateWriteContentRules(normalized, content));
	return violations;
}

//#endregion
//#region scripts/codify/hooks/rules.mts
const COMMAND_REDIRECT_RULES = [
	{
		pattern: /(?:^|[;&|]\s*)gh\s+pr\s+(?:create|edit|view|checks)\b/u,
		canonicalCommand: "pnpm run git:pr",
		reason: "Use canonical PR helper instead of raw `gh pr`."
	},
	{
		pattern: /(?:^|[;&|]\s*)gh\s+run\s+(?:list|view|watch)\b/u,
		canonicalCommand: "pnpm run ci:status",
		reason: "Use canonical CI status/triage CLI instead of raw `gh run`."
	},
	{
		pattern: /(?:^|[;&|]\s*)gh\s+release\b/u,
		canonicalCommand: "pnpm run release:status",
		reason: "Use canonical release CLI instead of raw `gh release`."
	},
	{
		pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+|node\s+node_modules\/vitest\/)?vitest(?:\.mjs)?\b/u,
		canonicalCommand: "pnpm run test",
		reason: "Use canonical test runner instead of invoking `vitest` directly."
	},
	{
		pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+)?oxlint\b/u,
		canonicalCommand: "pnpm run lint:check",
		reason: "Use canonical lint gate instead of invoking `oxlint` directly."
	},
	{
		pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+)?oxfmt\b/u,
		canonicalCommand: "pnpm run format:check",
		reason: "Use canonical format gate instead of invoking `oxfmt` directly."
	},
	{
		pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+)?portless\b/u,
		canonicalCommand: "pnpm run report:serve",
		reason: "Use canonical `report:serve` script instead of raw `portless`."
	},
	{
		pattern: /(?:^|[;&|]\s*)git\s+worktree\s+add\b/u,
		canonicalCommand: "pnpm run worktree:create",
		reason: "Use canonical worktree creator instead of raw `git worktree add`."
	},
	{
		pattern: /(?:^|[;&|]\s*)git\s+worktree\s+(?:remove|prune)\b/u,
		canonicalCommand: "pnpm run worktree:sweep",
		reason: "Use canonical worktree sweeper instead of raw `git worktree remove/prune`."
	},
	{
		pattern: /(?:^|[;&|]\s*)ln\s+-[A-Za-z]*s[A-Za-z]*\s+[^\n;&|]*\bnode_modules\b/u,
		canonicalCommand: "pnpm run worktree:ensure-deps",
		reason: "Never create persistent `node_modules` symlinks manually; use managed worktree dependency leases."
	},
	{
		pattern: /(?:^|[;&|]\s*)(?:wasm-bindgen|wasm-opt)\b/u,
		canonicalCommand: "pnpm run rust:build",
		reason: "Use canonical deterministic Rust/WASM build pipeline.",
		requiresRust: true
	},
	{
		pattern: /(?:^|[;&|]\s*)cargo\s+(?:build|check|clippy|test|fmt|tree)\b/u,
		canonicalCommand: "pnpm run rust:check",
		reason: "Use canonical `pnpm run rust:check`, `pnpm run rust:build`, or `pnpm run rust:budget:check` instead of raw `cargo`.",
		requiresRust: true
	},
	{
		pattern: /(?:^|[;&|]\s*)rustup\b/u,
		canonicalCommand: "pnpm run setup:rust",
		reason: "Use canonical `pnpm run setup:rust` instead of raw `rustup`.",
		requiresRust: true
	},
	{
		pattern: /(?:^|[;&|]\s*)git\s+push\b[^\n;&|]*(?:--force(?:-with-lease)?|-f\b)[^\n;&|]*prerelease\/3-rs\b/u,
		canonicalCommand: "pnpm run git:push:3-rs",
		reason: "Use rollback-safe gated `pnpm run git:push:3-rs` instead of raw force-pushing prerelease/3-rs.",
		requiresRust: true
	}
];
const INLINE_EVAL_RE = /(?:^|[;&|]\s*)(?:node|bun|deno|python3?|ruby|perl)\b[^\n]*?(?:\s(?:-e|--eval|-p|-c)\s)/u;
const FILE_MUTATION_RE = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rm(?:Sync)?|unlink(?:Sync)?|rename(?:Sync)?|mkdir(?:Sync)?|open\s*\([^)]*['"][wa])/u;
const HEREDOC_RUNTIME_RE = /\b(?:node|python3?|bash|sh|zsh|ruby|perl)\b[^\n]*<<-?\s*['"]?[A-Za-z0-9_]+['"]?/u;
const INPLACE_MUTATION_RE = /(?:^|[;&|]\s*)(?:sed(?:\s+-[A-Za-z]+)*\s+(?:-[A-Za-z]*i|--in-place)\b|(?:perl|ruby)\s+-[a-zA-Z]*i|g?awk\s+-i\s+inplace\b)/u;
const FORBIDDEN_TOOL_RE = /(?:^|[;&|(]\s*)(?:(?:npx|tsx|ts-node|corepack)\b|pnpm\s+dlx\b)|\bnode\b[^\n;&|]*--experimental-strip-types\b/u;
const SHELL_WRITE_TARGET_RE = /(?:>>?|\|\s*tee(?:\s+-a)?|\b(?:cp|mv)\s+\S+)\s+['"]?([^\s'"|;&]+)/gu;
const SHELL_LOOP_RE = /(?:^|[;&|\n]\s*)(?:for\s+\w+\s+in\b|while\s+[^\n;]+;\s*do\b|until\s+[^\n;]+;\s*do\b)/u;
const PIPE_TO_RUNTIME_RE = /\|\s*(?:ba|z|da|k)?sh\b|\|\s*(?:node|bun|deno|python3?|perl|ruby)\b(?:\s|$)/u;
const PIPED_EXIT_MASKED_RE = /\bpnpm\s+run\s+(?:test|check|build|lint|format|type:check|security|rust:|check:codify)[^\n|;&]*\|\s*(?:head|tail|grep|rg|sed|awk|wc|cut|sort)\b/u;
const UNBOUNDED_GIT_CLONE_RE = /(?:^|[;&|]\s*)git\s+clone\b(?![^\n;&|]*(?:--depth\b|--filter=))/u;
const DIRECT_LOCAL_PUBLISH_RE = /(?:^|[;&|]\s*)(?:npm|pnpm)\s+(?:publish|pack)\b/u;
const BYPASS_GIT_HOOKS_OR_SIGNING_RE = /(?:^|[;&|]\s*)git\s+(?:commit|push|merge|rebase)\b[^\n;&|]*(?:--no-verify\b|--no-gpg-sign\b|-c\s+commit\.gpgsign=false\b)/u;
const GIT_RESET_HARD_RE = /(?:^|[;&|]\s*)git\s+reset\s+--hard\b/u;
const GIT_CLEAN_FDX_RE = /(?:^|[;&|]\s*)git\s+clean\b[^\n;&|]*(?:-[A-Za-z]*f[A-Za-z]*[dx]|-[A-Za-z]*[dx][A-Za-z]*f)/u;
const BARE_DASH_PNPM_RUN_RE = /(?:^|[;&|]\s*)pnpm\s+run\s+(?:do|play)\s+[^\n;&|]*\s--\s+--/u;
function stripQuotedShellArgs(command) {
	let out = "";
	let quote = "";
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") {
				quote = "";
				out += "''";
			}
			continue;
		}
		if (quote === "\"") {
			if (ch === "\\" && i + 1 < command.length) {
				i += 1;
				continue;
			}
			if (ch === "\"") {
				quote = "";
				out += "\"\"";
			}
			continue;
		}
		if (ch === "'" || ch === "\"") {
			quote = ch;
			continue;
		}
		out += ch;
	}
	return out;
}
function findShellRedirect(command, extraRules = [], hasRust = true) {
	const matchesRule = (rule) => (!rule.requiresRust || hasRust) && rule.pattern.test(command);
	return COMMAND_REDIRECT_RULES.find(matchesRule) ?? extraRules.find(matchesRule);
}
function detectShellOutputWrite(command, outputs, outputDirs = []) {
	for (const match of command.matchAll(SHELL_WRITE_TARGET_RE)) {
		const rawTarget = (match[1] ?? "").replace(/^\.\//, "");
		if (rawTarget && (outputs.has(rawTarget) || isGeneratedPath(rawTarget) || matchesOutputDirRule(rawTarget, outputDirs))) return {
			rule: "script-output-write",
			message: `Direct shell write to generated output "${rawTarget}" is blocked.`,
			guidance: "Edit the owning .mts generator listed in .config/script-outputs.json and rerun it instead."
		};
	}
}
function detectInlineEvalViolation(command, maxChars) {
	if (!INLINE_EVAL_RE.test(command)) return;
	if (FILE_MUTATION_RE.test(command) || command.length > maxChars || command.includes("\n")) return {
		rule: "inline-eval",
		message: "Inline eval mutation or multi-line script is blocked.",
		guidance: "Put reusable logic in a committed .mts script (`pnpm run codify:scaffold`)."
	};
}
function evaluateShellSafetyRules(stripped, rawCommand) {
	const violations = [];
	if (SHELL_LOOP_RE.test(stripped)) violations.push({
		rule: "shell-loop",
		message: "Ad-hoc shell loop (`for`/`while`/`until`) is blocked under codify.",
		guidance: "Encode repeatable iteration in a committed typed .mts script (`pnpm run codify:scaffold`)."
	});
	if (PIPE_TO_RUNTIME_RE.test(stripped)) violations.push({
		rule: "pipe-to-runtime",
		message: "Piping output directly into a shell or script runtime is blocked.",
		guidance: "Use a committed .mts script with explicit argument and integrity checks."
	});
	if (PIPED_EXIT_MASKED_RE.test(stripped) && !/set\s+-[a-z]*o\s+pipefail/.test(stripped)) violations.push({
		rule: "piped-exit-code-masked",
		message: "Piping verification commands into a filter masks their exit code.",
		guidance: "Run the command directly (with `--json` if needed) or enable `set -o pipefail`."
	});
	if (UNBOUNDED_GIT_CLONE_RE.test(stripped)) violations.push({
		rule: "unbounded-git-clone",
		message: "Unbounded `git clone` without `--depth` or `--filter` is blocked.",
		guidance: "Use `pnpm run upstream:clone` or pass `--depth 1` / `--filter=blob:none`."
	});
	if (DIRECT_LOCAL_PUBLISH_RE.test(stripped)) violations.push({
		rule: "direct-local-publish",
		message: "Direct `npm/pnpm pack` or `publish` is blocked locally.",
		guidance: "Use `pnpm run package` for local tarballs or `pnpm run release:prepare` / OIDC CI staging."
	});
	if (BYPASS_GIT_HOOKS_OR_SIGNING_RE.test(stripped)) violations.push({
		rule: "forbidden-bypass-git-hooks-or-signing",
		message: "Bypassing git hooks or commit signing (`--no-verify` / `--no-gpg-sign`) is blocked.",
		guidance: "Fix the underlying hook/signing issue instead of bypassing it."
	});
	if (GIT_RESET_HARD_RE.test(stripped)) violations.push({
		rule: "forbidden-git-reset-hard",
		message: "Destructive `git reset --hard` is blocked.",
		guidance: "Use non-destructive git operations or `pnpm run git:push:3-rs` for backup-protected 3-rs updates."
	});
	if (GIT_CLEAN_FDX_RE.test(stripped)) violations.push({
		rule: "forbidden-git-clean-fdx",
		message: "Destructive `git clean -f -d/-x` is blocked.",
		guidance: "Use `pnpm run clean` for managed repository cleanup."
	});
	if (BARE_DASH_PNPM_RUN_RE.test(rawCommand)) violations.push({
		rule: "forbidden-bare-dash-pnpm-run",
		message: "Redundant bare `--` separator before flags in `pnpm run do/play` is blocked.",
		guidance: "Pass flags directly or use a single `--` only when separating forwarded args."
	});
	return violations;
}
function evaluateShellRules(command, options = {}) {
	const trimmed = command.trim();
	if (!trimmed) return [];
	const stripped = stripQuotedShellArgs(trimmed);
	const violations = [];
	const outputHit = detectShellOutputWrite(trimmed, new Set(options.scriptOutputs ?? []), options.outputDirs ?? []);
	if (outputHit) violations.push(outputHit);
	const redirect = findShellRedirect(stripped, options.extraRedirects, options.hasRust ?? true);
	if (redirect) violations.push({
		rule: "canonical-script-redirect",
		message: redirect.reason,
		guidance: `Run \`${redirect.canonicalCommand}\` instead (or discover via \`pnpm run do "<intent>"\`).`
	});
	if (FORBIDDEN_TOOL_RE.test(stripped)) violations.push({
		rule: "forbidden-tool-invocation",
		message: "Ad-hoc runner (npx/pnpm dlx/tsx/ts-node/corepack/--experimental-strip-types) is blocked.",
		guidance: "Use `pnpm run <script>` or native `node scripts/...mts`."
	});
	if (INPLACE_MUTATION_RE.test(stripped)) violations.push({
		rule: "inline-file-mutation",
		message: "In-place sed/perl/ruby/awk file rewriting is blocked.",
		guidance: "Use structured edits or a committed .mts script under scripts/."
	});
	if (HEREDOC_RUNTIME_RE.test(stripped)) violations.push({
		rule: "heredoc-script",
		message: "Heredoc script fed to a runtime is blocked under codify.",
		guidance: "Commit the script as a typed .mts file under scripts/ (`pnpm run codify:scaffold`)."
	});
	const evalHit = detectInlineEvalViolation(trimmed, options.maxInlineChars ?? 160);
	if (evalHit) violations.push(evalHit);
	violations.push(...evaluateShellSafetyRules(stripped, trimmed));
	return violations;
}

//#endregion
//#region scripts/codify/hooks/run.mts
function resolveHookRepoRoot(fromUrl = import.meta.url) {
	let current = path.dirname(fileURLToPath(fromUrl));
	for (let depth = 0; depth < 8; depth += 1) {
		if (existsSync(path.join(current, "package.json")) && existsSync(path.join(current, ".config/commands.json"))) return current;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return REPO_ROOT;
}
const HOOK_REPO_ROOT = resolveHookRepoRoot();
function loadProtectedOutputs(root = HOOK_REPO_ROOT) {
	const manifestPath = path.join(root, ".config/script-outputs.json");
	if (!existsSync(manifestPath)) return [];
	try {
		return (JSON.parse(readFileSync(manifestPath, "utf8")).outputs ?? []).map((item) => item.output ?? "").filter(Boolean);
	} catch {
		return [];
	}
}
function loadProtectedOutputDirs(root = HOOK_REPO_ROOT) {
	const manifestPath = path.join(root, ".config/script-outputs.json");
	if (!existsSync(manifestPath)) return [];
	try {
		return (JSON.parse(readFileSync(manifestPath, "utf8")).outputDirs ?? []).filter((item) => typeof item.dir === "string" && typeof item.ext === "string");
	} catch {
		return [];
	}
}
function matchesProtectedOutputDir(relPath, dirs) {
	return matchesOutputDirRule(relPath, dirs);
}
function loadRegistryRedirects(root = HOOK_REPO_ROOT) {
	const regPath = path.join(root, ".config/commands.json");
	if (!existsSync(regPath)) return [];
	try {
		const registry = loadCommandRegistry(root);
		const rules = [];
		for (const entry of registry.commands) for (const replaced of entry.replaces ?? []) {
			const escaped = replaced.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			rules.push({
				pattern: new RegExp(`(?:^|[;&|]\\s*)${escaped}(?:\\s|$)`, "u"),
				canonicalCommand: `pnpm run ${entry.name}`,
				reason: `Use canonical script \`pnpm run ${entry.name}\` instead of \`${replaced}\`.`
			});
		}
		return rules;
	} catch {
		return [];
	}
}
function normalizeTargetPath(target, root = HOOK_REPO_ROOT) {
	const trimmed = target.trim().replace(/^['"]|['"]$/g, "");
	if (!trimmed) return "";
	if (path.isAbsolute(trimmed)) return path.relative(root, trimmed).replace(/\\/g, "/");
	return trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
}
function evaluatePreToolUse(request, root = HOOK_REPO_ROOT) {
	const scriptOutputs = loadProtectedOutputs(root);
	const outputDirs = loadProtectedOutputDirs(root);
	const hasRust = existsSync(path.join(root, "rust/Cargo.toml"));
	if (request.kind === "write") {
		const violations = (request.targetPaths && request.targetPaths.length > 0 ? request.targetPaths : [request.targetPath ?? ""]).flatMap((raw) => {
			const normalized = normalizeTargetPath(raw, root);
			const fileContent = request.contentByPath && raw in request.contentByPath ? request.contentByPath[raw] : request.content;
			const direct = evaluateWriteRules(normalized, scriptOutputs, fileContent);
			if (direct.length > 0) return direct;
			if (normalized && matchesProtectedOutputDir(normalized, outputDirs)) return [{
				rule: "script-output-write",
				message: `Direct edit/write to generated output "${normalized}" is blocked.`,
				guidance: "Update its owning .mts generator in .config/script-outputs.json and regenerate it."
			}];
			return [];
		});
		return {
			decision: violations.length > 0 ? "block" : "allow",
			violations
		};
	}
	if (request.kind === "shell") {
		const violations = evaluateShellRules(request.command ?? "", {
			scriptOutputs,
			outputDirs,
			extraRedirects: loadRegistryRedirects(root),
			hasRust
		});
		return {
			decision: violations.length > 0 ? "block" : "allow",
			violations
		};
	}
	return {
		decision: "allow",
		violations: []
	};
}
function evaluateUserPromptSubmit(rawPromptInput, root = HOOK_REPO_ROOT, limit = 5) {
	let prompt = rawPromptInput.trim();
	if (prompt.startsWith("{")) try {
		const parsed = JSON.parse(prompt);
		prompt = (parsed.prompt ?? parsed.user_prompt ?? "").trim();
	} catch {}
	if (!prompt || !existsSync(path.join(root, ".config/commands.json"))) return {
		decision: "allow",
		matches: []
	};
	const registry = loadCommandRegistry(root);
	const matches = rankCommandIntent(registry.commands, prompt, limit);
	if (matches.length === 0) return {
		decision: "allow",
		matches
	};
	return {
		decision: "allow",
		additionalContext: ["Canonical repository scripts matching this prompt (prefer these over ad-hoc shell commands):", ...matches.map((m) => `- \`${m.invocation}\` — ${m.description}`)].join("\n"),
		matches
	};
}
function readFlag(args, flagName) {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === flagName) return args[index + 1];
		if (arg.startsWith(`${flagName}=`)) return arg.slice(flagName.length + 1);
	}
}
function formatBlockReason(violations) {
	return violations.map((v) => `[codify:${v.rule}] ${v.message} ${v.guidance}`).join(" ");
}
function formatHookResponse(protocol, evaluation) {
	const blocked = evaluation.decision === "block";
	if (protocol === "agents") return {
		stdout: JSON.stringify(blocked ? {
			decision: "deny",
			reason: formatBlockReason(evaluation.violations)
		} : { decision: "allow" }),
		exitCode: 0
	};
	if (protocol === "codex" || protocol === "claude") return blocked ? {
		stdout: JSON.stringify({ hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: formatBlockReason(evaluation.violations)
		} }),
		exitCode: 0
	} : { exitCode: 0 };
	return {
		stdout: JSON.stringify(evaluation, null, 2),
		exitCode: blocked ? 2 : 0
	};
}
function resolveHookProtocol(formatFlag, jsonMode, detected) {
	if (formatFlag && (/* @__PURE__ */ new Set([
		"agents",
		"claude",
		"codex",
		"cursor",
		"raw"
	])).has(formatFlag)) return formatFlag;
	return jsonMode ? "raw" : detected;
}
function resolveHookRequest(normalized, stdinText) {
	const directCommand = readFlag(normalized, "--command");
	if (directCommand) return {
		protocol: "raw",
		kind: "shell",
		command: directCommand
	};
	const directPath = readFlag(normalized, "--path");
	if (directPath) return {
		protocol: "raw",
		kind: "write",
		targetPath: directPath
	};
	const rawInput = stdinText ?? (process.stdin.isTTY ? "" : readFileSync(0, "utf8"));
	return parseHookPayload(rawInput);
}
function main(args = process.argv.slice(2), root = HOOK_REPO_ROOT, stdinText, log = console.log) {
	const normalized = args[0] === "--" ? args.slice(1) : args;
	if (normalized.includes("--help") || normalized.includes("-h")) {
		log("Usage: node scripts/codify/hooks/run.mts [--event PreToolUse|UserPromptSubmit] [--command <cmd>] [--path <file>] [--prompt <text>] [--format auto|agents|claude|codex|raw] [--json]");
		return 0;
	}
	if (readFlag(normalized, "--event") === "UserPromptSubmit") {
		const result = evaluateUserPromptSubmit(readFlag(normalized, "--prompt") ?? stdinText ?? (process.stdin.isTTY ? "" : readFileSync(0, "utf8")), root);
		log(JSON.stringify({
			decision: result.decision,
			...result.additionalContext ? {
				additionalContext: result.additionalContext,
				hookSpecificOutput: {
					hookEventName: "UserPromptSubmit",
					additionalContext: result.additionalContext
				}
			} : {}
		}));
		return 0;
	}
	const request = resolveHookRequest(normalized, stdinText);
	const evaluation = evaluatePreToolUse(request, root);
	const formatted = formatHookResponse(resolveHookProtocol(readFlag(normalized, "--format"), normalized.includes("--json"), request.protocol), evaluation);
	if (formatted.stdout !== void 0) log(formatted.stdout);
	return formatted.exitCode;
}
if (isMainModule(import.meta.url)) process.exitCode = main();

//#endregion
export { HOOK_REPO_ROOT, buildWriteRequest, evaluatePreToolUse, evaluateUserPromptSubmit, extractApplyPatchFileAdditions, extractApplyPatchPaths, formatBlockReason, formatHookResponse, loadProtectedOutputDirs, loadProtectedOutputs, loadRegistryRedirects, main, matchesProtectedOutputDir, normalizeTargetPath, parseAgentToolCall, parseHookPayload, pickStringField, readFlag, resolveHookProtocol, resolveHookRepoRoot, resolveHookRequest };