import {
  DeviceId,
  OlmMachine,
  UserId,
  type CrossSigningBootstrapRequests,
} from "@matrix-org/matrix-sdk-crypto-nodejs";

type MatrixDetails = {
  home_server: string;
  user_id: string;
  username: string;
  password: string;
  access_token: string;
  device_id?: string;
};

type UiaResponse = {
  session?: string;
  flows?: Array<{ stages?: string[] }>;
  completed?: string[];
  errcode?: string;
  error?: string;
};

const DEFAULT_STORAGE_PATH = "storage/echo-bot-crypto";
const SQLITE_STORE_TYPE = 0;
const usage = "Usage: bun scripts/bootstrap-cross-signing.ts [crypto-store-dir]";

function normalizeBaseUrl(homeServer: string): string {
  if (/^https?:\/\//.test(homeServer)) {
    return homeServer.replace(/\/+$/, "");
  }

  return `https://${homeServer.replace(/\/+$/, "")}`;
}

function serializeCrossSigningStatus(status: {
  hasMaster: boolean;
  hasSelfSigning: boolean;
  hasUserSigning: boolean;
}) {
  return {
    hasMaster: status.hasMaster,
    hasSelfSigning: status.hasSelfSigning,
    hasUserSigning: status.hasUserSigning,
  };
}

async function readDetails(): Promise<MatrixDetails> {
  const file = Bun.file(".matrix-details");
  if (!(await file.exists())) {
    throw new Error(".matrix-details file not found");
  }

  return JSON.parse(await file.text()) as MatrixDetails;
}

async function readStoredDeviceId(storagePath: string): Promise<string | null> {
  const file = Bun.file(`${storagePath}/bot-sdk.json`);
  if (!(await file.exists())) {
    return null;
  }

  const json = (await file.json()) as { deviceId?: unknown };
  return typeof json.deviceId === "string" ? json.deviceId : null;
}

async function matrixRequest(
  baseUrl: string,
  accessToken: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const json = await response.json().catch(() => null);

  if (!response.ok) {
    const error =
      typeof json === "object" && json && "error" in json
        ? String(json.error)
        : response.statusText;
    throw new Error(`${method} ${path} failed (${response.status}): ${error}`);
  }

  return json;
}

let currentMachine: OlmMachine | null = null;

function closeCurrentMachine(): void {
  const machine = currentMachine as OlmMachine | null;
  currentMachine = null;
  if (machine) {
    machine.close();
  }
}

async function requestMachineMarkAsSent(
  requestId: string,
  requestType: number,
  response: unknown,
): Promise<void> {
  if (!currentMachine) {
    throw new Error("Crypto machine not initialized");
  }

  await currentMachine.markRequestAsSent(
    requestId,
    requestType,
    JSON.stringify(response),
  );
}

async function uploadSigningKeys(
  baseUrl: string,
  details: MatrixDetails,
  requestBody: string,
): Promise<unknown> {
  const parsedBody = JSON.parse(requestBody) as Record<string, unknown>;

  const firstResponse = await fetch(
    `${baseUrl}/_matrix/client/v3/keys/device_signing/upload`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${details.access_token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(parsedBody),
    },
  );

  const firstJson = (await firstResponse.json().catch(() => null)) as UiaResponse | Record<string, unknown> | null;

  if (firstResponse.ok) {
    return firstJson ?? {};
  }

  if (firstResponse.status !== 401) {
    const error =
      typeof firstJson === "object" && firstJson && "error" in firstJson
        ? String(firstJson.error)
        : firstResponse.statusText;
    throw new Error(`POST /_matrix/client/v3/keys/device_signing/upload failed (${firstResponse.status}): ${error}`);
  }

  const session = firstJson?.session;
  if (!session) {
    const error =
      typeof firstJson === "object" && firstJson && "error" in firstJson
        ? String(firstJson.error)
        : firstResponse.statusText;
    throw new Error(`UIA session missing for device signing upload (${firstResponse.status}): ${error}`);
  }

  const finalBody = {
    ...parsedBody,
    auth: {
      type: "m.login.password",
      identifier: {
        type: "m.id.user",
        user: details.username,
      },
      password: details.password,
      session,
    },
  };

  const finalResponse = await fetch(
    `${baseUrl}/_matrix/client/v3/keys/device_signing/upload`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${details.access_token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(finalBody),
    },
  );

  const finalJson = await finalResponse.json().catch(() => null);

  if (!finalResponse.ok) {
    const error =
      typeof finalJson === "object" && finalJson && "error" in finalJson
        ? String(finalJson.error)
        : finalResponse.statusText;
    throw new Error(`Device signing upload failed (${finalResponse.status}): ${error}`);
  }

  return finalJson;
}

function unwrapSignedKeysPayload(value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "signed_keys" in value &&
    Object.keys(value).length === 1
  ) {
    return (value as { signed_keys: unknown }).signed_keys;
  }

  return value;
}

async function publishCrossSigningRequests(
  baseUrl: string,
  details: MatrixDetails,
  requests: CrossSigningBootstrapRequests,
): Promise<void> {
  if (requests.uploadKeysReq) {
    const response = await matrixRequest(
      baseUrl,
      details.access_token,
      "POST",
      "/_matrix/client/v3/keys/upload",
      JSON.parse(requests.uploadKeysReq.body) as unknown,
    );
    await requestMachineMarkAsSent(
      requests.uploadKeysReq.id,
      requests.uploadKeysReq.type,
      response,
    );
  }

  await uploadSigningKeys(baseUrl, details, requests.uploadSigningKeysReq);

  const signaturesResponse = await matrixRequest(
    baseUrl,
    details.access_token,
    "POST",
    "/_matrix/client/v3/keys/signatures/upload",
    unwrapSignedKeysPayload(
      JSON.parse(requests.uploadSignaturesReq.body) as unknown,
    ),
  );
  await requestMachineMarkAsSent(
    requests.uploadSignaturesReq.id,
    requests.uploadSignaturesReq.type,
    signaturesResponse,
  );
}

async function main(): Promise<void> {
  const storagePath = process.argv[2] ?? DEFAULT_STORAGE_PATH;

  if (process.argv[2] === "--help" || process.argv[2] === "-h") {
    console.log(usage);
    process.exit(0);
  }

  const details = await readDetails();
  const baseUrl = normalizeBaseUrl(details.home_server);
  const storedDeviceId = await readStoredDeviceId(storagePath);
  const deviceId = details.device_id ?? storedDeviceId;

  if (!deviceId) {
    throw new Error(
      `No device ID found in .matrix-details or ${storagePath}/bot-sdk.json`,
    );
  }

  if (!details.user_id) {
    throw new Error(".matrix-details is missing user_id");
  }

  currentMachine = await OlmMachine.initialize(
    new UserId(details.user_id),
    new DeviceId(deviceId),
    storagePath,
    "",
    SQLITE_STORE_TYPE,
  );

  const before = await currentMachine.crossSigningStatus();
  const requests = await currentMachine.bootstrapCrossSigning(true);
  await publishCrossSigningRequests(baseUrl, details, requests);
  const after = await currentMachine.crossSigningStatus();

  console.log(
    JSON.stringify(
      {
        storage_path: storagePath,
        user_id: details.user_id,
        device_id: deviceId,
        cross_signing_before: serializeCrossSigningStatus(before),
        cross_signing_after: serializeCrossSigningStatus(after),
        uploaded: {
          device_keys: !!requests.uploadKeysReq,
          signing_keys: true,
          signatures: true,
        },
      },
      null,
      2,
    ),
  );
}

try {
  await main();
  closeCurrentMachine();
} catch (error) {
  try {
    closeCurrentMachine();
  } catch {
    // ignore shutdown errors from native crypto
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
