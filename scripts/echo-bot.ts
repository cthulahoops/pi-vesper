import type { AgentMessage } from "@mariozechner/pi-agent-core";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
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

function getLatestAssistantText(messages: AgentMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== "assistant") continue;

    const text = message.content
      .filter(
        (
          block,
        ): block is Extract<
          (typeof message.content)[number],
          { type: "text" }
        > => block.type === "text",
      )
      .map((block) => block.text)
      .join("")
      .trim();

    if (text) return text;
    if (message.errorMessage) return message.errorMessage;
  }

  return undefined;
}

async function main() {
  const config = (await Bun.file(".matrix-details").json()) as MatrixDetails;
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

  const agentProvider = "openai-codex";
  const agentModelId = "gpt-5.4-mini";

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

  let responseQueue = Promise.resolve();
  if (config.device_id) {
    await cryptoStorage.setDeviceId(config.device_id);
  }

  const client = new MatrixClient(
    homeserverUrl,
    config.access_token,
    storage,
    cryptoStorage,
  );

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

    const joined = await client.getJoinedRoomMembers(roomId);
    console.log("room", { roomId, joined: joined.length });

    if (joined.length !== 2) {
      console.log("Room does not have 2 joined:", joined);
      return;
    }

    if (content?.msgtype !== "m.text" || typeof content.body !== "string") {
      console.log("Unexpected msgtype:", content);
      return;
    }

    seen.add(eventId);

    const currentResponse = responseQueue.then(async () => {
      console.log("agent.prompt", {
        roomId,
        eventId,
        provider: agentProvider,
        model: agentModelId,
      });

      await session.prompt(content.body);
      const response =
        getLatestAssistantText(session.state.messages) ??
        "Sorry, I couldn't come up with a response.";

      console.log("agent.response", {
        roomId,
        eventId,
        response,
      });
      await client.sendText(roomId, response);
    });

    responseQueue = currentResponse.catch((error) => {
      console.error("agent.error", error);
    });

    await currentResponse;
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

  client.on("room.encrypted_event", (roomId, event) => {
    console.log("room.encrypted_event", {
      roomId,
      eventId: event?.event_id,
      type: event?.type,
      sender: event?.sender,
      content: {
        algorithm: event?.content?.algorithm,
        deviceId: event?.content?.device_id,
        sessionId: event?.content?.session_id,
      },
    });
  });

  client.on("room.decrypted_event", (roomId, event) => {
    console.log("room.decrypted_event", {
      roomId,
      eventId: event?.event_id,
      type: event?.type,
      sender: event?.sender,
      content: {
        msgtype: event?.content?.msgtype,
        body: event?.content?.body,
      },
    });
  });

  client.on("room.failed_decryption", (roomId, event, error) => {
    console.log("room.failed_decryption", {
      roomId,
      eventId: event?.event_id,
      type: event?.type,
      sender: event?.sender,
      content: {
        algorithm: event?.content?.algorithm,
        deviceId: event?.content?.device_id,
        sessionId: event?.content?.session_id,
      },
      error:
        error instanceof Error
          ? { name: error.name, message: error.message }
          : String(error),
    });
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

  console.log("agent", {
    provider: agentProvider,
    model: agentModelId,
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

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
