import {
  SdkError,
  SdkErrorCode,
  specTypeSchemas,
  type GetPromptResult,
} from "@modelcontextprotocol/client";
import { PROTOCOL_CHECK_CATALOG } from "../../conformance-catalog.js";
import type { MCPClientCheckDefinition } from "../types.js";
import {
  AUTHORIZATION_REQUIRED_MESSAGE,
  isAuthorizationRefusal,
} from "../../conformance-authorization.js";
import { loginRequiredDetails } from "../../conformance-login.js";
import { needsSetupDetails } from "../../conformance-input.js";
import { RawPromptResultCapture } from "../../mcp-client-manager/prompt-response-observer.js";
import {
  declaredListRefusal,
  couldNotRunResult,
  failedResult,
  listErrorResult,
  notApplicableResult,
  passedResult,
  undeclaredCapabilityResult,
  errorMessage,
} from "./helpers.js";

const PROMPT_IMAGE_DATA_CHECK_ID = "prompt-image-data-base64" as const;
const PROMPT_EMBEDDED_RESOURCE_MIME_CHECK_ID =
  "prompt-embedded-resource-mime-type" as const;

function isStandardBase64(data: string): boolean {
  if (data.length % 4 !== 0) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const contentLength = data.length - padding;
  for (let index = 0; index < contentLength; index += 1) {
    const code = data.charCodeAt(index);
    if (
      !(
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x30 && code <= 0x39) ||
        code === 0x2b ||
        code === 0x2f
      )
    ) {
      return false;
    }
  }
  return true;
}

type InvalidPromptImage = { promptName: string; messageIndex: number };
type PromptRequestFailure = { promptName: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function promptWithRejectedMimeType(
  raw: unknown,
  era: "legacy" | "modern",
): Promise<GetPromptResult | undefined> {
  if (!isRecord(raw) || !Array.isArray(raw.messages)) return undefined;
  if (era === "modern" && raw.resultType !== "complete") return undefined;
  let rejectedMimeType = false;
  const messages = raw.messages.map((message: unknown) => {
    if (!isRecord(message)) return message;
    const content = message.content;
    if (!isRecord(content) || content.type !== "resource") return message;
    const resource = content.resource;
    if (
      !isRecord(resource) ||
      resource.mimeType === undefined ||
      typeof resource.mimeType === "string"
    )
      return message;
    rejectedMimeType = true;
    return {
      ...message,
      content: { ...content, resource: { ...resource, mimeType: undefined } },
    };
  });
  if (!rejectedMimeType) return undefined;
  // Only grade a rejected reply if removing the nonstring MIME values makes
  // the normal client's result schema accept it. Other errors stay ungraded.
  const result = await specTypeSchemas.GetPromptResult["~standard"].validate({
    ...raw,
    messages,
  });
  return result.issues ? undefined : result.value;
}

function inspectPromptResult(
  result: unknown,
  promptName: string,
): {
  invalidImages: InvalidPromptImage[];
  requestFailures: PromptRequestFailure[];
  validImageCount: number;
} {
  const invalidImages: InvalidPromptImage[] = [];
  const requestFailures: PromptRequestFailure[] = [];
  let validImageCount = 0;
  if (!isRecord(result) || !Array.isArray(result.messages)) {
    return {
      invalidImages,
      requestFailures: [
        { promptName, message: "The prompt response did not contain a messages array." },
      ],
      validImageCount,
    };
  }

  result.messages.forEach((message, messageIndex) => {
    const content = isRecord(message) ? message.content : undefined;
    if (!isRecord(content) || !("type" in content)) {
      requestFailures.push({
        promptName,
        message: "The prompt response contained an invalid content block.",
      });
      return;
    }
    if (content.type !== "image") return;
    if (typeof content.data !== "string") {
      requestFailures.push({
        promptName,
        message: "The prompt image did not contain string data.",
      });
      return;
    }
    if (!isStandardBase64(content.data)) {
      invalidImages.push({ promptName, messageIndex });
      return;
    }
    validImageCount += 1;
  });

  return { invalidImages, requestFailures, validImageCount };
}

export const PROMPT_CHECKS: MCPClientCheckDefinition[] = [
  {
    id: "prompts-list",
    category: "prompts",
    capability: "prompts",
    title: "Prompts List",
    description: "Server lists prompts with name and description.",
    async run(ctx) {
      const startedAt = Date.now();
      try {
        const refusal = declaredListRefusal(
          ctx.initializationInfo?.serverCapabilities?.prompts !== undefined,
        );
        const result = await ctx.manager.listPrompts(ctx.serverId, undefined, {
          cacheMode: "bypass",
          signal: ctx.config.signal,
          onMethodUnavailable: refusal.onMethodUnavailable,
        });
        refusal.rethrow();
        const invalidPrompts = (result.prompts ?? [])
          .map((prompt, index) => ({ prompt, index }))
          .filter(({ prompt }) => !prompt.name)
          .map(({ index }) => index);

        if (invalidPrompts.length > 0) {
          return failedResult(
            this,
            Date.now() - startedAt,
            `Invalid prompt definitions at indexes: ${invalidPrompts.join(", ")}`,
            {
              promptCount: result.prompts?.length ?? 0,
            },
          );
        }

        return passedResult(this, Date.now() - startedAt, {
          promptCount: result.prompts?.length ?? 0,
          promptNames: (result.prompts ?? []).map((prompt) => prompt.name),
        });
      } catch (error) {
        return listErrorResult(this, startedAt, error, {
          era: ctx.config.era,
          method: "prompts/list",
          timeoutMs: ctx.config.checkTimeout,
        });
      }
    },
  },
  {
    id: PROMPT_IMAGE_DATA_CHECK_ID,
    category: "prompts",
    title: "Prompt Image Data Base64",
    description: "Prompt image data uses standard Base64 encoding.",
    async run(ctx) {
      const startedAt = Date.now();
      const credentials = {
        accessToken: ctx.config.accessToken,
        headers: ctx.config.customHeaders,
      };
      const listError = ctx.listingErrors?.get("prompts");
      if (listError && isAuthorizationRefusal(listError)) {
        return couldNotRunResult(
          this,
          AUTHORIZATION_REQUIRED_MESSAGE,
          loginRequiredDetails(listError, credentials),
        );
      }

      const capabilityMissing = undeclaredCapabilityResult(
        this,
        ctx.initializationInfo?.serverCapabilities,
        "prompts",
      );
      if (capabilityMissing) return capabilityMissing;

      const selected = ctx.config.promptOverrides?.[PROMPT_IMAGE_DATA_CHECK_ID];
      const fixtures = selected ? [selected] : ctx.config.fixtures.promptGets;
      if (fixtures.length === 0) {
        return couldNotRunResult(
          this,
          "No prompt is configured for this check.",
          needsSetupDetails("promptSelection"),
        );
      }

      const invalidImages: InvalidPromptImage[] = [];
      const requestFailures: PromptRequestFailure[] = [];
      let authFailure: unknown;
      let validImageCount = 0;

      for (const fixture of fixtures) {
        const rawResponse = new RawPromptResultCapture();
        try {
          const result = await ctx.manager.getPrompt(
            ctx.serverId,
            {
              name: fixture.promptName,
              ...(fixture.arguments ? { arguments: fixture.arguments } : {}),
            },
            {
              signal: ctx.config.signal,
              cacheMode: "bypass",
              rawResponseCapture: rawResponse,
            },
          );
          const inspected = inspectPromptResult(
            rawResponse.hasResponse ? rawResponse.response : result,
            fixture.promptName,
          );
          invalidImages.push(...inspected.invalidImages);
          requestFailures.push(...inspected.requestFailures);
          validImageCount += inspected.validImageCount;
        } catch (error) {
          if (rawResponse.hasResponse) {
            const inspected = inspectPromptResult(
              rawResponse.response,
              fixture.promptName,
            );
            invalidImages.push(...inspected.invalidImages);
            requestFailures.push(...inspected.requestFailures);
            validImageCount += inspected.validImageCount;
          }
          if (isAuthorizationRefusal(error)) authFailure ??= error;
          requestFailures.push({
            promptName: fixture.promptName,
            message: errorMessage(error),
          });
        }
      }

      if (invalidImages.length > 0) {
        return failedResult(
          this,
          Date.now() - startedAt,
          "A prompt returned image data that is not valid Base64.",
          { invalidImages },
        );
      }
      if (authFailure) {
        return couldNotRunResult(
          this,
          AUTHORIZATION_REQUIRED_MESSAGE,
          loginRequiredDetails(authFailure, credentials),
        );
      }
      if (requestFailures.length > 0) {
        return couldNotRunResult(
          this,
          "One or more requested prompts could not be evaluated.",
          { requestFailures },
        );
      }
      if (validImageCount > 0) {
        return passedResult(this, Date.now() - startedAt, {
          imageBlockCount: validImageCount,
          prompts: fixtures.map(({ promptName }) => promptName),
        });
      }
      return notApplicableResult(
        this,
        "The prompt response contained no image content.",
        { prompts: fixtures.map(({ promptName }) => promptName) },
      );
    },
  },
  {
    id: PROMPT_EMBEDDED_RESOURCE_MIME_CHECK_ID,
    category: "prompts",
    capability: "prompts",
    ...PROTOCOL_CHECK_CATALOG[PROMPT_EMBEDDED_RESOURCE_MIME_CHECK_ID],
    async run(ctx) {
      const startedAt = Date.now();
      const credentials = {
        accessToken: ctx.config.accessToken,
        headers: ctx.config.customHeaders,
      };
      const listError = ctx.listingErrors?.get("prompts");
      if (listError && isAuthorizationRefusal(listError)) {
        return couldNotRunResult(
          this,
          AUTHORIZATION_REQUIRED_MESSAGE,
          loginRequiredDetails(listError, credentials),
        );
      }

      const capabilityMissing = undeclaredCapabilityResult(
        this,
        ctx.initializationInfo?.serverCapabilities,
        "prompts",
      );
      if (capabilityMissing) return capabilityMissing;

      const selected =
        ctx.config.promptOverrides?.[PROMPT_EMBEDDED_RESOURCE_MIME_CHECK_ID];
      const promptGets = selected ? [selected] : ctx.config.fixtures.promptGets;
      if (promptGets.length === 0) {
        return couldNotRunResult(
          this,
          "Select a prompt for this check, then run again.",
          needsSetupDetails("promptSelection"),
        );
      }

      const promptNames = promptGets.map(({ promptName }) => promptName);
      let embeddedResourceCount = 0;
      const missingMimeType: Array<{
        promptName: string;
        messageIndex: number;
      }> = [];
      const unreadPromptNames: string[] = [];
      let authorizationRefusal: unknown;

      for (const prompt of promptGets) {
        const rawResponse = new RawPromptResultCapture();
        let result: GetPromptResult | undefined;
        try {
          result = await ctx.manager.getPrompt(
            ctx.serverId,
            {
              name: prompt.promptName,
              ...(prompt.arguments ? { arguments: prompt.arguments } : {}),
            },
            {
              cacheMode: "bypass",
              signal: ctx.config.signal,
              rawResponseCapture: rawResponse,
            },
          );
        } catch (error) {
          if (isAuthorizationRefusal(error)) {
            authorizationRefusal ??= error;
            continue;
          }
          if (
            error instanceof SdkError &&
            error.code === SdkErrorCode.InvalidResult
          ) {
            result = await promptWithRejectedMimeType(
              rawResponse.response,
              ctx.config.era,
            );
          }
          if (!result) {
            unreadPromptNames.push(prompt.promptName);
            continue;
          }
        }
        result.messages.forEach((message, messageIndex) => {
          if (message.content.type !== "resource") return;
          const mimeType = message.content.resource.mimeType;
          embeddedResourceCount += 1;
          if (typeof mimeType !== "string" || mimeType.trim().length === 0) {
            missingMimeType.push({
              promptName: prompt.promptName,
              messageIndex,
            });
          }
        });
      }

      if (authorizationRefusal !== undefined) {
        return couldNotRunResult(
          this,
          AUTHORIZATION_REQUIRED_MESSAGE,
          loginRequiredDetails(authorizationRefusal, credentials),
        );
      }

      if (missingMimeType.length > 0) {
        return failedResult(
          this,
          Date.now() - startedAt,
          "Add a nonblank MIME type to each embedded resource listed below.",
          { missingMimeType },
        );
      }

      if (unreadPromptNames.length > 0) {
        return couldNotRunResult(
          this,
          "Could not read every selected prompt to check its embedded resources.",
          { unreadPromptNames },
        );
      }

      if (embeddedResourceCount === 0) {
        return notApplicableResult(
          this,
          "Successful prompt results contained no embedded resource block.",
          { promptNames },
        );
      }

      return passedResult(this, Date.now() - startedAt, {
        promptNames,
        embeddedResourceCount,
      });
    },
  },
];
