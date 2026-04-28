type MatrixConfig = {
  homeServer: string;
  registrationToken: string;
};

type RegisterResponse = {
  user_id: string;
  access_token?: string;
  device_id?: string;
  home_server?: string;
};

type UiaResponse = {
  session?: string;
  flows?: Array<{ stages?: string[] }>;
  completed?: string[];
  errcode?: string;
  error?: string;
};

const usage = "Usage: bun scripts/create-account.ts <username>";

function parseMatrixConfig(content: string): MatrixConfig {
  const values = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    const key = match[1];
    if (!key) continue;

    const rawValue = match[2] ?? "";
    const value = rawValue.replace(/^['"]|['"]$/g, "");
    values.set(key, value);
  }

  const homeServer = values.get("home_server");
  const registrationToken = values.get("registration_token");

  if (!homeServer) {
    throw new Error("Missing home_server in .matrix");
  }

  if (!registrationToken) {
    throw new Error("Missing registration_token in .matrix");
  }

  return { homeServer, registrationToken };
}

function normalizeBaseUrl(homeServer: string): string {
  if (/^https?:\/\//.test(homeServer)) {
    return homeServer.replace(/\/+$/, "");
  }

  return `https://${homeServer.replace(/\/+$/, "")}`;
}

function generatePassword(): string {
  return Bun.randomUUIDv7();
}

async function readConfig(): Promise<MatrixConfig> {
  const file = Bun.file(".matrix");
  if (!(await file.exists())) {
    throw new Error(".matrix file not found");
  }

  return parseMatrixConfig(await file.text());
}

async function postRegister(
  baseUrl: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${baseUrl}/_matrix/client/v3/register`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function registerAccount(
  baseUrl: string,
  username: string,
  password: string,
  registrationToken: string,
): Promise<RegisterResponse> {
  const initialBody = {
    username,
    password,
    inhibit_login: false,
    kind: "user",
  };

  const initialResponse = await postRegister(baseUrl, initialBody);

  if (initialResponse.ok) {
    return (await initialResponse.json()) as RegisterResponse;
  }

  const initialJson = (await initialResponse.json().catch(() => null)) as UiaResponse | null;
  const session = initialJson?.session;

  if (!session) {
    throw new Error(
      `Registration failed (${initialResponse.status}): ${initialJson?.error ?? initialResponse.statusText}`,
    );
  }

  const finalBody = {
    ...initialBody,
    auth: {
      type: "m.login.registration_token",
      token: registrationToken,
      session,
    },
  };

  const finalResponse = await postRegister(baseUrl, finalBody);
  const finalJson = await finalResponse.json().catch(() => null);

  if (!finalResponse.ok) {
    const error =
      typeof finalJson === "object" && finalJson && "error" in finalJson
        ? String(finalJson.error)
        : finalResponse.statusText;
    throw new Error(`Registration failed (${finalResponse.status}): ${error}`);
  }

  return finalJson as RegisterResponse;
}

async function main(): Promise<void> {
  const username = process.argv[2];

  if (!username) {
    console.error(usage);
    process.exit(1);
  }

  if (!/^[a-z0-9._=\-/]+$/i.test(username)) {
    console.error("Username contains invalid characters");
    process.exit(1);
  }

  try {
    const { homeServer, registrationToken } = await readConfig();
    const baseUrl = normalizeBaseUrl(homeServer);
    const password = generatePassword();
    const result = await registerAccount(baseUrl, username, password, registrationToken);

    console.log(
      JSON.stringify(
        {
          home_server: homeServer,
          user_id: result.user_id,
          username,
          password,
          access_token: result.access_token,
          device_id: result.device_id,
          kind: "user",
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
