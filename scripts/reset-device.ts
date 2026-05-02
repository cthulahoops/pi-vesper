type MatrixDetails = {
  home_server: string;
  user_id: string;
  username: string;
  password: string;
  access_token: string;
  device_id?: string;
  kind?: string;
};

type LoginResponse = {
  user_id: string;
  access_token: string;
  device_id: string;
  home_server?: string;
};

function normalizeBaseUrl(homeServer: string): string {
  if (/^https?:\/\//.test(homeServer)) {
    return homeServer.replace(/\/+$/, "");
  }

  return `https://${homeServer.replace(/\/+$/, "")}`;
}

async function readDetails(): Promise<MatrixDetails> {
  const file = Bun.file(".matrix-details");
  if (!(await file.exists())) {
    throw new Error(".matrix-details file not found");
  }

  return JSON.parse(await file.text()) as MatrixDetails;
}

async function login(baseUrl: string, details: MatrixDetails): Promise<LoginResponse> {
  const response = await fetch(`${baseUrl}/_matrix/client/v3/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      type: "m.login.password",
      identifier: {
        type: "m.id.user",
        user: details.username,
      },
      password: details.password,
    }),
  });

  const json = await response.json().catch(() => null);

  if (!response.ok) {
    const error =
      typeof json === "object" && json && "error" in json
        ? String(json.error)
        : response.statusText;
    throw new Error(`Login failed (${response.status}): ${error}`);
  }

  return json as LoginResponse;
}

async function deleteDevice(
  baseUrl: string,
  accessToken: string,
  details: MatrixDetails,
  deviceId: string,
): Promise<void> {
  const response = await fetch(`${baseUrl}/_matrix/client/v3/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      auth: {
        type: "m.login.password",
        identifier: {
          type: "m.id.user",
          user: details.username,
        },
        password: details.password,
      },
    }),
  });

  const json = await response.json().catch(() => null);

  if (!response.ok) {
    const error =
      typeof json === "object" && json && "error" in json
        ? String(json.error)
        : response.statusText;
    throw new Error(`Delete device failed (${response.status}): ${error}`);
  }
}

async function resetLocalBotStores(): Promise<void> {
  const paths = ["storage/echo-bot-crypto", "storage/echo-bot.json"];

  for (const path of paths) {
    await Bun.$`rm -rf ${path}`;
  }
}

async function main(): Promise<void> {
  try {
    const details = await readDetails();
    const baseUrl = normalizeBaseUrl(details.home_server);
    const oldDeviceId = details.device_id;

    const fresh = await login(baseUrl, details);
    const deviceChanged = !!oldDeviceId && oldDeviceId !== fresh.device_id;

    if (deviceChanged) {
      await deleteDevice(baseUrl, fresh.access_token, details, oldDeviceId);
      await resetLocalBotStores();
    }

    const nextDetails: MatrixDetails = {
      ...details,
      user_id: fresh.user_id,
      access_token: fresh.access_token,
      device_id: fresh.device_id,
    };

    await Bun.write(".matrix-details", `${JSON.stringify(nextDetails, null, 2)}\n`);

    console.log(
      JSON.stringify(
        {
          old_device_id: oldDeviceId,
          new_device_id: fresh.device_id,
          device_changed: deviceChanged,
          reset_local_stores: deviceChanged,
          user_id: fresh.user_id,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

void main();
