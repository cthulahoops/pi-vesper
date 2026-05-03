import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ImageContent } from "@mariozechner/pi-ai";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@mariozechner/pi-coding-agent";
import {
  MatrixClient,
  MembershipEvent,
  type MessageEventContent,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider,
  type EncryptedFile,
} from "matrix-bot-sdk";

type MatrixDetails = {
  home_server: string;
  user_id: string;
  access_token: string;
  peer: string;
  device_id?: string;
};

type TaskQueue<T> = {
  push(item: T): Promise<void>;
  drain(): Promise<void>;
};

type RawMatrixMessageContent = Partial<MessageEventContent> & {
  url?: string;
  info?: {
    mimetype?: string;
  };
  file?: {
    url?: string;
    mimetype?: string;
  };
};

type RawMatrixRoomMessageEvent = {
  type?: "m.room.message";
  room_id?: string;
  event_id?: string;
  sender?: string;
  origin_server_ts?: number;
  unsigned?: Record<string, unknown>;
  content?: RawMatrixMessageContent;
};

type UserPrompt = {
  text: string;
  images?: ImageContent[];
};

type RoomSession = {
  queue: TaskQueue<RawMatrixRoomMessageEvent>;
  getSession(): Promise<AgentSession>;
  resetSession(): Promise<AgentSession>;
};

async function main() {
  const config = await readConfigFile(".matrix-details");
  console.log("config.loaded", {
    homeServer: config.home_server,
    userId: config.user_id,
    peer: config.peer,
    hasDeviceId: Boolean(config.device_id),
  });

  const client = await createMatrixClient(config);
  const seen = new Set<string>();
  const roomSessions = new Map<string, RoomSession>();

  const getRoomSession = (roomId: string): RoomSession => {
    const existingSession = roomSessions.get(roomId);
    if (existingSession) return existingSession;

    let sessionPromise = createAgentBotSession(
      roomId,
      "openai-codex",
      "gpt-5.4-mini",
      "continue",
    );
    const sendQueue = createTaskQueue<string>(async (response: string) => {
      console.log("message.send", { roomId, response });
      await client.sendText(roomId, response);
    });

    let unsubscribeSessionEvents: (() => void) | undefined;

    const bindSession = (session: AgentSession) => {
      unsubscribeSessionEvents?.();
      unsubscribeSessionEvents = session.subscribe((agentEvent) => {
        const formattedMessage = formatAgentEvent(agentEvent);
        if (formattedMessage) {
          void sendQueue.push(formattedMessage);
        }
      });
    };

    const startNewSession = async (): Promise<AgentSession> => {
      const previousSession = await sessionPromise;

      if (previousSession.isStreaming) {
        console.log("agent.session.abort_for_new", { roomId });
        await previousSession.abort();
      }

      sessionPromise = createAgentBotSession(
        roomId,
        "openai-codex",
        "gpt-5.4-mini",
        "new",
      );

      const session = await sessionPromise;
      bindSession(session);
      previousSession.dispose();

      return session;
    };

    void sessionPromise.then(bindSession);

    const queue = createTaskQueue<RawMatrixRoomMessageEvent>(async (event) => {
      const prompt = await createPromptFromMessage(client, event);
      if (!prompt) {
        console.log("ignore.message.unparsable", {
          roomId,
          eventId: event.event_id,
          sender: event.sender,
          messageType: event.content?.msgtype,
        });
        return;
      }

      if (isNewSessionCommand(prompt)) {
        const newSession = await startNewSession();
        await sendQueue.push(`Started a new session (${newSession.sessionId}).`);
        return;
      }

      const session = await sessionPromise;
      await session.prompt(prompt.text, {
        images: prompt.images,
        streamingBehavior: "followUp",
      });
    });

    const roomSession = {
      queue,
      getSession: () => sessionPromise,
      resetSession: () => startNewSession(),
    };
    roomSessions.set(roomId, roomSession);
    return roomSession;
  };

  const isPeer = (userId: string | undefined) => userId === config.peer;

  client.on(
    "room.invite",
    async (roomId: string, inviteEvent: MembershipEvent) => {
      const sender = inviteEvent?.sender;
      if (!isPeer(sender)) {
        console.log("ignore.invite.non_peer", { roomId, sender });
        return;
      }

      console.log("invite", { roomId, sender });
      await client.joinRoom(roomId);
    },
  );

  client.on("room.join", async (roomId: string) => {
    const joined = await client.getJoinedRoomMembers(roomId);
    console.log("room.join", { roomId, joined: joined.length });
  });

  client.on(
    "room.message",
    async (roomId: string, event: RawMatrixRoomMessageEvent) => {
      const eventId = event.event_id;
      const sender = event.sender;
      const messageType = event.content?.msgtype;
      const textBody = event.content?.body;

      console.log("room.message", {
        roomId,
        eventId,
        sender,
        messageType,
        textBody,
        hasUrl: Boolean(event.content?.url),
        hasFile: Boolean(event.content?.file),
        mimeType: event.content?.info?.mimetype,
      });

      if (!eventId) {
        console.log("ignore.message.missing_event_id", { roomId, sender });
        return;
      }
      if (seen.has(eventId)) {
        console.log("ignore.message.seen", { roomId, eventId, sender });
        return;
      }
      if (sender === config.user_id) {
        console.log("ignore.message.self", { roomId, eventId, sender });
        return;
      }
      if (!isPeer(sender)) {
        console.log("ignore.message.non_peer", {
          roomId,
          eventId,
          sender,
        });
        return;
      }

      seen.add(eventId);

      void getRoomSession(roomId).queue.push(event);
    },
  );

  await client.start();
  console.log("matrix.client.started");

  const whoami = await client.getWhoAmI();
  console.log("whoami", {
    userId: whoami.user_id,
    deviceId: whoami.device_id,
    configuredDeviceId: config.device_id,
  });

  console.log(`Agent bot ready as ${config.user_id}`);
  for (const roomId of await client.getJoinedRooms()) {
    const joined = await client.getJoinedRoomMembers(roomId);
    console.log("room", { roomId, joined: joined.length });
  }
}

async function readConfigFile(configFile: string): Promise<MatrixDetails> {
  return await Bun.file(configFile).json();
}

async function createMatrixClient(
  config: MatrixDetails,
): Promise<MatrixClient> {
  const homeserverUrl = config.home_server.startsWith("http")
    ? config.home_server
    : `https://${config.home_server}`;

  const storage = new SimpleFsStorageProvider("storage/echo-bot.json");
  const sqliteStoreType: ConstructorParameters<
    typeof RustSdkCryptoStorageProvider
  >[1] = 0;
  const cryptoStorage = new RustSdkCryptoStorageProvider(
    "storage/echo-bot-crypto",
    sqliteStoreType,
  );

  if (config.device_id) {
    await cryptoStorage.setDeviceId(config.device_id);
  }

  return new MatrixClient(
    homeserverUrl,
    config.access_token,
    storage,
    cryptoStorage,
  );
}

function getRoomSessionDir(roomId: string): string {
  const safeRoomId = Buffer.from(roomId).toString("base64url");
  return `agent/sessions/rooms/room-${safeRoomId}`;
}

async function createAgentBotSession(
  roomId: string,
  agentProvider: string,
  agentModelId: string,
  mode: "continue" | "new",
): Promise<AgentSession> {
  const authStorage = AuthStorage.create();
  const modelRegistry = ModelRegistry.create(authStorage);
  const agentModel = modelRegistry.find(agentProvider, agentModelId);
  if (!agentModel) {
    throw new Error(
      `Unknown agent model: provider=${agentProvider} model=${agentModelId}`,
    );
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    systemPromptOverride: () => "Reply helpfully and concisely in plain text.",
    appendSystemPromptOverride: () => [],
  });

  await resourceLoader.reload();

  const sessionManager =
    mode === "new"
      ? SessionManager.create(process.cwd(), getRoomSessionDir(roomId))
      : SessionManager.continueRecent(process.cwd(), getRoomSessionDir(roomId));

  const { session } = await createAgentSession({
    authStorage,
    modelRegistry,
    model: agentModel,
    resourceLoader,
    sessionManager,
  });

  console.log("agent.session", {
    roomId,
    mode,
    sessionFile: session.sessionFile,
    sessionDir: getRoomSessionDir(roomId),
  });
  return session;
}

async function createPromptFromMessage(
  client: MatrixClient,
  event: RawMatrixRoomMessageEvent,
): Promise<UserPrompt | undefined> {
  const messageType = event.content?.msgtype;
  const textBody = event.content?.body?.trim();

  switch (messageType) {
    case "m.text":
      return textBody ? { text: textBody } : undefined;

    case "m.image":
      return createImagePromptFromMessage(client, event.content, textBody);

    default:
      return;
  }
}

function isNewSessionCommand(prompt: UserPrompt): boolean {
  return !prompt.images?.length && prompt.text.trim() === "/new";
}

async function createImagePromptFromMessage(
  client: MatrixClient,
  content: RawMatrixMessageContent | undefined,
  textBody: string | undefined,
): Promise<UserPrompt | undefined> {
  const image = await downloadImageFromMessage(client, content);
  if (!image) {
    return;
  }

  if (!image.mimeType.startsWith("image/")) {
    console.log("ignore.message.image.non_image_media", {
      mimeType: image.mimeType,
    });
    return;
  }

  console.log("message.image.ready", {
    mimeType: image.mimeType,
    bytes: image.data.length,
    hasBody: Boolean(textBody),
  });

  return {
    text: textBody ?? "",
    images: [
      {
        type: "image",
        data: image.data.toString("base64"),
        mimeType: image.mimeType,
      },
    ],
  };
}

async function downloadImageFromMessage(
  client: MatrixClient,
  content: RawMatrixMessageContent | undefined,
): Promise<{ data: Buffer; mimeType: string } | undefined> {
  const mimeType = content?.info?.mimetype;

  if (content?.file?.url) {
    console.log("message.image.download.encrypted", {
      mimeType,
      mxcUrl: content.file.url,
    });

    const encryptedFile: EncryptedFile = content.file as EncryptedFile;
    const download = await client.downloadContent(encryptedFile.url);
    const data = await client.crypto.decryptMedia({
      ...encryptedFile,
      url: encryptedFile.url,
    });
    const resolvedMimeType = mimeType ?? download.contentType;

    if (!resolvedMimeType) {
      console.log("ignore.message.image.missing_mime_type", {
        mxcUrl: content.file.url,
      });
      return;
    }

    return {
      data,
      mimeType: resolvedMimeType,
    };
  }

  if (content?.url) {
    console.log("message.image.download.unencrypted", {
      mimeType,
      mxcUrl: content.url,
    });

    const download = await client.downloadContent(content.url);
    const resolvedMimeType = mimeType ?? download.contentType;

    if (!resolvedMimeType) {
      console.log("ignore.message.image.missing_mime_type", {
        mxcUrl: content.url,
      });
      return;
    }

    return {
      data: download.data,
      mimeType: resolvedMimeType,
    };
  }

  console.log("ignore.message.image.missing_media_reference", {
    hasUrl: Boolean(content?.url),
    hasFile: Boolean(content?.file?.url),
  });
  return;
}

function createTaskQueue<T>(worker: (item: T) => Promise<void>): TaskQueue<T> {
  let tail: Promise<void> = Promise.resolve();

  return {
    push(item: T): Promise<void> {
      tail = tail.then(() => worker(item));
      return tail;
    },

    drain(): Promise<void> {
      return tail;
    },
  };
}

function formatAgentEvent(agentEvent: AgentSessionEvent) {
  if (agentEvent.type === "tool_execution_start") {
    return formatToolCall({
      type: "toolCall",
      id: agentEvent.toolCallId,
      name: agentEvent.toolName,
      arguments: agentEvent.args,
    });
  }

  if (agentEvent.type !== "message_end") return;
  if (agentEvent.message.role !== "assistant") return;

  return formatAssistantText(agentEvent.message);
}

function formatToolCall(
  toolCall: Extract<
    Extract<AgentMessage, { role: "assistant" }>["content"][number],
    { type: "toolCall" }
  >,
) {
  if (toolCall.name === "bash") {
    const command =
      typeof toolCall.arguments?.command === "string"
        ? toolCall.arguments.command
        : JSON.stringify(toolCall.arguments);
    return `🔧 ${command}`;
  }

  if (toolCall.name === "read") {
    const path =
      typeof toolCall.arguments?.path === "string"
        ? toolCall.arguments.path
        : JSON.stringify(toolCall.arguments);
    return `👀 ${path}`;
  }

  if (toolCall.name === "edit" || toolCall.name === "write") {
    const path =
      typeof toolCall.arguments?.path === "string"
        ? toolCall.arguments.path
        : JSON.stringify(toolCall.arguments);
    return `✏️ ${path}`;
  }

  return `🔧 ${toolCall.name} ${JSON.stringify(toolCall.arguments)}`;
}

function formatAssistantText(
  message: Extract<AgentMessage, { role: "assistant" }>,
) {
  const text = message.content
    .filter(
      (
        block,
      ): block is Extract<(typeof message.content)[number], { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("")
    .trim();

  return text || message.errorMessage;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
