// The model of one prompt and the key it is signed with: pi-ai's providers plus one plain name for an endpoint of the user's own. A
// key is read from the environment when asked, and remembered only to cut it out of what comes back.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type {
  Api, ApiKeyAuth, AssistantMessage, AssistantMessageEvent, AuthContext, AuthResult, Model, Models, MutableModels, Provider,
} from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";

const OPENAI_COMPATIBLE = "openai-compatible";

/** The environment the program runs in: `process.env` in a run, a literal in a test. */
type Env = Readonly<Record<string, string | undefined>>;

/** Why no model can be spoken to, with what asking again gets past: an HTTP status, or `login` for a key to set. */
export class ModelFailure extends Error {
  readonly detail: string;
  public override readonly cause: number | "login";
  /** What the reader has to do, in one line. */
  readonly how: string;

  constructor(detail: string, cause: number | "login", how = detail) {
    super(detail);
    this.detail = detail;
    this.cause = cause;
    this.how = how;
  }
}

/** The one line a step that names no model is refused with. */
export const NO_MODEL = `no model was named: start the run with --model <provider>/<model>, e.g. --model openai/gpt-4.1,`
  + ` or name one on its step; '${OPENAI_COMPATIBLE}' takes WEEF_PI_BASE_URL, WEEF_PI_API_KEY_ENV and WEEF_PI_MODELS`;

const SECRET_PLACEHOLDER = "[redacted]";

/** Shortest value that can pass as a credential: replacing anything shorter would redact prose. */
const MIN_SECRET_CHARS = 8;

/** Every credential value this process has handed out; all the redactor is allowed to know. */
const loadedSecrets = new Set<string>();

/** The environment variables a provider's own auth named as where it took a key from. */
const secretVariables = new Set<string>();

/** The environment variable this process took its key from, for a refusal that has to name it. */
let keyVariable: string | undefined;

export function credentialVariable(): string | undefined {
  return keyVariable;
}

/** A variable whose value pi-ai's AWS credential chain reads without naming itself: the access key pair and the session token of a
 * temporary credential. `AWS_ACCESS_KEY_ID` is the public half and stays. */
const UNNAMED_KEYS = ["AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

/** A name shaped like an environment variable: what pi-ai reports as an auth `source` is one, or a path. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/u;

/** A variable name that ends in API_KEY: the shape of any provider's key variable, not only the loaded one. */
const API_KEY_NAME = /(^|_)API_KEY$/u;

/** A name that says it holds a secret; pi-ai also names variables that only point at one, such as `AWS_PROFILE`, whose value a
 * child needs. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/u;

function remember(secret: string): string {
  if (secret.length >= MIN_SECRET_CHARS) loadedSecrets.add(secret);
  return secret;
}

/** Remember the variable a provider's auth took a key from, so a child loses it by name too, and its value, because an ambient
 * credential is not in the auth. */
function noteSource(source: string | undefined, env: Env): void {
  if (source === undefined || !ENV_NAME.test(source)) return;
  keyVariable = source;
  if (!SECRET_NAME.test(source)) return;
  secretVariables.add(source);
  const value = env[source];
  if (value !== undefined && value !== "") remember(value);
}

/** Remember every secret a resolved auth carries: the api key, and each header value and its token part. */
function rememberAuth(auth: { readonly apiKey?: string; readonly headers?: Record<string, string | null> }): void {
  if (auth.apiKey !== undefined) remember(auth.apiKey);
  for (const value of Object.values(auth.headers ?? {})) {
    if (typeof value !== "string" || value === "") continue;
    remember(value);
    const token = value.trim().split(/\s+/u).at(-1);
    if (token !== undefined && token !== value) remember(token);
  }
}

/** Provider text about to be persisted or printed: every loaded secret becomes `SECRET_PLACEHOLDER`. */
export function redactSecrets(text: string): string {
  let redacted = text;
  for (const secret of loadedSecrets) redacted = redacted.split(secret).join(SECRET_PLACEHOLDER);
  return redacted;
}

/** An environment fit to hand a child process: `env` without any variable that names or carries a credential. */
export function secretFreeEnv(env: Env): Record<string, string> {
  const kept: Record<string, string> = {};
  // A variable the user named as a key (`WEEF_PI_API_KEY_ENV`) is a credential whatever it is called.
  const namedKey = env["WEEF_PI_API_KEY_ENV"]?.trim() ?? "";
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name === namedKey || UNNAMED_KEYS.includes(name)) continue;
    if (secretVariables.has(name) || API_KEY_NAME.test(name)) continue;
    if ([...loadedSecrets].some((secret) => value.includes(secret))) continue;
    kept[name] = value;
  }
  return kept;
}

/** The text-scrub seam: every event pushed on a stream this registry returns, and the resolved messages of the two
 *  non-streaming reads, have their error text redacted. */
function redactProviderText(models: MutableModels): MutableModels {
  const streamSimple = models.streamSimple.bind(models);
  models.streamSimple = (model, context, options) => {
    const stream = streamSimple(model, context, options);
    const push = stream.push.bind(stream);
    stream.push = (event: AssistantMessageEvent): void => {
      redactMessage("message" in event ? event.message : "error" in event ? event.error : event.partial);
      push(event);
    };
    return stream;
  };
  const completeSimple = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => redactMessage(await completeSimple(model, context, options));
  const fetchDeferred = models.fetchDeferred.bind(models);
  models.fetchDeferred = async (model, handle, options) => redactMessage(await fetchDeferred(model, handle, options));
  return models;
}

function redactMessage(message: AssistantMessage): AssistantMessage {
  if (typeof message.errorMessage === "string") message.errorMessage = redactSecrets(message.errorMessage);
  return message;
}

/** pi-ai's built-in providers, built once: every provider it ships, each with its own catalog and auth. */
let builtins: ReadonlyMap<string, Provider> | undefined;
function builtinTable(): ReadonlyMap<string, Provider> {
  builtins ??= new Map(builtinProviders().map((provider) => [provider.id, provider]));
  return builtins;
}

/** An `AuthContext` over a literal environment: `env` from `env`, file existence from the disk. The names a resolve
 *  asks for are collected when `asked` is given, which is how a refusal names the variable to set. */
function authContext(env: Env, asked?: string[]): AuthContext {
  return {
    env: async (name) => {
      asked?.push(name);
      const value = env[name];
      return typeof value === "string" && value.trim().length > 0 ? value : undefined;
    },
    fileExists: async (path) => existsSync(path.startsWith("~") ? join(homedir(), path.slice(1)) : path),
  };
}

/** pi-ai's provider with its key read from `env` instead of `process.env` alone, and remembered. */
function withKey(provider: Provider, env: Env): Provider {
  const keyAuth = provider.auth.apiKey;
  if (keyAuth === undefined) return provider;
  const wrapperKey: ApiKeyAuth = {
    ...keyAuth,
    resolve: async ({ credential, signal }): Promise<AuthResult | undefined> => {
      const resolved = await keyAuth.resolve({
        ctx: authContext(env), ...(credential === undefined ? {} : { credential }), signal,
      });
      if (resolved !== undefined) rememberAuth(resolved.auth);
      noteSource(resolved?.source, env);
      return resolved;
    },
  };
  return { ...provider, auth: { ...provider.auth, apiKey: wrapperKey } };
}

/** The models one prompt streams from; a missing provider or model fails with 404, a missing key with `login`. */
export async function modelsFor(ref: ModelRef, env: Env): Promise<Models> {
  const models = createModels();
  if (ref.provider === OPENAI_COMPATIBLE) {
    models.setProvider(openAICompatibleProvider([ref.modelId], env));
  } else {
    const builtin = builtinTable().get(ref.provider);
    if (builtin === undefined) throw new ModelFailure(unknownProvider(ref.provider), 404);
    const catalog = builtin.getModels();
    if (!catalog.some((model) => model.id === ref.modelId)) {
      throw new ModelFailure(unknownModel(ref.provider, ref.modelId, catalog), 404);
    }
    const keyAuth: ApiKeyAuth | undefined = builtin.auth.apiKey;
    if (keyAuth === undefined) {
      throw new ModelFailure(`'${ref.provider}' has no key variable: pi-ai signs in to it with OAuth`
        + ` (${builtin.auth.oauth?.name ?? "OAuth"}), and weef has no login command for that yet`, "login",
      `log in to '${ref.provider}' some other way, or name a provider that takes a key`);
    }
    const asked: string[] = [];
    const resolved = await keyAuth.resolve({
      ctx: authContext(env, asked), signal: new AbortController().signal,
    }).catch(() => undefined);
    if (resolved === undefined) {
      const names = [...new Set(asked.filter((name) => SECRET_NAME.test(name)))];
      if (names.length > 0) {
        throw new ModelFailure(`no credential for '${ref.provider}': set ${names.join(" or ")}`, "login",
          `set ${names.join(" or ")} for '${ref.provider}'`);
      }
      throw new ModelFailure(`no credential for '${ref.provider}': pi-ai reports it is not configured`
        + ` (see its README for this provider's ambient credentials)`, "login", `get a credential for '${ref.provider}'`);
    }
    rememberAuth(resolved.auth);
    noteSource(resolved.source, env);
    models.setProvider(withKey(builtin, env));
  }
  return redactProviderText(models);
}

/** An endpoint of the user's own that speaks the OpenAI protocol, configured by the `WEEF_PI_*` variables. */
function openAICompatibleProvider(ids: readonly string[], env: Env): Provider {
  const baseUrl = env["WEEF_PI_BASE_URL"]?.trim() ?? "";
  if (baseUrl === "") {
    throw new ModelFailure(`'${OPENAI_COMPATIBLE}' needs WEEF_PI_BASE_URL: the address of an endpoint that speaks`
      + ` the OpenAI protocol (e.g. http://127.0.0.1:11434/v1)`, "login", "set WEEF_PI_BASE_URL");
  }
  const keyVar = env["WEEF_PI_API_KEY_ENV"]?.trim() ?? "";
  if (keyVar === "") {
    throw new ModelFailure(`'${OPENAI_COMPATIBLE}' needs WEEF_PI_API_KEY_ENV: the name of the environment variable`
      + ` that holds the key for ${baseUrl}`, "login", "set WEEF_PI_API_KEY_ENV");
  }
  const listed = (env["WEEF_PI_MODELS"] ?? "").split(",").map((id) => id.trim()).filter((id) => id !== "");
  if (listed.length === 0) {
    throw new ModelFailure(`'${OPENAI_COMPATIBLE}' needs WEEF_PI_MODELS: the model ids ${baseUrl} serves,`
      + " comma-separated", "login", "set WEEF_PI_MODELS");
  }
  if (!ids.every((id) => listed.includes(id))) {
    throw new ModelFailure(`unknown model '${OPENAI_COMPATIBLE}/${ids.join("', '")}': WEEF_PI_MODELS lists`
      + ` ${listed.map((name) => `'${OPENAI_COMPATIBLE}/${name}'`).join(", ")}`, 404);
  }
  const credential = env[keyVar];
  if (credential === undefined || credential === "") {
    throw new ModelFailure(`${keyVar} is unset, and WEEF_PI_API_KEY_ENV names it as the key for ${baseUrl}`, "login",
      `set ${keyVar}`);
  }
  remember(credential);
  secretVariables.add(keyVar);
  keyVariable = keyVar;
  const reasoning = ["1", "true", "yes", "on"].includes((env["WEEF_PI_REASONING"] ?? "").trim().toLowerCase());
  // pi-ai's own auth shape: the credential when asked, remembered then, and the variable it came from.
  const keyAuth: ApiKeyAuth = {
    name: keyVar,
    resolve: async () => ({ auth: { apiKey: remember(credential) }, source: keyVar }),
  };
  return createProvider<"openai-completions">({
    id: OPENAI_COMPATIBLE,
    name: "openai-compatible endpoint",
    baseUrl,
    auth: { apiKey: keyAuth },
    models: listed.map((id) => ({
      id,
      name: id,
      api: "openai-completions" as const,
      provider: OPENAI_COMPATIBLE,
      baseUrl,
      reasoning,
      input: ["text"] as const,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: envNumber(env, "WEEF_PI_CONTEXT_WINDOW", 128000),
      maxTokens: envNumber(env, "WEEF_PI_MAX_TOKENS", 8192),
      // An endpoint of the user's own says nothing of what it accepts: the conservative pair for Ollama, vLLM and SGLang.
      compat: {
        supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: reasoning, maxTokensField: "max_tokens",
      },
    })),
    api: openAICompletionsApi(),
  });
}

/** One positive-integer setting of the endpoint, or the one line that fixes it. */
function envNumber(env: Env, variable: string, fallback: number): number {
  const raw = env[variable]?.trim() ?? "";
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new ModelFailure(`${variable} wants a positive integer, got ${raw}`, 404);
  return value;
}

function unknownModel(provider: string, id: string, catalog: readonly Model<Api>[]): string {
  const ids = catalog.map((model) => model.id).sort().join(", ");
  return `unknown model '${provider}/${id}': '${provider}' serves ${ids.length === 0 ? "no chat models" : ids}`;
}

function unknownProvider(provider: string): string {
  const sample = [...builtinTable().keys()].sort().slice(0, 6).join(", ");
  return `unknown provider '${provider}': name one of pi-ai's providers (${sample}, …),`
    + ` or '${OPENAI_COMPATIBLE}' with WEEF_PI_BASE_URL, WEEF_PI_API_KEY_ENV and WEEF_PI_MODELS set`;
}
