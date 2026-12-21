import {
  CreateChatRequestSchema,
  CreatePersonaRequestSchema,
  PostChatMessageRequestSchema,
  UpdateChatRequestSchema,
  UpdatePersonaRequestSchema,
} from "@companion/contracts";
import {
  isUuidV4,
  MAX_MAIN_PERSONA_INSTRUCTIONS,
  PersonaChatStoreError,
} from "@companion/kernel";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ServerConfigError } from "./config.js";
import {
  apiError,
  mapDomainError,
  parseJsonBodyFor,
  requireUuid,
  strictQuery,
  validationError,
} from "./http_helpers.js";
import { PersonaChatServiceError } from "./persona_chat_service.js";
import { isHostedProviderId } from "./provider_keys.js";
import type { AppRouteContext } from "./routes_context.js";

export function registerPersonaRoutes(app: Hono, ctx: AppRouteContext): void {
  const { now, personaChat, providerKeys, mainPersona } = ctx;
  const ProviderKeyRequestSchema = z.strictObject({
    apiKey: z.string().max(4096),
  });
  const MainPersonaRequestSchema = z.strictObject({
    instructions: z
      .string()
      .max(MAX_MAIN_PERSONA_INSTRUCTIONS)
      .refine((value) => !value.includes("\0")),
  });
  /** Persona-chat errors to fixed bodies; anything else falls to the shared map. */
  function personaChatError(c: Context, error: unknown): Response {
    if (
      (error instanceof PersonaChatServiceError &&
        (error.code === "chat_not_found" ||
          error.code === "persona_not_found")) ||
      (error instanceof PersonaChatStoreError &&
        error.code === "chat_not_found")
    ) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    if (error instanceof PersonaChatServiceError) {
      return error.code === "provider_unavailable"
        ? c.json(
            {
              error: {
                code: "provider_unavailable",
                message: "provider unavailable",
              },
            },
            409,
          )
        : c.json(
            {
              error: {
                code: "provider_failed",
                message: "provider request failed",
              },
            },
            502,
          );
    }
    if (error instanceof PersonaChatStoreError) return validationError(c);
    return mapDomainError(c, error);
  }
  // Persona chat: persona CRUD, conversation list, history, send. JSON only;
  // sends are replay-safe through the body `clientKey` (no Idempotency-Key).
  if (personaChat !== undefined) {
    const { store: chatStore, service: chatService } = personaChat;

    app.get("/api/personas", (c) => {
      if (!strictQuery(c, []).ok) return validationError(c);
      try {
        return c.json(
          {
            personas: chatStore.listPersonas(),
            providers: chatService.providers(),
            mainAvailable: chatService.mainAvailable(),
          },
          200,
        );
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.post("/api/personas", async (c) => {
      const parsedBody = await parseJsonBodyFor(c, CreatePersonaRequestSchema);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      try {
        return c.json(chatStore.createPersona(body, now()), 201);
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.patch("/api/personas/:id", async (c) => {
      const id = requireUuid(c, c.req.param("id"), "id");
      if ("response" in id) return id.response;
      const parsedBody = await parseJsonBodyFor(c, UpdatePersonaRequestSchema);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      try {
        const persona = chatStore.updatePersona(id.id, body, now());
        return persona === null
          ? apiError(c, 404, "not_found", "resource not found")
          : c.json(persona, 200);
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.delete("/api/personas/:id", (c) => {
      const id = requireUuid(c, c.req.param("id"), "id");
      if ("response" in id) return id.response;
      if (!strictQuery(c, []).ok) return validationError(c);
      try {
        return chatStore.deletePersona(id.id)
          ? c.json({ ok: true }, 200)
          : apiError(c, 404, "not_found", "resource not found");
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.get("/api/chats", (c) => {
      if (!strictQuery(c, []).ok) return validationError(c);
      try {
        return c.json({ chats: chatStore.listChats() }, 200);
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.post("/api/chats", async (c) => {
      const parsedBody = await parseJsonBodyFor(c, CreateChatRequestSchema);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      try {
        if (
          body.partnerId !== undefined &&
          (body.partnerId === body.personaId ||
            chatStore.getPersona(body.partnerId) === null)
        ) {
          return validationError(c);
        }
        if (
          body.partnerMain === true &&
          (body.partnerId !== undefined || !chatService.mainAvailable())
        ) {
          return validationError(c);
        }
        const chat = chatStore.createChat(body.personaId, body.title, now(), {
          ...(body.partnerId !== undefined
            ? { partnerId: body.partnerId }
            : {}),
          ...(body.partnerMain === true ? { partnerMain: true } : {}),
          ...(body.autotalk !== undefined ? { autotalk: body.autotalk } : {}),
        });
        return chat === null
          ? apiError(c, 404, "not_found", "resource not found")
          : c.json(chat, 201);
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.patch("/api/chats/:id", async (c) => {
      const id = requireUuid(c, c.req.param("id"), "id");
      if ("response" in id) return id.response;
      const parsedBody = await parseJsonBodyFor(c, UpdateChatRequestSchema);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      try {
        let chat = chatStore.getChat(id.id);
        if (body.title !== undefined) {
          chat = chatStore.renameChat(id.id, body.title, now());
        }
        if (chat !== null && body.autotalk !== undefined) {
          chat = chatStore.setAutotalk(id.id, body.autotalk, now());
        }
        return chat === null
          ? apiError(c, 404, "not_found", "resource not found")
          : c.json(chat, 200);
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.delete("/api/chats/:id", (c) => {
      const id = requireUuid(c, c.req.param("id"), "id");
      if ("response" in id) return id.response;
      if (!strictQuery(c, []).ok) return validationError(c);
      try {
        return chatStore.deleteChat(id.id)
          ? c.json({ ok: true }, 200)
          : apiError(c, 404, "not_found", "resource not found");
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.get("/api/chats/:id/messages", (c) => {
      const id = requireUuid(c, c.req.param("id"), "id");
      if ("response" in id) return id.response;
      const query = strictQuery(c, ["limit", "before"]);
      if (!query.ok) return validationError(c);
      const { limit: rawLimit, before } = query.values;
      const limit = rawLimit === undefined ? 50 : Number(rawLimit);
      if (
        !/^\d{1,3}$/.test(rawLimit ?? "50") ||
        limit < 1 ||
        limit > 100 ||
        (before !== undefined && !isUuidV4(before))
      ) {
        return validationError(c);
      }
      try {
        const chat = chatStore.getChat(id.id);
        if (chat === null) {
          return apiError(c, 404, "not_found", "resource not found");
        }
        const page = chatStore.listMessages(id.id, {
          limit,
          ...(before !== undefined ? { beforeId: before } : {}),
        });
        return c.json({ chat, ...page }, 200);
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    app.post("/api/chats/:id/messages", async (c) => {
      const id = requireUuid(c, c.req.param("id"), "id");
      if ("response" in id) return id.response;
      const parsedBody = await parseJsonBodyFor(
        c,
        PostChatMessageRequestSchema,
      );
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      try {
        return c.json(
          await chatService.send({
            chatId: id.id,
            text: body.text,
            ...(body.clientKey !== undefined
              ? { clientKey: body.clientKey }
              : {}),
          }),
          200,
        );
      } catch (error) {
        return personaChatError(c, error);
      }
    });

    // Settings page: key presence only, never key material.
    if (providerKeys !== null) {
      app.get("/api/providers", (c) => {
        if (!strictQuery(c, []).ok) return validationError(c);
        return c.json({ providers: chatService.providers() }, 200);
      });

      app.post("/api/providers/:id/key", async (c) => {
        const id = c.req.param("id");
        if (!isHostedProviderId(id)) return validationError(c);
        const parsedBody = await parseJsonBodyFor(c, ProviderKeyRequestSchema);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        try {
          if (body.apiKey === "") providerKeys.clear(id);
          else providerKeys.set(id, body.apiKey);
          const available =
            chatService.providers().find((p) => p.id === id)?.available ??
            false;
          return c.json({ ok: true, available }, 200);
        } catch (error) {
          if (error instanceof ServerConfigError) return validationError(c);
          return apiError(c, 500, "internal_error", "internal error");
        }
      });
    }
  }

  // Main-conversation persona: an append-only instruction block for the
  // fixed agent prompt. Reads never touch a run; a save applies to the next
  // run because the strategy resolves the getter per invocation.
  if (mainPersona !== undefined) {
    const view = () => {
      const row = mainPersona.get();
      return {
        instructions: row?.instructions ?? "",
        updatedAt: row?.updatedAt ?? null,
      };
    };
    app.get("/api/main-persona", (c) => {
      if (!strictQuery(c, []).ok) return validationError(c);
      return c.json(view(), 200);
    });
    app.put("/api/main-persona", async (c) => {
      const parsedBody = await parseJsonBodyFor(c, MainPersonaRequestSchema);
      if (!parsedBody.ok) return parsedBody.response;
      const body = parsedBody.data;
      try {
        mainPersona.set(body.instructions, now());
        return c.json(view(), 200);
      } catch (error) {
        return mapDomainError(c, error);
      }
    });
  }
}
