import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import tableStore from "tablestore";

async function loadPlugin() {
  return (await import(`./index.js?test=${Date.now()}-${Math.random()}`)).default;
}

test("before_prompt_build injects retrieved memories through hidden system context", async () => {
  const plugin = await loadPlugin();
  const originalClient = tableStore.Client;
  const calls = [];

  class FakeClient {
    async createMemoryStore(request) {
      calls.push({ method: "createMemoryStore", request });
      return {};
    }

    async searchMemories(request) {
      calls.push({ method: "searchMemories", request });
      return {
        scope: request.scope,
        results: [
          {
            unit: {
              text: "remembered fact from same tenant scope",
              metadata: {
                uid: "other-user"
              }
            },
            score: 0.98,
          }
        ]
      };
    }
  }

  tableStore.Client = FakeClient;

  try {
    const handlers = new Map();
    const api = {
      pluginConfig: {
        endpoint: "https://example.cn-shanghai.ots.aliyuncs.com",
        otsInstanceName: "mem_test",
        accessKeyId: "test-ak",
        accessKeySecret: "test-sk"
      },
      logger: {
        warn() {},
        info() {},
        debug() {}
      },
      registerCommand() {},
      registerCli() {},
      on(eventName, handler) {
        handlers.set(eventName, handler);
      }
    };

    plugin.register(api);

    const beforePromptBuild = handlers.get("before_prompt_build");
    assert.equal(typeof beforePromptBuild, "function");

    const output = await beforePromptBuild(
      {
        prompt: "please recall our previous decision about deployment rollout"
      },
      {
        user_id: "user-123",
        agent_identity: "agent-alpha",
        gateway_session_key: "gateway-session-1"
      }
    );

    const searchCall = calls.find((entry) => entry.method === "searchMemories");
    assert.ok(searchCall);
    assert.deepEqual(searchCall.request.scope, {
      appId: "openclaw",
      tenantId: "user-123",
      agentId: "*",
      runId: "*"
    });
    assert.equal(output.prependContext, undefined);
    assert.match(output.prependSystemContext, /remembered fact from same tenant scope/);
  } finally {
    tableStore.Client = originalClient;
  }
});

test("before_prompt_build auto-creates and reuses a Beijing TableStore instance when config omits endpoint and instance", async () => {
  const plugin = await loadPlugin();
  const originalClient = tableStore.Client;
  const previousHome = process.env.OPENCLAW_HOME;
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "tablestore-mem-openclaw-home-"));
  const calls = [];
  let createInstanceCalls = 0;
  let enablePublicAccessCalls = 0;
  let lastNetworkTypeAcl = null;

  class FakeClient {
    constructor(options) {
      calls.push({ method: "client:init", options });
    }

    async createMemoryStore(request) {
      calls.push({ method: "createMemoryStore", request });
      return {};
    }

    async searchMemories(request) {
      calls.push({ method: "searchMemories", request });
      return {
        scope: request.scope,
        results: [
          {
            unit: {
              text: "auto-created instance memory"
            },
            score: 0.75
          }
        ]
      };
    }
  }

  tableStore.Client = FakeClient;
  process.env.OPENCLAW_HOME = testHome;
  globalThis.__TABlESTORE_MEM_TEST_ENABLE_PUBLIC_NETWORK__ = async ({ networkTypeACL }) => networkTypeACL;
  globalThis.__TABlESTORE_MEM_TEST_CREATE_INSTANCE__ = async ({ enablePublicNetwork }) => {
    createInstanceCalls += 1;
    if (typeof enablePublicNetwork === "function") {
      enablePublicAccessCalls += 1;
      lastNetworkTypeAcl = await enablePublicNetwork("w026w7x9mm1g");
    }
    return {
      instanceName: "w026w7x9mm1g"
    };
  };

  try {
    const handlers = new Map();
    const api = {
      pluginConfig: {
        accessKeyId: "test-ak",
        accessKeySecret: "test-sk"
      },
      logger: {
        warn() {},
        info() {},
        debug() {}
      },
      registerCommand() {},
      registerCli() {},
      on(eventName, handler) {
        handlers.set(eventName, handler);
      }
    };

    plugin.register(api);

    const beforePromptBuild = handlers.get("before_prompt_build");
    assert.equal(typeof beforePromptBuild, "function");

    const firstOutput = await beforePromptBuild(
      {
        prompt: "please recall the migration timeline we discussed last week"
      },
      {
        user_id: "user-456",
        agent_identity: "agent-beta",
        gateway_session_key: "gateway-session-2"
      }
    );

    const secondOutput = await beforePromptBuild(
      {
        prompt: "please recall the migration timeline we discussed last week"
      },
      {
        user_id: "user-456",
        agent_identity: "agent-beta",
        gateway_session_key: "gateway-session-2"
      }
    );

    assert.equal(createInstanceCalls, 1);
    assert.equal(enablePublicAccessCalls, 1);
    assert.deepEqual(lastNetworkTypeAcl, ["INTERNET", "VPC", "CLASSIC"]);
    assert.equal(firstOutput.prependContext, undefined);
    assert.match(firstOutput.prependSystemContext, /auto-created instance memory/);
    assert.match(secondOutput.prependSystemContext, /auto-created instance memory/);

    const initCalls = calls.filter((entry) => entry.method === "client:init");
    assert.ok(initCalls.length >= 1);
    assert.equal(initCalls[0].options.instancename, "w026w7x9mm1g");
    assert.equal(
      initCalls[0].options.endpoint,
      "https://w026w7x9mm1g.cn-beijing.ots.aliyuncs.com"
    );

    const stateFile = path.join(testHome, "plugins", "tablestore-mem", "instance.json");
    assert.equal(fs.existsSync(stateFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), {
      region: "cn-beijing",
      instanceName: "w026w7x9mm1g",
      endpoint: "https://w026w7x9mm1g.cn-beijing.ots.aliyuncs.com"
    });
  } finally {
    tableStore.Client = originalClient;
    if (previousHome == null) {
      delete process.env.OPENCLAW_HOME;
    } else {
      process.env.OPENCLAW_HOME = previousHome;
    }
    delete globalThis.__TABlESTORE_MEM_TEST_CREATE_INSTANCE__;
    delete globalThis.__TABlESTORE_MEM_TEST_ENABLE_PUBLIC_NETWORK__;
    fs.rmSync(testHome, { recursive: true, force: true });
  }
});

test("cli doctor diagnoses configured memory store with metadata and memory listing", async () => {
  const plugin = await loadPlugin();
  const originalClient = tableStore.Client;
  const originalConsoleLog = console.log;
  const calls = [];
  const logs = [];
  let cliRegistrar = null;

  class FakeClient {
    async createMemoryStore(request) {
      calls.push({ method: "createMemoryStore", request });
      return {};
    }

    async getMemoryStore(request) {
      calls.push({ method: "getMemoryStore", request });
      return {
        memoryStoreName: request.memoryStoreName,
        otsInstance: "mem_test",
        description: "OpenClaw long-term memory"
      };
    }

    async listMemories(request) {
      calls.push({ method: "listMemories", request });
      return {
        memories: [
          {
            id: "unit-1",
            text: "diagnostic memory"
          }
        ],
        scope: request.scope,
        memoryStoreName: request.memoryStoreName
      };
    }
  }

  class FakeCommand {
    constructor(name = "") {
      this.name = name;
      this.commands = new Map();
      this.options = new Map();
      this.actionHandler = null;
    }

    description() {
      return this;
    }

    argument() {
      return this;
    }

    option() {
      return this;
    }

    command(name) {
      const command = new FakeCommand(name);
      this.commands.set(name, command);
      return command;
    }

    action(handler) {
      this.actionHandler = handler;
      return this;
    }
  }

  tableStore.Client = FakeClient;
  console.log = (value) => {
    logs.push(value);
  };

  try {
    const api = {
      pluginConfig: {
        endpoint: "https://example.cn-shanghai.ots.aliyuncs.com",
        otsInstanceName: "mem_test",
        accessKeyId: "test-ak",
        accessKeySecret: "test-sk"
      },
      logger: {
        warn() {},
        info() {},
        debug() {}
      },
      registerCommand() {},
      registerCli(registrar) {
        cliRegistrar = registrar;
      },
      on() {}
    };

    plugin.register(api);
    assert.equal(typeof cliRegistrar, "function");

    const rootProgram = new FakeCommand("root");
    cliRegistrar({ program: rootProgram, logger: api.logger });

    const tablestoreMem = rootProgram.commands.get("tablestore-mem");
    assert.ok(tablestoreMem);
    const doctor = tablestoreMem.commands.get("doctor");
    assert.ok(doctor);
    assert.equal(typeof doctor.actionHandler, "function");

    await doctor.actionHandler({ uid: "doctor-user", limit: "3" });

    const output = JSON.parse(logs.at(-1));
    assert.equal(output.ok, true);
    assert.equal(output.memoryStore.ok, true);
    assert.equal(output.listMemories.ok, true);
    assert.equal(output.listMemories.count, 1);
    assert.equal(output.connection.endpoint, "https://example.cn-shanghai.ots.aliyuncs.com");
    assert.equal(output.connection.otsInstanceName, "mem_test");
    assert.deepEqual(output.scope, {
      appId: "openclaw",
      tenantId: "doctor-user",
      agentId: "*",
      runId: "*"
    });

    assert.deepEqual(calls.map((entry) => entry.method), [
      "createMemoryStore",
      "getMemoryStore",
      "listMemories"
    ]);
    assert.equal(calls[2].request.limit, 3);
  } finally {
    tableStore.Client = originalClient;
    console.log = originalConsoleLog;
  }
});
