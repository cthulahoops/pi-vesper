import type { AgentMessage } from "@mariozechner/pi-agent-core";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  type AgentSession,
} from "@mariozechner/pi-coding-agent";
import {
  MatrixClient,
  MessageEvent,
  type MessageEventContent,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider,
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

type AsyncTask = () => Promise<void>;

async function main() {
  const config = await readConfigFile(".matrix-details");
  const client = await createMatrixClient(config);
  const session = await createAgentBotSession("openai-codex", "gpt-5.4-mini");

  const agentTurns = createTaskQueue<AsyncTask>(async (task) => {
    await task();
  });

  const seen = new Set<string>();

  function isPeer(userId: string | undefined) {
    return userId === config.peer;
  }

  async function maybeRespond(
    roomId: string,
    event: MessageEvent<MessageEventContent> & {
      event_id?: string;
      sender?: string;
      content?: MessageEventContent;
      type?: string;
    },
  ) {
    const eventId = event.eventId ?? event.event_id;
    const sender = event.sender;
    const content = event.content;

    if (!eventId || seen.has(eventId)) return;
    if (sender === config.user_id) return;
    if (!isPeer(sender)) {
      console.log("ignore.message.non_peer", { roomId, eventId, sender });
      return;
    }

    console.log("message", {
      roomId,
      eventId,
      sender,
      msgtype: content?.msgtype,
      body: content?.body,
    });

    seen.add(eventId);

    await agentTurns.push(async () => {
      console.log("agent.prompt", {
        roomId,
        eventId,
      });

      const sendQueue = createTaskQueue<string>(async (response) => {
        await client.sendText(roomId, response);
      });

      const unsubscribe = session.subscribe((agentEvent) => {
        if (agentEvent.type === "tool_execution_start") {
          const response = formatToolCall({
            type: "toolCall",
            id: agentEvent.toolCallId,
            name: agentEvent.toolName,
            arguments: agentEvent.args,
          });
          void sendQueue.push(response);
          return;
        }

        if (agentEvent.type !== "message_end") return;
        if (agentEvent.message.role !== "assistant") return;

        const response = formatAssistantText(agentEvent.message);
        if (!response) return;

        void sendQueue.push(response);
      });

      try {
        await session.prompt(content.body);
        await sendQueue.drain();
      } finally {
        unsubscribe();
      }
    });
  }

  client.on("room.invite", async (roomId, inviteEvent) => {
    const sender = inviteEvent?.sender;
    if (!isPeer(sender)) {
      console.log("ignore.invite.non_peer", { roomId, sender });
      return;
    }

    console.log("invite", { roomId, sender });
    await client.joinRoom(roomId);
    console.log("joined", roomId);
  });

  client.on("room.join", async (roomId) => {
    const joined = await client.getJoinedRoomMembers(roomId);
    console.log("room.join", { roomId, joined: joined.length });
  });

  client.on(
    "room.message",
    (
      roomId,
      event: MessageEvent<MessageEventContent> & { event_id?: string },
    ) => {
      console.log("room.message", {
        roomId,
        eventId: event.eventId ?? event.event_id,
        sender: event.sender,
        msgtype: event.content?.msgtype,
        body: event.content?.body,
      });
      void maybeRespond(roomId, event).catch(async (error) => {
        console.error("message.error", error);
        try {
          await client.sendText(roomId, "Sorry, something went wrong.");
        } catch (sendError) {
          console.error("message.error.send_failed", sendError);
        }
      });
    },
  );

  await client.start();

  const whoami = await client.getWhoAmI();
  console.log("whoami", {
    userId: whoami.user_id,
    deviceId: whoami.device_id,
    configuredDeviceId: config.device_id,
  });

  console.log(`Agent bot ready as ${config.user_id}`);
  for (const roomId of await client.getJoinedRooms()) {
    const joined = await client.getJoinedRoomMembers(roomId);
    console.log("room", {
      roomId,
      joined: joined.length,
    });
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

async function createAgentBotSession(
  agentProvider: string,
  agentModelId: string,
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

  const { session } = await createAgentSession({
    authStorage,
    modelRegistry,
    model: agentModel,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
  });

  return session;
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
